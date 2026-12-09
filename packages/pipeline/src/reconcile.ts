import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

import {
  categoryFromTargetDir,
  ignoreExpectedError,
  isInsideRoot,
  joinUnderRoot,
  sandboxPaths,
  toPosixPath,
  type LoadedConfig,
} from "@pifv/shared";
import { pathExists, sha256File, type FileExecutor, type FileIndexRow, type Ledger } from "@pifv/fs-guard";

import type { LearningService, PromotedRule } from "./learning.js";
import { mimeFromFileName } from "./mime.js";
import { pruneL2DeadLinks } from "./reconcile-l2.js";
import { collectFilesUnder, pathKey } from "./reconcile-fs.js";

export interface ReconcileChange {
  kind: "review_moved" | "workspace_moved" | "review_trashed" | "index_pruned" | "source_pruned";
  from: string;
  to?: string;
  txId?: string;
}

export interface ReconcileReport {
  dryRun: boolean;
  changes: ReconcileChange[];
  promoted: PromotedRule[];
}

/**
 * Reconciles manual File Explorer drags (`_Review` -> `Workspace/**`,
 * `Workspace/A` -> `Workspace/B`, or deletes into `_Trash`) against the SQLite
 * ledger and turns manual corrections into learning signals.
 */
export class VaultReconciler {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly learning: LearningService;
  private readonly executor?: FileExecutor;
  private running?: Promise<ReconcileReport>;

  constructor(deps: {
    config: LoadedConfig;
    ledger: Ledger;
    learning: LearningService;
    executor?: FileExecutor;
  }) {
    this.config = deps.config;
    this.ledger = deps.ledger;
    this.learning = deps.learning;
    if (deps.executor) this.executor = deps.executor;
  }

  async reconcile(
    options: { dryRun?: boolean; sourcePaths?: string[]; promote?: boolean } = {},
  ): Promise<ReconcileReport> {
    if (this.running) return this.running;
    this.running = this.doReconcile(options).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async doReconcile(options: {
    dryRun?: boolean;
    sourcePaths?: string[];
    promote?: boolean;
  }): Promise<ReconcileReport> {
    const dryRun = options.dryRun ?? false;
    const executor = this.executor;
    if (
      options.sourcePaths?.length &&
      executor &&
      options.sourcePaths.every((candidate) => executor.wasRecentlyMutated(candidate))
    ) {
      return { dryRun, changes: [], promoted: [] };
    }

    const sandboxRoot = this.config.agent.sandbox.root;
    const workspaceRoot = joinUnderRoot(sandboxRoot, this.config.agent.sandbox.workspaceDir);
    const reviewRoot = joinUnderRoot(sandboxRoot, this.config.agent.sandbox.reviewDir);
    const trashRoot = joinUnderRoot(sandboxRoot, this.config.agent.sandbox.trashDir);

    const indexedFiles = this.ledger.listFilesForReconciliation(50_000);
    const indexOnlySources = this.config.sources.sources.filter(
      (source) => source.enabled && source.kind === "l2" && source.strategy === "index-only",
    );
    const knownWorkspaceKeys = new Set<string>();
    const missingFiles: FileIndexRow[] = [];
    const missingSourceFiles: FileIndexRow[] = [];

    for (const row of indexedFiles) {
      const owningSource = indexOnlySources
        .filter((source) => isInsideRoot(source.root, row.path))
        .sort((left, right) => path.resolve(right.root).length - path.resolve(left.root).length)[0];
      if (owningSource) {
        if (await pathExists(row.path)) continue;
        missingSourceFiles.push(row);
        continue;
      }
      if (!isInsideRoot(workspaceRoot, row.path)) continue;
      knownWorkspaceKeys.add(pathKey(row.path));
      if (!(await pathExists(row.path))) {
        missingFiles.push(row);
      }
    }

    const pendingReviews = this.ledger.listReviewTransactions(1_000);
    const missingReviews: Array<{
      tx: (typeof pendingReviews)[number];
      currentPath: string;
      hash: string;
    }> = [];

    for (const tx of pendingReviews) {
      const op =
        tx.operations.find((entry) => entry.seq === 0 && entry.dstPath) ??
        tx.operations.find((entry) => entry.dstPath);
      const currentPath = op?.dstPath;
      if (!currentPath || !isInsideRoot(reviewRoot, currentPath)) continue;
      if (op.type === "move-dir") continue;
      if (await pathExists(currentPath)) continue;
      const hash = op.hashAfter ?? op.hashBefore;
      if (!hash) continue;
      missingReviews.push({ tx, currentPath, hash });
    }

    if (missingReviews.length === 0 && missingFiles.length === 0 && missingSourceFiles.length === 0) {
      return { dryRun, changes: [], promoted: [] };
    }

    const missingReviewByHash = new Map<string, (typeof missingReviews)[number][]>();
    for (const entry of missingReviews) {
      const bucket = missingReviewByHash.get(entry.hash) ?? [];
      bucket.push(entry);
      missingReviewByHash.set(entry.hash, bucket);
    }

    const missingFileByHashSize = new Map<string, FileIndexRow[]>();
    for (const row of missingFiles) {
      const key = `${row.sha256}:${row.size}`;
      const bucket = missingFileByHashSize.get(key) ?? [];
      bucket.push(row);
      missingFileByHashSize.set(key, bucket);
    }

    const untrackedWorkspaceFiles: Array<{ path: string; size: number; sha256: string }> = [];
    const workspaceFiles = await collectFilesUnder(workspaceRoot);
    for (const filePath of workspaceFiles) {
      if (knownWorkspaceKeys.has(pathKey(filePath))) continue;
      if (this.executor?.wasRecentlyMutated(filePath)) continue;
      try {
        const info = await stat(filePath);
        if (!info.isFile()) continue;
        const sha256 = await sha256File(filePath);
        untrackedWorkspaceFiles.push({ path: filePath, size: info.size, sha256 });
      } catch (statError) {
        // ignore transient/unreadable files during manual drag
        ignoreExpectedError(statError);
      }
    }

    const changes: ReconcileChange[] = [];
    const matchedReviewTxIds = new Set<string>();
    const matchedFileIds = new Set<number>();
    let recordedLearnableFeedback = false;

    for (const found of untrackedWorkspaceFiles) {
      const reviewQueue = missingReviewByHash.get(found.sha256);
      const reviewHit = reviewQueue?.find((entry) => !matchedReviewTxIds.has(entry.tx.txId));
      if (reviewHit) {
        matchedReviewTxIds.add(reviewHit.tx.txId);
        const correctedDir = toPosixPath(path.relative(sandboxRoot, path.dirname(found.path)));
        const predictedDir =
          reviewHit.tx.suggestedDir ??
          toPosixPath(path.relative(sandboxRoot, path.dirname(reviewHit.currentPath)));
        const mime = reviewHit.tx.mime ?? mimeFromFileName(found.path);
        const originalName = reviewHit.tx.originalName ?? path.basename(reviewHit.currentPath);
        const op0 = reviewHit.tx.operations.find((entry) => entry.seq === 0);

        if (!dryRun) {
          this.ledger.recordFile({
            path: found.path,
            sha256: found.sha256,
            size: found.size,
            mime,
            ext: path.extname(found.path).toLowerCase(),
            txId: reviewHit.tx.txId,
            ...(reviewHit.tx.sourceId ? { sourceId: reviewHit.tx.sourceId } : {}),
            ...(op0?.srcPath ? { sourcePath: op0.srcPath } : {}),
            ...(reviewHit.tx.sourceContext ? { sourceContext: reviewHit.tx.sourceContext } : {}),
            category: categoryFromTargetDir(correctedDir),
            ...(reviewHit.tx.tags?.length ? { tags: reviewHit.tx.tags } : {}),
            ...(reviewHit.tx.summary ? { summary: reviewHit.tx.summary } : {}),
            originalName,
          });
          this.ledger.recordFeedback({
            kind: "manual_move",
            txId: reviewHit.tx.txId,
            ...(reviewHit.tx.sourceId ? { sourceId: reviewHit.tx.sourceId } : {}),
            ...(reviewHit.tx.sourceContext?.software
              ? { software: reviewHit.tx.sourceContext.software }
              : {}),
            ...(reviewHit.tx.sourceContext?.channelOrProject
              ? { channelOrProject: reviewHit.tx.sourceContext.channelOrProject }
              : {}),
            fileName: originalName,
            fileExt: path.extname(originalName).toLowerCase(),
            mime,
            size: found.size,
            sha256: found.sha256,
            predictedDir,
            predictedPath: reviewHit.currentPath,
            correctedDir,
            correctedPath: found.path,
            category: categoryFromTargetDir(correctedDir),
            tags: reviewHit.tx.tags ?? [],
            ...(reviewHit.tx.summary ? { summary: reviewHit.tx.summary } : {}),
            reason: "manual Explorer move from _Review",
            learnable: true,
          });
          this.ledger.markTransactionResolved(reviewHit.tx.txId, { resolution: "moved" });
        }
        recordedLearnableFeedback = true;
        changes.push({
          kind: "review_moved",
          from: reviewHit.currentPath,
          to: found.path,
          txId: reviewHit.tx.txId,
        });
        continue;
      }

      const fileQueue = missingFileByHashSize.get(`${found.sha256}:${found.size}`);
      const fileHit = fileQueue?.find((row) => !matchedFileIds.has(row.id));
      if (fileHit) {
        matchedFileIds.add(fileHit.id);
        const oldDir = toPosixPath(path.relative(sandboxRoot, path.dirname(fileHit.path)));
        const newDir = toPosixPath(path.relative(sandboxRoot, path.dirname(found.path)));
        const category = categoryFromTargetDir(newDir);
        const dirChanged = oldDir.toLowerCase() !== newDir.toLowerCase();

        if (!dryRun) {
          this.ledger.updateFilePath(fileHit.id, found.path, dirChanged ? category : undefined);
          if (dirChanged) {
            this.ledger.recordFeedback({
              kind: "manual_move",
              ...(fileHit.lastTxId ? { txId: fileHit.lastTxId } : {}),
              ...(fileHit.sourceId ? { sourceId: fileHit.sourceId } : {}),
              ...(fileHit.sourceContext?.software ? { software: fileHit.sourceContext.software } : {}),
              ...(fileHit.sourceContext?.channelOrProject
                ? { channelOrProject: fileHit.sourceContext.channelOrProject }
                : {}),
              fileName: fileHit.originalName ?? path.basename(found.path),
              fileExt: path.extname(found.path).toLowerCase(),
              mime: fileHit.mime,
              size: found.size,
              sha256: found.sha256,
              predictedDir: oldDir,
              predictedPath: fileHit.path,
              correctedDir: newDir,
              correctedPath: found.path,
              category,
              tags: fileHit.tags,
              ...(fileHit.summary ? { summary: fileHit.summary } : {}),
              reason: "manual Explorer move inside Workspace",
              learnable: true,
            });
          }
        }
        if (dirChanged) recordedLearnableFeedback = true;
        changes.push({
          kind: "workspace_moved",
          from: fileHit.path,
          to: found.path,
          ...(fileHit.lastTxId ? { txId: fileHit.lastTxId } : {}),
        });
      }
    }

    // Check remaining missing _Review items against _Trash
    const remainingMissingReviews = missingReviews.filter((entry) => !matchedReviewTxIds.has(entry.tx.txId));
    if (remainingMissingReviews.length > 0 && (await pathExists(trashRoot))) {
      const trashFiles = await collectFilesUnder(trashRoot, 5_000);
      const byHash = new Map<string, string>();
      for (const trashPath of trashFiles) {
        try {
          const info = await stat(trashPath);
          if (!info.isFile()) continue;
          const h = await sha256File(trashPath);
          byHash.set(h, trashPath);
        } catch (hashError) {
          // ignore
          ignoreExpectedError(hashError);
        }
      }
      for (const entry of remainingMissingReviews) {
        const trashedTo = byHash.get(entry.hash);
        if (!trashedTo) continue;
        if (!dryRun) {
          this.ledger.markTransactionResolved(entry.tx.txId, { resolution: "moved" });
        }
        changes.push({
          kind: "review_trashed",
          from: entry.currentPath,
          to: trashedTo,
          txId: entry.tx.txId,
        });
      }
    }

    // Prune stale missing Workspace rows that vanished completely (deleted externally).
    for (const row of missingFiles) {
      if (matchedFileIds.has(row.id)) continue;
      if (!dryRun) {
        this.ledger.removeFileById(row.id);
      }
      changes.push({
        kind: "index_pruned",
        from: row.path,
        ...(row.lastTxId ? { txId: row.lastTxId } : {}),
      });
    }

    await pruneL2DeadLinks({
      ledger: this.ledger,
      indexOnlySources,
      missingSourceFiles,
      dryRun,
      changes,
    });

    let promoted: PromotedRule[] = [];
    if (!dryRun && recordedLearnableFeedback && options.promote !== false) {
      promoted = await this.learning.promote().catch(() => []);
    }

    return { dryRun, changes, promoted };
  }
}

export interface SandboxMonitorOptions {
  config: LoadedConfig;
  reconciler: VaultReconciler;
  dryRun?: boolean;
  debounceMs?: number;
  promote?: boolean;
  reconcileOnStart?: boolean;
  onReconcile?: (report: ReconcileReport) => void | Promise<void>;
  onError?: (error: Error) => void;
}

export interface SandboxMonitorHandle {
  close: () => Promise<void>;
}

/**
 * Watches `Workspace`, `_Review`, and `_Trash` with a debounced trigger so
 * manual Explorer moves/deletions reconcile into the SQLite ledger and
 * trigger preference/rule learning automatically.
 */
export async function startSandboxMonitor(options: SandboxMonitorOptions): Promise<SandboxMonitorHandle> {
  const paths = sandboxPaths(options.config.agent);
  const watchRoots = [paths.workspace, paths.review, paths.trash];
  const debounceMs = Math.max(100, options.debounceMs ?? 600);
  const dryRun = options.dryRun ?? options.config.agent.dryRun;

  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let rerunRequested = false;
  const changedPaths = new Set<string>();
  const watchers: FSWatcher[] = [];

  const runFlush = async (): Promise<void> => {
    if (closed) return;
    if (running) {
      rerunRequested = true;
      return;
    }
    const batch = [...changedPaths];
    changedPaths.clear();
    const task = (async () => {
      try {
        const report = await options.reconciler.reconcile({
          dryRun,
          ...(batch.length > 0 ? { sourcePaths: batch } : {}),
          ...(options.promote !== undefined ? { promote: options.promote } : {}),
        });
        if (options.onReconcile && (report.changes.length > 0 || report.promoted.length > 0)) {
          await options.onReconcile(report);
        }
      } catch (error) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    running = task;
    try {
      await task;
    } finally {
      running = undefined;
      if (!closed && rerunRequested) {
        rerunRequested = false;
        void runFlush();
      }
    }
  };

  const scheduleFlush = (changed?: string): void => {
    if (closed) return;
    if (changed) changedPaths.add(changed);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void runFlush();
    }, debounceMs);
    timer.unref();
  };

  for (const rootDir of watchRoots) {
    if (!(await pathExists(rootDir))) continue;
    const attach = (recursive: boolean): FSWatcher => {
      const watcher = watch(rootDir, { recursive }, (_eventType, filename) => {
        const rel = typeof filename === "string" ? filename : filename ? String(filename) : "";
        if (rel) {
          const base = path.basename(rel);
          if (base.startsWith(".")) return;
          scheduleFlush(path.resolve(rootDir, rel));
        } else {
          scheduleFlush();
        }
      });
      watcher.on("error", (error) => {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
      return watcher;
    };

    try {
      watchers.push(attach(true));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
        watchers.push(attach(false));
      } else {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  if (options.reconcileOnStart) {
    try {
      const report = await options.reconciler.reconcile({
        dryRun,
        ...(options.promote !== undefined ? { promote: options.promote } : {}),
      });
      if (options.onReconcile && (report.changes.length > 0 || report.promoted.length > 0)) {
        await options.onReconcile(report);
      }
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  return {
    close: async () => {
      closed = true;
      rerunRequested = false;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch (closeError) {
          // ignore watcher shutdown failures
          ignoreExpectedError(closeError);
        }
      }
      watchers.length = 0;
      if (running) {
        await running;
      }
    },
  };
}
