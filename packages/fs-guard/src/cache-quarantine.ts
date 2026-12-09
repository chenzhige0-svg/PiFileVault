import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  isSafeRelativePath,
  toPosixPath,
  type CacheObservationRecord,
  type OperationRecord,
  type TransactionRecord,
} from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import type { QuarantineCacheFileRequest, QuarantineCacheFileResult } from "./executor-types.js";
import { ensureFile, moveFileVerified } from "./fs-ops.js";
import { sha256File } from "./hash.js";
import type { Ledger } from "./ledger/ledger.js";
import {
  assertInsideRoots,
  assertNoSymlinkEscape,
  findContainingRoot,
  uniqueDestinationPath,
} from "./paths.js";

export async function quarantineCacheFile(
  request: QuarantineCacheFileRequest,
  guard: {
    ledger: Ledger;
    allowedSourceRoots: string[];
    sandboxRoot: string;
    trashDirName: string;
    newTxId: () => string;
  },
): Promise<QuarantineCacheFileResult> {
  const { ledger, allowedSourceRoots, sandboxRoot, trashDirName, newTxId } = guard;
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

  const sourceResolved = assertInsideRoots(request.sourcePath, allowedSourceRoots, "cache source");
  const sourceRoot = findContainingRoot(sourceResolved, allowedSourceRoots);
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
  const trashDir = path.join(sandboxRoot, trashDirName, observationDirName, txId);
  const destination = await uniqueDestinationPath(path.join(trashDir, path.basename(sourceResolved)));
  const targetDir = toPosixPath(path.relative(sandboxRoot, trashDir));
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

  ledger.createTransaction(record);
  try {
    await mkdir(trashDir, { recursive: true });
    await assertNoSymlinkEscape(trashDir, sandboxRoot);
    const moved = await moveFileVerified(sourceResolved, destination, hash);
    ledger.updateOperation(txId, 0, {
      status: "done",
      dstPath: moved.dstPath,
      hashAfter: moved.hash,
      error: null,
    });
    ledger.setTransactionStatus(txId, "applied");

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
    ledger.createCacheObservation(observation);

    // A previous index-only observation pointed at the source path; it is
    // stale once the file moves into the observation trash.
    const indexed = ledger.findByPath(sourceResolved);
    if (indexed) ledger.removeFileById(indexed.id);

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
    ledger.updateOperation(txId, 0, { status: "failed", error: message });
    ledger.setTransactionStatus(txId, "failed", { notes: message });
    throw error;
  }
}
