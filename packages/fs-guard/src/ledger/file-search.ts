import type { SqliteConnection, SqlValue } from "./driver.js";

export interface FileSearchOptions {
  query?: string;
  extension?: string;
  category?: string;
  /** Filter indexed paths matching a folder prefix (absolute or relative). */
  dirPrefix?: string;
  since?: number;
  until?: number;
  software?: string;
  project?: string;
  sha256?: string;
  regularFilesOnly?: boolean;
  /** Restrict results to files last handled by one of these source ids. */
  sourceIds?: string[];
  /** Convenience filter for a single source id (case-sensitive). */
  sourceId?: string;
  limit?: number;
}

export interface PagedFileSearchOptions extends FileSearchOptions {
  offset?: number;
  sortBy?: "recent" | "oldest" | "size" | "path";
}

const SOFTWARE =
  "json_extract(CASE WHEN json_valid(f.source_context) THEN f.source_context END, '$.software')";
const PROJECT_CONTEXT =
  "json_extract(CASE WHEN json_valid(f.source_context) THEN f.source_context END, '$.channelOrProject')";
const FILE_GROUPS = {
  source: "COALESCE(f.source_id, t.source_id)",
  category: "f.category",
  extension: "f.ext",
  software: SOFTWARE,
  project: `COALESCE(f.project, ${PROJECT_CONTEXT})`,
  day: "strftime('%Y-%m-%d', f.last_seen_at / 1000, 'unixepoch')",
  sha256: "f.sha256",
  all: "NULL",
} as const;
export type FileGroup = keyof typeof FILE_GROUPS;
export interface FileAggregate {
  value: string | null;
  files: number;
  bytes: number;
}

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export function buildFtsQuery(raw: string): string | undefined {
  const tokens = raw
    .trim()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .slice(0, 10);
  if (tokens.length === 0) return undefined;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ");
}

export function buildFileSearchWhere(
  options: FileSearchOptions,
  fts5Enabled: boolean,
): { where: string; params: SqlValue[] } {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  if (options.regularFilesOnly) clauses.push("f.mime <> 'inode/directory'");
  if (options.since !== undefined) {
    clauses.push("f.last_seen_at >= ?");
    params.push(options.since);
  }
  if (options.until !== undefined) {
    clauses.push("f.last_seen_at <= ?");
    params.push(options.until);
  }
  if (options.software) {
    clauses.push(`lower(${SOFTWARE}) = lower(?)`);
    params.push(options.software.trim());
  }
  if (options.project) {
    clauses.push(`(lower(f.project) = lower(?) OR lower(${PROJECT_CONTEXT}) = lower(?))`);
    params.push(options.project.trim(), options.project.trim());
  }
  if (options.sha256) {
    clauses.push("f.sha256 = ?");
    params.push(options.sha256);
  }
  if (options.extension) {
    const extension = options.extension.startsWith(".") ? options.extension : `.${options.extension}`;
    clauses.push("f.ext = ?");
    params.push(extension.toLowerCase());
  }
  if (options.category) {
    clauses.push("lower(COALESCE(f.category, '')) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeSqlLike(options.category.trim().toLowerCase())}%`);
  }
  if (options.dirPrefix?.trim()) {
    const normalized = options.dirPrefix.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized) {
      const lowerNormalized = normalized.toLowerCase();
      const isAbsolutePrefix = /^[a-z]:\//i.test(normalized) || normalized.startsWith("/");
      if (isAbsolutePrefix) {
        const escaped = escapeSqlLike(lowerNormalized);
        clauses.push(
          "(lower(replace(f.path, '\\', '/')) = ? OR lower(replace(f.path, '\\', '/')) LIKE ? ESCAPE '\\')",
        );
        params.push(lowerNormalized, `${escaped}/%`);
      } else {
        const relative = lowerNormalized.replace(/^\.\//, "").replace(/^\/+/, "");
        if (relative) {
          const escaped = escapeSqlLike(relative);
          clauses.push(
            `(lower(replace(f.path, '\\', '/')) = ?
                OR lower(replace(f.path, '\\', '/')) LIKE ? ESCAPE '\\'
                OR lower(replace(f.path, '\\', '/')) LIKE ? ESCAPE '\\'
                OR lower(replace(f.path, '\\', '/')) LIKE ? ESCAPE '\\')`,
          );
          params.push(relative, `${escaped}/%`, `%/${escaped}`, `%/${escaped}/%`);
        }
      }
    }
  }
  const sourceIds = [
    ...new Set([...(options.sourceIds ?? []), ...(options.sourceId ? [options.sourceId] : [])]),
  ];
  if (sourceIds.length > 0) {
    clauses.push(`COALESCE(f.source_id, t.source_id) IN (${sourceIds.map(() => "?").join(", ")})`);
    params.push(...sourceIds);
  }
  if (options.query) {
    const trimmed = options.query.trim();
    const likePattern = `%${escapeSqlLike(trimmed)}%`;
    const ftsQuery = fts5Enabled ? buildFtsQuery(trimmed) : undefined;
    const likeClauses = [
      "f.path LIKE ? ESCAPE '\\'",
      "f.sha256 LIKE ?",
      "COALESCE(f.category, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.tags, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.summary, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.display_title, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.project, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.original_name, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.source_context, '') LIKE ? ESCAPE '\\'",
      "COALESCE(f.source_path, '') LIKE ? ESCAPE '\\'",
    ];
    if (ftsQuery) {
      clauses.push(`(
          f.id IN (SELECT file_id FROM files_fts WHERE files_fts MATCH ?)
          OR ${likeClauses.join("\n          OR ")}
        )`);
      params.push(ftsQuery, ...likeClauses.map(() => likePattern));
    } else {
      clauses.push(`(
          ${likeClauses.join("\n          OR ")}
        )`);
      params.push(...likeClauses.map(() => likePattern));
    }
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

export function aggregateFiles(
  connection: SqliteConnection,
  fts5Enabled: boolean,
  options: PagedFileSearchOptions,
  group: FileGroup,
  repeatedOnly = false,
): FileAggregate[] {
  if (!Object.hasOwn(FILE_GROUPS, group)) throw new Error("Unsupported file grouping");
  const expression = FILE_GROUPS[group];
  const { where, params } = buildFileSearchWhere(
    repeatedOnly ? { ...options, regularFilesOnly: true } : options,
    fts5Enabled,
  );
  const limit = Math.max(1, Math.min(101, Math.floor(options.limit ?? 20)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  return connection
    .prepare(
      `SELECT ${expression} AS value, COUNT(*) AS files, COALESCE(SUM(f.size), 0) AS bytes
         FROM files f LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
         ${where} ${group === "all" ? "" : "GROUP BY 1"} ${repeatedOnly ? "HAVING COUNT(*) > 1" : ""}
         ORDER BY files DESC, value ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as FileAggregate[];
}
