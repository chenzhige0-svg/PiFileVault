import { randomBytes } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import type { FeedbackEvent, OperationRecord, SourceStrategy, TransactionRecord } from "@pifv/shared";
import { isInsideRoot, toPosixPath } from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import {
  copyFileVerified,
  ensureFile,
  hardlinkFileVerified,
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
  targetDir?: string;
  suggestedDir?: string;
  review?: boolean;
  /**
   * Hash computed earlier in the pipeline. Supplying it avoids a second full
   * read; the move/copy/hardlink verification still re-hashes the destination.
   */
  sourceSha256?: string;
  /** Size/mtime observed when `sourceSha256` was computed. */
  sourceSize?: number;
  sourceMtimeMs?: number;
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

function newTxId(): string {
  return `tx_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export class FileExecutor {
  private readonly ledger: Ledger;
  private readonly allowedRoots: string[];
  private readonly allowedSourceRoots: string[];
  private readonly sandboxRoot: string;
  private readonly trashDirName: string;

  constructor(options: FileExecutorOptions) {
    if (options.allowedRoots.length === 0) {
      throw new FsGuardError("INVALID_PATH", "FileExecutor needs at least one allowed root");
    }
    this.ledger = options.ledger;
    this.allowedRoots = options.allowedRoots.map((root) => path.resolve(root));
    this.allowedSourceRoots = (options.allowedSourceRoots ?? options.allowedRoots).map((root) => path.resolve(root));
    this.sandboxRoot = path.resolve(options.sandboxRoot ?? this.allowedRoots[0]!);
    this.trashDirName = options.trashDirName ?? "_Trash";
  }

  async execute(request: ExecuteFileRequest): Promise<ExecuteResult> {
    const sourceResolved = assertInsideRoots(request.sourcePath, this.allowedSourceRoots, "source");
    const sourceRoot = findContainingRoot(sourceResolved, this.allowedSourceRoots);
    if (!sourceRoot) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Source has no allowed root: ${sourceResolved}`);
    }
    await assertNoSymlinkEscape(sourceResolved, sourceRoot);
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

    const targetResolved = assertInsideRoots(request.targetPath, this.allowedRoots, "target");
    if (targetResolved === sourceResolved) {
      throw new FsGuardError("INVALID_PATH", "Source and target are the same path");
    }
    if (request.targetPath.endsWith("/") || request.targetPath.endsWith("\\")) {
      throw new FsGuardError("INVALID_PATH", "Target must be a full file path, not a directory");
    }
    try {
      const targetInfo = await stat(targetResolved);
      if (targetInfo.isDirectory()) {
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

    const hashBefore = request.sourceSha256 ?? (await sha256File(sourceResolved));
    const txId = request.txId ?? newTxId();
    const createdAt = Date.now();

    const isIndexOnly = request.strategy === "index-only";
    const destination = isIndexOnly ? null : await uniqueDestinationPath(targetResolved);

    const operation: OperationRecord = {
      seq: 0,
      type: request.strategy === "index-only" ? "index" : request.strategy,
      strategy: request.strategy,
      status: "pending",
      srcPath: sourceResolved,
      ...(destination ? { dstPath: destination } : {}),
      hashBefore,
      createdAt,
    };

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
      ...(request.targetDir ? { targetDir: request.targetDir } : {}),
      ...(request.suggestedDir ? { suggestedDir: request.suggestedDir } : {}),
      ...(request.review !== undefined ? { review: request.review } : {}),
      operations: [operation],
    };

    if (dryRun) {
      return { record, targetPath: destination, dryRun: true };
    }

    this.ledger.createTransaction(record);

    try {
      let finalPath: string | null = null;
      // Every verified write already hashes the destination, so `hashAfter`
      // comes from the operation result instead of triggering another read.
      let hashAfter = hashBefore;
      if (request.strategy === "move") {
        const moved = await moveFileVerified(sourceResolved, targetResolved, hashBefore);
        finalPath = moved.dstPath;
        hashAfter = moved.hash;
      } else if (request.strategy === "copy") {
        const copied = await copyFileVerified(sourceResolved, targetResolved, hashBefore);
        finalPath = copied.dstPath;
        hashAfter = copied.hash;
      } else if (request.strategy === "hardlink") {
        const linked = await hardlinkFileVerified(sourceResolved, targetResolved, hashBefore);
        finalPath = linked.dstPath;
        hashAfter = linked.hash;
      }

      this.ledger.updateOperation(txId, 0, {
        status: "done",
        ...(finalPath ? { dstPath: finalPath } : {}),
        hashAfter,
        error: null,
      });
      this.ledger.setTransactionStatus(txId, "applied");
      this.ledger.recordFile({
        path: finalPath ?? sourceResolved,
        sha256: hashBefore,
        size: sourceInfo.size,
        mime: request.mime ?? "application/octet-stream",
        ext: path.extname(sourceResolved).toLowerCase(),
        txId,
        ...(request.category ? { category: request.category } : {}),
        ...(request.tags?.length ? { tags: request.tags } : {}),
        ...(request.summary ? { summary: request.summary } : {}),
        ...(request.originalName ? { originalName: request.originalName } : {}),
      });

      const applied: TransactionRecord = {
        ...record,
        status: "applied",
        operations: [{ ...operation, status: "done", ...(finalPath ? { dstPath: finalPath } : {}), hashAfter }],
      };
      return { record: applied, targetPath: finalPath, dryRun: false };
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
      throw new FsGuardError("TX_NOT_UNDOABLE", `Transaction ${txId} is ${record.status} and cannot be undone`);
    }

    const restored: string[] = [];
    const trashed: string[] = [];
    const feedback: FeedbackEvent[] = [];
    const operations = [...record.operations].sort((a, b) => b.seq - a.seq);

    for (const operation of operations) {
      if (operation.status !== "done") continue;
      if (operation.type === "move") {
        const original = operation.srcPath;
        const current = operation.dstPath;
        if (!original || !current) {
          throw new FsGuardError("OP_FAILED", `Move operation ${operation.seq} is missing paths`);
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
          throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Cannot undo outside the source allow-list: ${original}`);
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
        feedback.push(this.undoFeedback(record, operation, options.reason));
      } else if (operation.type === "copy" || operation.type === "hardlink") {
        if (operation.dstPath && (await pathExists(operation.dstPath))) {
          const trashPath = await this.softDelete(operation.dstPath, txId);
          trashed.push(trashPath);
        }
        feedback.push(this.undoFeedback(record, operation, options.reason));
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
    this.ledger.retractPreferenceForUndo({
      fileName,
      fileExt,
      mime,
      correctedDir: this.routingDir(path.dirname(predictedPath)),
    });
    return this.ledger.recordFeedback({
      kind: "undo",
      txId: record.txId,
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
    const resolved = assertInsideRoots(filePath, this.allowedRoots, "trash source");
    const root = findContainingRoot(resolved, this.allowedRoots);
    if (!root) {
      throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `No allowed root for ${resolved}`);
    }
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

  async previewTarget(targetPath: string): Promise<string> {
    const resolved = assertInsideRoots(targetPath, this.allowedRoots, "target");
    return uniqueDestinationPath(resolved);
  }
}
