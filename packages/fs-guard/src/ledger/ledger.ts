import { mkdir } from "node:fs/promises";
import path from "node:path";

import type {
  FeedbackEvent,
  FeedbackKind,
  OperationRecord,
  OperationStatus,
  PreferenceRecord,
  SourceStrategy,
  TransactionRecord,
  TransactionStatus,
} from "@pifv/shared";
import {
  feedbackSignature,
  isWorkspaceTargetDir,
  meaningfulFileNameTokens,
  mimeTypeOf,
  normalizeExtension,
} from "@pifv/shared";

import { FsGuardError } from "../errors.js";
import { openDatabase, type OpenedDatabase, type SqlValue, type SqliteDriverName } from "./driver.js";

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
  originalName?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  lastTxId?: string;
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
  original_name: string | null;
  first_seen_at: number;
  last_seen_at: number;
  last_tx_id: string | null;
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
  original_name: string | null;
  mime: string | null;
  router: TransactionRecord["router"] | null;
  text_preview: string | null;
  target_dir: string | null;
  suggested_dir: string | null;
  review: number;
  resolved_at: number | null;
  resolution: TransactionRecord["resolution"] | null;
  resolution_tx_id: string | null;
  undone_at: number | null;
}

interface OperationRow {
  tx_id: string;
  seq: number;
  op_type: OperationRecord["type"];
  strategy: SourceStrategy;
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
  file_name: string;
  file_ext: string;
  mime: string;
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
}

export interface FileSearchOptions {
  query?: string;
  extension?: string;
  limit?: number;
}

export interface FileMetadata {
  category?: string;
  tags?: string[];
  summary?: string;
  originalName?: string;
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

export interface QueueStats {
  pending: number;
  done: number;
  failed: number;
}

export interface FeedbackInput {
  kind: FeedbackKind;
  txId?: string;
  fileName: string;
  fileExt?: string;
  mime?: string;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  category TEXT,
  tags TEXT,
  summary TEXT,
  original_name TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_tx_id TEXT,
  UNIQUE(sha256, size)
);
CREATE INDEX IF NOT EXISTS idx_files_path ON files(path);
CREATE INDEX IF NOT EXISTS idx_files_ext ON files(ext);

CREATE TABLE IF NOT EXISTS transactions (
  tx_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  source_id TEXT,
  adapter_id TEXT,
  confidence REAL,
  rule_id TEXT,
  notes TEXT,
  category TEXT,
  tags TEXT,
  summary TEXT,
  original_name TEXT,
  mime TEXT,
  router TEXT,
  text_preview TEXT,
  target_dir TEXT,
  suggested_dir TEXT,
  review INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  resolution TEXT,
  resolution_tx_id TEXT,
  undone_at INTEGER
);

CREATE TABLE IF NOT EXISTS operations_log (
  tx_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_type TEXT NOT NULL,
  strategy TEXT NOT NULL,
  status TEXT NOT NULL,
  src_path TEXT,
  dst_path TEXT,
  hash_before TEXT,
  hash_after TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tx_id, seq),
  FOREIGN KEY (tx_id) REFERENCES transactions(tx_id)
);
CREATE INDEX IF NOT EXISTS idx_operations_tx ON operations_log(tx_id);

CREATE TABLE IF NOT EXISTS task_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(path, source_id)
);
CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status);

CREATE TABLE IF NOT EXISTS feedback_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tx_id TEXT,
  file_name TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER,
  sha256 TEXT,
  predicted_dir TEXT,
  predicted_path TEXT,
  corrected_dir TEXT,
  corrected_path TEXT,
  category TEXT,
  tags TEXT,
  summary TEXT,
  reason TEXT,
  retracted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feedback_tx ON feedback_events(tx_id);
CREATE INDEX IF NOT EXISTS idx_feedback_ext ON feedback_events(file_ext);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback_events(created_at);

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL UNIQUE,
  file_ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  corrected_dir TEXT NOT NULL,
  category TEXT,
  sample_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  proposed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_preferences_promotable ON preferences(proposed_at, sample_count);
`;

export type LedgerDriverOption = "auto" | "better-sqlite3" | "node-sqlite";

export class Ledger {
  readonly connection: OpenedDatabase["connection"];
  readonly driver: SqliteDriverName;
  private inTransaction = false;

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
    this.connection.exec(SCHEMA);
    this.migrateColumns();
    this.createCorrectionsView();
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
      ["original_name", "TEXT"],
    ];
    for (const [column, ddl] of fileColumns) this.ensureColumn("files", column, ddl);

    const transactionColumns: Array<[string, string]> = [
      ["category", "TEXT"],
      ["tags", "TEXT"],
      ["summary", "TEXT"],
      ["original_name", "TEXT"],
      ["mime", "TEXT"],
      ["router", "TEXT"],
      ["text_preview", "TEXT"],
      ["target_dir", "TEXT"],
      ["suggested_dir", "TEXT"],
      ["review", "INTEGER NOT NULL DEFAULT 0"],
      ["resolved_at", "INTEGER"],
      ["resolution", "TEXT"],
      ["resolution_tx_id", "TEXT"],
    ];
    for (const [column, ddl] of transactionColumns) this.ensureColumn("transactions", column, ddl);

    this.ensureColumn("feedback_events", "retracted_at", "INTEGER");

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
    this.connection
      .prepare(
        `INSERT INTO files
           (path, sha256, size, mime, ext, category, tags, summary, original_name,
            first_seen_at, last_seen_at, last_tx_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256, size) DO UPDATE SET
           path = excluded.path,
           mime = excluded.mime,
           ext = excluded.ext,
           last_seen_at = excluded.last_seen_at,
           last_tx_id = excluded.last_tx_id,
           category = COALESCE(excluded.category, files.category),
           tags = COALESCE(excluded.tags, files.tags),
           summary = COALESCE(excluded.summary, files.summary),
           original_name = COALESCE(excluded.original_name, files.original_name)`,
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
        input.originalName ?? null,
        now,
        now,
        input.txId ?? null,
      );
  }

  findByHash(sha256: string, size: number): FileIndexRow | undefined {
    const row = this.connection
      .prepare("SELECT * FROM files WHERE sha256 = ? AND size = ?")
      .get(sha256, size) as FileRow | undefined;
    return row ? mapFileRow(row) : undefined;
  }

  findByPath(filePath: string): FileIndexRow | undefined {
    const row = this.connection.prepare("SELECT * FROM files WHERE path = ?").get(filePath) as FileRow | undefined;
    return row ? mapFileRow(row) : undefined;
  }

  /** Drops a stale dedupe row whose path no longer exists on disk. */
  removeFileById(id: number): void {
    this.connection.prepare("DELETE FROM files WHERE id = ?").run(id);
  }

  /**
   * Removes every index row written by one transaction. `recordFile` stores the
   * transaction id, so undo can clean up without guessing by path (a later
   * transaction may have reused the same destination).
   */
  removeFilesForTransaction(txId: string): number {
    const result = this.connection.prepare("DELETE FROM files WHERE last_tx_id = ?").run(txId);
    return result.changes;
  }

  searchFiles(options: FileSearchOptions = {}): FileIndexRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (options.query) {
      clauses.push("(path LIKE ? ESCAPE '\\' OR sha256 LIKE ?)");
      const escaped = options.query.replace(/[\\%_]/g, (character) => `\\${character}`);
      params.push(`%${escaped}%`, `%${escaped}%`);
    }
    if (options.extension) {
      const extension = options.extension.startsWith(".") ? options.extension : `.${options.extension}`;
      clauses.push("ext = ?");
      params.push(extension.toLowerCase());
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.connection
      .prepare(`SELECT * FROM files ${where} ORDER BY last_seen_at DESC LIMIT ?`)
      .all(...params, limit) as FileRow[];
    return rows.map(mapFileRow);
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

  // --------------------------------------------------------- transactions

  createTransaction(record: TransactionRecord): void {
    this.transaction(() => {
      this.connection
        .prepare(
          `INSERT INTO transactions
             (tx_id, created_at, status, dry_run, source_id, adapter_id, confidence, rule_id, notes,
              category, tags, summary, original_name, mime, router, text_preview, target_dir,
              suggested_dir, review, resolved_at, resolution, resolution_tx_id, undone_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          record.originalName ?? null,
          record.mime ?? null,
          record.router ?? null,
          record.textPreview ?? null,
          record.targetDir ?? null,
          record.suggestedDir ?? null,
          record.review ? 1 : 0,
          record.resolvedAt ?? null,
          record.resolution ?? null,
          record.resolutionTxId ?? null,
          record.undoneAt ?? null,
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
      .prepare("UPDATE transactions SET status = ?, notes = COALESCE(?, notes), undone_at = ? WHERE tx_id = ?")
      .run(status, options.notes ?? null, options.undoneAt ?? null, txId);
  }

  getTransaction(txId: string): TransactionRecord | undefined {
    const row = this.connection.prepare("SELECT * FROM transactions WHERE tx_id = ?").get(txId) as
      | TransactionRow
      | undefined;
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
    input: { resolution: NonNullable<TransactionRecord["resolution"]>; resolutionTxId?: string; resolvedAt?: number },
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
             (created_at, kind, tx_id, file_name, file_ext, mime, size, sha256,
              predicted_dir, predicted_path, corrected_dir, corrected_path,
              category, tags, summary, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          createdAt,
          input.kind,
          input.txId ?? null,
          input.fileName,
          fileExt,
          mime,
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
      | FeedbackRow
      | undefined;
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

  /**
   * Short-term memory. Feedback is ranked by extension, MIME family, filename
   * tokens and path tokens; `keyword` additionally searches the stored reason,
   * category and destination text. With no criteria, the most recent events are
   * returned so the L3 context can show a general correction memory.
   */
  recallFeedback(
    input: { name?: string; ext?: string; mime?: string; path?: string; keyword?: string },
    limit = 5,
  ): FeedbackEvent[] {
    const name = input.name?.trim() ?? "";
    const ext = normalizeExtension(
      input.ext ?? (name ? path.extname(name) : input.path ? path.extname(input.path) : ""),
    );
    const mime = input.mime?.trim().toLowerCase() ?? "";
    const tokens = new Set(name ? meaningfulFileNameTokens(name) : []);
    const pathTokens = new Set(input.path ? meaningfulFileNameTokens(input.path) : []);
    const keyword = input.keyword?.trim().toLowerCase() ?? "";
    const keywordTokens = keyword ? meaningfulFileNameTokens(keyword).slice(0, 40) : [];
    const hasCriteria = Boolean(ext || mime || tokens.size > 0 || pathTokens.size > 0 || keyword);
    // Do not let a long-lived ledger bury an old, still-relevant correction:
    // recent events are mixed with every event matching the extension or MIME.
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
           )
         ORDER BY created_at DESC, id DESC LIMIT 1000`,
      )
      .all(ext, mime) as FeedbackRow[];
    const bounded = Math.max(1, Math.min(limit, 20));

    if (!hasCriteria) return rows.slice(0, bounded).map(mapFeedbackRow);

    const scored = rows
      .map((row) => {
        let score = 0;
        if (row.file_ext && row.file_ext === ext) score += 4;
        if (mime && row.mime.toLowerCase() === mime) score += 3;
        else if (mime && mimeTypeOf(row.mime) === mimeTypeOf(mime)) score += 1;
        const sharedTokens = meaningfulFileNameTokens(row.file_name).filter((token) => tokens.has(token));
        score += Math.min(sharedTokens.length, 3);
        if (pathTokens.size > 0) {
          const rowPathTokens = new Set(
            meaningfulFileNameTokens(`${row.predicted_path ?? ""} ${row.corrected_path ?? ""}`),
          );
          score += Math.min([...pathTokens].filter((token) => rowPathTokens.has(token)).length, 3);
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
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (keywordTokens.length > 0) {
            const matches = keywordTokens.filter((token) => haystack.includes(token)).length;
            score += Math.min(matches, 3) * 2;
          } else if (haystack.includes(keyword)) {
            score += 2;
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
        .prepare("UPDATE preferences SET sample_count = sample_count - 1 WHERE signature = ? AND sample_count > 0")
        .run(signature);
      this.connection.prepare("DELETE FROM preferences WHERE signature = ? AND sample_count <= 0").run(signature);
      return true;
    });
  }

  listPromotablePreferences(threshold: number): PreferenceRecord[] {
    const rows = this.connection
      .prepare(
        `SELECT * FROM preferences
         WHERE proposed_at IS NULL AND sample_count >= ?
         ORDER BY sample_count DESC, last_seen_at DESC`,
      )
      .all(Math.max(1, threshold)) as PreferenceRow[];
    return rows.map(mapPreferenceRow);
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
    this.connection.prepare("UPDATE preferences SET proposed_at = ? WHERE signature = ?").run(proposedAt, signature);
  }

  listPreferences(limit = 20): PreferenceRecord[] {
    const rows = this.connection
      .prepare("SELECT * FROM preferences ORDER BY sample_count DESC, last_seen_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 200))) as PreferenceRow[];
    return rows.map(mapPreferenceRow);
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

  private listDecisionSamples(limit: number, includeRuleDecisions: boolean): DecisionSample[] {
    const routers = includeRuleDecisions ? "('rule', 'pi', 'mock')" : "('pi', 'mock')";
    const ruleFilter = includeRuleDecisions ? "" : "AND (t.rule_id IS NULL OR t.rule_id = '')";
    const rows = this.connection
      .prepare(
        `SELECT t.tx_id, t.created_at, t.original_name AS file_name, t.mime,
                t.source_id, t.target_dir, t.category, t.router, t.rule_id,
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
      };
    });
  }

  private hydrateTransaction(row: TransactionRow): TransactionRecord {
    const operations = this.connection
      .prepare("SELECT * FROM operations_log WHERE tx_id = ? ORDER BY seq ASC")
      .all(row.tx_id) as OperationRow[];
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
      ...(row.original_name ? { originalName: row.original_name } : {}),
      ...(row.mime ? { mime: row.mime } : {}),
      ...(row.router ? { router: row.router } : {}),
      ...(row.text_preview ? { textPreview: row.text_preview } : {}),
      ...(row.target_dir ? { targetDir: row.target_dir } : {}),
      ...(row.suggested_dir ? { suggestedDir: row.suggested_dir } : {}),
      ...(row.review === 1 ? { review: true } : {}),
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolution ? { resolution: row.resolution } : {}),
      ...(row.resolution_tx_id ? { resolutionTxId: row.resolution_tx_id } : {}),
      ...(row.undone_at !== null ? { undoneAt: row.undone_at } : {}),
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
        `INSERT INTO task_queue (path, source_id, status, attempts, last_error, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, NULL, ?, ?)
         ON CONFLICT(path, source_id) DO UPDATE SET
           status = 'pending',
           updated_at = excluded.updated_at`,
      )
      .run(filePath, sourceId, now, now);
  }

  completeTask(filePath: string, sourceId = ""): void {
    this.connection
      .prepare("UPDATE task_queue SET status = 'done', updated_at = ? WHERE path = ? AND source_id = ?")
      .run(Date.now(), filePath, sourceId);
  }

  failTask(filePath: string, sourceId: string, error: string): void {
    this.connection
      .prepare(
        `UPDATE task_queue SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE path = ? AND source_id = ?`,
      )
      .run(error, Date.now(), filePath, sourceId);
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

function mapFileRow(row: FileRow): FileIndexRow {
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
    ...(row.original_name ? { originalName: row.original_name } : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    ...(row.last_tx_id ? { lastTxId: row.last_tx_id } : {}),
  };
}

function mapFeedbackRow(row: FeedbackRow): FeedbackEvent {
  return {
    id: row.id,
    createdAt: row.created_at,
    kind: row.kind,
    ...(row.tx_id ? { txId: row.tx_id } : {}),
    fileName: row.file_name,
    fileExt: row.file_ext,
    mime: row.mime,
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
  };
}

function serializeTags(tags: string[] | undefined): string | null {
  if (!tags || tags.length === 0) return null;
  return JSON.stringify([...new Set(tags.map((tag) => tag.trim()).filter(Boolean))]);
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
