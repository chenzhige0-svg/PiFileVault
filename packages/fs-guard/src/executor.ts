import { randomBytes } from "node:crypto";
import { lstat, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  CacheObservationRecord,
  ConcreteSourceStrategy,
  FeedbackEvent,
  OperationRecord,
  SourceContext,
  SourceStrategy,
  TransactionRecord,
} from "@pifv/shared";
import { ignoreExpectedError, isInsideRoot, isSafeRelativePath, toPosixPath } from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import {
  computeDirectoryManifestDigest,
  copyDirectoryVerified,
  copyFileVerified,
  ensureDirectory,
  ensureFile,
  hardlinkFileVerified,
  moveDirectoryVerified,
  moveFileVerified,
} from "./fs-ops.js";
import { sha256File } from "./hash.js";
import type { Ledger } from "./ledger/ledger.js";
import {
  assertInsideRoots,
  assertNoSymlinkEscape,
  findContainingRoot,
  pathExists,
  uniqueDestinationPath,
  uniqueDirectoryDestinationPath,
} from "./paths.js";

export interface FileExecutorOptions {
  ledger: Ledger;
  /** Hard boundary for every destination and every soft-deleted file. */
  allowedRoots: string[];
  /** Read boundary for sources. Defaults to allowedRoots. */
  allowedSourceRoots?: string[];
  /** Used to persist sandbox-relative routing directories in feedback. */
  sandboxRoot?: string;
  trashDirName?: string;
}

export interface ExecuteFileRequest {
  sourcePath: string;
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
  originalName?: string;
  router?: TransactionRecord["router"];
  textPreview?: string;
  sourceContext?: SourceContext;
  targetDir?: string;
  suggestedDir?: string;
  suggestedName?: string;
  review?: boolean;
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

function newTxId(): string {
  return `tx_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

/**
 * Cache staging restores are maintenance actions, not routing mistakes. They
 * must not become negative correction examples or retract learned preferences.
 */
function isCacheObservationRecord(record: TransactionRecord): boolean {
  return (
    record.category === "CacheCleanup" ||
    record.category === "CacheObservation" ||
    record.adapterId === "cache-governance"
  );
}

export class FileExecutor {
  private readonly ledger: Ledger;
  private readonly allowedRoots: string[];
  private allowedSourceRoots: string[];
  private readonly sandboxRoot: string;
  private readonly trashDirName: string;
  private readonly recentMutations = new Map<string, number>();

  constructor(options: FileExecutorOptions) {
    if (options.allowedRoots.length === 0) {
      throw new FsGuardError("INVALID_PATH", "FileExecutor needs at least one allowed root");
    }
    this.ledger = options.ledger;
    this.allowedRoots = options.allowedRoots.map((root) => path.resolve(root));
    this.allowedSourceRoots = (options.allowedSourceRoots ?? options.allowedRoots).map((root) =>
      path.resolve(root),
    );
    const firstAllowedRoot = this.allowedRoots[0];
    if (!firstAllowedRoot) {
      throw new FsGuardError("INVALID_PATH", "FileExecutor needs at least one allowed root");
    }
    this.sandboxRoot = path.resolve(options.sandboxRoot ?? firstAllowedRoot);
    this.trashDirName = options.trashDirName ?? "_Trash";
  }

  private recordMutation(filePath: string | undefined | null): void {
    if (!filePath) return;
    const key = process.platform === "win32" ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const now = Date.now();
    this.recentMutations.set(key, now);
    if (this.recentMutations.size > 256) {
      for (const [k, ts] of this.recentMutations) {
        if (now - ts > 30_000) this.recentMutations.delete(k);
      }
    }
  }

  /** True if fs-guard mutated this path within `windowMs` (used to suppress self-triggered Explorer reconciliation). */
  wasRecentlyMutated(filePath: string, windowMs = 5_000): boolean {
    const key = process.platform === "win32" ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const ts = this.recentMutations.get(key);
    if (ts === undefined) return false;
    if (Date.now() - ts <= windowMs) return true;
    this.recentMutations.delete(key);
    return false;
  }

  /** Updates allowed source roots after hot-reloading sources.yaml. */
  setAllowedSourceRoots(roots: string[]): void {
    this.allowedSourceRoots = (roots.length > 0 ? roots : this.allowedRoots).map((root) =>
      path.resolve(root),
    );
  }

  async execute(request: ExecuteFileRequest): Promise<ExecuteResult> {
    const entryType = request.entryType ?? "file";
    const sourceResolved = assertInsideRoots(request.sourcePath, this.allowedSourceRoots, "source");
    const sourceRoot = findContainingRoot(sourceResolved, this.allowedSourceRoots);
    if (!sourceRoot) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Source has no allowed root: ${sourceResolved}`);
    }
    await assertNoSymlinkEscape(sourceResolved, sourceRoot);

    let hashBefore: string;
    let sourceSizeBytes: number;
    if (entryType === "directory") {
      await ensureDirectory(sourceResolved);
      const manifest = await computeDirectoryManifestDigest(sourceResolved);
      if (request.sourceSha256 && manifest.digest !== request.sourceSha256) {
        throw new FsGuardError(
          "SOURCE_CHANGED",
          `Source directory changed since it was hashed: ${sourceResolved}`,
        );
      }
      hashBefore = manifest.digest;
      sourceSizeBytes = manifest.totalBytes;
    } else {
      const sourceInfo = await ensureFile(sourceResolved);
      // A hash passed in from an earlier stage is only trusted while size+mtime
      // still match what that stage observed. This catches a file that finished
      // downloading between hashing and moving, without reading it a third time.
      if (request.sourceSize !== undefined && sourceInfo.size !== request.sourceSize) {
        throw new FsGuardError(
          "SOURCE_CHANGED",
          `Source size changed since it was hashed (${request.sourceSize} -> ${sourceInfo.size}): ${sourceResolved}`,
        );
      }
      if (request.sourceMtimeMs !== undefined && sourceInfo.mtimeMs !== request.sourceMtimeMs) {
        throw new FsGuardError(
          "SOURCE_CHANGED",
          `Source mtime changed since it was hashed: ${sourceResolved}`,
        );
      }
      hashBefore = request.sourceSha256 ?? (await sha256File(sourceResolved));
      sourceSizeBytes = sourceInfo.size;
    }

    const targetResolved = assertInsideRoots(request.targetPath, this.allowedRoots, "target");
    if (targetResolved === sourceResolved) {
      throw new FsGuardError("INVALID_PATH", "Source and target are the same path");
    }
    if (request.targetPath.endsWith("/") || request.targetPath.endsWith("\\")) {
      throw new FsGuardError(
        "INVALID_PATH",
        "Target must be a full path, not a trailing directory separator",
      );
    }
    try {
      const targetInfo = await stat(targetResolved);
      if (entryType === "file" && targetInfo.isDirectory()) {
        throw new FsGuardError("DEST_EXISTS", `Target is an existing directory: ${targetResolved}`);
      }
    } catch (error) {
      if (error instanceof FsGuardError) throw error;
    }

    const dryRun = request.dryRun ?? false;
    const targetRoot = findContainingRoot(targetResolved, this.allowedRoots);
    if (!targetRoot) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Target has no allowed root: ${targetResolved}`);
    }
    await assertNoSymlinkEscape(targetResolved, targetRoot);

    const txId = request.txId ?? newTxId();
    const createdAt = Date.now();

    if (request.strategy === "lifecycle-archive") {
      throw new FsGuardError(
        "INVALID_PATH",
        "lifecycle-archive must resolve to a concrete strategy before fs-guard execution",
      );
    }
    const strategy = request.strategy;
    if (entryType === "directory" && strategy === "hardlink") {
      throw new FsGuardError("INVALID_PATH", "hardlink strategy is not supported for directory entries");
    }
    const isIndexOnly = strategy === "index-only";
    const destination = isIndexOnly
      ? null
      : entryType === "directory"
        ? await uniqueDirectoryDestinationPath(targetResolved)
        : await uniqueDestinationPath(targetResolved);

    const primaryOpType =
      entryType === "directory"
        ? isIndexOnly
          ? "index"
          : strategy === "copy"
            ? "copy-dir"
            : "move-dir"
        : isIndexOnly
          ? "index"
          : strategy;

    const operations: OperationRecord[] = [
      {
        seq: 0,
        type: primaryOpType,
        strategy,
        status: "pending",
        srcPath: sourceResolved,
        ...(destination ? { dstPath: destination } : {}),
        hashBefore,
        createdAt,
      },
    ];

    interface PlannedCompanion {
      seq: number;
      entryType: "file" | "directory";
      strategy: ConcreteSourceStrategy;
      srcPath: string;
      desiredDstPath: string | null;
      hashBefore: string;
    }
    const companions: PlannedCompanion[] = [];
    const targetParent = path.dirname(destination ?? targetResolved);
    const seenCompanions = new Set<string>([sourceResolved]);

    for (const rawCompanion of request.companionPaths ?? []) {
      const companionResolved = assertInsideRoots(rawCompanion, this.allowedSourceRoots, "companion source");
      if (seenCompanions.has(companionResolved)) continue;
      seenCompanions.add(companionResolved);
      const companionRoot = findContainingRoot(companionResolved, this.allowedSourceRoots);
      if (!companionRoot) {
        throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Companion has no allowed root: ${companionResolved}`);
      }
      await assertNoSymlinkEscape(companionResolved, companionRoot);
      const compInfo = await lstat(companionResolved);
      if (compInfo.isSymbolicLink() || (!compInfo.isFile() && !compInfo.isDirectory())) {
        throw new FsGuardError("INVALID_PATH", `Unsupported companion entry: ${companionResolved}`);
      }
      const compKind: "file" | "directory" = compInfo.isDirectory() ? "directory" : "file";
      const compStrategy = compKind === "directory" && strategy === "hardlink" ? "copy" : strategy;
      const compHash =
        compKind === "directory"
          ? (await computeDirectoryManifestDigest(companionResolved)).digest
          : await sha256File(companionResolved);
      const desiredCompDst = isIndexOnly
        ? null
        : compKind === "directory"
          ? await uniqueDirectoryDestinationPath(path.join(targetParent, path.basename(companionResolved)))
          : await uniqueDestinationPath(path.join(targetParent, path.basename(companionResolved)));
      const seq = operations.length;
      const compOpType: OperationRecord["type"] =
        compKind === "directory"
          ? compStrategy === "index-only"
            ? "index"
            : compStrategy === "copy"
              ? "copy-dir"
              : "move-dir"
          : compStrategy === "index-only"
            ? "index"
            : compStrategy;

      operations.push({
        seq,
        type: compOpType,
        strategy: compStrategy,
        status: "pending",
        srcPath: companionResolved,
        ...(desiredCompDst ? { dstPath: desiredCompDst } : {}),
        hashBefore: compHash,
        createdAt,
      });
      companions.push({
        seq,
        entryType: compKind,
        strategy: compStrategy,
        srcPath: companionResolved,
        desiredDstPath: desiredCompDst,
        hashBefore: compHash,
      });
    }

    const record: TransactionRecord = {
      txId,
      createdAt,
      status: dryRun ? "planned" : "pending",
      dryRun,
      ...(request.sourceId ? { sourceId: request.sourceId } : {}),
      ...(request.adapterId ? { adapterId: request.adapterId } : {}),
      ...(request.confidence !== undefined ? { confidence: request.confidence } : {}),
      ...(request.ruleId ? { ruleId: request.ruleId } : {}),
      ...(request.notes ? { notes: request.notes } : {}),
      ...(request.category ? { category: request.category } : {}),
      ...(request.tags?.length ? { tags: request.tags } : {}),
      ...(request.summary ? { summary: request.summary } : {}),
      ...(request.originalName ? { originalName: request.originalName } : {}),
      ...(request.mime ? { mime: request.mime } : {}),
      ...(request.router ? { router: request.router } : {}),
      ...(request.textPreview ? { textPreview: request.textPreview } : {}),
      ...(request.sourceContext ? { sourceContext: request.sourceContext } : {}),
      ...(request.targetDir ? { targetDir: request.targetDir } : {}),
      ...(request.suggestedDir ? { suggestedDir: request.suggestedDir } : {}),
      ...(request.suggestedName ? { suggestedName: request.suggestedName } : {}),
      ...(request.review !== undefined ? { review: request.review } : {}),
      ...(request.tier !== undefined ? { tier: request.tier } : {}),
      ...(request.inputTokens !== undefined ? { inputTokens: request.inputTokens } : {}),
      ...(request.outputTokens !== undefined ? { outputTokens: request.outputTokens } : {}),
      ...(request.cacheReadTokens !== undefined ? { cacheReadTokens: request.cacheReadTokens } : {}),
      ...(request.costUsd !== undefined ? { costUsd: request.costUsd } : {}),
      ...(request.toolCalls !== undefined ? { toolCalls: request.toolCalls } : {}),
      ...(request.latencyMs !== undefined ? { latencyMs: request.latencyMs } : {}),
      operations,
    };

    if (dryRun) {
      return { record, targetPath: destination, dryRun: true };
    }

    this.ledger.createTransaction(record);

    const appliedOps: OperationRecord[] = [];
    const rollbackMoves: Array<{ kind: "file" | "directory"; src: string; dst: string; hash: string }> = [];
    let hardlinkFallbackUsed = false;

    const runSingleOp = async (
      op: OperationRecord,
      kind: "file" | "directory",
      desiredPath: string | null,
    ): Promise<{ dstPath: string | null; hashAfter: string }> => {
      if (op.type === "index" || !desiredPath) {
        return { dstPath: null, hashAfter: op.hashBefore ?? hashBefore };
      }
      const srcPath = op.srcPath;
      if (!srcPath) {
        throw new FsGuardError("OP_FAILED", `Missing source path for operation ${op.seq}`);
      }
      if (kind === "directory") {
        const res =
          op.type === "copy-dir"
            ? await copyDirectoryVerified(srcPath, desiredPath, op.hashBefore)
            : await moveDirectoryVerified(srcPath, desiredPath, op.hashBefore);
        if (op.type === "move-dir") {
          rollbackMoves.push({ kind: "directory", src: srcPath, dst: res.dstPath, hash: res.hash });
          this.recordMutation(srcPath);
        }
        this.recordMutation(res.dstPath);
        return { dstPath: res.dstPath, hashAfter: res.hash };
      }
      const opHashBefore = op.hashBefore;
      if (!opHashBefore) {
        throw new FsGuardError("OP_FAILED", `Missing source hash for operation ${op.seq}`);
      }
      if (op.type === "move") {
        const moved = await moveFileVerified(srcPath, desiredPath, opHashBefore);
        rollbackMoves.push({ kind: "file", src: srcPath, dst: moved.dstPath, hash: moved.hash });
        this.recordMutation(srcPath);
        this.recordMutation(moved.dstPath);
        return { dstPath: moved.dstPath, hashAfter: moved.hash };
      }
      if (op.type === "copy") {
        const copied = await copyFileVerified(srcPath, desiredPath, opHashBefore);
        this.recordMutation(copied.dstPath);
        return { dstPath: copied.dstPath, hashAfter: copied.hash };
      }
      const linked = await hardlinkFileVerified(srcPath, desiredPath, opHashBefore, {
        ...(request.hardlinkFallback ? { fallback: request.hardlinkFallback } : {}),
      });
      if (linked.fallback === "copy") hardlinkFallbackUsed = true;
      this.recordMutation(linked.dstPath);
      return { dstPath: linked.dstPath, hashAfter: linked.hash };
    };

    let failedSeq = 0;
    try {
      const primaryOp = operations[0];
      if (!primaryOp) {
        throw new FsGuardError("OP_FAILED", "Missing primary operation record");
      }
      const primaryResult = await runSingleOp(primaryOp, entryType, destination);
      this.ledger.updateOperation(txId, 0, {
        status: "done",
        ...(primaryResult.dstPath ? { dstPath: primaryResult.dstPath } : {}),
        hashAfter: primaryResult.hashAfter,
        error: null,
      });
      appliedOps.push({
        ...primaryOp,
        status: "done",
        ...(primaryResult.dstPath ? { dstPath: primaryResult.dstPath } : {}),
        hashAfter: primaryResult.hashAfter,
      });

      const finalParent = primaryResult.dstPath ? path.dirname(primaryResult.dstPath) : targetParent;
      for (const comp of companions) {
        failedSeq = comp.seq;
        const op = operations[comp.seq];
        if (!op) {
          throw new FsGuardError("OP_FAILED", `Missing companion operation record ${comp.seq}`);
        }
        const compDesired = isIndexOnly
          ? null
          : comp.entryType === "directory"
            ? await uniqueDirectoryDestinationPath(path.join(finalParent, path.basename(comp.srcPath)))
            : await uniqueDestinationPath(path.join(finalParent, path.basename(comp.srcPath)));
        const compResult = await runSingleOp(op, comp.entryType, compDesired);
        this.ledger.updateOperation(txId, comp.seq, {
          status: "done",
          ...(compResult.dstPath ? { dstPath: compResult.dstPath } : {}),
          hashAfter: compResult.hashAfter,
          error: null,
        });
        appliedOps.push({
          ...op,
          status: "done",
          ...(compResult.dstPath ? { dstPath: compResult.dstPath } : {}),
          hashAfter: compResult.hashAfter,
        });
      }

      const finalPath = primaryResult.dstPath;
      this.ledger.setTransactionStatus(txId, "applied", {
        ...(hardlinkFallbackUsed
          ? {
              notes: [request.notes, "hardlink fallback: verified copy (link unavailable)"]
                .filter(Boolean)
                .join(" | ")
                .slice(0, 1_000),
            }
          : {}),
      });

      if (!request.review) {
        this.ledger.recordFile({
          path: finalPath ?? sourceResolved,
          sha256: hashBefore,
          size: sourceSizeBytes,
          mime: request.mime ?? (entryType === "directory" ? "inode/directory" : "application/octet-stream"),
          ext: entryType === "directory" ? "" : path.extname(sourceResolved).toLowerCase(),
          txId,
          ...(request.sourceId ? { sourceId: request.sourceId } : {}),
          sourcePath: sourceResolved,
          ...(request.sourceContext ? { sourceContext: request.sourceContext } : {}),
          ...(request.category ? { category: request.category } : {}),
          ...(request.tags?.length ? { tags: request.tags } : {}),
          ...(request.summary ? { summary: request.summary } : {}),
          ...(request.originalName ? { originalName: request.originalName } : {}),
        });
      }

      const applied: TransactionRecord = {
        ...record,
        status: "applied",
        operations: appliedOps,
      };
      return { record: applied, targetPath: finalPath, dryRun: false };
    } catch (error) {
      for (const moved of rollbackMoves.reverse()) {
        try {
          if (moved.kind === "directory") {
            await moveDirectoryVerified(moved.dst, moved.src, moved.hash, { allowCollisionSuffix: false });
          } else {
            await moveFileVerified(moved.dst, moved.src, moved.hash, { allowCollisionSuffix: false });
          }
        } catch (rollbackError) {
          // Best-effort rollback on partial failure; error below records full failure state.
          ignoreExpectedError(rollbackError);
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.updateOperation(txId, failedSeq, { status: "failed", error: message });
      this.ledger.setTransactionStatus(txId, "failed", { notes: message });
      throw error;
    }
  }

  /**
   * Explicitly quarantines one confirmed L2 cache entry.
   *
   * The file is SHA-256 verified, moved to
   * `_Trash/<observationDir>/<txId>/`, recorded as a soft-delete transaction,
   * and registered in `cache_observations` for the observation window. `undo`
   * restores it like a normal move, which is why no copy is left behind.
   */
  async quarantineCacheFile(request: QuarantineCacheFileRequest): Promise<QuarantineCacheFileResult> {
    if (request.confirmed !== true) {
      throw new FsGuardError(
        "CACHE_OBSERVATION_CONFIRM_REQUIRED",
        "Cache quarantine requires explicit confirmation (confirmed: true)",
      );
    }
    if (request.sourceContext && request.sourceContext.entryClass !== "cache") {
      throw new FsGuardError(
        "INVALID_PATH",
        `Refusing to quarantine a non-cache entry (${request.sourceContext.entryClass ?? "unclassified"})`,
      );
    }

    const sourceResolved = assertInsideRoots(request.sourcePath, this.allowedSourceRoots, "cache source");
    const sourceRoot = findContainingRoot(sourceResolved, this.allowedSourceRoots);
    if (!sourceRoot) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Cache source has no allowed root: ${sourceResolved}`);
    }
    await assertNoSymlinkEscape(sourceResolved, sourceRoot);
    const sourceInfo = await ensureFile(sourceResolved);
    if (request.expectedSize !== undefined && request.expectedSize !== sourceInfo.size) {
      throw new FsGuardError(
        "SOURCE_CHANGED",
        `Cache file size changed since review (${request.expectedSize} -> ${sourceInfo.size})`,
      );
    }
    if (request.sourceMtimeMs !== undefined && request.sourceMtimeMs !== sourceInfo.mtimeMs) {
      throw new FsGuardError("SOURCE_CHANGED", "Cache file mtime changed since review");
    }

    const hash = await sha256File(sourceResolved);
    if (request.expectedSha256 && request.expectedSha256 !== hash) {
      throw new FsGuardError("HASH_MISMATCH", "Cache file hash does not match the reviewed hash", {
        expected: request.expectedSha256,
        actual: hash,
      });
    }

    const observationDirName = request.observationDirName ?? "cache-observation";
    if (!isSafeRelativePath(observationDirName)) {
      throw new FsGuardError(
        "INVALID_PATH",
        `observationDirName must be a safe relative path: ${observationDirName}`,
      );
    }
    const txId = request.txId ?? newTxId();
    const createdAt = Date.now();
    const observationDays = Math.max(0, request.observationDays ?? 7);
    const releaseAfter = createdAt + Math.round(observationDays * 86_400_000);
    const trashDir = path.join(this.sandboxRoot, this.trashDirName, observationDirName, txId);
    const destination = await uniqueDestinationPath(path.join(trashDir, path.basename(sourceResolved)));
    const targetDir = toPosixPath(path.relative(this.sandboxRoot, trashDir));
    const dryRun = request.dryRun ?? false;

    const operation: OperationRecord = {
      seq: 0,
      type: "soft-delete",
      strategy: "move",
      status: "pending",
      srcPath: sourceResolved,
      dstPath: destination,
      hashBefore: hash,
      createdAt,
    };
    const record: TransactionRecord = {
      txId,
      createdAt,
      status: dryRun ? "planned" : "pending",
      dryRun,
      ...(request.sourceId ? { sourceId: request.sourceId } : {}),
      ...(request.adapterId ? { adapterId: request.adapterId } : {}),
      category: "CacheObservation",
      tags: ["cache", "quarantine"],
      originalName: path.basename(sourceResolved),
      router: "fallback",
      ...(request.sourceContext ? { sourceContext: request.sourceContext } : {}),
      targetDir,
      review: false,
      notes: [
        `cache quarantine: file will be restorable for ${observationDays} day(s)`,
        ...(request.reason ? [`reason: ${request.reason}`] : []),
      ]
        .join(" | ")
        .slice(0, 1_000),
      operations: [operation],
    };

    if (dryRun) {
      return { record, trashPath: destination, hash, releaseAfter, dryRun: true };
    }

    this.ledger.createTransaction(record);
    try {
      await mkdir(trashDir, { recursive: true });
      await assertNoSymlinkEscape(trashDir, this.sandboxRoot);
      const moved = await moveFileVerified(sourceResolved, destination, hash);
      this.ledger.updateOperation(txId, 0, {
        status: "done",
        dstPath: moved.dstPath,
        hashAfter: moved.hash,
        error: null,
      });
      this.ledger.setTransactionStatus(txId, "applied");

      let manifestPath: string | undefined;
      try {
        manifestPath = path.join(trashDir, "manifest.json");
        await writeFile(
          manifestPath,
          JSON.stringify(
            {
              txId,
              createdAt,
              releaseAfter,
              observationDays,
              ...(request.reason ? { reason: request.reason } : {}),
              files: [
                {
                  sourcePath: sourceResolved,
                  trashPath: moved.dstPath,
                  sha256: moved.hash,
                  size: sourceInfo.size,
                  ...(request.sourceId ? { sourceId: request.sourceId } : {}),
                  ...(request.sourceContext ? { sourceContext: request.sourceContext } : {}),
                },
              ],
            },
            null,
            2,
          ),
          "utf8",
        );
      } catch {
        // The transaction and observation row are authoritative; a manifest is
        // a convenience for offline recovery, not a reason to fail the move.
        manifestPath = undefined;
      }

      const observation: CacheObservationRecord = {
        txId,
        sourceIds: request.sourceId ? [request.sourceId] : [],
        observationDir: targetDir,
        ...(manifestPath ? { manifestPath } : {}),
        createdAt,
        releaseAfter,
        status: "observing",
        fileCount: 1,
        totalBytes: sourceInfo.size,
        ...(request.reason ? { notes: request.reason } : {}),
      };
      this.ledger.createCacheObservation(observation);

      // A previous index-only observation pointed at the source path; it is
      // stale once the file moves into the observation trash.
      const indexed = this.ledger.findByPath(sourceResolved);
      if (indexed) this.ledger.removeFileById(indexed.id);

      return {
        record: {
          ...record,
          status: "applied",
          operations: [{ ...operation, status: "done", dstPath: moved.dstPath, hashAfter: moved.hash }],
        },
        trashPath: moved.dstPath,
        hash,
        releaseAfter,
        dryRun: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.updateOperation(txId, 0, { status: "failed", error: message });
      this.ledger.setTransactionStatus(txId, "failed", { notes: message });
      throw error;
    }
  }

  async undo(txId: string, options: UndoOptions = {}): Promise<UndoResult> {
    const record = this.ledger.requireTransaction(txId);
    if (record.dryRun || record.status === "planned") {
      throw new FsGuardError("TX_NOT_UNDOABLE", `Transaction ${txId} was a dry run; nothing to undo`);
    }
    if (record.status === "undone") {
      throw new FsGuardError("TX_ALREADY_UNDONE", `Transaction ${txId} was already undone`);
    }
    if (record.status !== "applied") {
      throw new FsGuardError(
        "TX_NOT_UNDOABLE",
        `Transaction ${txId} is ${record.status} and cannot be undone`,
      );
    }

    const restored: string[] = [];
    const trashed: string[] = [];
    const feedback: FeedbackEvent[] = [];
    const learnFromUndo = !isCacheObservationRecord(record);
    const operations = [...record.operations].sort((a, b) => b.seq - a.seq);

    for (const operation of operations) {
      if (operation.status !== "done") continue;
      if (operation.type === "move" || operation.type === "soft-delete") {
        const original = operation.srcPath;
        const current = operation.dstPath;
        if (!original || !current) {
          throw new FsGuardError(
            "OP_FAILED",
            `${operation.type} operation ${operation.seq} is missing paths`,
          );
        }
        if (!(await pathExists(current))) {
          throw new FsGuardError("OP_FAILED", `Cannot undo: file is missing at ${current}`);
        }
        if (await pathExists(original)) {
          throw new FsGuardError("DEST_EXISTS", `Cannot undo: original path is occupied: ${original}`);
        }
        if (operation.hashAfter) {
          const currentHash = await sha256File(current);
          if (currentHash !== operation.hashAfter) {
            throw new FsGuardError("HASH_MISMATCH", `Cannot undo: ${current} changed after the transaction`);
          }
        }
        const sourceRoot = findContainingRoot(original, this.allowedSourceRoots);
        if (!sourceRoot) {
          throw new FsGuardError(
            "PATH_OUTSIDE_SANDBOX",
            `Cannot undo outside the source allow-list: ${original}`,
          );
        }
        await assertNoSymlinkEscape(original, sourceRoot);
        await mkdir(path.dirname(original), { recursive: true });
        const expectedHash = operation.hashAfter ?? operation.hashBefore ?? (await sha256File(current));
        await moveFileVerified(current, original, expectedHash, {
          allowCollisionSuffix: false,
        });
        if (operation.hashBefore) {
          const restoredHash = await sha256File(original);
          if (restoredHash !== operation.hashBefore) {
            throw new FsGuardError("HASH_MISMATCH", `Restored file hash mismatch at ${original}`);
          }
        }
        restored.push(original);
        if (learnFromUndo && operation.seq === 0) {
          feedback.push(this.undoFeedback(record, operation, options.reason));
        }
      } else if (operation.type === "move-dir") {
        const original = operation.srcPath;
        const current = operation.dstPath;
        if (!original || !current) {
          throw new FsGuardError(
            "OP_FAILED",
            `${operation.type} operation ${operation.seq} is missing paths`,
          );
        }
        if (!(await pathExists(current))) {
          throw new FsGuardError("OP_FAILED", `Cannot undo: directory is missing at ${current}`);
        }
        if (await pathExists(original)) {
          throw new FsGuardError("DEST_EXISTS", `Cannot undo: original path is occupied: ${original}`);
        }
        if (operation.hashAfter) {
          const currentDigest = (await computeDirectoryManifestDigest(current)).digest;
          if (currentDigest !== operation.hashAfter) {
            throw new FsGuardError("HASH_MISMATCH", `Cannot undo: ${current} changed after the transaction`);
          }
        }
        const sourceRoot = findContainingRoot(original, this.allowedSourceRoots);
        if (!sourceRoot) {
          throw new FsGuardError(
            "PATH_OUTSIDE_SANDBOX",
            `Cannot undo outside the source allow-list: ${original}`,
          );
        }
        await assertNoSymlinkEscape(original, sourceRoot);
        await mkdir(path.dirname(original), { recursive: true });
        const expectedHash =
          operation.hashAfter ??
          operation.hashBefore ??
          (await computeDirectoryManifestDigest(current)).digest;
        await moveDirectoryVerified(current, original, expectedHash, {
          allowCollisionSuffix: false,
        });
        if (operation.hashBefore) {
          const restoredDigest = (await computeDirectoryManifestDigest(original)).digest;
          if (restoredDigest !== operation.hashBefore) {
            throw new FsGuardError("HASH_MISMATCH", `Restored directory digest mismatch at ${original}`);
          }
        }
        restored.push(original);
        if (learnFromUndo && operation.seq === 0) {
          feedback.push(this.undoFeedback(record, operation, options.reason));
        }
      } else if (operation.type === "copy" || operation.type === "hardlink") {
        if (operation.dstPath && (await pathExists(operation.dstPath))) {
          const trashPath = await this.softDelete(operation.dstPath, txId);
          trashed.push(trashPath);
        }
        if (learnFromUndo && operation.seq === 0) {
          feedback.push(this.undoFeedback(record, operation, options.reason));
        }
      } else if (operation.type === "copy-dir") {
        if (operation.dstPath && (await pathExists(operation.dstPath))) {
          const trashPath = await this.softDeleteDirectory(operation.dstPath, txId);
          trashed.push(trashPath);
        }
        if (learnFromUndo && operation.seq === 0) {
          feedback.push(this.undoFeedback(record, operation, options.reason));
        }
      }

      this.ledger.updateOperation(txId, operation.seq, { status: "undone", error: null });
    }

    // The files index is a dedupe cache, not an audit log. Rows created by this
    // transaction must disappear with it, otherwise the restored source file is
    // rejected as a duplicate on the next run.
    this.ledger.removeFilesForTransaction(txId);

    const audit: string[] = [];
    if (restored.length) audit.push(`restored: ${restored.join("; ")}`);
    if (trashed.length) audit.push(`undo copies trashed: ${trashed.join("; ")}`);
    if (options.reason) audit.push(`reason: ${options.reason}`);
    this.ledger.setTransactionStatus(txId, "undone", {
      undoneAt: Date.now(),
      ...(audit.length ? { notes: audit.join(" | ").slice(0, 1_000) } : {}),
    });
    this.ledger.markTransactionResolved(txId, { resolution: "undone", resolutionTxId: txId });
    this.ledger.reopenReviewResolvedBy(txId);
    // Cache staging transactions are ordinary moves plus an observation row;
    // undo closes the observation too, so `cache status` stops advertising it.
    this.ledger.markCacheObservationRestored(txId);
    return { record: this.ledger.requireTransaction(txId), restored, trashed, feedback };
  }

  async undoLast(options: UndoOptions = {}): Promise<UndoResult> {
    const record = this.ledger.getLastAppliedTransaction();
    if (!record) {
      throw new FsGuardError("NO_LAST_TX", "No applied transaction to undo");
    }
    return this.undo(record.txId, options);
  }

  /** Converts an operation into a negative, audit-only correction signal. */
  private undoFeedback(
    record: TransactionRecord,
    operation: OperationRecord,
    reason: string | undefined,
  ): FeedbackEvent {
    const originalPath = operation.srcPath ?? operation.dstPath ?? "unknown";
    const predictedPath = operation.dstPath ?? operation.srcPath ?? originalPath;
    const fileName = record.originalName ?? path.basename(originalPath);
    const fileExt = path.extname(fileName).toLowerCase();
    const mime = record.mime ?? "application/octet-stream";
    // A cache quarantine is not a routing decision, so restoring it must not
    // retract a positive archival preference with the same filename shape.
    if (operation.type !== "soft-delete") {
      this.ledger.retractPreferenceForUndo({
        fileName,
        fileExt,
        mime,
        correctedDir: this.routingDir(path.dirname(predictedPath)),
      });
    }
    return this.ledger.recordFeedback({
      kind: "undo",
      txId: record.txId,
      ...(record.sourceId ? { sourceId: record.sourceId } : {}),
      fileName,
      fileExt,
      mime,
      ...(operation.hashBefore ? { sha256: operation.hashBefore } : {}),
      predictedDir: this.routingDir(path.dirname(predictedPath)),
      predictedPath,
      correctedDir: this.routingDir(path.dirname(originalPath)),
      correctedPath: originalPath,
      ...(record.category ? { category: record.category } : {}),
      ...(record.tags?.length ? { tags: record.tags } : {}),
      ...(record.summary ? { summary: record.summary } : {}),
      ...(reason ? { reason } : {}),
      learnable: false,
    });
  }

  /** Sandbox-relative directory for feedback; absolute paths stay in audit fields. */
  private routingDir(absoluteDir: string): string {
    if (isInsideRoot(this.sandboxRoot, absoluteDir)) {
      return toPosixPath(path.relative(this.sandboxRoot, absoluteDir)) || ".";
    }
    return toPosixPath(absoluteDir);
  }

  /**
   * Non-destructive deletion: only moves the file into `<root>/_Trash/<txId>/`.
   * Returns the trash path. There is deliberately no hard-delete API.
   */
  async softDelete(filePath: string, txId: string): Promise<string> {
    const trashAllowed = [...this.allowedRoots, ...this.allowedSourceRoots];
    const resolved = assertInsideRoots(filePath, trashAllowed, "trash source");
    const root = findContainingRoot(resolved, this.allowedRoots) ?? this.sandboxRoot;
    const trashRoot = path.join(root, this.trashDirName);
    if (isInsideRoot(trashRoot, resolved)) {
      throw new FsGuardError("INVALID_PATH", `File is already inside the trash: ${resolved}`);
    }
    await ensureFile(resolved);
    const hash = await sha256File(resolved);
    const trashDir = path.join(trashRoot, txId);
    await mkdir(trashDir, { recursive: true });
    await assertNoSymlinkEscape(trashDir, root);
    const moved = await moveFileVerified(resolved, path.join(trashDir, path.basename(resolved)), hash);
    return moved.dstPath;
  }

  /**
   * Non-destructive directory deletion into `<root>/_Trash/<txId>/`.
   */
  async softDeleteDirectory(dirPath: string, txId: string): Promise<string> {
    const trashAllowed = [...this.allowedRoots, ...this.allowedSourceRoots];
    const resolved = assertInsideRoots(dirPath, trashAllowed, "trash source");
    const root = findContainingRoot(resolved, this.allowedRoots) ?? this.sandboxRoot;
    const trashRoot = path.join(root, this.trashDirName);
    if (isInsideRoot(trashRoot, resolved)) {
      throw new FsGuardError("INVALID_PATH", `Directory is already inside the trash: ${resolved}`);
    }
    await ensureDirectory(resolved);
    const manifest = await computeDirectoryManifestDigest(resolved);
    const trashDir = path.join(trashRoot, txId);
    await mkdir(trashDir, { recursive: true });
    await assertNoSymlinkEscape(trashDir, root);
    const moved = await moveDirectoryVerified(
      resolved,
      path.join(trashDir, path.basename(resolved)),
      manifest.digest,
    );
    return moved.dstPath;
  }

  /**
   * Moves a Tier-0 duplicate download (and any companion directory) into `_Trash/<txId>/`
   * as an undoable `soft-delete` transaction.
   */
  async trashDuplicate(request: {
    sourcePath: string;
    existingPath: string;
    entryType?: "file" | "directory";
    companionPaths?: string[];
    sourceId?: string;
    adapterId?: string;
    sha256: string;
    mime?: string;
    notes?: string;
    dryRun?: boolean;
  }): Promise<ExecuteResult> {
    const entryType = request.entryType ?? "file";
    const sourceResolved = assertInsideRoots(request.sourcePath, this.allowedSourceRoots, "source");
    const sourceRoot = findContainingRoot(sourceResolved, this.allowedSourceRoots);
    if (!sourceRoot) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Source has no allowed root: ${sourceResolved}`);
    }
    await assertNoSymlinkEscape(sourceResolved, sourceRoot);

    const root = findContainingRoot(sourceResolved, this.allowedRoots) ?? this.sandboxRoot;
    const trashRoot = path.join(root, this.trashDirName);
    if (isInsideRoot(trashRoot, sourceResolved)) {
      throw new FsGuardError("INVALID_PATH", `Source is already inside the trash: ${sourceResolved}`);
    }

    const txId = newTxId();
    const createdAt = Date.now();
    const trashDir = path.join(trashRoot, txId);
    const desiredPrimary = path.join(trashDir, path.basename(sourceResolved));
    const dryRun = request.dryRun ?? false;

    // Always store the hash of the bytes actually moved. The caller's Tier-0
    // hash is a dedupe hint and can be stale (or deliberately synthetic in a
    // replay), but undo must compare against the real trashed content.
    const hashBefore =
      entryType === "directory"
        ? (await computeDirectoryManifestDigest(sourceResolved)).digest
        : (await ensureFile(sourceResolved), await sha256File(sourceResolved));

    const operations: OperationRecord[] = [
      {
        seq: 0,
        type: entryType === "directory" ? "move-dir" : "soft-delete",
        strategy: "move",
        status: dryRun ? "pending" : "pending",
        srcPath: sourceResolved,
        dstPath: desiredPrimary,
        hashBefore,
        createdAt,
      },
    ];

    const companionEntries: Array<{
      seq: number;
      kind: "file" | "directory";
      src: string;
      dst: string;
      hash: string;
    }> = [];
    for (const rawCompanion of request.companionPaths ?? []) {
      const compResolved = assertInsideRoots(rawCompanion, this.allowedSourceRoots, "companion source");
      const compInfo = await lstat(compResolved);
      const compKind: "file" | "directory" = compInfo.isDirectory() ? "directory" : "file";
      const compHash =
        compKind === "directory"
          ? (await computeDirectoryManifestDigest(compResolved)).digest
          : await sha256File(compResolved);
      const desiredComp = path.join(trashDir, path.basename(compResolved));
      const seq = operations.length;
      operations.push({
        seq,
        type: compKind === "directory" ? "move-dir" : "soft-delete",
        strategy: "move",
        status: "pending",
        srcPath: compResolved,
        dstPath: desiredComp,
        hashBefore: compHash,
        createdAt,
      });
      companionEntries.push({ seq, kind: compKind, src: compResolved, dst: desiredComp, hash: compHash });
    }

    const record: TransactionRecord = {
      txId,
      createdAt,
      status: dryRun ? "planned" : "pending",
      dryRun,
      ...(request.sourceId ? { sourceId: request.sourceId } : {}),
      ...(request.adapterId ? { adapterId: request.adapterId } : {}),
      ...(request.mime ? { mime: request.mime } : {}),
      originalName: path.basename(sourceResolved),
      category: "Duplicates",
      notes: request.notes ?? `duplicate content already archived at ${request.existingPath}`,
      tier: 0,
      targetDir: this.trashDirName,
      review: false,
      operations,
    };

    if (dryRun) {
      return { record, targetPath: desiredPrimary, dryRun: true };
    }

    this.ledger.createTransaction(record);
    const appliedOps: OperationRecord[] = [];
    try {
      const primaryTrash =
        entryType === "directory"
          ? await this.softDeleteDirectory(sourceResolved, txId)
          : await this.softDelete(sourceResolved, txId);
      this.ledger.updateOperation(txId, 0, {
        status: "done",
        dstPath: primaryTrash,
        hashAfter: hashBefore,
        error: null,
      });
      const primaryOp = operations[0];
      if (!primaryOp) {
        throw new FsGuardError("OP_FAILED", "Missing primary trash operation record");
      }
      appliedOps.push({
        ...primaryOp,
        status: "done",
        dstPath: primaryTrash,
        hashAfter: hashBefore,
      });

      for (const comp of companionEntries) {
        const compTrash =
          comp.kind === "directory"
            ? await this.softDeleteDirectory(comp.src, txId)
            : await this.softDelete(comp.src, txId);
        this.ledger.updateOperation(txId, comp.seq, {
          status: "done",
          dstPath: compTrash,
          hashAfter: comp.hash,
          error: null,
        });
        const compOp = operations[comp.seq];
        if (!compOp) {
          throw new FsGuardError("OP_FAILED", `Missing companion trash operation record ${comp.seq}`);
        }
        appliedOps.push({
          ...compOp,
          status: "done",
          dstPath: compTrash,
          hashAfter: comp.hash,
        });
      }

      this.ledger.setTransactionStatus(txId, "applied");
      return {
        record: { ...record, status: "applied", operations: appliedOps },
        targetPath: primaryTrash,
        dryRun: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.setTransactionStatus(txId, "failed", { notes: message });
      throw error;
    }
  }

  async previewTarget(targetPath: string): Promise<string> {
    const resolved = assertInsideRoots(targetPath, this.allowedRoots, "target");
    return uniqueDestinationPath(resolved);
  }
}
