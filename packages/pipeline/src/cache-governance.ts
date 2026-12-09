import { randomBytes } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

import {
  ignoreExpectedError,
  CACHE_SUBTYPES,
  isInsideRoot,
  isJunkFileName,
  isSafeRelativePath,
  isTemporaryFileName,
  sandboxPaths,
  toPosixPath,
  type CacheGovernanceConfig,
  type CacheObservationRecord,
  type CacheSubtype,
  type LoadedConfig,
  type SourcePolicy,
  type TransactionRecord,
} from "@pifv/shared";
import {
  FsGuardError,
  moveFileVerified,
  pathExists,
  probeFileLocked,
  removeTrashObservationDir,
  sha256File,
  writeTrashObservationManifest,
  type Ledger,
} from "@pifv/fs-guard";
import { createAdapter, type SourceAdapter } from "@pifv/watcher";

const DAY_MS = 86_400_000;

export type CacheTemperature = "hot" | "warm" | "cold";
export type CacheDisposition =
  "release" | "keep" | "protected" | "locked" | "temporary" | "symlink" | "unreadable";

export interface CacheEntryAudit {
  path: string;
  relativePath: string;
  sourceId: string;
  software: string;
  subtype: CacheSubtype;
  sizeBytes: number;
  mtimeMs: number;
  ageDays: number;
  temperature: CacheTemperature;
  disposition: CacheDisposition;
  reason: string;
  /** Populated only for entries selected for staging. */
  sha256?: string;
}

export interface CacheSubtypeSummary {
  subtype: CacheSubtype;
  files: number;
  bytes: number;
  hotFiles: number;
  warmFiles: number;
  coldFiles: number;
  hotBytes: number;
  warmBytes: number;
  coldBytes: number;
  releasableFiles: number;
  releasableBytes: number;
  keepFiles: number;
  protectedFiles: number;
  lockedFiles: number;
  temporaryFiles: number;
  overThreshold: boolean;
  thresholdBytes: number;
  overByBytes: number;
}

export interface CacheSourceAudit {
  sourceId: string;
  software: string;
  adapter: string;
  strategy: SourcePolicy["strategy"];
  enabled: boolean;
  root: string;
  status: "ok" | "missing" | "not-directory" | "error";
  error?: string;
  maxDepth: number;
  thresholdBytes: number;
  truncated: boolean;
  files: number;
  bytes: number;
  overThreshold: boolean;
  overByBytes: number;
  subtypes: CacheSubtypeSummary[];
  entries: CacheEntryAudit[];
}

export interface CacheSoftwareSummary {
  software: string;
  sourceIds: string[];
  thresholdBytes: number;
  files: number;
  bytes: number;
  releasableFiles: number;
  releasableBytes: number;
  overThreshold: boolean;
  overByBytes: number;
  subtypes: CacheSubtypeSummary[];
}

export interface CacheManifestTotals {
  files: number;
  bytes: number;
  candidates: number;
  candidateBytes: number;
  kept: number;
  protected: number;
  locked: number;
  temporary: number;
}

export interface CleanupManifest {
  manifestId: string;
  generatedAt: number;
  policy: CachePolicySnapshot;
  totals: CacheManifestTotals;
  candidates: CacheEntryAudit[];
  kept: CacheEntryAudit[];
  excluded: CacheEntryAudit[];
  truncated: boolean;
}

export interface CachePolicySnapshot {
  coldAfterDays: number;
  hotWindowDays: number;
  observationDays: number;
  bloatThresholdBytes: number;
  stagingSubtypes: CacheSubtype[];
  maxScanFiles: number;
  maxStageFiles: number;
}

export interface CacheAuditSummary {
  sources: number;
  l2Sources: number;
  software: number;
  files: number;
  bytes: number;
  releasableFiles: number;
  releasableBytes: number;
  keptFiles: number;
  protectedFiles: number;
  lockedFiles: number;
  temporaryFiles: number;
  bloatedSources: number;
  bloatedSubtypes: number;
  subtypes: CacheSubtypeSummary[];
}

export interface CacheAuditReport {
  generatedAt: number;
  policy: CachePolicySnapshot;
  sources: CacheSourceAudit[];
  /** Cross-source rollup for one software (e.g. two WeChat cache roots). */
  software: CacheSoftwareSummary[];
  summary: CacheAuditSummary;
  manifest: CleanupManifest;
  warnings: string[];
  truncated: boolean;
}

export interface CacheAuditOptions {
  /**
   * Explicit source ids. These may name a disabled L2 source, which is how the
   * `_Fixtures` rehearsal directory is audited without enabling it globally.
   */
  sourceIds?: string[];
  /** Manifest filter only; source/subtype aggregation still covers everything. */
  subtypes?: CacheSubtype[];
  includeEntries?: boolean;
  maxEntries?: number;
  maxManifestEntries?: number;
  bloatThresholdBytes?: number;
  maxScanFiles?: number;
  now?: number;
  checkLocked?: (filePath: string) => Promise<boolean | null>;
  signal?: AbortSignal;
}

export interface CacheStageOptions extends CacheAuditOptions {
  dryRun?: boolean;
  maxFiles?: number;
  maxBytes?: number;
}

export interface CacheStagedEntry {
  entry: CacheEntryAudit;
  destination: string;
  sha256: string;
}

export interface CacheStageSkip {
  path: string;
  reason: string;
}

export interface CacheStageResult {
  dryRun: boolean;
  report: CacheAuditReport;
  selected: CacheEntryAudit[];
  staged: CacheStagedEntry[];
  skipped: CacheStageSkip[];
  failures: CacheStageSkip[];
  totals: { files: number; bytes: number };
  txId?: string;
  observationDir?: string;
  manifestPath?: string;
  releaseAfter?: number;
}

export interface CacheObservationStatus {
  record: CacheObservationRecord;
  due: boolean;
  remainingMs: number;
  remainingDays: number;
  observationDirExists: boolean;
}

export interface CacheStatusReport {
  now: number;
  summary: ReturnType<Ledger["cacheObservationSummary"]>;
  observations: CacheObservationStatus[];
}

export interface CacheReleaseResult {
  record: CacheObservationRecord;
  releasedFiles: number;
  releasedBytes: number;
  observationDir: string;
}

interface StagedPlan {
  entry: CacheEntryAudit;
  destination: string;
  sha256: string;
}

function day(ms: number): number {
  return ms / DAY_MS;
}

function roundDays(value: number): number {
  return Math.round(value * 10) / 10;
}

function normalizeExtension(value: string): string {
  const lower = value.trim().toLowerCase();
  if (!lower) return "";
  return lower.startsWith(".") ? lower : `.${lower}`;
}

function extensionOf(fileName: string): string {
  return path.extname(fileName).toLowerCase();
}

function matchesAny(patterns: readonly RegExp[], value: string): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function hasSegment(segments: readonly string[], names: ReadonlySet<string>): boolean {
  return segments.some((segment) => names.has(segment));
}

const THUMBNAIL_DIRS = new Set([
  "thumb",
  "thumbs",
  "thumbnail",
  "thumbnails",
  "thumbnail_cache",
  "thumbcache",
  "预览图",
  "缩略图",
]);
const AVATAR_DIRS = new Set(["avatar", "avatars", "headimg", "headimage", "头像"]);
const MEDIA_DIRS = new Set([
  "image",
  "images",
  "img",
  "video",
  "videos",
  "voice",
  "voices",
  "audio",
  "media",
  "emoji",
  "emojis",
  "sticker",
  "stickers",
  "图片",
  "视频",
  "语音",
  "音频",
  "表情",
]);
const LOG_DIRS = new Set(["log", "logs", "crash", "crashes", "crashdumps", "diagnostics", "日志"]);
const DOCUMENT_DIRS = new Set([
  "document",
  "documents",
  "file",
  "files",
  "filestorage",
  "attachment",
  "attachments",
  "文档",
  "文件",
]);
const UPDATE_DIRS = new Set([
  "update",
  "updates",
  "upgrade",
  "upgrades",
  "patch",
  "patches",
  "installer",
  "installers",
  "setup",
  "updater",
  "更新",
  "升级",
]);
const DATABASE_DIRS = new Set(["db", "database", "databases", "sqlite"]);

const MEDIA_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".avif",
  ".svg",
  ".ico",
  ".mp4",
  ".mkv",
  ".avi",
  ".mov",
  ".wmv",
  ".flv",
  ".webm",
  ".m4v",
  ".mp3",
  ".wav",
  ".flac",
  ".aac",
  ".ogg",
  ".m4a",
  ".amr",
  ".silk",
]);
const DOCUMENT_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".txt",
  ".md",
  ".rtf",
  ".csv",
  ".json",
  ".xml",
  ".html",
]);
const LOG_EXTENSIONS = new Set([".log", ".etl", ".dmp", ".trace", ".crash"]);
const DATABASE_EXTENSIONS = new Set([
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite3",
  ".ldb",
  ".sst",
  ".mdb",
  ".accdb",
]);
const UPDATE_NAME_PATTERNS = [
  /^(?:update|updater|upgrade|patch|setup|installer)[_. -]/i,
  /(?:[_. -](?:update|updater|upgrade|patch|setup|installer))\.(?:exe|msi|msix|msp|pkg|dmg|deb|rpm|zip|7z|rar|cab|delta|old|bak|orig)$/i,
];

const SIDECAR_EXTENSIONS = new Set([".json", ".xml", ".meta", ".info", ".idx"]);

/**
 * Adapter "protected" also covers watcher queue filters such as `^thumb` or
 * `^avatar`. Those are noise filters, not safety boundaries: the cache audit
 * exists precisely to clean thumbnails and avatars. Only reasons that describe
 * an actual safety boundary keep an entry out of the manifest.
 */
function isSafetyProtection(reason: string): boolean {
  return reason === "temporary or in-progress file" || reason === "system or hidden file";
}

function classifySubtype(fileName: string, relativePath: string): CacheSubtype {
  const extension = extensionOf(fileName);
  const segments = toPosixPath(relativePath)
    .split("/")
    .map((segment) => segment.toLowerCase());
  const directories = segments.slice(0, -1);

  if (isTemporaryFileName(fileName) || isJunkFileName(fileName)) return "temporary";
  if (DATABASE_EXTENSIONS.has(extension) || hasSegment(directories, DATABASE_DIRS)) return "databases";
  if (
    hasSegment(directories, UPDATE_DIRS) ||
    UPDATE_NAME_PATTERNS.some((pattern) => pattern.test(fileName))
  ) {
    return "update-leftovers";
  }
  if (
    hasSegment(directories, THUMBNAIL_DIRS) ||
    /^(?:thumb|thumbnail|thumbs)[_. -]/i.test(fileName) ||
    /\.(?:thumb|thumbnail)\./i.test(fileName)
  ) {
    return "thumbnails";
  }
  if (hasSegment(directories, AVATAR_DIRS) || /^avatar[_. -]/i.test(fileName)) return "avatars";
  if (hasSegment(directories, MEDIA_DIRS) || MEDIA_EXTENSIONS.has(extension)) return "media-cache";
  if (LOG_EXTENSIONS.has(extension) || hasSegment(directories, LOG_DIRS)) return "logs";
  if (DOCUMENT_EXTENSIONS.has(extension) || hasSegment(directories, DOCUMENT_DIRS)) return "documents";
  return "other";
}

function emptySubtypeSummary(subtype: CacheSubtype, thresholdBytes: number): CacheSubtypeSummary {
  return {
    subtype,
    files: 0,
    bytes: 0,
    hotFiles: 0,
    warmFiles: 0,
    coldFiles: 0,
    hotBytes: 0,
    warmBytes: 0,
    coldBytes: 0,
    releasableFiles: 0,
    releasableBytes: 0,
    keepFiles: 0,
    protectedFiles: 0,
    lockedFiles: 0,
    temporaryFiles: 0,
    overThreshold: false,
    thresholdBytes,
    overByBytes: 0,
  };
}

function isExcludedDisposition(disposition: CacheDisposition): boolean {
  return (
    disposition === "protected" ||
    disposition === "locked" ||
    disposition === "temporary" ||
    disposition === "symlink" ||
    disposition === "unreadable"
  );
}

function policySnapshot(policy: CacheGovernanceConfig): CachePolicySnapshot {
  return {
    coldAfterDays: policy.coldAfterDays,
    hotWindowDays: policy.hotWindowDays,
    observationDays: policy.observationDays,
    bloatThresholdBytes: policy.bloatThresholdBytes,
    stagingSubtypes: [...policy.stagingSubtypes],
    maxScanFiles: policy.maxScanFiles,
    maxStageFiles: policy.maxStageFiles,
  };
}

function manifestId(now: number): string {
  return `cm_${now.toString(36)}_${randomBytes(4).toString("hex")}`;
}

export interface CacheGovernanceServiceOptions {
  config: LoadedConfig;
  ledger: Ledger;
  /** Injection point for tests; defaults to the cheap r/r+ probe. */
  checkLocked?: (filePath: string) => Promise<boolean | null>;
}

/**
 * Read-mostly governance over enabled L2 caches.
 *
 * Nothing here deletes a source file. `stage` moves cold, safe candidates into
 * `<sandbox>/_Trash/cache-observation/<txId>/`, records a release deadline and
 * leaves enough ledger detail for `undo` to restore the exact paths. Permanent
 * release is a separate, explicit, post-deadline operation.
 */
export class CacheGovernanceService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly defaultCheckLocked: (filePath: string) => Promise<boolean | null>;

  constructor(options: CacheGovernanceServiceOptions) {
    this.config = options.config;
    this.ledger = options.ledger;
    this.defaultCheckLocked = options.checkLocked ?? probeFileLocked;
  }

  get policy(): CacheGovernanceConfig {
    return this.config.agent.cacheGovernance;
  }

  get trashRoot(): string {
    return sandboxPaths(this.config.agent).trash;
  }

  /** Public audit: compact by default; stage() uses the full internal scan. */
  async audit(options: CacheAuditOptions = {}): Promise<CacheAuditReport> {
    const full = await this.scan(options);
    return this.compactReport(full, options);
  }

  async stage(options: CacheStageOptions = {}): Promise<CacheStageResult> {
    this.assertEnabled();
    const now = options.now ?? Date.now();
    const full = await this.scan({ ...options, now });
    const selected = this.selectForStaging(full, options);
    const dryRun = options.dryRun ?? false;

    if (selected.length === 0) {
      return {
        dryRun,
        report: this.compactReport(full, options),
        selected: [],
        staged: [],
        skipped: [],
        failures: [],
        totals: { files: 0, bytes: 0 },
      };
    }
    if (dryRun) {
      return {
        dryRun: true,
        report: this.compactReport(full, options),
        selected,
        staged: [],
        skipped: [],
        failures: [],
        totals: this.totalsOf(selected),
      };
    }

    const txId = `tx_cache_${now.toString(36)}_${randomBytes(4).toString("hex")}`;
    const observationDir = path.join(this.trashRoot, this.policy.observationDir, txId);
    const selectedSourceIds = new Set(selected.map((entry) => entry.sourceId));
    const observationDays = Math.max(
      this.policy.observationDays,
      ...this.config.sources.sources
        .filter((source) => selectedSourceIds.has(source.id))
        .map((source) => source.cacheGovernance?.softDeleteObservationDays ?? 0),
    );
    const releaseAfter = now + observationDays * DAY_MS;
    const checkLocked = options.checkLocked ?? this.defaultCheckLocked;

    const skipped: CacheStageSkip[] = [];
    const plans: StagedPlan[] = [];
    for (const entry of selected) {
      if (options.signal?.aborted) {
        skipped.push({ path: entry.path, reason: "cancelled" });
        break;
      }
      try {
        const info = await stat(entry.path);
        if (!info.isFile()) {
          skipped.push({ path: entry.path, reason: "not a regular file anymore" });
          continue;
        }
        if (info.size !== entry.sizeBytes || info.mtimeMs !== entry.mtimeMs) {
          skipped.push({ path: entry.path, reason: "changed since the audit" });
          continue;
        }
        const locked = await checkLocked(entry.path);
        if (locked !== false) {
          skipped.push({
            path: entry.path,
            reason: locked === true ? "locked by another process" : "lock state could not be verified",
          });
          continue;
        }
        const relative = entry.relativePath.replace(/\\/g, "/");
        if (!isSafeRelativePath(relative)) {
          skipped.push({ path: entry.path, reason: "unsafe relative path" });
          continue;
        }
        const sourceBucket = entry.sourceId.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
        const destination = path.join(observationDir, sourceBucket, relative);
        if (!isInsideRoot(observationDir, destination)) {
          skipped.push({ path: entry.path, reason: "destination escaped the observation directory" });
          continue;
        }
        const sha256 = await sha256File(entry.path);
        plans.push({ entry, destination, sha256 });
      } catch (error) {
        skipped.push({
          path: entry.path,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (plans.length === 0) {
      return {
        dryRun: false,
        report: this.compactReport(full, options),
        selected: [],
        staged: [],
        skipped,
        failures: [],
        totals: { files: 0, bytes: 0 },
      };
    }

    const sourceIds = uniqueStrings(plans.map((plan) => plan.entry.sourceId));
    const operations = plans.map((plan, seq) => ({
      seq,
      type: "move" as const,
      strategy: "move" as const,
      status: "pending" as const,
      srcPath: plan.entry.path,
      dstPath: plan.destination,
      hashBefore: plan.sha256,
      createdAt: now,
    }));
    const relativeObservationDir = toPosixPath(path.relative(this.config.agent.sandbox.root, observationDir));
    const record: TransactionRecord = {
      txId,
      createdAt: now,
      status: "pending",
      dryRun: false,
      ...(sourceIds.length === 1 && sourceIds[0] ? { sourceId: sourceIds[0] } : {}),
      adapterId: "cache-governance",
      category: "CacheCleanup",
      targetDir: relativeObservationDir,
      notes: `Cache observation until ${new Date(releaseAfter).toISOString()}`,
      operations,
    };

    const initialManifest = this.stageManifest({
      txId,
      now,
      releaseAfter,
      observationDays,
      status: "staging",
      plans: plans.map((plan) => ({ ...plan, entry: { ...plan.entry } })),
      staged: [],
      skipped,
      failures: [],
      report: full,
    });
    const manifestPath = await writeTrashObservationManifest({
      sandboxRoot: this.config.agent.sandbox.root,
      trashRoot: this.trashRoot,
      observationDir,
      manifestJson: JSON.stringify(initialManifest, null, 2),
    });
    try {
      this.ledger.createTransaction(record);
    } catch (error) {
      await removeTrashObservationDir({
        sandboxRoot: this.config.agent.sandbox.root,
        trashRoot: this.trashRoot,
        observationDir,
      }).catch((cleanupError: unknown) => ignoreExpectedError(cleanupError));
      throw error;
    }

    const staged: CacheStagedEntry[] = [];
    const failures: CacheStageSkip[] = [];
    for (const [index, plan] of plans.entries()) {
      try {
        const moved = await moveFileVerified(plan.entry.path, plan.destination, plan.sha256, {
          allowCollisionSuffix: false,
        });
        this.ledger.updateOperation(txId, index, {
          status: "done",
          dstPath: moved.dstPath,
          hashAfter: moved.hash,
          error: null,
        });
        staged.push({
          entry: { ...plan.entry, sha256: plan.sha256 },
          destination: moved.dstPath,
          sha256: plan.sha256,
        });
        // A previous index-only pass may still point at the live cache path.
        // It is stale once the file moves into observation.
        const indexed = this.ledger.findByPath(plan.entry.path);
        if (indexed) this.ledger.removeFileById(indexed.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.ledger.updateOperation(txId, index, { status: "failed", error: message });
        failures.push({ path: plan.entry.path, reason: message });
      }
    }

    const totals = this.totalsOf(staged.map((entry) => entry.entry));
    if (staged.length === 0) {
      this.ledger.setTransactionStatus(txId, "failed", { notes: "No cache file could be staged" });
      await removeTrashObservationDir({
        sandboxRoot: this.config.agent.sandbox.root,
        trashRoot: this.trashRoot,
        observationDir,
      }).catch((cleanupError: unknown) => ignoreExpectedError(cleanupError));
      return {
        dryRun: false,
        report: this.compactReport(full, options),
        selected,
        staged,
        skipped,
        failures,
        totals,
      };
    }

    this.ledger.setTransactionStatus(txId, "applied", {
      notes: `Cache observation: ${staged.length} file(s), release after ${new Date(releaseAfter).toISOString()}`,
    });
    const observation: CacheObservationRecord = {
      txId,
      sourceIds,
      observationDir,
      manifestPath,
      createdAt: now,
      releaseAfter,
      status: "observing",
      fileCount: staged.length,
      totalBytes: totals.bytes,
      notes: failures.length > 0 ? `${failures.length} file(s) failed during staging` : undefined,
    };
    this.ledger.createCacheObservation(observation);

    const finalManifest = this.stageManifest({
      txId,
      now,
      releaseAfter,
      observationDays,
      status: "observing",
      plans,
      staged,
      skipped,
      failures,
      report: full,
    });
    await writeTrashObservationManifest({
      sandboxRoot: this.config.agent.sandbox.root,
      trashRoot: this.trashRoot,
      observationDir,
      manifestJson: JSON.stringify(finalManifest, null, 2),
    });

    return {
      dryRun: false,
      report: this.compactReport(full, options),
      selected,
      staged,
      skipped,
      failures,
      totals,
      txId,
      observationDir,
      manifestPath,
      releaseAfter,
    };
  }

  async status(options: { limit?: number; now?: number } = {}): Promise<CacheStatusReport> {
    const now = options.now ?? Date.now();
    const records = this.ledger.listCacheObservations(options.limit ?? 50);
    const observations: CacheObservationStatus[] = [];
    for (const record of records) {
      const due = record.status === "observing" && now >= record.releaseAfter;
      const remainingMs = Math.max(0, record.releaseAfter - now);
      const observationDir = path.isAbsolute(record.observationDir)
        ? record.observationDir
        : path.join(this.config.agent.sandbox.root, record.observationDir);
      observations.push({
        record,
        due,
        remainingMs,
        remainingDays: roundDays(day(remainingMs)),
        observationDirExists: await pathExists(observationDir),
      });
    }
    return {
      now,
      summary: this.ledger.cacheObservationSummary(now),
      observations,
    };
  }

  /**
   * The only permanent-deletion path in the cache workflow. It requires two
   * independent signals: an explicit `confirm: true` from the caller and an
   * expired observation window. It only ever removes the staging directory
   * derived from the transaction id, never a live source path.
   */
  async release(
    txId: string,
    options: { confirm: boolean; now?: number; force?: boolean },
  ): Promise<CacheReleaseResult> {
    if (!options.confirm) {
      throw new FsGuardError(
        "CACHE_OBSERVATION_CONFIRM_REQUIRED",
        `Refusing to release ${txId} without explicit confirmation. Verify the host software first, then pass --confirm.`,
      );
    }
    const record = this.ledger.getCacheObservation(txId);
    if (!record) {
      throw new FsGuardError("CACHE_OBSERVATION_NOT_FOUND", `No cache observation with id ${txId}`);
    }
    if (record.status !== "observing") {
      throw new FsGuardError(
        "CACHE_OBSERVATION_NOT_ACTIVE",
        `Cache observation ${txId} is ${record.status}; only observing entries can be released`,
      );
    }
    const now = options.now ?? Date.now();
    if (now < record.releaseAfter && !options.force) {
      throw new FsGuardError(
        "CACHE_OBSERVATION_NOT_DUE",
        `Cache observation ${txId} is not due until ${new Date(record.releaseAfter).toISOString()}`,
      );
    }

    const recordedDir = path.isAbsolute(record.observationDir)
      ? path.resolve(record.observationDir)
      : path.resolve(this.config.agent.sandbox.root, record.observationDir);
    const fallbackDir = path.join(this.trashRoot, this.policy.observationDir, txId);
    const observationDir =
      isInsideRoot(this.trashRoot, recordedDir) && path.basename(recordedDir) === txId
        ? recordedDir
        : fallbackDir;
    if (!isInsideRoot(this.trashRoot, observationDir) || path.basename(observationDir) !== txId) {
      throw new FsGuardError(
        "INVALID_PATH",
        `Refusing to release an unsafe observation path: ${observationDir}`,
      );
    }
    await removeTrashObservationDir({
      sandboxRoot: this.config.agent.sandbox.root,
      trashRoot: this.trashRoot,
      observationDir,
    });
    const released = this.ledger.markCacheObservationReleased(txId, now);
    if (!released) {
      throw new FsGuardError(
        "CACHE_OBSERVATION_NOT_ACTIVE",
        `Cache observation ${txId} changed state while releasing`,
      );
    }
    return {
      record: { ...record, status: "released", releasedAt: now },
      releasedFiles: record.fileCount,
      releasedBytes: record.totalBytes,
      observationDir,
    };
  }

  private assertEnabled(): void {
    if (!this.policy.enabled) {
      throw new Error("cacheGovernance.enabled is false; cache cleanup staging is disabled");
    }
  }

  private selectSources(options: CacheAuditOptions): {
    selected: SourcePolicy[];
    warnings: string[];
  } {
    const warnings: string[] = [];
    const l2Sources = this.config.sources.sources.filter((source) => source.kind === "l2");
    if (!this.policy.enabled) {
      return { selected: [], warnings: ["cacheGovernance.enabled is false"] };
    }
    if (options.sourceIds?.length) {
      const wanted = new Set(options.sourceIds);
      const byId = new Map(l2Sources.map((source) => [source.id, source]));
      const selected: SourcePolicy[] = [];
      for (const sourceId of options.sourceIds) {
        const source = byId.get(sourceId);
        if (!source) {
          warnings.push(`Unknown or non-L2 source id: ${sourceId}`);
          continue;
        }
        if (!source.enabled) {
          warnings.push(`Auditing disabled source ${source.id} because it was selected explicitly`);
        }
        selected.push(source);
      }
      if (selected.length === 0) {
        warnings.push(`No matching L2 sources for: ${[...wanted].join(", ")}`);
      }
      return { selected, warnings };
    }
    const enabled = l2Sources.filter((source) => source.enabled);
    // Asset-oriented L2 sources (cloud drives, reference vaults, creative
    // exports) are indexed/archived, not cache-cleaned. Skip them by default
    // so a large Calibre or Obsidian vault does not dominate every audit.
    const selected = enabled.filter((source) => source.role !== "asset");
    const skippedAssets = enabled.length - selected.length;
    if (skippedAssets > 0) {
      warnings.push(
        `Skipped ${skippedAssets} enabled asset L2 source(s); select one explicitly with --source to audit it`,
      );
    }
    if (selected.length === 0) {
      warnings.push(
        "No enabled cache/mixed L2 sources. Enable one in config/sources.yaml or select a fixture source explicitly.",
      );
    }
    return { selected, warnings };
  }

  private async scan(options: CacheAuditOptions): Promise<CacheAuditReport> {
    const now = options.now ?? Date.now();
    const policy = this.policy;
    const snapshot = policySnapshot(policy);
    const configuredThreshold =
      options.bloatThresholdBytes !== undefined && Number.isFinite(options.bloatThresholdBytes)
        ? Math.max(1, Math.trunc(options.bloatThresholdBytes))
        : policy.bloatThresholdBytes;
    const maxScanFiles =
      options.maxScanFiles !== undefined && Number.isFinite(options.maxScanFiles)
        ? Math.max(1, Math.trunc(options.maxScanFiles))
        : policy.maxScanFiles;
    const protectedNamePatterns = policy.protectedNamePatterns.map((pattern) => new RegExp(pattern, "i"));
    const protectedPathPatterns = policy.protectedPathPatterns.map((pattern) => new RegExp(pattern, "i"));
    const protectedExtensions = new Set(policy.protectedExtensions.map(normalizeExtension));
    const stagingSubtypes = new Set(policy.stagingSubtypes);
    const checkLocked = options.checkLocked ?? this.defaultCheckLocked;
    const warnings: string[] = [];
    const selected = this.selectSources(options);
    warnings.push(...selected.warnings);

    let totalScanned = 0;
    let truncated = false;
    const sources: CacheSourceAudit[] = [];

    for (const source of selected.selected) {
      const thresholdBytes =
        options.bloatThresholdBytes !== undefined
          ? configuredThreshold
          : (source.bloatThresholdBytes ??
            (source.cacheGovernance
              ? source.cacheGovernance.bloatWarnThresholdMb * 1024 * 1024
              : undefined) ??
            configuredThreshold);
      const sourceColdAfterDays = source.cacheGovernance?.coldCacheDays ?? policy.coldAfterDays;
      const sourceAudit: CacheSourceAudit = {
        sourceId: source.id,
        software: source.software ?? source.id,
        adapter: source.adapter,
        strategy: source.strategy,
        enabled: source.enabled,
        root: source.root,
        status: "ok",
        maxDepth: source.maxDepth,
        thresholdBytes,
        truncated: false,
        files: 0,
        bytes: 0,
        overThreshold: false,
        overByBytes: 0,
        subtypes: CACHE_SUBTYPES.map((subtype) => emptySubtypeSummary(subtype, thresholdBytes)),
        entries: [],
      };

      try {
        const rootInfo = await stat(source.root);
        if (!rootInfo.isDirectory()) {
          sourceAudit.status = "not-directory";
          sourceAudit.error = "source root is not a directory";
          warnings.push(`${source.id}: source root is not a directory (${source.root})`);
          sources.push(sourceAudit);
          continue;
        }
      } catch (error) {
        sourceAudit.status = "missing";
        sourceAudit.error = error instanceof Error ? error.message : String(error);
        warnings.push(`${source.id}: source root is missing (${source.root})`);
        sources.push(sourceAudit);
        continue;
      }

      let adapter: SourceAdapter;
      try {
        adapter = createAdapter(source);
      } catch (error) {
        sourceAudit.status = "error";
        sourceAudit.error = error instanceof Error ? error.message : String(error);
        warnings.push(`${source.id}: ${sourceAudit.error}`);
        sources.push(sourceAudit);
        continue;
      }

      try {
        const entries: CacheEntryAudit[] = [];
        await this.walkSource(
          source,
          {
            now,
            adapter,
            coldAfterDays: sourceColdAfterDays,
            hotWindowDays: policy.hotWindowDays,
            protectedNamePatterns,
            protectedPathPatterns,
            protectedExtensions,
            stagingSubtypes,
            checkLocked,
            maxScanFiles,
            totalScanned: () => totalScanned,
            addScanned: () => {
              totalScanned += 1;
            },
            onEntry: (entry) => entries.push(entry),
          },
          sourceAudit,
        );
        sourceAudit.truncated = sourceAudit.truncated || totalScanned >= maxScanFiles;
        truncated = truncated || sourceAudit.truncated;
        this.applyCompanionProtection(entries);
        this.summarizeSource(sourceAudit, entries);
        if (sourceAudit.truncated) {
          warnings.push(
            `Scan of ${source.id} stopped at the ${maxScanFiles}-file safety cap; raise cacheGovernance.maxScanFiles to see the rest`,
          );
        }
        sources.push(sourceAudit);
      } catch (error) {
        sourceAudit.status = "error";
        sourceAudit.error = error instanceof Error ? error.message : String(error);
        sources.push(sourceAudit);
      }
    }

    const allEntries = sources.flatMap((source) => source.entries);
    const subtypes = CACHE_SUBTYPES.map((subtype) => {
      const summary = emptySubtypeSummary(subtype, configuredThreshold);
      for (const source of sources) {
        const bucket = source.subtypes.find((entry) => entry.subtype === subtype);
        if (!bucket) continue;
        mergeSubtypeSummary(summary, bucket);
      }
      summary.overThreshold = summary.bytes >= summary.thresholdBytes && summary.bytes > 0;
      summary.overByBytes = Math.max(0, summary.bytes - summary.thresholdBytes);
      return summary;
    });

    const candidates = allEntries
      .filter((entry) => entry.disposition === "release")
      .sort((left, right) => right.sizeBytes - left.sizeBytes);
    const kept = allEntries.filter((entry) => entry.disposition === "keep");
    const excluded = allEntries.filter((entry) => isExcludedDisposition(entry.disposition));
    const manifest: CleanupManifest = {
      manifestId: manifestId(now),
      generatedAt: now,
      policy: snapshot,
      totals: {
        files: allEntries.length,
        bytes: allEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
        candidates: candidates.length,
        candidateBytes: candidates.reduce((sum, entry) => sum + entry.sizeBytes, 0),
        kept: kept.length,
        protected: allEntries.filter((entry) => entry.disposition === "protected").length,
        locked: allEntries.filter((entry) => entry.disposition === "locked").length,
        temporary: allEntries.filter((entry) => entry.disposition === "temporary").length,
      },
      candidates,
      kept,
      excluded,
      truncated,
    };
    const software = summarizeSoftware(sources, configuredThreshold);
    const summary = summarizeReport(sources, subtypes, candidates, software.length);
    return {
      generatedAt: now,
      policy: snapshot,
      sources,
      software,
      summary,
      manifest,
      warnings,
      truncated,
    };
  }

  private async walkSource(
    source: SourcePolicy,
    context: {
      now: number;
      adapter: SourceAdapter;
      coldAfterDays: number;
      hotWindowDays: number;
      protectedNamePatterns: RegExp[];
      protectedPathPatterns: RegExp[];
      protectedExtensions: Set<string>;
      stagingSubtypes: Set<CacheSubtype>;
      checkLocked: (filePath: string) => Promise<boolean | null>;
      maxScanFiles: number;
      totalScanned: () => number;
      addScanned: () => void;
      onEntry: (entry: CacheEntryAudit) => void;
    },
    sourceAudit: CacheSourceAudit,
  ): Promise<void> {
    const queue: Array<{ directory: string; depth: number }> = [{ directory: source.root, depth: 0 }];

    let current: { directory: string; depth: number } | undefined;
    while ((current = queue.shift()) !== undefined) {
      let directoryEntries;
      try {
        directoryEntries = await readdir(current.directory, { withFileTypes: true });
      } catch (error) {
        sourceAudit.error = `cannot read ${current.directory}: ${
          error instanceof Error ? error.message : String(error)
        }`;
        continue;
      }
      directoryEntries.sort((left, right) => left.name.localeCompare(right.name));
      for (const directoryEntry of directoryEntries) {
        if (context.totalScanned() >= context.maxScanFiles) {
          sourceAudit.truncated = true;
          return;
        }
        const fullPath = path.join(current.directory, directoryEntry.name);
        if (directoryEntry.isSymbolicLink()) {
          context.addScanned();
          const entry = await this.symlinkEntry(source, fullPath, context.now);
          if (entry) context.onEntry(entry);
          continue;
        }
        if (directoryEntry.isDirectory()) {
          if (current.depth < source.maxDepth) {
            queue.push({ directory: fullPath, depth: current.depth + 1 });
          }
          continue;
        }
        if (!directoryEntry.isFile()) continue;

        context.addScanned();
        const entry = await this.auditFile(source, fullPath, context);
        if (entry) context.onEntry(entry);
      }
    }
  }

  private async symlinkEntry(
    source: SourcePolicy,
    fullPath: string,
    now: number,
  ): Promise<CacheEntryAudit | undefined> {
    try {
      const info = await lstat(fullPath);
      const relativePath = toPosixPath(path.relative(source.root, fullPath));
      return {
        path: fullPath,
        relativePath,
        sourceId: source.id,
        software: source.software ?? source.id,
        subtype: "other",
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        ageDays: roundDays(day(now - info.mtimeMs)),
        temperature: "hot",
        disposition: "symlink",
        reason: "symbolic link or junction; never followed",
      };
    } catch {
      return undefined;
    }
  }

  private async auditFile(
    source: SourcePolicy,
    fullPath: string,
    context: {
      now: number;
      adapter: SourceAdapter;
      coldAfterDays: number;
      hotWindowDays: number;
      protectedNamePatterns: RegExp[];
      protectedPathPatterns: RegExp[];
      protectedExtensions: Set<string>;
      stagingSubtypes: Set<CacheSubtype>;
      checkLocked: (filePath: string) => Promise<boolean | null>;
    },
  ): Promise<CacheEntryAudit | undefined> {
    let info;
    try {
      info = await lstat(fullPath);
    } catch {
      return undefined;
    }
    if (!info.isFile()) return undefined;

    const fileName = path.basename(fullPath);
    const relativePath = toPosixPath(path.relative(source.root, fullPath));
    const extension = extensionOf(fileName);
    const subtype = classifySubtype(fileName, relativePath);
    const ageMs = context.now - info.mtimeMs;
    const ageDays = roundDays(day(ageMs));
    const temperature: CacheTemperature =
      ageDays <= context.hotWindowDays ? "hot" : ageDays >= context.coldAfterDays ? "cold" : "warm";
    const classification = context.adapter.classifyEntry(fullPath);

    let disposition: CacheDisposition;
    let reason: string;
    if (subtype === "temporary") {
      disposition = "temporary";
      reason = "temporary or download-in-progress file";
    } else if (classification.kind === "protected" && isSafetyProtection(classification.reason)) {
      disposition = "protected";
      reason = `adapter classified this as protected: ${classification.reason}`;
    } else if (classification.kind === "asset") {
      disposition = "keep";
      reason = `adapter classified this as an asset: ${classification.reason}`;
    } else if (
      subtype === "databases" ||
      context.protectedExtensions.has(extension) ||
      matchesAny(context.protectedNamePatterns, fileName) ||
      matchesAny(context.protectedPathPatterns, relativePath)
    ) {
      disposition = "protected";
      reason = "protected database, config or application file";
    } else if (!context.stagingSubtypes.has(subtype)) {
      disposition = "keep";
      reason = `${subtype} is report-only and never staged automatically`;
    } else if (temperature !== "cold") {
      disposition = "keep";
      reason = `${temperature} file inside the ${context.coldAfterDays}-day cold window`;
    } else {
      disposition = "release";
      reason = `cold for ${ageDays} days; subtype ${subtype} is safe to stage`;
    }

    const entry: CacheEntryAudit = {
      path: fullPath,
      relativePath,
      sourceId: source.id,
      software: source.software ?? source.id,
      subtype,
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
      ageDays,
      temperature,
      disposition,
      reason,
    };

    if (disposition === "release") {
      try {
        const locked = await context.checkLocked(fullPath);
        if (locked === true) {
          entry.disposition = "locked";
          entry.reason = "locked by another process";
        } else if (locked === null) {
          entry.disposition = "unreadable";
          entry.reason = "lock state could not be verified; excluded to stay safe";
        }
      } catch {
        entry.disposition = "unreadable";
        entry.reason = "lock probe failed; excluded to stay safe";
      }
    }
    return entry;
  }

  /**
   * A sidecar (JSON/XML metadata) and its asset are one unit. If either side is
   * hot, protected or otherwise kept, the other side must not be staged alone.
   */
  private applyCompanionProtection(entries: CacheEntryAudit[]): void {
    const byPath = new Map(entries.map((entry) => [normalizePath(entry.path), entry]));
    const groups = new Map<string, CacheEntryAudit[]>();
    for (const entry of entries) {
      const extension = extensionOf(entry.path);
      if (!SIDECAR_EXTENSIONS.has(extension)) continue;
      const key = normalizePath(entry.path.slice(0, -extension.length));
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
    for (const [baseKey, sidecars] of groups) {
      const companion = byPath.get(baseKey);
      if (!companion) continue;
      const group = [companion, ...sidecars];
      if (group.some((entry) => entry.disposition !== "release")) {
        for (const entry of group) {
          if (entry.disposition === "release") {
            entry.disposition = "protected";
            entry.reason = `companion pair with ${path.basename(
              group.find((member) => member.disposition !== "release")?.path ?? "a kept file",
            )}`;
          }
        }
      }
    }
  }

  private summarizeSource(source: CacheSourceAudit, entries: CacheEntryAudit[]): void {
    const rollup = summarizeEntries(entries, source.thresholdBytes);
    source.subtypes = rollup.subtypes;
    source.entries = entries;
    source.files = rollup.files;
    source.bytes = rollup.bytes;
    source.overThreshold = rollup.overThreshold;
    source.overByBytes = rollup.overByBytes;
  }

  private selectForStaging(report: CacheAuditReport, options: CacheStageOptions): CacheEntryAudit[] {
    const subtypeFilter = options.subtypes?.length ? new Set(options.subtypes) : undefined;
    let selected = report.manifest.candidates.filter(
      (entry) => !subtypeFilter || subtypeFilter.has(entry.subtype),
    );
    const requestedMax = options.maxFiles;
    const maxFiles =
      requestedMax !== undefined && Number.isFinite(requestedMax)
        ? Math.max(1, Math.trunc(requestedMax))
        : this.policy.maxStageFiles;
    selected = selected.slice(0, maxFiles);
    if (options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
      const bounded: CacheEntryAudit[] = [];
      let total = 0;
      for (const entry of selected) {
        if (total + entry.sizeBytes > options.maxBytes) break;
        bounded.push(entry);
        total += entry.sizeBytes;
      }
      selected = bounded;
    }
    return selected;
  }

  private compactReport(report: CacheAuditReport, options: CacheAuditOptions): CacheAuditReport {
    const maxEntries = Math.max(0, options.maxEntries ?? 0);
    const maxManifestEntries = Math.max(1, options.maxManifestEntries ?? 100);
    const sources = report.sources.map((source) => ({
      ...source,
      entries: options.includeEntries ? source.entries.slice(0, maxEntries || source.entries.length) : [],
    }));
    const candidates = report.manifest.candidates;
    const kept = report.manifest.kept;
    const excluded = report.manifest.excluded;
    return {
      ...report,
      sources,
      manifest: {
        ...report.manifest,
        candidates: candidates.slice(0, maxManifestEntries),
        kept: kept.slice(0, maxManifestEntries),
        excluded: excluded.slice(0, maxManifestEntries),
        truncated:
          report.manifest.truncated ||
          candidates.length > maxManifestEntries ||
          kept.length > maxManifestEntries ||
          excluded.length > maxManifestEntries,
      },
    };
  }

  private totalsOf(entries: CacheEntryAudit[]): { files: number; bytes: number } {
    return {
      files: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    };
  }

  private stageManifest(input: {
    txId: string;
    now: number;
    releaseAfter: number;
    observationDays: number;
    status: "staging" | "observing";
    plans: StagedPlan[];
    staged: CacheStagedEntry[];
    skipped: CacheStageSkip[];
    failures: CacheStageSkip[];
    report: CacheAuditReport;
  }): Record<string, unknown> {
    const stagedPaths = new Set(input.staged.map((entry) => entry.destination));
    return {
      manifestId: manifestId(input.now),
      txId: input.txId,
      status: input.status,
      createdAt: input.now,
      releaseAfter: input.releaseAfter,
      observationDays: input.observationDays,
      policy: input.report.policy,
      auditSummary: input.report.summary,
      entries: input.plans.map((plan) => ({
        path: plan.entry.path,
        relativePath: plan.entry.relativePath,
        sourceId: plan.entry.sourceId,
        software: plan.entry.software,
        subtype: plan.entry.subtype,
        sizeBytes: plan.entry.sizeBytes,
        mtimeMs: plan.entry.mtimeMs,
        ageDays: plan.entry.ageDays,
        temperature: plan.entry.temperature,
        disposition: plan.entry.disposition,
        reason: plan.entry.reason,
        sha256: plan.sha256,
        destination: plan.destination,
        status: stagedPaths.has(plan.destination) ? "staged" : "pending",
      })),
      skipped: input.skipped,
      failures: input.failures,
    };
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function summarizeEntries(
  entries: CacheEntryAudit[],
  thresholdBytes: number,
): {
  subtypes: CacheSubtypeSummary[];
  files: number;
  bytes: number;
  overThreshold: boolean;
  overByBytes: number;
} {
  const counters = new Map<CacheSubtype, CacheSubtypeSummary>();
  for (const subtype of CACHE_SUBTYPES) {
    counters.set(subtype, emptySubtypeSummary(subtype, thresholdBytes));
  }
  for (const entry of entries) {
    const summary = counters.get(entry.subtype);
    if (!summary) continue;
    summary.files += 1;
    summary.bytes += entry.sizeBytes;
    if (entry.temperature === "hot") {
      summary.hotFiles += 1;
      summary.hotBytes += entry.sizeBytes;
    } else if (entry.temperature === "warm") {
      summary.warmFiles += 1;
      summary.warmBytes += entry.sizeBytes;
    } else {
      summary.coldFiles += 1;
      summary.coldBytes += entry.sizeBytes;
    }
    if (entry.disposition === "release") {
      summary.releasableFiles += 1;
      summary.releasableBytes += entry.sizeBytes;
    } else if (entry.disposition === "keep") summary.keepFiles += 1;
    else if (entry.disposition === "protected") summary.protectedFiles += 1;
    else if (entry.disposition === "locked") summary.lockedFiles += 1;
    else if (entry.disposition === "temporary") summary.temporaryFiles += 1;
  }
  const subtypes = [...counters.values()];
  for (const summary of subtypes) {
    summary.overThreshold = summary.bytes >= summary.thresholdBytes && summary.bytes > 0;
    summary.overByBytes = Math.max(0, summary.bytes - summary.thresholdBytes);
  }
  const files = entries.length;
  const bytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return {
    subtypes,
    files,
    bytes,
    overThreshold: bytes >= thresholdBytes && bytes > 0,
    overByBytes: Math.max(0, bytes - thresholdBytes),
  };
}

function summarizeSoftware(sources: CacheSourceAudit[], thresholdBytes: number): CacheSoftwareSummary[] {
  const groups = new Map<string, CacheSourceAudit[]>();
  for (const source of sources) {
    const group = groups.get(source.software) ?? [];
    group.push(source);
    groups.set(source.software, group);
  }
  const result: CacheSoftwareSummary[] = [];
  for (const [software, group] of groups) {
    const entries = group.flatMap((source) => source.entries);
    const rollup = summarizeEntries(entries, thresholdBytes);
    result.push({
      software,
      sourceIds: group.map((source) => source.sourceId),
      thresholdBytes,
      files: rollup.files,
      bytes: rollup.bytes,
      releasableFiles: rollup.subtypes.reduce((sum, subtype) => sum + subtype.releasableFiles, 0),
      releasableBytes: rollup.subtypes.reduce((sum, subtype) => sum + subtype.releasableBytes, 0),
      overThreshold: rollup.overThreshold,
      overByBytes: rollup.overByBytes,
      subtypes: rollup.subtypes,
    });
  }
  return result.sort((left, right) => right.bytes - left.bytes);
}

function mergeSubtypeSummary(target: CacheSubtypeSummary, source: CacheSubtypeSummary): void {
  target.files += source.files;
  target.bytes += source.bytes;
  target.hotFiles += source.hotFiles;
  target.warmFiles += source.warmFiles;
  target.coldFiles += source.coldFiles;
  target.hotBytes += source.hotBytes;
  target.warmBytes += source.warmBytes;
  target.coldBytes += source.coldBytes;
  target.releasableFiles += source.releasableFiles;
  target.releasableBytes += source.releasableBytes;
  target.keepFiles += source.keepFiles;
  target.protectedFiles += source.protectedFiles;
  target.lockedFiles += source.lockedFiles;
  target.temporaryFiles += source.temporaryFiles;
}

function summarizeReport(
  sources: CacheSourceAudit[],
  subtypes: CacheSubtypeSummary[],
  candidates: CacheEntryAudit[],
  softwareCount: number,
): CacheAuditSummary {
  const entries = sources.flatMap((source) => source.entries);
  return {
    sources: sources.length,
    l2Sources: sources.length,
    software: softwareCount,
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    releasableFiles: candidates.length,
    releasableBytes: candidates.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    keptFiles: entries.filter((entry) => entry.disposition === "keep").length,
    protectedFiles: entries.filter((entry) => entry.disposition === "protected").length,
    lockedFiles: entries.filter((entry) => entry.disposition === "locked").length,
    temporaryFiles: entries.filter((entry) => entry.disposition === "temporary").length,
    bloatedSources: sources.filter((source) => source.overThreshold).length,
    bloatedSubtypes: subtypes.filter((subtype) => subtype.overThreshold).length,
    subtypes,
  };
}
