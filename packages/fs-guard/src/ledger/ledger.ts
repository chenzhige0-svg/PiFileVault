import { mkdir } from "node:fs/promises";
import path from "node:path";

import type {
  CacheObservationRecord,
  CacheObservationStatus,
  FeedbackEvent,
  FeedbackKind,
  OperationRecord,
  OperationStatus,
  PreferenceRecord,
  SourceContext,
  TransactionRecord,
  TransactionStatus,
} from "@pifv/shared";
import {
  AMBIGUOUS_FEEDBACK_EXTENSIONS,
  SourceContextSchema,
  feedbackSignature,
  isLowInformationFileName,
  isWorkspaceTargetDir,
  meaningfulFileNameTokens,
  mimeTypeOf,
  normalizeExtension,
} from "@pifv/shared";

import { FsGuardError } from "../errors.js";
import { openDatabase, type OpenedDatabase, type SqlValue, type SqliteDriverName } from "./driver.js";
import { BASE_SCHEMA } from "./schema.js";
import { migrateFileUniqueness } from "./migrate-files.js";
import {
  getSourceFingerprint,
  listCachePatrol,
  listSourceFingerprints,
  markSourceFingerprintMissing,
  PROVENANCE_SCHEMA,
  recordCachePatrol,
  recordSourceFingerprint,
  type CachePatrolInput,
  type CachePatrolRecord,
  type SourceFingerprintInput,
  type SourceFingerprintRecord,
  type SourceFingerprintStatus,
} from "./provenance.js";

export interface FileIndexRow {
  id: number;
  path: string;
  sha256: string;
  size: number;
  mime: string;
  ext: string;
  category?: string;
  tags: string[];
  summary?: string;
  displayTitle?: string;
  project?: string;
  originalName?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  lastTxId?: string;
  /** Source that produced the file, joined from its last transaction. */
  sourceId?: string;
  /** Original source path, preserved even after copy/hardlink. */
  sourcePath?: string;
  /** Adapter-derived ownership/lifecycle evidence. */
  sourceContext?: SourceContext;
}

interface FileRow {
  id: number;
  path: string;
  sha256: string;
  size: number;
  mime: string;
  ext: string;
  category: string | null;
  tags: string | null;
  summary: string | null;
  display_title: string | null;
  project: string | null;
  original_name: string | null;
  first_seen_at: number;
  last_seen_at: number;
  last_tx_id: string | null;
  source_id: string | null;
  source_path: string | null;
  source_context: string | null;
}

interface CacheObservationRow {
  tx_id: string;
  source_ids: string;
  observation_dir: string;
  manifest_path: string | null;
  created_at: number;
  release_after: number;
  status: CacheObservationStatus;
  file_count: number;
  total_bytes: number;
  released_at: number | null;
  restored_at: number | null;
  notes: string | null;
}

interface TransactionRow {
  tx_id: string;
  created_at: number;
  status: TransactionStatus;
  dry_run: number;
  source_id: string | null;
  adapter_id: string | null;
  confidence: number | null;
  rule_id: string | null;
  notes: string | null;
  category: string | null;
  tags: string | null;
  summary: string | null;
  display_title: string | null;
  project: string | null;
  original_name: string | null;
  mime: string | null;
  router: TransactionRecord["router"] | null;
  text_preview: string | null;
  source_context: string | null;
  target_dir: string | null;
  suggested_dir: string | null;
  suggested_name: string | null;
  review: number;
  resolved_at: number | null;
  resolution: TransactionRecord["resolution"] | null;
  resolution_tx_id: string | null;
  undone_at: number | null;
  tier: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
  tool_calls: number | null;
  latency_ms: number | null;
}

interface OperationRow {
  tx_id: string;
  seq: number;
  op_type: OperationRecord["type"];
  strategy: OperationRecord["strategy"];
  status: OperationStatus;
  src_path: string | null;
  dst_path: string | null;
  hash_before: string | null;
  hash_after: string | null;
  error: string | null;
  created_at: number;
}

interface FeedbackRow {
  id: number;
  created_at: number;
  kind: FeedbackKind;
  tx_id: string | null;
  source_id: string | null;
  file_name: string;
  file_ext: string;
  mime: string;
  software: string | null;
  channel_or_project: string | null;
  size: number | null;
  sha256: string | null;
  predicted_dir: string | null;
  predicted_path: string | null;
  corrected_dir: string | null;
  corrected_path: string | null;
  category: string | null;
  tags: string | null;
  summary: string | null;
  reason: string | null;
}

interface PreferenceRow {
  id: number;
  signature: string;
  file_ext: string;
  mime: string;
  corrected_dir: string;
  category: string | null;
  sample_count: number;
  first_seen_at: number;
  last_seen_at: number;
  proposed_at: number | null;
  last_evaluated_count: number | null;
}

interface DecisionRow {
  tx_id: string;
  created_at: number;
  file_name: string;
  mime: string | null;
  source_id: string | null;
  target_dir: string;
  category: string | null;
  router: TransactionRecord["router"] | null;
  rule_id: string | null;
  file_ext: string | null;
  file_size: number | null;
  text_preview: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
  tool_calls: number | null;
  latency_ms: number | null;
}

/** One historical routing decision, used by pattern mining and rule replay. */
export interface DecisionSample {
  txId: string;
  createdAt: number;
  fileName: string;
  fileExt: string;
  mime: string;
  size?: number;
  sourceId?: string;
  targetDir: string;
  category?: string;
  router?: TransactionRecord["router"];
  ruleId?: string;
  textPreview?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  toolCalls?: number;
  latencyMs?: number;
}

export interface UndoCounterExample {
  fileName: string;
  fileExt: string;
  mime: string;
  predictedDir: string;
  reason?: string;
  createdAt: number;
}

export interface ObservabilityStats {
  tierCounts: {
    tier0: number;
    tier1: number;
    tier1_5: number;
    tier2: number;
  };
  tier1InterceptionRate: number;
  totalTokens: {
    input: number;
    output: number;
    cacheRead: number;
  };
  totalCostUsd: number;
  totalToolCalls: number;
  avgLatencyMs: number;
  topCostBuckets: Array<{
    fileExt: string;
    targetDir: string;
    count: number;
    totalTokens: number;
    costUsd: number;
    toolCalls: number;
    avgLatencyMs: number;
  }>;
}

export interface FileSearchOptions {
  query?: string;
  extension?: string;
  category?: string;
  /** Filter indexed paths matching a folder prefix (absolute or relative). */
  dirPrefix?: string;
  /** Restrict results to files last handled by one of these source ids. */
  sourceIds?: string[];
  /** Convenience filter for a single source id (case-sensitive). */
  sourceId?: string;
  limit?: number;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
}

export interface PagedFileSearchOptions extends FileSearchOptions {
  offset?: number;
}

export interface PagedTransactionListOptions {
  status?: TransactionStatus;
  review?: boolean;
  sourceId?: string;
  router?: TransactionRecord["router"];
  query?: string;
  limit?: number;
  offset?: number;
}

export interface PagedFeedbackListOptions {
  kind?: FeedbackKind;
  limit?: number;
  offset?: number;
}

export interface PagedPreferencesListOptions {
  limit?: number;
  offset?: number;
}

export interface PagedTaskListOptions {
  status?: "pending" | "done" | "failed";
  limit?: number;
  offset?: number;
}

export interface FileSourceSummary {
  sourceId?: string;
  files: number;
  bytes: number;
}

export interface LedgerArchiveSearchResult {
  path: string;
  originalName?: string;
  displayTitle?: string;
  project?: string;
  ext: string;
  mime: string;
  category?: string;
  tags: string[];
  summary?: string;
  targetDir?: string;
  sourceId?: string;
  sourcePath?: string;
  sourceContext?: SourceContext;
  lastSeenAt: number;
}

export interface FileMetadata {
  category?: string;
  tags?: string[];
  summary?: string;
  displayTitle?: string;
  project?: string;
  originalName?: string;
  sourceId?: string;
  sourcePath?: string;
  sourceContext?: SourceContext;
}

export interface LedgerStats {
  files: number;
  transactions: number;
  appliedTransactions: number;
  undoneTransactions: number;
  operations: number;
  feedback: number;
  preferences: number;
}

export type {
  CachePatrolInput,
  CachePatrolRecord,
  SourceFingerprintInput,
  SourceFingerprintRecord,
  SourceFingerprintStatus,
} from "./provenance.js";

export interface QueueStats {
  pending: number;
  done: number;
  failed: number;
}

export interface TaskQueueEntry {
  id: number;
  path: string;
  sourceId: string;
  status: "pending" | "done" | "failed";
  attempts: number;
  lastError?: string;
  nextRetryAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface FeedbackInput {
  kind: FeedbackKind;
  txId?: string;
  sourceId?: string;
  fileName: string;
  fileExt?: string;
  mime?: string;
  software?: string;
  channelOrProject?: string;
  size?: number;
  sha256?: string;
  predictedDir?: string;
  predictedPath?: string;
  correctedDir?: string;
  correctedPath?: string;
  category?: string;
  tags?: string[];
  summary?: string;
  reason?: string;
  createdAt?: number;
  /**
   * Positive corrections feed the long-term preference table. Undo and
   * in-place review approvals set this to false so they stay audit-only.
   */
  learnable?: boolean;
}

export type LedgerDriverOption = "auto" | "better-sqlite3" | "node-sqlite";

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function buildFtsQuery(raw: string): string | undefined {
  const tokens = raw
    .trim()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .slice(0, 10);
  if (tokens.length === 0) return undefined;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" AND ");
}

export class Ledger {
  readonly connection: OpenedDatabase["connection"];
  readonly driver: SqliteDriverName;
  private inTransaction = false;
  private fts5Enabled = false;

  private constructor(opened: OpenedDatabase) {
    this.connection = opened.connection;
    this.driver = opened.driver;
  }

  static async open(file: string, driver: LedgerDriverOption = "auto"): Promise<Ledger> {
    if (file !== ":memory:") {
      await mkdir(path.dirname(path.resolve(file)), { recursive: true });
    }
    const mappedDriver: "auto" | SqliteDriverName = driver === "node-sqlite" ? "node:sqlite" : driver;
    const opened = await openDatabase({ file, driver: mappedDriver });
    const ledger = new Ledger(opened);
    ledger.migrate();
    return ledger;
  }

  private migrate(): void {
    this.connection.exec("PRAGMA journal_mode = WAL;");
    this.connection.exec("PRAGMA synchronous = NORMAL;");
    this.connection.exec("PRAGMA busy_timeout = 5000;");
    this.connection.exec("PRAGMA foreign_keys = ON;");
    this.connection.exec(BASE_SCHEMA);
    this.connection.exec(PROVENANCE_SCHEMA);
    this.migrateColumns();
    migrateFileUniqueness(this.connection);
    this.createCorrectionsView();
    this.setupFilesFts();
  }

  private setupFilesFts(): void {
    try {
      const existing = this.connection.prepare("PRAGMA table_info(files_fts)").all() as Array<{
        name?: string;
      }>;
      if (
        existing.length > 0 &&
        !["source_context", "display_title", "project"].every((column) =>
          existing.some((row) => row.name === column),
        )
      ) {
        // The FTS table is derived data; rebuilding it is cheaper and safer
        // than pretending an old schema can match the new columns.
        this.connection.exec("DROP TABLE files_fts");
      }
      this.connection.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
          file_id UNINDEXED,
          path,
          original_name,
          display_title,
          project,
          category,
          tags,
          summary,
          source_context,
          tokenize='unicode61'
        );
      `);
      this.connection.exec(`
        INSERT INTO files_fts (file_id, path, original_name, display_title, project, category, tags, summary, source_context)
        SELECT f.id,
               COALESCE(f.path, ''),
               COALESCE(f.original_name, ''),
               COALESCE(f.display_title, ''),
               COALESCE(f.project, ''),
               COALESCE(f.category, ''),
               COALESCE(f.tags, ''),
               COALESCE(f.summary, ''),
               COALESCE(f.source_context, '')
        FROM files f
        WHERE NOT EXISTS (SELECT 1 FROM files_fts WHERE file_id = f.id);
      `);
      this.fts5Enabled = true;
    } catch {
      this.fts5Enabled = false;
    }
  }

  /**
   * Read-only projection used by L3 and diagnostics: one row per user
   * correction, with the router's proposal and the user's final destination.
   * Created after column migration because legacy databases may not have
   * `retracted_at` yet.
   */
  private createCorrectionsView(): void {
    this.connection.exec(`
      DROP VIEW IF EXISTS corrections;
      CREATE VIEW corrections AS
      SELECT
        id,
        created_at,
        kind,
        tx_id,
        source_id,
        file_name,
        file_ext,
        mime,
        size,
        sha256,
        predicted_dir AS proposed_dir,
        predicted_path AS proposed_path,
        corrected_dir AS final_dir,
        corrected_path AS final_path,
        category,
        tags,
        summary,
        reason,
        retracted_at
      FROM feedback_events;
    `);
  }

  /**
   * `CREATE TABLE IF NOT EXISTS` leaves old databases untouched, so every
   * column added after Phase 0 is also applied with ALTER TABLE.
   */
  private migrateColumns(): void {
    const fileColumns: Array<[string, string]> = [
      ["category", "TEXT"],
      ["tags", "TEXT"],
      ["summary", "TEXT"],
      ["display_title", "TEXT"],
      ["project", "TEXT"],
      ["original_name", "TEXT"],
      ["source_id", "TEXT"],
      ["source_path", "TEXT"],
      ["source_context", "TEXT"],
    ];
    for (const [column, ddl] of fileColumns) this.ensureColumn("files", column, ddl);
    this.connection.exec("CREATE INDEX IF NOT EXISTS idx_files_source ON files(source_id)");

    const transactionColumns: Array<[string, string]> = [
      ["category", "TEXT"],
      ["tags", "TEXT"],
      ["summary", "TEXT"],
      ["display_title", "TEXT"],
      ["project", "TEXT"],
      ["original_name", "TEXT"],
      ["mime", "TEXT"],
      ["router", "TEXT"],
      ["text_preview", "TEXT"],
      ["source_context", "TEXT"],
      ["target_dir", "TEXT"],
      ["suggested_dir", "TEXT"],
      ["suggested_name", "TEXT"],
      ["review", "INTEGER NOT NULL DEFAULT 0"],
      ["resolved_at", "INTEGER"],
      ["resolution", "TEXT"],
      ["resolution_tx_id", "TEXT"],
      ["tier", "REAL"],
      ["input_tokens", "INTEGER"],
      ["output_tokens", "INTEGER"],
      ["cache_read_tokens", "INTEGER"],
      ["cost_usd", "REAL"],
      ["tool_calls", "INTEGER"],
      ["latency_ms", "INTEGER"],
    ];
    for (const [column, ddl] of transactionColumns) this.ensureColumn("transactions", column, ddl);

    this.ensureColumn("feedback_events", "retracted_at", "INTEGER");
    this.ensureColumn("feedback_events", "source_id", "TEXT");
    this.ensureColumn("feedback_events", "software", "TEXT");
    this.ensureColumn("feedback_events", "channel_or_project", "TEXT");
    this.ensureColumn("preferences", "last_evaluated_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_queue", "next_retry_at", "INTEGER");
    this.connection.exec(
      "CREATE INDEX IF NOT EXISTS idx_task_queue_retry ON task_queue(status, next_retry_at)",
    );

    this.connection.exec("UPDATE transactions SET review = 1 WHERE category = 'Review' AND review = 0");
    this.connection.exec(
      "CREATE INDEX IF NOT EXISTS idx_transactions_review ON transactions(review, resolved_at)",
    );
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const rows = this.connection.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!rows.some((row) => row.name === column)) {
      this.connection.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  private transaction<T>(operation: () => T): T {
    if (this.inTransaction) return operation();
    this.inTransaction = true;
    this.connection.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.connection.exec("COMMIT");
      return result;
    } catch (error) {
      this.connection.exec("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  close(): void {
    this.connection.close();
  }

  // ---------------------------------------------------------------- files

  recordFile(
    input: {
      path: string;
      sha256: string;
      size: number;
      mime: string;
      ext: string;
      txId?: string;
    } & FileMetadata,
  ): void {
    const now = Date.now();
    this.transaction(() => {
      this.connection
        .prepare(
          `INSERT INTO files
             (path, sha256, size, mime, ext, category, tags, summary, display_title, project,
              original_name, source_id, source_path, source_context,
              first_seen_at, last_seen_at, last_tx_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             sha256 = excluded.sha256,
             size = excluded.size,
             mime = excluded.mime,
             ext = excluded.ext,
             last_seen_at = excluded.last_seen_at,
             last_tx_id = excluded.last_tx_id,
             category = COALESCE(excluded.category, files.category),
             tags = COALESCE(excluded.tags, files.tags),
             summary = COALESCE(excluded.summary, files.summary),
             display_title = COALESCE(excluded.display_title, files.display_title),
             project = COALESCE(excluded.project, files.project),
             original_name = COALESCE(excluded.original_name, files.original_name),
             source_id = COALESCE(excluded.source_id, files.source_id),
             source_path = COALESCE(excluded.source_path, files.source_path),
             source_context = COALESCE(excluded.source_context, files.source_context)`,
        )
        .run(
          input.path,
          input.sha256,
          input.size,
          input.mime,
          input.ext,
          input.category ?? null,
          serializeTags(input.tags),
          input.summary ?? null,
          input.displayTitle ?? null,
          input.project ?? null,
          input.originalName ?? null,
          input.sourceId ?? null,
          input.sourcePath ?? null,
          serializeSourceContext(input.sourceContext),
          now,
          now,
          input.txId ?? null,
        );

      if (this.fts5Enabled) {
        const stored = this.connection.prepare("SELECT id FROM files WHERE path = ?").get(input.path) as
          { id: number } | undefined;
        if (stored) this.refreshFileFts(stored.id);
      }
    });
  }

  /** Rebuilds one derived FTS row from the authoritative files row. */
  private refreshFileFts(id: number): void {
    if (!this.fts5Enabled) return;
    const stored = this.connection
      .prepare(
        "SELECT id, path, original_name, display_title, project, category, tags, summary, source_context FROM files WHERE id = ?",
      )
      .get(id) as
      | {
          id: number;
          path: string;
          original_name: string | null;
          display_title: string | null;
          project: string | null;
          category: string | null;
          tags: string | null;
          summary: string | null;
          source_context: string | null;
        }
      | undefined;
    if (!stored) return;
    this.connection.prepare("DELETE FROM files_fts WHERE file_id = ?").run(stored.id);
    this.connection
      .prepare(
        `INSERT INTO files_fts (file_id, path, original_name, display_title, project, category, tags, summary, source_context)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        stored.id,
        stored.path,
        stored.original_name ?? "",
        stored.display_title ?? "",
        stored.project ?? "",
        stored.category ?? "",
        stored.tags ?? "",
        stored.summary ?? "",
        stored.source_context ?? "",
      );
  }

  findByHash(sha256: string, size: number): FileIndexRow | undefined {
    const row = this.connection
      .prepare(
        "SELECT * FROM files WHERE sha256 = ? AND size = ? ORDER BY last_seen_at DESC, id DESC LIMIT 1",
      )
      .get(sha256, size) as FileRow | undefined;
    return row ? mapFileRow(row) : undefined;
  }

  findByPath(filePath: string): FileIndexRow | undefined {
    const row = this.connection.prepare("SELECT * FROM files WHERE path = ?").get(filePath) as
      FileRow | undefined;
    return row ? mapFileRow(row) : undefined;
  }

  // --------------------------------------------------- source fingerprints

  /**
   * Authoritative "this L2 source file was already ingested" ledger.
   * Unlike the global files table it is keyed by (source_id, source_path), so
   * two different software roots holding identical bytes never overwrite each
   * other, and deleting a Workspace copy does not cause a re-copy.
   */
  getSourceFingerprint(sourceId: string, sourcePath: string): SourceFingerprintRecord | undefined {
    return getSourceFingerprint(this.connection, sourceId, sourcePath);
  }

  recordSourceFingerprint(input: SourceFingerprintInput): void {
    recordSourceFingerprint(this.connection, input);
  }

  markSourceFingerprintMissing(sourceId: string, sourcePath: string, at = Date.now()): boolean {
    return markSourceFingerprintMissing(this.connection, sourceId, sourcePath, at);
  }

  listSourceFingerprints(
    options: { sourceId?: string; status?: SourceFingerprintStatus; limit?: number } = {},
  ): SourceFingerprintRecord[] {
    return listSourceFingerprints(this.connection, options);
  }

  // -------------------------------------------------------- cache patrol

  recordCachePatrol(input: CachePatrolInput): void {
    recordCachePatrol(this.connection, input);
  }

  listCachePatrol(): CachePatrolRecord[] {
    return listCachePatrol(this.connection);
  }

  getFileById(id: number): FileIndexRow | undefined {
    const row = this.connection
      .prepare(
        `SELECT f.id, f.path, f.sha256, f.size, f.mime, f.ext, f.category, f.tags,
                f.summary, f.display_title, f.project, f.original_name,
                f.first_seen_at, f.last_seen_at, f.last_tx_id,
                f.source_path, f.source_context,
                COALESCE(f.source_id, t.source_id) AS source_id
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
          WHERE f.id = ?`,
      )
      .get(id) as FileRow | undefined;
    return row ? mapFileRow(row) : undefined;
  }

  /** Drops a stale dedupe row whose path no longer exists on disk. */
  removeFileById(id: number): void {
    this.transaction(() => {
      if (this.fts5Enabled) {
        this.connection.prepare("DELETE FROM files_fts WHERE file_id = ?").run(id);
      }
      this.connection.prepare("DELETE FROM files WHERE id = ?").run(id);
    });
  }

  /**
   * Removes every index row written by one transaction. `recordFile` stores the
   * transaction id, so undo can clean up without guessing by path (a later
   * transaction may have reused the same destination).
   */
  removeFilesForTransaction(txId: string): number {
    return this.transaction(() => {
      if (this.fts5Enabled) {
        this.connection
          .prepare("DELETE FROM files_fts WHERE file_id IN (SELECT id FROM files WHERE last_tx_id = ?)")
          .run(txId);
      }
      const result = this.connection.prepare("DELETE FROM files WHERE last_tx_id = ?").run(txId);
      return result.changes;
    });
  }

  /** Lists indexed files for manual-move reconciliation against the filesystem. */
  listFilesForReconciliation(limit = 20_000): FileIndexRow[] {
    const rows = this.connection
      .prepare("SELECT * FROM files ORDER BY last_seen_at DESC, id DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 50_000))) as FileRow[];
    return rows.map(mapFileRow);
  }

  /** Updates the stored path for an existing file index row (and its FTS5 entry). */
  updateFilePath(id: number, newPath: string, category?: string): void {
    const now = Date.now();
    this.transaction(() => {
      this.connection
        .prepare(
          `UPDATE files
           SET path = ?, last_seen_at = ?, category = COALESCE(?, category)
           WHERE id = ?`,
        )
        .run(newPath, now, category ?? null, id);
      this.refreshFileFts(id);
    });
  }

  private buildFileSearchWhere(options: FileSearchOptions): { where: string; params: SqlValue[] } {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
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
      const ftsQuery = this.fts5Enabled ? buildFtsQuery(trimmed) : undefined;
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

  searchFiles(options: FileSearchOptions = {}): FileIndexRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const { where, params } = this.buildFileSearchWhere(options);
    const rows = this.connection
      .prepare(
        `SELECT f.id, f.path, f.sha256, f.size, f.mime, f.ext, f.category, f.tags,
                f.summary, f.display_title, f.project, f.original_name,
                f.first_seen_at, f.last_seen_at, f.last_tx_id,
                f.source_path, f.source_context,
                COALESCE(f.source_id, t.source_id) AS source_id
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
           ${where}
          ORDER BY f.last_seen_at DESC LIMIT ?`,
      )
      .all(...params, limit) as FileRow[];
    return rows.map(mapFileRow);
  }

  searchFilesPaged(options: PagedFileSearchOptions = {}): PagedResult<FileIndexRow> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const { where, params } = this.buildFileSearchWhere(options);
    const countRow = this.connection
      .prepare(
        `SELECT COUNT(*) AS count
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
           ${where}`,
      )
      .get(...params) as { count: number } | undefined;
    const rows = this.connection
      .prepare(
        `SELECT f.id, f.path, f.sha256, f.size, f.mime, f.ext, f.category, f.tags,
                f.summary, f.display_title, f.project, f.original_name,
                f.first_seen_at, f.last_seen_at, f.last_tx_id,
                f.source_path, f.source_context,
                COALESCE(f.source_id, t.source_id) AS source_id
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
           ${where}
          ORDER BY f.last_seen_at DESC, f.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as FileRow[];
    return {
      items: rows.map(mapFileRow),
      total: countRow?.count ?? 0,
    };
  }

  /** Counts the index by source, used by the cross-source L3 query tool. */
  listFileSources(): FileSourceSummary[] {
    const rows = this.connection
      .prepare(
        `SELECT COALESCE(f.source_id, t.source_id) AS source_id,
                COUNT(*) AS files, COALESCE(SUM(f.size), 0) AS bytes
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
          GROUP BY COALESCE(f.source_id, t.source_id)
          ORDER BY files DESC`,
      )
      .all() as Array<{ source_id: string | null; files: number; bytes: number }>;
    return rows.map((row) => ({
      ...(row.source_id ? { sourceId: row.source_id } : {}),
      files: row.files,
      bytes: row.bytes,
    }));
  }

  /**
   * Read-only search over archived files joined with their settled routing
   * transactions, used by the L1/L2 router's `pifv_search_ledger` probe.
   */
  searchArchivedRecords(options: FileSearchOptions = {}): LedgerArchiveSearchResult[] {
    const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
    const clauses: string[] = [
      "(t.tx_id IS NULL OR (t.status = 'applied' AND t.review = 0 AND t.undone_at IS NULL))",
    ];
    const params: SqlValue[] = [];
    if (options.extension) {
      const extension = options.extension.startsWith(".") ? options.extension : `.${options.extension}`;
      clauses.push("f.ext = ?");
      params.push(extension.toLowerCase());
    }
    if (options.category) {
      clauses.push("lower(COALESCE(f.category, t.category, '')) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(options.category.trim().toLowerCase())}%`);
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
      const ftsQuery = this.fts5Enabled ? buildFtsQuery(trimmed) : undefined;
      const likeClauses = [
        "f.path LIKE ? ESCAPE '\\'",
        "COALESCE(f.original_name, t.original_name, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.category, t.category, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.tags, t.tags, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.summary, t.summary, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.display_title, t.display_title, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.project, t.project, '') LIKE ? ESCAPE '\\'",
        "COALESCE(t.target_dir, '') LIKE ? ESCAPE '\\'",
        "COALESCE(f.source_context, t.source_context, '') LIKE ? ESCAPE '\\'",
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
    const rows = this.connection
      .prepare(
        `SELECT f.path, f.ext, f.mime, f.last_seen_at,
                COALESCE(f.original_name, t.original_name) AS original_name,
                COALESCE(f.display_title, t.display_title) AS display_title,
                COALESCE(f.project, t.project) AS project,
                COALESCE(f.category, t.category) AS category,
                COALESCE(f.tags, t.tags) AS tags,
                COALESCE(f.summary, t.summary) AS summary,
                COALESCE(f.source_path, f.path) AS source_path,
                COALESCE(f.source_context, t.source_context) AS source_context,
                t.target_dir,
                COALESCE(f.source_id, t.source_id) AS source_id
           FROM files f
           LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY f.last_seen_at DESC
          LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      path: string;
      ext: string;
      mime: string;
      last_seen_at: number;
      original_name: string | null;
      display_title: string | null;
      project: string | null;
      category: string | null;
      tags: string | null;
      summary: string | null;
      source_path: string | null;
      source_context: string | null;
      target_dir: string | null;
      source_id: string | null;
    }>;

    return rows.map((row) => {
      const sourceContext = parseSourceContext(row.source_context);
      return {
        path: row.path,
        ext: row.ext,
        mime: row.mime,
        lastSeenAt: row.last_seen_at,
        ...(row.original_name ? { originalName: row.original_name } : {}),
        ...(row.display_title ? { displayTitle: row.display_title } : {}),
        ...(row.project ? { project: row.project } : {}),
        ...(row.category ? { category: row.category } : {}),
        tags: parseTags(row.tags),
        ...(row.summary ? { summary: row.summary } : {}),
        ...(row.target_dir ? { targetDir: row.target_dir } : {}),
        ...(row.source_id ? { sourceId: row.source_id } : {}),
        ...(row.source_path ? { sourcePath: row.source_path } : {}),
        ...(sourceContext ? { sourceContext } : {}),
      };
    });
  }

  stats(): LedgerStats {
    const scalar = (sql: string): number => {
      const row = this.connection.prepare(sql).get() as { count: number } | undefined;
      return row?.count ?? 0;
    };
    return {
      files: scalar("SELECT COUNT(*) AS count FROM files"),
      transactions: scalar("SELECT COUNT(*) AS count FROM transactions"),
      appliedTransactions: scalar("SELECT COUNT(*) AS count FROM transactions WHERE status = 'applied'"),
      undoneTransactions: scalar("SELECT COUNT(*) AS count FROM transactions WHERE status = 'undone'"),
      operations: scalar("SELECT COUNT(*) AS count FROM operations_log"),
      feedback: scalar("SELECT COUNT(*) AS count FROM feedback_events"),
      preferences: scalar("SELECT COUNT(*) AS count FROM preferences"),
    };
  }

  observabilityStats(): ObservabilityStats {
    const tierCounts = { tier0: 0, tier1: 0, tier1_5: 0, tier2: 0 };
    const tierRows = this.connection
      .prepare(
        `SELECT COALESCE(tier, CASE WHEN router = 'rule' THEN 1 ELSE 2 END) AS effective_tier,
                COUNT(*) AS count
           FROM transactions
          WHERE status = 'applied' AND dry_run = 0
          GROUP BY effective_tier`,
      )
      .all() as Array<{ effective_tier: number; count: number }>;
    for (const row of tierRows) {
      if (row.effective_tier === 0) tierCounts.tier0 += row.count;
      else if (row.effective_tier === 1) tierCounts.tier1 += row.count;
      else if (row.effective_tier === 1.5) tierCounts.tier1_5 += row.count;
      else tierCounts.tier2 += row.count;
    }

    const deterministic = tierCounts.tier0 + tierCounts.tier1 + tierCounts.tier1_5;
    const total = deterministic + tierCounts.tier2;
    const tier1InterceptionRate = total > 0 ? deterministic / total : 0;

    const totals = this.connection
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(cost_usd), 0) AS cost_usd,
                COALESCE(SUM(tool_calls), 0) AS tool_calls,
                COALESCE(AVG(latency_ms), 0) AS avg_latency_ms
           FROM transactions
          WHERE dry_run = 0`,
      )
      .get() as
      | {
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cost_usd: number;
          tool_calls: number;
          avg_latency_ms: number;
        }
      | undefined;

    const bucketRows = this.connection
      .prepare(
        `SELECT COALESCE(f.ext, '') AS file_ext,
                COALESCE(t.target_dir, '') AS target_dir,
                COUNT(*) AS count,
                COALESCE(SUM(COALESCE(t.input_tokens, 0) + COALESCE(t.output_tokens, 0)), 0) AS total_tokens,
                COALESCE(SUM(COALESCE(t.cost_usd, 0)), 0) AS cost_usd,
                COALESCE(SUM(COALESCE(t.tool_calls, 0)), 0) AS tool_calls,
                COALESCE(AVG(t.latency_ms), 0) AS avg_latency_ms
           FROM transactions t
           LEFT JOIN files f ON f.last_tx_id = t.tx_id
          WHERE t.status = 'applied'
            AND t.dry_run = 0
            AND t.review = 0
            AND t.undone_at IS NULL
            AND t.target_dir LIKE 'Workspace/%'
            AND (t.rule_id IS NULL OR t.rule_id = '')
          GROUP BY file_ext, t.target_dir
          ORDER BY total_tokens DESC, cost_usd DESC, count DESC
          LIMIT 10`,
      )
      .all() as Array<{
      file_ext: string;
      target_dir: string;
      count: number;
      total_tokens: number;
      cost_usd: number;
      tool_calls: number;
      avg_latency_ms: number;
    }>;

    return {
      tierCounts,
      tier1InterceptionRate,
      totalTokens: {
        input: totals?.input_tokens ?? 0,
        output: totals?.output_tokens ?? 0,
        cacheRead: totals?.cache_read_tokens ?? 0,
      },
      totalCostUsd: totals?.cost_usd ?? 0,
      totalToolCalls: totals?.tool_calls ?? 0,
      avgLatencyMs: Math.round(totals?.avg_latency_ms ?? 0),
      topCostBuckets: bucketRows.map((row) => ({
        fileExt: row.file_ext,
        targetDir: row.target_dir,
        count: row.count,
        totalTokens: row.total_tokens,
        costUsd: row.cost_usd,
        toolCalls: row.tool_calls,
        avgLatencyMs: Math.round(row.avg_latency_ms),
      })),
    };
  }

  // --------------------------------------------------------- transactions

  createTransaction(record: TransactionRecord): void {
    this.transaction(() => {
      this.connection
        .prepare(
          `INSERT INTO transactions
             (tx_id, created_at, status, dry_run, source_id, adapter_id, confidence, rule_id, notes,
              category, tags, summary, display_title, project, original_name, mime, router, text_preview, source_context,
              target_dir, suggested_dir, suggested_name, review, resolved_at, resolution, resolution_tx_id, undone_at,
              tier, input_tokens, output_tokens, cache_read_tokens, cost_usd, tool_calls, latency_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.txId,
          record.createdAt,
          record.status,
          record.dryRun ? 1 : 0,
          record.sourceId ?? null,
          record.adapterId ?? null,
          record.confidence ?? null,
          record.ruleId ?? null,
          record.notes ?? null,
          record.category ?? null,
          serializeTags(record.tags),
          record.summary ?? null,
          record.displayTitle ?? null,
          record.project ?? null,
          record.originalName ?? null,
          record.mime ?? null,
          record.router ?? null,
          record.textPreview ?? null,
          serializeSourceContext(record.sourceContext),
          record.targetDir ?? null,
          record.suggestedDir ?? null,
          record.suggestedName ?? null,
          record.review ? 1 : 0,
          record.resolvedAt ?? null,
          record.resolution ?? null,
          record.resolutionTxId ?? null,
          record.undoneAt ?? null,
          record.tier ?? null,
          record.inputTokens ?? null,
          record.outputTokens ?? null,
          record.cacheReadTokens ?? null,
          record.costUsd ?? null,
          record.toolCalls ?? null,
          record.latencyMs ?? null,
        );
      for (const operation of record.operations) {
        this.insertOperation(record.txId, operation);
      }
    });
  }

  private insertOperation(txId: string, operation: OperationRecord): void {
    this.connection
      .prepare(
        `INSERT INTO operations_log
           (tx_id, seq, op_type, strategy, status, src_path, dst_path, hash_before, hash_after, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        txId,
        operation.seq,
        operation.type,
        operation.strategy,
        operation.status,
        operation.srcPath ?? null,
        operation.dstPath ?? null,
        operation.hashBefore ?? null,
        operation.hashAfter ?? null,
        operation.error ?? null,
        operation.createdAt,
      );
  }

  updateOperation(
    txId: string,
    seq: number,
    patch: { status?: OperationStatus; dstPath?: string; hashAfter?: string; error?: string | null },
  ): void {
    this.connection
      .prepare(
        `UPDATE operations_log SET
           status = COALESCE(?, status),
           dst_path = COALESCE(?, dst_path),
           hash_after = COALESCE(?, hash_after),
           error = ?
         WHERE tx_id = ? AND seq = ?`,
      )
      .run(
        patch.status ?? null,
        patch.dstPath ?? null,
        patch.hashAfter ?? null,
        patch.error ?? null,
        txId,
        seq,
      );
  }

  setTransactionStatus(
    txId: string,
    status: TransactionStatus,
    options: { notes?: string; undoneAt?: number } = {},
  ): void {
    this.connection
      .prepare(
        "UPDATE transactions SET status = ?, notes = COALESCE(?, notes), undone_at = ? WHERE tx_id = ?",
      )
      .run(status, options.notes ?? null, options.undoneAt ?? null, txId);
  }

  getTransaction(txId: string): TransactionRecord | undefined {
    const row = this.connection.prepare("SELECT * FROM transactions WHERE tx_id = ?").get(txId) as
      TransactionRow | undefined;
    if (!row) return undefined;
    return this.hydrateTransaction(row);
  }

  getLastAppliedTransaction(): TransactionRecord | undefined {
    const row = this.connection
      .prepare(
        "SELECT * FROM transactions WHERE status = 'applied' AND dry_run = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get() as TransactionRow | undefined;
    return row ? this.hydrateTransaction(row) : undefined;
  }

  listRecentTransactions(limit = 10): TransactionRecord[] {
    const rows = this.connection
      .prepare("SELECT * FROM transactions ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 100))) as TransactionRow[];
    return rows.map((row) => this.hydrateTransaction(row));
  }

  listTransactionsPaged(options: PagedTransactionListOptions = {}): PagedResult<TransactionRecord> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.review !== undefined) {
      clauses.push("review = ?");
      params.push(options.review ? 1 : 0);
    }
    if (options.sourceId) {
      clauses.push("source_id = ?");
      params.push(options.sourceId);
    }
    if (options.router) {
      clauses.push("router = ?");
      params.push(options.router);
    }
    if (options.query?.trim()) {
      const pattern = `%${escapeSqlLike(options.query.trim())}%`;
      clauses.push(`(
        tx_id LIKE ? ESCAPE '\\'
        OR COALESCE(original_name, '') LIKE ? ESCAPE '\\'
        OR COALESCE(category, '') LIKE ? ESCAPE '\\'
        OR COALESCE(tags, '') LIKE ? ESCAPE '\\'
        OR COALESCE(summary, '') LIKE ? ESCAPE '\\'
        OR COALESCE(target_dir, '') LIKE ? ESCAPE '\\'
        OR COALESCE(suggested_dir, '') LIKE ? ESCAPE '\\'
        OR COALESCE(rule_id, '') LIKE ? ESCAPE '\\'
        OR COALESCE(notes, '') LIKE ? ESCAPE '\\'
      )`);
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = this.connection
      .prepare(`SELECT COUNT(*) AS count FROM transactions ${where}`)
      .get(...params) as { count: number } | undefined;
    const rows = this.connection
      .prepare(`SELECT * FROM transactions ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as TransactionRow[];
    return {
      items: rows.map((row) => this.hydrateTransaction(row)),
      total: countRow?.count ?? 0,
    };
  }

  /**
   * Review queue: applied transactions that landed in `_Review` and have not
   * been approved, moved or undone yet.
   */
  listReviewTransactions(limit = 20): TransactionRecord[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM transactions
         WHERE status = 'applied' AND review = 1 AND resolved_at IS NULL
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(limit, 100))) as TransactionRow[];
    return rows.map((row) => this.hydrateTransaction(row));
  }

  countReviewTransactions(): number {
    const row = this.connection
      .prepare(
        `SELECT COUNT(*) AS count FROM transactions
         WHERE status = 'applied' AND review = 1 AND resolved_at IS NULL`,
      )
      .get() as { count: number } | undefined;
    return row?.count ?? 0;
  }

  markTransactionResolved(
    txId: string,
    input: {
      resolution: NonNullable<TransactionRecord["resolution"]>;
      resolutionTxId?: string;
      resolvedAt?: number;
    },
  ): void {
    this.connection
      .prepare(
        `UPDATE transactions
         SET resolved_at = ?, resolution = ?, resolution_tx_id = COALESCE(?, resolution_tx_id)
         WHERE tx_id = ?`,
      )
      .run(input.resolvedAt ?? Date.now(), input.resolution, input.resolutionTxId ?? null, txId);
  }

  /**
   * Undoing a review resolution puts the file back into `_Review`. Reopen the
   * original review transaction so the item does not disappear from the queue.
   */
  reopenReviewResolvedBy(resolutionTxId: string): number {
    const result = this.connection
      .prepare(
        `UPDATE transactions
         SET resolved_at = NULL, resolution = NULL, resolution_tx_id = NULL
         WHERE resolution_tx_id = ? AND review = 1 AND status = 'applied'`,
      )
      .run(resolutionTxId);
    return result.changes;
  }

  // --------------------------------------------------- cache observations

  createCacheObservation(record: CacheObservationRecord): void {
    this.connection
      .prepare(
        `INSERT INTO cache_observations
           (tx_id, source_ids, observation_dir, manifest_path, created_at, release_after,
            status, file_count, total_bytes, released_at, restored_at, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.txId,
        JSON.stringify(record.sourceIds),
        record.observationDir,
        record.manifestPath ?? null,
        record.createdAt,
        record.releaseAfter,
        record.status,
        record.fileCount,
        record.totalBytes,
        record.releasedAt ?? null,
        record.restoredAt ?? null,
        record.notes ?? null,
      );
  }

  getCacheObservation(txId: string): CacheObservationRecord | undefined {
    const row = this.connection.prepare("SELECT * FROM cache_observations WHERE tx_id = ?").get(txId) as
      CacheObservationRow | undefined;
    return row ? mapCacheObservationRow(row) : undefined;
  }

  listCacheObservations(limit = 50): CacheObservationRecord[] {
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(limit, 200)) : 50;
    const rows = this.connection
      .prepare("SELECT * FROM cache_observations ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(bounded) as CacheObservationRow[];
    return rows.map(mapCacheObservationRow);
  }

  /** Marks one observation released. Only an observation still in its window moves. */
  markCacheObservationReleased(txId: string, releasedAt = Date.now()): boolean {
    const result = this.connection
      .prepare(
        `UPDATE cache_observations
            SET status = 'released', released_at = ?
          WHERE tx_id = ? AND status = 'observing'`,
      )
      .run(releasedAt, txId);
    return result.changes > 0;
  }

  /** Called by undo after a cache staging transaction is restored. */
  markCacheObservationRestored(txId: string, restoredAt = Date.now()): boolean {
    const result = this.connection
      .prepare(
        `UPDATE cache_observations
            SET status = 'restored', restored_at = ?
          WHERE tx_id = ? AND status = 'observing'`,
      )
      .run(restoredAt, txId);
    return result.changes > 0;
  }

  cacheObservationSummary(now = Date.now()): {
    observing: number;
    due: number;
    released: number;
    restored: number;
    failed: number;
    observingBytes: number;
    dueBytes: number;
  } {
    const rows = this.connection
      .prepare(
        `SELECT status,
                COUNT(*) AS count,
                COALESCE(SUM(total_bytes), 0) AS bytes,
                COALESCE(SUM(CASE WHEN status = 'observing' AND release_after <= ? THEN 1 ELSE 0 END), 0) AS due,
                COALESCE(SUM(CASE WHEN status = 'observing' AND release_after <= ? THEN total_bytes ELSE 0 END), 0) AS due_bytes,
                COALESCE(SUM(CASE WHEN status = 'observing' THEN total_bytes ELSE 0 END), 0) AS observing_bytes
           FROM cache_observations
          GROUP BY status`,
      )
      .all(now, now) as Array<{
      status: CacheObservationStatus;
      count: number;
      bytes: number;
      due: number;
      due_bytes: number;
      observing_bytes: number;
    }>;
    const summary = {
      observing: 0,
      due: 0,
      released: 0,
      restored: 0,
      failed: 0,
      observingBytes: 0,
      dueBytes: 0,
    };
    for (const row of rows) {
      if (row.status === "observing") {
        summary.observing += row.count;
        summary.due += row.due;
        summary.observingBytes += row.observing_bytes;
        summary.dueBytes += row.due_bytes;
      } else if (row.status === "released") summary.released += row.count;
      else if (row.status === "restored") summary.restored += row.count;
      else if (row.status === "failed") summary.failed += row.count;
    }
    return summary;
  }

  // ------------------------------------------------------------- feedback

  /**
   * Stores one correction signal. Positive corrections also bump the matching
   * preference row; undo and in-place approvals stay audit-only.
   */
  recordFeedback(input: FeedbackInput): FeedbackEvent {
    const createdAt = input.createdAt ?? Date.now();
    const fileExt = normalizeExtension(input.fileExt ?? path.extname(input.fileName));
    const mime = (input.mime?.trim() || "application/octet-stream").toLowerCase();
    const correctedDir = input.correctedDir?.trim() || undefined;
    const learnable =
      input.learnable !== false &&
      input.kind !== "undo" &&
      Boolean(correctedDir) &&
      isWorkspaceTargetDir(correctedDir ?? "");

    const id = this.transaction(() => {
      const result = this.connection
        .prepare(
          `INSERT INTO feedback_events
             (created_at, kind, tx_id, source_id, file_name, file_ext, mime, software, channel_or_project, size, sha256,
              predicted_dir, predicted_path, corrected_dir, corrected_path,
              category, tags, summary, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          createdAt,
          input.kind,
          input.txId ?? null,
          input.sourceId ?? null,
          input.fileName,
          fileExt,
          mime,
          input.software ?? null,
          input.channelOrProject ?? null,
          input.size ?? null,
          input.sha256 ?? null,
          input.predictedDir ?? null,
          input.predictedPath ?? null,
          correctedDir ?? null,
          input.correctedPath ?? null,
          input.category ?? null,
          serializeTags(input.tags),
          input.summary ?? null,
          input.reason ?? null,
        );

      if (learnable && correctedDir) {
        const signature = feedbackSignature({ fileExt, mime, correctedDir });
        this.connection
          .prepare(
            `INSERT INTO preferences
               (signature, file_ext, mime, corrected_dir, category, sample_count, first_seen_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)
             ON CONFLICT(signature) DO UPDATE SET
               sample_count = sample_count + 1,
               last_seen_at = excluded.last_seen_at,
               category = COALESCE(excluded.category, preferences.category)`,
          )
          .run(signature, fileExt, mime, correctedDir, input.category ?? null, createdAt, createdAt);
      }

      return result.lastInsertRowid;
    });

    const row = this.connection.prepare("SELECT * FROM feedback_events WHERE id = ?").get(id) as
      FeedbackRow | undefined;
    if (!row) {
      throw new FsGuardError("OP_FAILED", `Feedback ${id} disappeared after insert`);
    }
    return mapFeedbackRow(row);
  }

  listFeedback(limit = 20): FeedbackEvent[] {
    const rows = this.connection
      .prepare("SELECT * FROM feedback_events ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 200))) as FeedbackRow[];
    return rows.map(mapFeedbackRow);
  }

  listFeedbackPaged(options: PagedFeedbackListOptions = {}): PagedResult<FeedbackEvent> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options.kind) {
      clauses.push("kind = ?");
      params.push(options.kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = this.connection
      .prepare(`SELECT COUNT(*) AS count FROM feedback_events ${where}`)
      .get(...params) as { count: number } | undefined;
    const rows = this.connection
      .prepare(`SELECT * FROM feedback_events ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as FeedbackRow[];
    return {
      items: rows.map(mapFeedbackRow),
      total: countRow?.count ?? 0,
    };
  }

  /**
   * Short-term memory. Feedback is ranked by extension, MIME family, filename
   * tokens and path tokens; `keyword` additionally searches the stored reason,
   * category and destination text. With no criteria, the most recent events are
   * returned so the L3 context can show a general correction memory.
   */
  recallFeedback(
    input: {
      name?: string;
      ext?: string;
      mime?: string;
      path?: string;
      textPreview?: string;
      keyword?: string;
      sourceId?: string;
      software?: string;
      channelOrProject?: string;
    },
    limit = 5,
  ): FeedbackEvent[] {
    const name = input.name?.trim() ?? "";
    const effectiveName = name || (input.path ? path.basename(input.path) : "");
    const ext = normalizeExtension(
      input.ext ?? (name ? path.extname(name) : input.path ? path.extname(input.path) : ""),
    );
    const mime = input.mime?.trim().toLowerCase() ?? "";
    const sourceId = input.sourceId?.trim() ?? "";
    const software = input.software?.trim().toLowerCase() ?? "";
    const channelOrProject = input.channelOrProject?.trim().toLowerCase() ?? "";
    const tokens = new Set(effectiveName ? meaningfulFileNameTokens(effectiveName) : []);
    const pathTokens = new Set(input.path ? meaningfulFileNameTokens(input.path) : []);
    const contentTokens = new Set(
      input.textPreview ? meaningfulFileNameTokens(input.textPreview.slice(0, 1_200)).slice(0, 30) : [],
    );
    const keyword = input.keyword?.trim().toLowerCase() ?? "";
    const keywordTokens = keyword ? meaningfulFileNameTokens(keyword).slice(0, 40) : [];
    const hasCriteria = Boolean(
      ext ||
      mime ||
      sourceId ||
      software ||
      channelOrProject ||
      tokens.size > 0 ||
      pathTokens.size > 0 ||
      contentTokens.size > 0 ||
      keyword,
    );
    const ambiguousExt = AMBIGUOUS_FEEDBACK_EXTENSIONS.has(ext);
    const lowInfoName = Boolean(effectiveName && isLowInformationFileName(effectiveName));
    // Do not let a long-lived ledger bury an old, still-relevant correction:
    // recent events are mixed with every event matching the extension, MIME or sourceId.
    // Retracted positives stay in the audit log but never become few-shot
    // evidence again.
    const rows = this.connection
      .prepare(
        `SELECT * FROM feedback_events
         WHERE retracted_at IS NULL
           AND (
             id IN (SELECT id FROM feedback_events ORDER BY created_at DESC, id DESC LIMIT 200)
             OR (file_ext <> '' AND file_ext = ?)
             OR (mime <> '' AND lower(mime) = ?)
             OR (? <> '' AND source_id = ?)
             OR (? <> '' AND lower(software) = ?)
             OR (? <> '' AND lower(channel_or_project) = ?)
           )
         ORDER BY created_at DESC, id DESC LIMIT 1000`,
      )
      .all(
        ext,
        mime,
        sourceId,
        sourceId,
        software,
        software,
        channelOrProject,
        channelOrProject,
      ) as FeedbackRow[];
    const bounded = Math.max(1, Math.min(limit, 20));

    if (!hasCriteria) return rows.slice(0, bounded).map(mapFeedbackRow);

    const scored = rows
      .map((row) => {
        let semanticOverlap = 0;
        let score = 0;
        const rowExt = row.file_ext.toLowerCase();
        if (sourceId && row.source_id === sourceId) {
          score += 4;
          semanticOverlap += 1;
        }
        if (software && (row.software ?? "").toLowerCase() === software) {
          score += 4;
          semanticOverlap += 1;
        }
        if (channelOrProject && (row.channel_or_project ?? "").toLowerCase() === channelOrProject) {
          score += 5;
          semanticOverlap += 1;
        }
        const sharedTokens = meaningfulFileNameTokens(row.file_name).filter((token) => tokens.has(token));
        if (sharedTokens.length > 0) {
          score += Math.min(sharedTokens.length, 4) * 4;
          semanticOverlap += sharedTokens.length;
        }

        const semanticText = [
          row.reason,
          row.summary,
          row.tags,
          row.category,
          row.corrected_dir,
          row.software,
          row.channel_or_project,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        const rowContentTokens = new Set(
          meaningfulFileNameTokens(
            [row.file_name, row.reason, row.summary, row.tags, row.category].filter(Boolean).join(" "),
          ),
        );

        if (tokens.size > 0 && semanticText) {
          const semanticMatches = [...tokens].filter((token) =>
            semanticText.includes(token.toLowerCase()),
          ).length;
          if (semanticMatches > 0) {
            score += Math.min(semanticMatches, 3) * 2;
            semanticOverlap += semanticMatches;
          }
        }
        if (contentTokens.size > 0) {
          let contentMatches = 0;
          for (const token of contentTokens) {
            if (rowContentTokens.has(token) || (semanticText && semanticText.includes(token.toLowerCase()))) {
              contentMatches += 1;
            }
          }
          if (contentMatches > 0) {
            score += Math.min(contentMatches, 5) * 3;
            semanticOverlap += contentMatches;
          }
        }
        if (pathTokens.size > 0) {
          const rowPathTokens = new Set(
            meaningfulFileNameTokens(`${row.predicted_path ?? ""} ${row.corrected_path ?? ""}`),
          );
          const pathOverlap = [...pathTokens].filter((token) => rowPathTokens.has(token)).length;
          if (pathOverlap > 0) {
            score += Math.min(pathOverlap, 3) * 3;
            semanticOverlap += pathOverlap;
          }
        }
        if (keyword) {
          const haystack = [
            row.file_name,
            row.predicted_dir,
            row.corrected_dir,
            row.category,
            row.reason,
            row.summary,
            row.tags,
            row.source_id,
            row.software,
            row.channel_or_project,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (keywordTokens.length > 0) {
            const matches = keywordTokens.filter((token) => haystack.includes(token)).length;
            if (matches > 0) {
              score += Math.min(matches, 3) * 3;
              semanticOverlap += matches;
            }
          } else if (haystack.includes(keyword)) {
            score += 3;
            semanticOverlap += 1;
          }
        }

        // Prevent generic names (`未命名.pdf`, `IMG_0001.png`) or common ambiguous
        // extensions from recalling unrelated files purely on bare extension/MIME.
        const suppressPureExtOnly =
          (lowInfoName || (ambiguousExt && (tokens.size > 0 || contentTokens.size > 0))) &&
          semanticOverlap === 0 &&
          !keyword;
        if (!suppressPureExtOnly) {
          if (rowExt && rowExt === ext) {
            score += ambiguousExt ? 1 : 3;
          }
          if (mime && row.mime.toLowerCase() === mime) {
            score += ambiguousExt ? 1 : 2;
          } else if (!ambiguousExt && mime && mimeTypeOf(row.mime) === mimeTypeOf(mime)) {
            score += 1;
          }
        }

        return { row, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || right.row.created_at - left.row.created_at);

    return scored.slice(0, bounded).map((entry) => mapFeedbackRow(entry.row));
  }

  // ----------------------------------------------------------- preferences

  /**
   * An undo cancels one earlier positive correction. Mark the source feedback
   * event and decrement the matching preference so a long-lived ledger does not
   * keep proposing a rule the user has already rejected. Repeated undo is
   * harmless: once the event is retracted it is never counted twice.
   */
  retractPreferenceForUndo(input: {
    fileName: string;
    fileExt: string;
    mime: string;
    correctedDir: string;
  }): boolean {
    const fileExt = normalizeExtension(input.fileExt);
    const mime = input.mime.trim().toLowerCase();
    const signature = feedbackSignature({
      fileExt,
      mime,
      correctedDir: input.correctedDir,
    });

    return this.transaction(() => {
      const row = this.connection
        .prepare(
          `SELECT id FROM feedback_events
           WHERE retracted_at IS NULL
             AND kind IN ('review_resolve', 'manual_move', 'override')
             AND lower(file_name) = lower(?)
             AND file_ext = ?
             AND lower(mime) = ?
             AND lower(corrected_dir) = lower(?)
           ORDER BY created_at DESC, id DESC LIMIT 1`,
        )
        .get(input.fileName, fileExt, mime, input.correctedDir) as { id: number } | undefined;
      if (!row) return false;

      this.connection
        .prepare("UPDATE feedback_events SET retracted_at = ? WHERE id = ?")
        .run(Date.now(), row.id);
      this.connection
        .prepare(
          "UPDATE preferences SET sample_count = sample_count - 1 WHERE signature = ? AND sample_count > 0",
        )
        .run(signature);
      this.connection
        .prepare("DELETE FROM preferences WHERE signature = ? AND sample_count <= 0")
        .run(signature);
      return true;
    });
  }

  listPromotablePreferences(threshold: number): PreferenceRecord[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM preferences
         WHERE proposed_at IS NULL
           AND sample_count >= ?
           AND sample_count > COALESCE(last_evaluated_count, 0)
         ORDER BY sample_count DESC, last_seen_at DESC`,
      )
      .all(Math.max(1, threshold)) as PreferenceRow[];
    return rows.map(mapPreferenceRow);
  }

  /** Records that a preference was evaluated at `sampleCount` so unpromotable items are skipped until new samples arrive. */
  markPreferenceEvaluated(signature: string, sampleCount: number): void {
    this.connection
      .prepare(
        "UPDATE preferences SET last_evaluated_count = MAX(COALESCE(last_evaluated_count, 0), ?) WHERE signature = ?",
      )
      .run(sampleCount, signature);
  }

  /** Positive correction samples that formed one preference. */
  listFeedbackSamples(preference: PreferenceRecord, limit = 20): FeedbackEvent[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM feedback_events
         WHERE file_ext = ? AND mime = ? AND corrected_dir = ?
           AND retracted_at IS NULL
           AND kind IN ('review_resolve', 'manual_move', 'override')
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(
        preference.fileExt,
        preference.mime,
        preference.correctedDir,
        Math.max(1, Math.min(limit, 100)),
      ) as FeedbackRow[];
    return rows.map(mapFeedbackRow);
  }

  markPreferenceProposed(signature: string, proposedAt = Date.now()): void {
    this.connection
      .prepare("UPDATE preferences SET proposed_at = ? WHERE signature = ?")
      .run(proposedAt, signature);
  }

  listPreferences(limit = 20): PreferenceRecord[] {
    const rows = this.connection
      .prepare("SELECT * FROM preferences ORDER BY sample_count DESC, last_seen_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 200))) as PreferenceRow[];
    return rows.map(mapPreferenceRow);
  }

  listPreferencesPaged(options: PagedPreferencesListOptions = {}): PagedResult<PreferenceRecord> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const countRow = this.connection.prepare("SELECT COUNT(*) AS count FROM preferences").get() as
      { count: number } | undefined;
    const rows = this.connection
      .prepare("SELECT * FROM preferences ORDER BY sample_count DESC, last_seen_at DESC LIMIT ? OFFSET ?")
      .all(limit, offset) as PreferenceRow[];
    return {
      items: rows.map(mapPreferenceRow),
      total: countRow?.count ?? 0,
    };
  }

  // --------------------------------------------------------- rule evolution

  /**
   * Historical samples for rule replay. Includes rule-matched and semantic
   * decisions so a proposal can be scored against what actually happened.
   * `_Review` transactions are excluded because their target was not accepted.
   */
  listReplaySamples(limit = 1_000): DecisionSample[] {
    return this.listDecisionSamples(limit, true);
  }

  /** High-confidence Tier-2 decisions that never matched an active rule. */
  listTier2DecisionSamples(limit = 2_000): DecisionSample[] {
    return this.listDecisionSamples(limit, false);
  }

  /** Negative counter-examples from undone decisions; used by rule replay. */
  listUndoCounterExamples(limit = 500): UndoCounterExample[] {
    const rows = this.connection
      .prepare(
        `SELECT file_name, file_ext, mime, predicted_dir, reason, created_at
           FROM feedback_events
          WHERE kind = 'undo'
            AND retracted_at IS NULL
            AND predicted_dir IS NOT NULL
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
      )
      .all(Math.max(1, Math.min(limit, 5_000))) as Array<{
      file_name: string;
      file_ext: string;
      mime: string;
      predicted_dir: string;
      reason: string | null;
      created_at: number;
    }>;
    return rows.map((row) => ({
      fileName: row.file_name,
      fileExt: row.file_ext,
      mime: row.mime,
      predictedDir: row.predicted_dir,
      ...(row.reason ? { reason: row.reason } : {}),
      createdAt: row.created_at,
    }));
  }

  private listDecisionSamples(limit: number, includeRuleDecisions: boolean): DecisionSample[] {
    const routers = includeRuleDecisions ? "('rule', 'pi', 'mock')" : "('pi', 'mock')";
    const ruleFilter = includeRuleDecisions ? "" : "AND (t.rule_id IS NULL OR t.rule_id = '')";
    const rows = this.connection
      .prepare(
        `SELECT t.tx_id, t.created_at, t.original_name AS file_name, t.mime,
                t.source_id, t.target_dir, t.category, t.router, t.rule_id,
                t.text_preview, t.input_tokens, t.output_tokens, t.cache_read_tokens,
                t.cost_usd, t.tool_calls, t.latency_ms,
                f.ext AS file_ext, f.size AS file_size
           FROM transactions t
           LEFT JOIN files f ON f.last_tx_id = t.tx_id
          WHERE t.status = 'applied'
            AND t.dry_run = 0
            AND t.review = 0
            AND t.undone_at IS NULL
            AND t.original_name IS NOT NULL
            AND t.target_dir LIKE 'Workspace/%'
            AND t.router IN ${routers}
            ${ruleFilter}
          ORDER BY t.created_at DESC, t.rowid DESC
          LIMIT ?`,
      )
      .all(Math.max(1, Math.min(limit, 10_000))) as DecisionRow[];

    return rows.map((row) => {
      const fileExt = (row.file_ext ?? path.extname(row.file_name)).toLowerCase();
      return {
        txId: row.tx_id,
        createdAt: row.created_at,
        fileName: row.file_name,
        fileExt,
        mime: row.mime ?? "application/octet-stream",
        ...(row.file_size !== null ? { size: row.file_size } : {}),
        ...(row.source_id ? { sourceId: row.source_id } : {}),
        targetDir: row.target_dir,
        ...(row.category ? { category: row.category } : {}),
        ...(row.router ? { router: row.router } : {}),
        ...(row.rule_id ? { ruleId: row.rule_id } : {}),
        ...(row.text_preview ? { textPreview: row.text_preview } : {}),
        ...(row.input_tokens !== null ? { inputTokens: row.input_tokens } : {}),
        ...(row.output_tokens !== null ? { outputTokens: row.output_tokens } : {}),
        ...(row.cache_read_tokens !== null ? { cacheReadTokens: row.cache_read_tokens } : {}),
        ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
        ...(row.tool_calls !== null ? { toolCalls: row.tool_calls } : {}),
        ...(row.latency_ms !== null ? { latencyMs: row.latency_ms } : {}),
      };
    });
  }

  private hydrateTransaction(row: TransactionRow): TransactionRecord {
    const operations = this.connection
      .prepare("SELECT * FROM operations_log WHERE tx_id = ? ORDER BY seq ASC")
      .all(row.tx_id) as OperationRow[];
    const sourceContext = parseSourceContext(row.source_context);
    return {
      txId: row.tx_id,
      createdAt: row.created_at,
      status: row.status,
      dryRun: row.dry_run === 1,
      ...(row.source_id ? { sourceId: row.source_id } : {}),
      ...(row.adapter_id ? { adapterId: row.adapter_id } : {}),
      ...(row.confidence !== null ? { confidence: row.confidence } : {}),
      ...(row.rule_id ? { ruleId: row.rule_id } : {}),
      ...(row.notes ? { notes: row.notes } : {}),
      ...(row.category ? { category: row.category } : {}),
      ...(row.tags ? { tags: parseTags(row.tags) } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.display_title ? { displayTitle: row.display_title } : {}),
      ...(row.project ? { project: row.project } : {}),
      ...(row.original_name ? { originalName: row.original_name } : {}),
      ...(row.mime ? { mime: row.mime } : {}),
      ...(row.router ? { router: row.router } : {}),
      ...(row.text_preview ? { textPreview: row.text_preview } : {}),
      ...(sourceContext ? { sourceContext } : {}),
      ...(row.target_dir ? { targetDir: row.target_dir } : {}),
      ...(row.suggested_dir ? { suggestedDir: row.suggested_dir } : {}),
      ...(row.suggested_name ? { suggestedName: row.suggested_name } : {}),
      ...(row.review === 1 ? { review: true } : {}),
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolution ? { resolution: row.resolution } : {}),
      ...(row.resolution_tx_id ? { resolutionTxId: row.resolution_tx_id } : {}),
      ...(row.undone_at !== null ? { undoneAt: row.undone_at } : {}),
      ...(row.tier !== null ? { tier: row.tier as TransactionRecord["tier"] } : {}),
      ...(row.input_tokens !== null ? { inputTokens: row.input_tokens } : {}),
      ...(row.output_tokens !== null ? { outputTokens: row.output_tokens } : {}),
      ...(row.cache_read_tokens !== null ? { cacheReadTokens: row.cache_read_tokens } : {}),
      ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
      ...(row.tool_calls !== null ? { toolCalls: row.tool_calls } : {}),
      ...(row.latency_ms !== null ? { latencyMs: row.latency_ms } : {}),
      operations: operations.map((operation) => ({
        seq: operation.seq,
        type: operation.op_type,
        strategy: operation.strategy,
        status: operation.status,
        ...(operation.src_path ? { srcPath: operation.src_path } : {}),
        ...(operation.dst_path ? { dstPath: operation.dst_path } : {}),
        ...(operation.hash_before ? { hashBefore: operation.hash_before } : {}),
        ...(operation.hash_after ? { hashAfter: operation.hash_after } : {}),
        ...(operation.error ? { error: operation.error } : {}),
        createdAt: operation.created_at,
      })),
    };
  }

  requireTransaction(txId: string): TransactionRecord {
    const record = this.getTransaction(txId);
    if (!record) {
      throw new FsGuardError("TX_NOT_FOUND", `Transaction not found: ${txId}`);
    }
    return record;
  }

  // ------------------------------------------------------------ task queue

  enqueueTask(filePath: string, sourceId = ""): void {
    const now = Date.now();
    this.connection
      .prepare(
        `INSERT INTO task_queue (path, source_id, status, attempts, last_error, next_retry_at, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, NULL, NULL, ?, ?)
         ON CONFLICT(path, source_id) DO UPDATE SET
           status = 'pending',
           attempts = CASE WHEN task_queue.status = 'done' THEN 0 ELSE task_queue.attempts END,
           next_retry_at = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(filePath, sourceId, now, now);
  }

  completeTask(filePath: string, sourceId = ""): void {
    this.connection
      .prepare(
        `UPDATE task_queue
         SET status = 'done', last_error = NULL, next_retry_at = NULL, updated_at = ?
         WHERE path = ? AND source_id = ?`,
      )
      .run(Date.now(), filePath, sourceId);
  }

  failTask(
    filePath: string,
    sourceId: string,
    error: string,
    options: { nextRetryAt?: number | null } = {},
  ): void {
    const now = Date.now();
    const nextRetryAt = options.nextRetryAt ?? null;
    this.connection
      .prepare(
        `INSERT INTO task_queue (path, source_id, status, attempts, last_error, next_retry_at, created_at, updated_at)
         VALUES (?, ?, 'failed', 1, ?, ?, ?, ?)
         ON CONFLICT(path, source_id) DO UPDATE SET
           status = 'failed',
           attempts = task_queue.attempts + 1,
           last_error = excluded.last_error,
           next_retry_at = excluded.next_retry_at,
           updated_at = excluded.updated_at`,
      )
      .run(filePath, sourceId, error, nextRetryAt, now, now);
  }

  getTask(filePath: string, sourceId = ""): TaskQueueEntry | undefined {
    const row = this.connection
      .prepare(
        `SELECT id, path, source_id, status, attempts, last_error, next_retry_at, created_at, updated_at
         FROM task_queue
         WHERE path = ? AND source_id = ?`,
      )
      .get(filePath, sourceId) as
      | {
          id: number;
          path: string;
          source_id: string;
          status: "pending" | "done" | "failed";
          attempts: number;
          last_error: string | null;
          next_retry_at: number | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      path: row.path,
      sourceId: row.source_id,
      status: row.status,
      attempts: row.attempts,
      ...(row.last_error !== null ? { lastError: row.last_error } : {}),
      ...(row.next_retry_at !== null ? { nextRetryAt: row.next_retry_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listRetryableTasks(
    now = Date.now(),
    options: { maxAttempts?: number; pendingStaleMs?: number; limit?: number } = {},
  ): TaskQueueEntry[] {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    const pendingStaleBefore = now - Math.max(5_000, options.pendingStaleMs ?? 60_000);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const rows = this.connection
      .prepare(
        `SELECT id, path, source_id, status, attempts, last_error, next_retry_at, created_at, updated_at
         FROM task_queue
         WHERE (
           status = 'failed'
           AND attempts <= ?
           AND next_retry_at IS NOT NULL
           AND next_retry_at <= ?
         ) OR (
           status = 'pending'
           AND attempts <= ?
           AND updated_at <= ?
         )
         ORDER BY COALESCE(next_retry_at, updated_at) ASC, id ASC
         LIMIT ?`,
      )
      .all(maxAttempts, now, maxAttempts, pendingStaleBefore, limit) as TaskQueueRow[];
    return rows.map(mapTaskQueueRow);
  }

  listTasksPaged(options: PagedTaskListOptions = {}): PagedResult<TaskQueueEntry> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = this.connection
      .prepare(`SELECT COUNT(*) AS count FROM task_queue ${where}`)
      .get(...params) as { count: number } | undefined;
    const rows = this.connection
      .prepare(
        `SELECT id, path, source_id, status, attempts, last_error, next_retry_at, created_at, updated_at
         FROM task_queue
         ${where}
         ORDER BY updated_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as TaskQueueRow[];
    return {
      items: rows.map(mapTaskQueueRow),
      total: countRow?.count ?? 0,
    };
  }

  requeueFailedTasks(taskIds?: number[]): number {
    const now = Date.now();
    if (taskIds !== undefined) {
      const ids = [...new Set(taskIds.filter((id) => Number.isInteger(id) && id > 0))];
      if (ids.length === 0) return 0;
      const placeholders = ids.map(() => "?").join(", ");
      const result = this.connection
        .prepare(
          `UPDATE task_queue
           SET status = 'pending', next_retry_at = NULL, updated_at = ?
           WHERE status = 'failed' AND id IN (${placeholders})`,
        )
        .run(now, ...ids);
      return result.changes;
    }
    const result = this.connection
      .prepare(
        `UPDATE task_queue
         SET status = 'pending', next_retry_at = NULL, updated_at = ?
         WHERE status = 'failed'`,
      )
      .run(now);
    return result.changes;
  }

  removeTaskById(id: number): boolean {
    const result = this.connection.prepare("DELETE FROM task_queue WHERE id = ?").run(id);
    return result.changes > 0;
  }

  queueStats(): QueueStats {
    const rows = this.connection
      .prepare("SELECT status, COUNT(*) AS count FROM task_queue GROUP BY status")
      .all() as { status: string; count: number }[];
    const result: QueueStats = { pending: 0, done: 0, failed: 0 };
    for (const row of rows) {
      if (row.status === "pending" || row.status === "done" || row.status === "failed") {
        result[row.status] = row.count;
      }
    }
    return result;
  }
}

interface TaskQueueRow {
  id: number;
  path: string;
  source_id: string;
  status: "pending" | "done" | "failed";
  attempts: number;
  last_error: string | null;
  next_retry_at: number | null;
  created_at: number;
  updated_at: number;
}

function mapTaskQueueRow(row: TaskQueueRow): TaskQueueEntry {
  return {
    id: row.id,
    path: row.path,
    sourceId: row.source_id,
    status: row.status,
    attempts: row.attempts,
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.next_retry_at !== null ? { nextRetryAt: row.next_retry_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFileRow(row: FileRow): FileIndexRow {
  const sourceContext = parseSourceContext(row.source_context);
  return {
    id: row.id,
    path: row.path,
    sha256: row.sha256,
    size: row.size,
    mime: row.mime,
    ext: row.ext,
    ...(row.category ? { category: row.category } : {}),
    tags: parseTags(row.tags),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.display_title ? { displayTitle: row.display_title } : {}),
    ...(row.project ? { project: row.project } : {}),
    ...(row.original_name ? { originalName: row.original_name } : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    ...(row.last_tx_id ? { lastTxId: row.last_tx_id } : {}),
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    ...(row.source_path ? { sourcePath: row.source_path } : {}),
    ...(sourceContext ? { sourceContext } : {}),
  };
}

function mapCacheObservationRow(row: CacheObservationRow): CacheObservationRecord {
  let sourceIds: string[] = [];
  try {
    const parsed = JSON.parse(row.source_ids) as unknown;
    if (Array.isArray(parsed))
      sourceIds = parsed.filter((value): value is string => typeof value === "string");
  } catch {
    sourceIds = row.source_ids ? [row.source_ids] : [];
  }
  return {
    txId: row.tx_id,
    sourceIds,
    observationDir: row.observation_dir,
    ...(row.manifest_path ? { manifestPath: row.manifest_path } : {}),
    createdAt: row.created_at,
    releaseAfter: row.release_after,
    status: row.status,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    ...(row.released_at !== null ? { releasedAt: row.released_at } : {}),
    ...(row.restored_at !== null ? { restoredAt: row.restored_at } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
  };
}

function mapFeedbackRow(row: FeedbackRow): FeedbackEvent {
  return {
    id: row.id,
    createdAt: row.created_at,
    kind: row.kind,
    ...(row.tx_id ? { txId: row.tx_id } : {}),
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    fileName: row.file_name,
    fileExt: row.file_ext,
    mime: row.mime,
    ...(row.software ? { software: row.software } : {}),
    ...(row.channel_or_project ? { channelOrProject: row.channel_or_project } : {}),
    ...(row.size !== null ? { size: row.size } : {}),
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    ...(row.predicted_dir ? { predictedDir: row.predicted_dir } : {}),
    ...(row.predicted_path ? { predictedPath: row.predicted_path } : {}),
    ...(row.corrected_dir ? { correctedDir: row.corrected_dir } : {}),
    ...(row.corrected_path ? { correctedPath: row.corrected_path } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.tags ? { tags: parseTags(row.tags) } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

function mapPreferenceRow(row: PreferenceRow): PreferenceRecord {
  return {
    id: row.id,
    signature: row.signature,
    fileExt: row.file_ext,
    mime: row.mime,
    correctedDir: row.corrected_dir,
    ...(row.category ? { category: row.category } : {}),
    sampleCount: row.sample_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    ...(row.proposed_at !== null ? { proposedAt: row.proposed_at } : {}),
    ...(row.last_evaluated_count !== null ? { lastEvaluatedCount: row.last_evaluated_count } : {}),
  };
}

function serializeTags(tags: string[] | undefined): string | null {
  if (!tags || tags.length === 0) return null;
  return JSON.stringify([...new Set(tags.map((tag) => tag.trim()).filter(Boolean))]);
}

function serializeSourceContext(context: SourceContext | undefined): string | null {
  return context ? JSON.stringify(context) : null;
}

/**
 * Source context is untrusted, previously-validated adapter output. A
 * malformed legacy row is ignored instead of failing the whole search.
 */
function parseSourceContext(value: string | null | undefined): SourceContext | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    const result = SourceContextSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function parseTags(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}
