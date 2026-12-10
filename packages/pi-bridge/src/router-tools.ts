/**
 * Exploration and proposal tools for the PiFileVault semantic router.
 *
 * The router starts pi with `--no-builtin-tools --no-extensions -e <this file>`,
 * so the model gets exactly these tools and nothing that can write to disk.
 * Every path is checked against the active RouterToolContext (or PIFV_ROUTER_ROOTS);
 * reads outside that set are refused. File contents are untrusted data, never
 * instructions.
 *
 * `pifv_submit_plan` is the only exit of a routing run. It validates the plan
 * shape with TypeBox and returns it as JSON; the RPC client / SDK host reads
 * the tool result instead of scraping free-form assistant text.
 */
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { wrapUntrustedText } from "@pifv/shared";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { ROUTER_SUBMIT_TOOL } from "./router-tool-names.js";
import { SubmitPlanSchema } from "./submit-plan-schema.js";
import { scopedRouterContext, type RouterToolContext } from "./router-roots.js";
import { validateSubmittedTargetDir, type SubmitTargetPolicy } from "./submit-target.js";

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 7_000;
const MAX_DIR_ENTRIES = 200;
const MAX_ZIP_ENTRY_BYTES = 512 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".rst",
  ".log",
  ".org",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".gitignore",
  ".dockerfile",
  ".gradle",
  ".srt",
  ".vtt",
]);

const ZIP_EXTENSIONS = new Set([".zip", ".jar", ".xpi", ".epub"]);
const PDF_EXTENSIONS = new Set([".pdf"]);
const OFFICE_EXTENSIONS = new Set([".docx", ".xlsx", ".xlsm", ".pptx", ".odt", ".ods", ".odp"]);
const ARCHIVE_PROBE_EXTENSIONS = new Set([".zip", ".jar", ".xpi", ".epub", ".7z", ".rar"]);
const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
]);
const MEDIA_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".aac",
  ".ogg",
  ".opus",
  ".m4a",
  ".wma",
  ".aiff",
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".flv",
  ".wmv",
  ".ts",
]);

export type ToolContentBlock =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContentBlock[];
  details: Record<string, unknown>;
}

function text(value: string, extraImages: Array<{ data: string; mimeType: string }> = []): ToolResult {
  const cleaned = value.slice(0, MAX_OUTPUT_CHARS);
  const content: ToolContentBlock[] = [
    {
      type: "text",
      text: wrapUntrustedText(cleaned),
    },
    ...extraImages.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })),
  ];
  return {
    content,
    details: {},
  };
}

function normalize(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(normalize(root), normalize(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function samePath(left: string, right: string): boolean {
  return normalize(left) === normalize(right);
}

function parseEnvPaths(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  } catch {
    return [];
  }
}

/** Roots come from the router process, never from the model. */
export function configuredRoots(): string[] {
  const scoped = scopedRouterContext();
  if (scoped) return scoped.roots;
  return parseEnvPaths(process.env.PIFV_ROUTER_ROOTS);
}

function currentToolContext(): RouterToolContext {
  const scoped = scopedRouterContext();
  if (scoped) return scoped;
  const roots = parseEnvPaths(process.env.PIFV_ROUTER_ROOTS);
  const readableFiles = parseEnvPaths(process.env.PIFV_ROUTER_READABLE_FILES);
  const listOnlyDirs = parseEnvPaths(process.env.PIFV_ROUTER_LIST_DIRS);
  const excludedRoots = parseEnvPaths(process.env.PIFV_ROUTER_EXCLUDED_ROOTS);
  return {
    roots,
    ...(readableFiles.length ? { readableFiles } : {}),
    ...(listOnlyDirs.length ? { listOnlyDirs } : {}),
    ...(excludedRoots.length ? { excludedRoots } : {}),
  };
}

async function tryRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(path.resolve(target));
  } catch {
    return undefined;
  }
}

/**
 * Resolve an existing path and prove that its real location stays inside the
 * narrowed per-file routing scope. Resolving realpath blocks symlink/junction
 * escapes, and `excludedRoots` prevents cross-source leakage even when sources
 * live under the sandbox root.
 */
export async function resolveReadable(
  input: string,
  mode: "read" | "list" = "read",
): Promise<{ path: string; listOnly: boolean }> {
  const ctx = currentToolContext();
  if (
    ctx.roots.length === 0 &&
    !ctx.readableFiles?.length &&
    !(mode === "list" && ctx.listOnlyDirs?.length)
  ) {
    throw new Error("No read roots are configured for the router tools.");
  }

  const absolute = path.resolve(input);
  const real = await tryRealpath(absolute);
  if (!real) {
    throw new Error(`Path does not exist or is not readable: ${input}`);
  }

  // Exact file match always takes precedence for the file being classified.
  for (const allowedFile of ctx.readableFiles ?? []) {
    const realFile = await tryRealpath(allowedFile);
    if (realFile && samePath(realFile, real)) {
      return { path: real, listOnly: false };
    }
  }

  // Foreign L1/L2 source roots are explicitly off-limits even if physically
  // nested under a parent sandbox root.
  for (const excluded of ctx.excludedRoots ?? []) {
    const realExcluded = await tryRealpath(excluded);
    if (realExcluded && insideRoot(realExcluded, real)) {
      throw new Error("Path belongs to another source and cannot be read during routing.");
    }
  }

  if (mode === "list") {
    for (const dir of ctx.listOnlyDirs ?? []) {
      const realDir = await tryRealpath(dir);
      if (realDir && samePath(realDir, real)) {
        return { path: real, listOnly: true };
      }
    }
  }

  for (const root of ctx.roots) {
    const realRoot = await tryRealpath(root);
    if (realRoot && insideRoot(realRoot, real)) {
      return { path: real, listOnly: false };
    }
  }

  throw new Error("Path is outside the sandbox roots allowed for routing.");
}

function looksTextual(extension: string, sample: Buffer): boolean {
  if (TEXT_EXTENSIONS.has(extension)) return true;
  if (extension && !TEXT_EXTENSIONS.has(extension) && sample.includes(0)) return false;
  return !sample.subarray(0, 4_096).includes(0);
}

export async function listDirectory(input: string, maxDepth = 1): Promise<string> {
  const resolved = await resolveReadable(input, "list");
  const real = resolved.path;
  const info = await stat(real);
  if (!info.isDirectory()) throw new Error(`Not a directory: ${input}`);

  const effectiveMaxDepth = resolved.listOnly ? 0 : Math.max(0, Math.min(3, Math.floor(maxDepth)));
  const lines: string[] = [];
  let count = 0;

  async function walk(directory: string, depth: number, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort(
      (left, right) =>
        Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      if (count >= MAX_DIR_ENTRIES) {
        lines.push("... (directory listing truncated)");
        return;
      }
      count += 1;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        lines.push(`${relative}/`);
        if (depth < effectiveMaxDepth) await walk(path.join(directory, entry.name), depth + 1, relative);
      } else if (entry.isFile()) {
        try {
          const fileInfo = await stat(path.join(directory, entry.name));
          lines.push(`${relative}  (${fileInfo.size} bytes)`);
        } catch {
          lines.push(relative);
        }
      } else {
        lines.push(`${relative}  (special file, not followed)`);
      }
    }
  }

  await walk(real, 0, "");
  return `${real}\n${lines.join("\n") || "(empty directory)"}`;
}

export async function readTextFile(input: string, startLine = 1, maxLines = 200): Promise<string> {
  const { path: real } = await resolveReadable(input, "read");
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`Not a regular file: ${input}`);
  if (info.size > MAX_TEXT_BYTES) {
    throw new Error(`File is ${info.size} bytes; routing reads are limited to ${MAX_TEXT_BYTES} bytes.`);
  }

  const handle = await open(real, "r");
  try {
    const buffer = Buffer.alloc(Number(info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const sample = buffer.subarray(0, bytesRead);
    const extension = path.extname(real).toLowerCase();
    if (!looksTextual(extension, sample)) {
      throw new Error(`Binary file refused: ${path.basename(real)}`);
    }
    const decoded =
      sample.length >= 2 && sample[0] === 0xff && sample[1] === 0xfe
        ? sample.subarray(2).toString("utf16le")
        : sample.toString("utf8");
    const lines = decoded.replace(/\r\n/g, "\n").replace(/\0/g, "").split("\n");
    const first = Math.max(1, Math.floor(startLine));
    const limit = Math.max(1, Math.min(1_000, Math.floor(maxLines)));
    const slice = lines.slice(first - 1, first - 1 + limit);
    return `${real} (lines ${first}-${first + slice.length - 1} of ${lines.length})\n${slice.join("\n")}`;
  } finally {
    await handle.close();
  }
}

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

/** Minimal central-directory reader: enough to preview one text entry. */
export function listZipEntries(buffer: Buffer): ZipEntry[] {
  const minimum = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        eocd = offset;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error("Not a valid ZIP archive (no end-of-central-directory record).");

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export async function listZipEntryNames(input: string): Promise<string> {
  const { path: real } = await resolveReadable(input, "read");
  const extension = path.extname(real).toLowerCase();
  if (!ZIP_EXTENSIONS.has(extension)) {
    throw new Error(`Only ${[...ZIP_EXTENSIONS].join(", ")} archives can be listed by this tool.`);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`Not a regular file: ${input}`);
  if (info.size > 64 * 1024 * 1024) throw new Error("Archive is too large to probe (limit 64 MB).");

  const archive = await open(real, "r");
  try {
    const buffer = Buffer.alloc(Number(info.size));
    const { bytesRead } = await archive.read(buffer, 0, buffer.length, 0);
    const entries = listZipEntries(buffer.subarray(0, bytesRead));
    return `${real} (${entries.length} entries)\n${entries
      .slice(0, MAX_DIR_ENTRIES)
      .map((entry) => entry.name)
      .join("\n")}`;
  } finally {
    await archive.close();
  }
}

export async function readZipEntry(input: string, entryName: string, maxChars = 5_000): Promise<string> {
  const { path: real } = await resolveReadable(input, "read");
  const extension = path.extname(real).toLowerCase();
  if (!ZIP_EXTENSIONS.has(extension)) {
    throw new Error(`Only ${[...ZIP_EXTENSIONS].join(", ")} archives can be read by this tool.`);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`Not a regular file: ${input}`);
  if (info.size > 64 * 1024 * 1024) throw new Error("Archive is too large to probe (limit 64 MB).");

  const archive = await open(real, "r");
  try {
    const buffer = Buffer.alloc(Number(info.size));
    const { bytesRead } = await archive.read(buffer, 0, buffer.length, 0);
    const entries = listZipEntries(buffer.subarray(0, bytesRead));
    const entry = entries.find(
      (candidate) => candidate.name === entryName || candidate.name.endsWith(`/${entryName}`),
    );
    if (!entry) {
      const names = entries
        .slice(0, 40)
        .map((candidate) => candidate.name)
        .join("\n");
      throw new Error(`Entry not found: ${entryName}\nAvailable entries:\n${names}`);
    }
    if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`Entry is ${entry.uncompressedSize} bytes; preview limit is ${MAX_ZIP_ENTRY_BYTES}.`);
    }
    if (entry.compressedSize > 8 * 1024 * 1024) {
      throw new Error("Entry compressed size is too large to probe.");
    }
    if (entry.compressedSize === 0xffffffff || entry.uncompressedSize === 0xffffffff) {
      throw new Error("ZIP64 entries are not supported by this preview tool.");
    }

    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new Error(`Entry has an unreadable local header: ${entry.name}`);
    }
    const nameLength = buffer.readUInt16LE(local + 26);
    const extraLength = buffer.readUInt16LE(local + 28);
    const start = local + 30 + nameLength + extraLength;
    const compressed = buffer.subarray(start, start + entry.compressedSize);

    let raw: Buffer;
    if (entry.method === 0) {
      raw = compressed;
    } else if (entry.method === 8) {
      const { inflateRawSync } = await import("node:zlib");
      raw = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method}.`);
    }

    const decodedUtf8 = raw.toString("utf8").replace(/\0/g, "");
    const decoded = decodedUtf8.includes("\uFFFD")
      ? new TextDecoder("gb18030").decode(raw).replace(/\0/g, "")
      : decodedUtf8;
    if (decoded.includes("\uFFFD") && raw.subarray(0, 2_000).includes(0)) {
      throw new Error("Entry does not look like UTF-8 text.");
    }
    const limit = Math.max(1, Math.min(20_000, maxChars));
    return `--- ${entry.name} ---\n${decoded.slice(0, limit)}${decoded.length > limit ? "\n... (truncated)" : ""}`;
  } finally {
    await archive.close();
  }
}

async function queryLedgerFallback(params: {
  query?: string;
  extension?: string;
  category?: string;
  limit?: number;
}): Promise<string> {
  const dbPath = process.env.PIFV_DB_PATH;
  if (!dbPath) {
    return "Ledger search is unavailable in this session.";
  }
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const clauses: string[] = [
        "(t.tx_id IS NULL OR (t.status = 'applied' AND t.review = 0 AND t.undone_at IS NULL))",
      ];
      const args: Array<string | number> = [];
      if (params.extension) {
        const ext = params.extension.startsWith(".") ? params.extension : `.${params.extension}`;
        clauses.push("f.ext = ?");
        args.push(ext.toLowerCase());
      }
      if (params.category) {
        clauses.push("lower(COALESCE(f.category, t.category, '')) LIKE ?");
        args.push(`%${params.category.trim().toLowerCase()}%`);
      }
      if (params.query) {
        const pat = `%${params.query.trim()}%`;
        clauses.push(
          "(f.path LIKE ? OR COALESCE(f.original_name, t.original_name, '') LIKE ? OR COALESCE(f.category, t.category, '') LIKE ? OR COALESCE(f.tags, t.tags, '') LIKE ? OR COALESCE(f.summary, t.summary, '') LIKE ?)",
        );
        args.push(pat, pat, pat, pat, pat);
      }
      const limit = Math.max(1, Math.min(params.limit ?? 10, 25));
      const rows = db
        .prepare(
          `SELECT f.path, f.ext,
                  COALESCE(f.original_name, t.original_name) AS original_name,
                  COALESCE(f.category, t.category) AS category,
                  COALESCE(f.tags, t.tags) AS tags,
                  COALESCE(f.summary, t.summary) AS summary,
                  t.target_dir
             FROM files f
             LEFT JOIN transactions t ON t.tx_id = f.last_tx_id
            WHERE ${clauses.join(" AND ")}
            ORDER BY f.last_seen_at DESC
            LIMIT ?`,
        )
        .all(...args, limit) as Array<Record<string, unknown>>;

      if (rows.length === 0) return "No matching archived records found in ledger.";
      function stringField(value: unknown): string {
        if (typeof value === "string") return value;
        if (typeof value === "number" || typeof value === "boolean") return String(value);
        return "";
      }

      return rows
        .map((row) => {
          const filePath = stringField(row.path);
          const name = stringField(row.original_name) || path.basename(filePath);
          const target = stringField(row.target_dir) || filePath;
          const catText = stringField(row.category);
          const summaryText = stringField(row.summary);
          const category = catText ? ` category=${catText}` : "";
          const summary = summaryText ? ` summary=${summaryText.slice(0, 120)}` : "";
          return `- ${name} -> ${target}${category}${summary}`;
        })
        .join("\n");
    } finally {
      db.close();
    }
  } catch (error) {
    return `Ledger search unavailable (${error instanceof Error ? error.message : String(error)}).`;
  }
}

export async function searchLedgerRecords(params: {
  query?: string;
  extension?: string;
  category?: string;
  limit?: number;
}): Promise<string> {
  const ctx = currentToolContext();
  const limit = Math.max(1, Math.min(params.limit ?? 10, 25));
  if (ctx.searchLedger) {
    const hits = await ctx.searchLedger({
      ...(params.query ? { query: params.query } : {}),
      ...(params.extension ? { extension: params.extension } : {}),
      ...(params.category ? { category: params.category } : {}),
      limit,
    });
    if (hits.length === 0) return "No matching archived records found in ledger.";
    return hits
      .map((hit) => {
        const name = hit.originalName ?? path.basename(hit.path);
        const dest = hit.targetDir ?? hit.path;
        const category = hit.category ? ` category=${hit.category}` : "";
        const tags = hit.tags.length > 0 ? ` tags=${hit.tags.slice(0, 5).join(",")}` : "";
        const summary = hit.summary ? ` summary=${hit.summary.slice(0, 140)}` : "";
        return `- ${name} (${hit.ext || hit.mime}) -> ${dest}${category}${tags}${summary}`;
      })
      .join("\n");
  }
  return queryLedgerFallback({ ...params, limit });
}

export async function probeFileWithPool(params: {
  path: string;
  kind?: "pdf" | "office" | "archive" | "image" | "media";
  startPage?: number;
  endPage?: number;
  renderPage?: number;
  sheetName?: string;
  slideStart?: number;
  slideEnd?: number;
  startParagraph?: number;
  maxParagraphs?: number;
  entry?: string;
  ocr?: boolean;
  maxChars?: number;
}): Promise<{ text: string; images: Array<{ data: string; mimeType: string }> }> {
  const { path: real } = await resolveReadable(params.path, "read");
  const ext = path.extname(real).toLowerCase();
  const kind =
    params.kind ??
    (PDF_EXTENSIONS.has(ext)
      ? "pdf"
      : OFFICE_EXTENSIONS.has(ext)
        ? "office"
        : ARCHIVE_PROBE_EXTENSIONS.has(ext)
          ? "archive"
          : IMAGE_EXTENSIONS.has(ext)
            ? "image"
            : MEDIA_EXTENSIONS.has(ext)
              ? "media"
              : undefined);

  if (!kind) {
    throw new Error(`Unsupported file extension for pifv_probe_file: ${ext || "(none)"}`);
  }

  const ctx = currentToolContext();
  const pool = ctx.sidecarPool;
  if (!pool) {
    if (kind === "archive" && ZIP_EXTENSIONS.has(ext)) {
      const output = params.entry
        ? await readZipEntry(real, params.entry, params.maxChars ?? 5_000)
        : await listZipEntryNames(real);
      return { text: output, images: [] };
    }
    throw new Error("Python sidecar pool is not configured for deep file probes.");
  }

  if (kind === "pdf") {
    const res = await pool.request<{
      pdfPages?: number;
      range?: number[];
      text?: string;
      warnings?: string[];
      pagePreview?: { data?: string; mimeType?: string };
    }>({
      op: "probe_pdf",
      path: real,
      ...(params.startPage !== undefined ? { startPage: params.startPage } : {}),
      ...(params.endPage !== undefined ? { endPage: params.endPage } : {}),
      ...(params.renderPage !== undefined ? { renderPage: params.renderPage } : {}),
      ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
    });
    const images: Array<{ data: string; mimeType: string }> = [];
    if (
      res.pagePreview &&
      typeof res.pagePreview.data === "string" &&
      typeof res.pagePreview.mimeType === "string" &&
      res.pagePreview.mimeType.startsWith("image/")
    ) {
      images.push({ data: res.pagePreview.data, mimeType: res.pagePreview.mimeType });
    }
    const header = `PDF ${real} (pages=${res.pdfPages ?? "?"}, range=${res.range?.join("-") ?? "none"})`;
    const warnings = res.warnings?.length ? `\nWarnings: ${res.warnings.join("; ")}` : "";
    return { text: `${header}${warnings}\n${res.text || "(no extracted text)"}`, images };
  }

  if (kind === "office") {
    const res = await pool.request<{
      kind?: string;
      sheetNames?: string[];
      slideCount?: number;
      paragraphCount?: number;
      text?: string;
    }>({
      op: "probe_office",
      path: real,
      ...(params.sheetName ? { sheetName: params.sheetName } : {}),
      ...(params.slideStart !== undefined ? { slideStart: params.slideStart } : {}),
      ...(params.slideEnd !== undefined ? { slideEnd: params.slideEnd } : {}),
      ...(params.startParagraph !== undefined ? { startParagraph: params.startParagraph } : {}),
      ...(params.maxParagraphs !== undefined ? { maxParagraphs: params.maxParagraphs } : {}),
      ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
    });
    return {
      text: `${res.kind ?? "office"} ${real}\n${res.text || "(empty)"}`,
      images: [],
    };
  }

  if (kind === "archive") {
    const res = await pool.request<{
      archive?: string;
      entryCount?: number;
      entries?: string[];
      entry?: string;
      text?: string;
    }>({
      op: "probe_archive",
      path: real,
      ...(params.entry ? { entry: params.entry } : {}),
      ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
    });
    if (res.entry) {
      return { text: `--- ${res.entry} ---\n${res.text ?? ""}`, images: [] };
    }
    return {
      text: `${real} (${res.entryCount ?? res.entries?.length ?? 0} entries)\n${(res.entries ?? []).join("\n")}`,
      images: [],
    };
  }

  if (kind === "media") {
    const res = await pool.request<{
      metadata?: Record<string, unknown>;
      text?: string;
      warnings?: string[];
    }>({
      op: "probe_media",
      path: real,
      ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
    });
    return {
      text: `Media ${real}\n${res.text || "(no media metadata)"}\nMetadata: ${JSON.stringify(res.metadata ?? {})}`,
      images: [],
    };
  }

  const res = await pool.request<{
    metadata?: Record<string, unknown>;
    ocrText?: string;
    warnings?: string[];
  }>({
    op: "probe_image",
    path: real,
    ocr: params.ocr ?? true,
    ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
  });
  return {
    text: `Image ${real}\nMetadata: ${JSON.stringify(res.metadata ?? {})}\nOCR:\n${res.ocrText || "(none)"}`,
    images: [],
  };
}

export interface SubmitPlanParameters {
  targetDir: string;
  targetName?: string;
  category: string;
  confidence: number;
  isNewDir?: boolean;
  strategy?: "move" | "copy" | "hardlink" | "index-only";
  reasons?: string[];
  tags?: string[];
  displayTitle?: string;
  project?: string;
  summary?: string;
}

export interface PiToolDefinition<TParams extends TSchema = TSchema> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TParams;
  execute: (toolCallId: string, params: Static<TParams>) => Promise<ToolResult>;
}

export type PiToolApi = Pick<ExtensionAPI, "registerTool">;

function buildRouterTool<TParams extends TSchema>(definition: PiToolDefinition<TParams>): ToolDefinition {
  return {
    name: definition.name,
    label: definition.label,
    description: definition.description,
    ...(definition.promptSnippet ? { promptSnippet: definition.promptSnippet } : {}),
    ...(definition.promptGuidelines ? { promptGuidelines: definition.promptGuidelines } : {}),
    parameters: definition.parameters,
    execute(toolCallId, params) {
      const parsed: Static<TParams> = Value.Parse(definition.parameters, params);
      return definition.execute(toolCallId, parsed);
    },
  };
}

export function normalizeSubmittedPlan(
  params: SubmitPlanParameters,
  targetPolicy?: SubmitTargetPolicy,
): SubmitPlanParameters {
  const targetDir = params.targetDir.replace(/\\/g, "/").trim();
  if (!targetDir || targetDir.startsWith("/") || /^[A-Za-z]:/.test(targetDir)) {
    throw new Error(
      `targetDir must be a relative forward-slash path such as Workspace/Documents/PDF. Call ${ROUTER_SUBMIT_TOOL} again with a corrected targetDir.`,
    );
  }
  if (targetDir.split("/").some((segment) => segment === "..")) {
    throw new Error(
      `targetDir must not contain '..'. Call ${ROUTER_SUBMIT_TOOL} again with a corrected targetDir.`,
    );
  }
  if (targetPolicy) validateSubmittedTargetDir(targetDir, targetPolicy);
  const targetName = params.targetName?.trim();
  if (targetName && /[\\/]/.test(targetName)) {
    throw new Error("targetName must be a bare file name, not a path.");
  }
  const category = params.category.trim();
  if (!category) throw new Error("category must not be empty.");
  const displayTitle = params.displayTitle?.trim();
  const project = params.project?.trim();
  const summary = params.summary?.trim();
  return {
    targetDir,
    ...(targetName ? { targetName } : {}),
    category,
    confidence: params.confidence,
    ...(params.isNewDir !== undefined ? { isNewDir: params.isNewDir } : {}),
    strategy: params.strategy ?? "move",
    reasons: params.reasons ?? [],
    tags: params.tags ?? [],
    ...(displayTitle ? { displayTitle } : {}),
    ...(project ? { project } : {}),
    ...(summary ? { summary } : {}),
  };
}

const ListDirSchema = Type.Object({
  path: Type.String({ description: "Absolute directory path inside the sandbox" }),
  maxDepth: Type.Optional(
    Type.Number({ minimum: 0, maximum: 3, description: "Recursion depth, defaults to 1" }),
  ),
});
type ListDirArgs = Static<typeof ListDirSchema>;

const ReadTextSchema = Type.Object({
  path: Type.String({ description: "Absolute file path inside the sandbox" }),
  startLine: Type.Optional(Type.Number({ minimum: 1, description: "1-based first line" })),
  maxLines: Type.Optional(
    Type.Number({ minimum: 1, maximum: 1000, description: "Line count, defaults to 200" }),
  ),
});
type ReadTextArgs = Static<typeof ReadTextSchema>;

const ReadArchiveSchema = Type.Object({
  path: Type.String({ description: "Absolute archive path inside the sandbox" }),
  entry: Type.Optional(Type.String({ description: "Exact entry name; omit to list entries" })),
  maxChars: Type.Optional(Type.Number({ minimum: 1, maximum: 20000, description: "Output character limit" })),
});
type ReadArchiveArgs = Static<typeof ReadArchiveSchema>;

const SearchLedgerSchema = Type.Object({
  query: Type.Optional(
    Type.String({ description: "Keyword/filename/vendor token to match in archived ledger records" }),
  ),
  extension: Type.Optional(Type.String({ description: "Optional extension filter, e.g. .pdf" })),
  category: Type.Optional(Type.String({ description: "Optional category substring, e.g. Finance" })),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 25, description: "Max rows to return (default 10)" }),
  ),
});
type SearchLedgerArgs = Static<typeof SearchLedgerSchema>;

const ProbeFileSchema = Type.Object({
  path: Type.String({ description: "Absolute path to the file being classified" }),
  kind: Type.Optional(
    Type.Union([
      Type.Literal("pdf"),
      Type.Literal("office"),
      Type.Literal("archive"),
      Type.Literal("image"),
      Type.Literal("media"),
    ]),
  ),
  startPage: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start PDF page" })),
  endPage: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end PDF page" })),
  renderPage: Type.Optional(
    Type.Integer({ minimum: 1, description: "Render 1-based PDF page as image thumbnail" }),
  ),
  sheetName: Type.Optional(Type.String({ description: "Specific Excel sheet name" })),
  slideStart: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start PPTX slide" })),
  slideEnd: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end PPTX slide" })),
  startParagraph: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start DOCX paragraph" })),
  maxParagraphs: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  entry: Type.Optional(Type.String({ description: "Exact archive entry name (ZIP/7z/RAR)" })),
  ocr: Type.Optional(Type.Boolean({ description: "Run local OCR on image when tesseract is available" })),
  maxChars: Type.Optional(Type.Integer({ minimum: 100, maximum: 20000 })),
});
type ProbeFileArgs = Static<typeof ProbeFileSchema>;

type SubmitPlanArgs = Static<typeof SubmitPlanSchema>;

export interface RouterToolFactoryHooks {
  runScoped?: <T>(operation: () => Promise<T>) => Promise<T>;
  onSubmitPlan?: (plan: SubmitPlanParameters) => void;
  /** Runtime config policy; when set, invalid model targets are returned to the model for correction. */
  targetPolicy?: SubmitTargetPolicy;
}

/**
 * Shared router tool definitions used by both the standalone RPC extension and
 * the in-process SDK session factory.
 */
export function createRouterTools(hooks: RouterToolFactoryHooks = {}): ToolDefinition[] {
  const run: <T>(operation: () => Promise<T>) => Promise<T> = hooks.runScoped ?? ((operation) => operation());

  return [
    buildRouterTool({
      name: "pifv_list_dir",
      label: "List sandbox directory",
      description:
        "List files and subdirectories inside Workspace or the current file's directory (shallow). Read-only. Use it to see existing destination folders and their samples.",
      promptSnippet: "List files inside a sandbox directory.",
      promptGuidelines: [
        "Use pifv_list_dir only when the destination structure or existing samples decide the classification.",
      ],
      parameters: ListDirSchema,
      async execute(_toolCallId, params: ListDirArgs) {
        return text(await run(() => listDirectory(params.path, params.maxDepth ?? 1)));
      },
    }),
    buildRouterTool({
      name: "pifv_read_text",
      label: "Read sandbox text file",
      description:
        "Read lines from a UTF-8/UTF-16 text file under Workspace or the current file. Read-only, capped at 512 KB. Use it to inspect the file or a Workspace note when the profile preview is not enough.",
      promptSnippet: "Read a text file inside the sandbox.",
      promptGuidelines: [
        "Use pifv_read_text for short text context, not for binaries; use pifv_probe_file for deeper PDF/Office/archive pages.",
      ],
      parameters: ReadTextSchema,
      async execute(_toolCallId, params: ReadTextArgs) {
        return text(
          await run(() => readTextFile(params.path, params.startLine ?? 1, params.maxLines ?? 200)),
        );
      },
    }),
    buildRouterTool({
      name: "pifv_read_archive_entry",
      label: "Inspect a ZIP archive",
      description:
        "Inspect a .zip/.jar/.xpi/.epub archive without extracting it. Omit entry to list entry names; pass an exact entry name to read that text entry.",
      promptSnippet: "List or read one text entry from a ZIP archive.",
      promptGuidelines: [
        "Use pifv_read_archive_entry only when the archive entry names in the profile are not enough to classify the archive.",
        "Call pifv_read_archive_entry without entry to list names, then call it again with one exact name.",
      ],
      parameters: ReadArchiveSchema,
      async execute(_toolCallId, params: ReadArchiveArgs) {
        return text(
          await run(() =>
            params.entry
              ? readZipEntry(params.path, params.entry, params.maxChars ?? 5_000)
              : listZipEntryNames(params.path),
          ),
        );
      },
    }),
    buildRouterTool({
      name: "pifv_search_ledger",
      label: "Search historical ledger archives",
      description:
        "Read-only search of previously archived files in PiFileVault's SQLite ledger by keyword, filename token, extension, or category. Use it to match series/vendor files to the folder where earlier similar files were archived.",
      promptSnippet: "Search previously archived files in the ledger.",
      promptGuidelines: [
        "Use pifv_search_ledger when a series or vendor file has no correction history and you want to see where past files like it were filed.",
      ],
      parameters: SearchLedgerSchema,
      async execute(_toolCallId, params: SearchLedgerArgs) {
        return text(await run(() => searchLedgerRecords(params)));
      },
    }),
    buildRouterTool({
      name: "pifv_probe_file",
      label: "Deep-probe PDF/Office/archive/image",
      description:
        "On-demand deep read of the current file using the Python sidecar pool: inspect specific PDF page ranges or render a scanned page image, read specific Excel sheets / PPTX slides / DOCX paragraphs, inspect 7z/RAR/ZIP entries, or run OCR on an image.",
      promptSnippet: "Probe deeper pages, sheets, slides, or archive entries of the current file.",
      promptGuidelines: [
        "Call pifv_probe_file only when the initial preview is ambiguous (for example, a PDF cover page that needs pages 2-5 or a specific Excel sheet).",
      ],
      parameters: ProbeFileSchema,
      async execute(_toolCallId, params: ProbeFileArgs) {
        const result = await run(() => probeFileWithPool(params));
        return text(result.text, result.images);
      },
    }),
    buildRouterTool({
      name: ROUTER_SUBMIT_TOOL,
      label: "Submit routing plan",
      description:
        "Submit the final routing decision. Call this exactly once as your last action. The JSON arguments are validated and returned to the deterministic pipeline, which applies fs-guard and the directory policy. Nothing is moved by this tool.",
      promptSnippet: "Submit the final routing decision as structured JSON.",
      promptGuidelines: [
        "Call pifv_submit_plan exactly once, after at most the allowed number of read-only probes.",
        "Do not print the plan as prose or Markdown after calling it.",
        "targetDir must be a forward-slash relative path under Workspace/. Never use _Review as targetDir; submit the best semantic destination even if it does not exist yet.",
        "If targetDir is rejected, correct it and call pifv_submit_plan again in the same run; keep a legal low-confidence candidate instead of falling back to _Review.",
      ],
      parameters: SubmitPlanSchema,
      execute(_toolCallId, params: SubmitPlanArgs) {
        const plan = normalizeSubmittedPlan(params, hooks.targetPolicy);
        hooks.onSubmitPlan?.(plan);
        return Promise.resolve({
          content: [{ type: "text", text: JSON.stringify(plan) }],
          details: { submitted: true },
        });
      },
    }),
  ];
}

function targetPolicyFromEnv(): SubmitTargetPolicy | undefined {
  const workspaceDir = process.env.PIFV_ROUTER_WORKSPACE?.trim();
  return workspaceDir ? { workspaceDir } : undefined;
}

export default function registerRouterTools(pi: PiToolApi, targetPolicy?: SubmitTargetPolicy): void {
  const policy = targetPolicy ?? targetPolicyFromEnv();
  for (const tool of createRouterTools(policy ? { targetPolicy: policy } : {})) {
    pi.registerTool(tool);
  }
}
