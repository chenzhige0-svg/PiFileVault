import type { FeedbackEvent, SourceContext, SourceStrategy, TransactionRecord } from "@pifv/shared";

export interface ExecuteFileRequest {
  sourcePath: string;
  /** Ledger provenance when `sourcePath` is a `_Review` detour; never used for I/O. */
  originalSourcePath?: string;
  targetPath: string;
  strategy: SourceStrategy;
  /** Whether the primary item is a regular file or an atomic directory. */
  entryType?: "file" | "directory";
  /** Companion sibling files/directories (e.g. `<page>_files/` alongside `<page>.html`). */
  companionPaths?: string[];
  /** Optional fallback when a hardlink cannot be created (e.g. C:/D:). */
  hardlinkFallback?: "fail" | "copy";
  txId?: string;
  dryRun?: boolean;
  sourceId?: string;
  adapterId?: string;
  confidence?: number;
  ruleId?: string;
  notes?: string;
  mime?: string;
  category?: string;
  tags?: string[];
  summary?: string;
  displayTitle?: string;
  project?: string;
  originalName?: string;
  router?: TransactionRecord["router"];
  textPreview?: string;
  sourceContext?: SourceContext;
  targetDir?: string;
  suggestedDir?: string;
  suggestedName?: string;
  review?: boolean;
  postArchive?: boolean;
  /**
   * Hash computed earlier in the pipeline. Supplying it avoids a second full
   * read; the move/copy/hardlink verification still re-hashes the destination.
   */
  sourceSha256?: string;
  /** Size/mtime observed when `sourceSha256` was computed. */
  sourceSize?: number;
  sourceMtimeMs?: number;
  tier?: 0 | 1 | 1.5 | 2;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  toolCalls?: number;
  latencyMs?: number;
}

export interface ExecuteResult {
  record: TransactionRecord;
  targetPath: string | null;
  dryRun: boolean;
}

export interface UndoOptions {
  /** Recorded with every undo feedback event. */
  reason?: string;
}

export interface UndoResult {
  record: TransactionRecord;
  restored: string[];
  trashed: string[];
  feedback: FeedbackEvent[];
}

export interface QuarantineCacheFileRequest {
  sourcePath: string;
  /**
   * Must be the literal `true`. Quarantine is an explicit, user-confirmed
   * action; the pipeline never stages cache files on its own.
   */
  confirmed: true;
  sourceId?: string;
  adapterId?: string;
  reason?: string;
  /** When present, the file must already be classified as a cache entry. */
  sourceContext?: SourceContext;
  /** Hash observed by the caller (for example after review approval). */
  expectedSha256?: string;
  expectedSize?: number;
  sourceMtimeMs?: number;
  /** Observation window before the staged copy may be released. */
  observationDays?: number;
  /** Directory under `_Trash`; defaults to `cache-observation`. */
  observationDirName?: string;
  dryRun?: boolean;
  txId?: string;
}

export interface QuarantineCacheFileResult {
  record: TransactionRecord;
  /** Final trash path (or the planned path in dry-run). */
  trashPath: string | null;
  hash: string;
  releaseAfter: number;
  dryRun: boolean;
}
