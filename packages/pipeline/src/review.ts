import path from "node:path";

import {
  categoryFromTargetDir,
  isInsideRoot,
  isSafeRelativePath,
  isWorkspaceTargetDir,
  joinUnderRoot,
  toPosixPath,
  type FeedbackEvent,
  type LoadedConfig,
} from "@pifv/shared";
import { FsGuardError, type FileExecutor, type Ledger, pathExists } from "@pifv/fs-guard";

import type { LearningService, PromotedRule } from "./learning.js";
import { mimeFromFileName } from "./mime.js";

export interface ReviewItem {
  txId: string;
  createdAt: number;
  currentPath: string;
  exists: boolean;
  originalName: string;
  mime: string;
  category?: string;
  confidence?: number;
  suggestedDir?: string;
  suggestedPath?: string;
  notes?: string;
  tags: string[];
}

export interface ReviewResolveOptions {
  /** Relative `Workspace/**` directory chosen by the user. */
  toDir?: string;
  /** Accept the router's original suggestion. */
  approve?: boolean;
  reason?: string;
}

export interface ReviewResolution {
  originalTxId: string;
  resolution: "approved" | "moved";
  txId?: string;
  targetPath: string;
  feedback: FeedbackEvent;
  promoted: PromotedRule[];
  promotionError?: string;
}

export interface ReviewServiceDeps {
  config: LoadedConfig;
  ledger: Ledger;
  executor: FileExecutor;
  learning: LearningService;
}

function normalizeWorkspaceDir(value: string, fileName?: string): string {
  let normalized = toPosixPath(value.trim()).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!isSafeRelativePath(normalized)) {
    throw new FsGuardError("INVALID_PATH", `Review target must be a safe relative directory: ${value}`);
  }
  if (!isWorkspaceTargetDir(normalized)) {
    throw new FsGuardError("INVALID_PATH", `Review target must live under Workspace/: ${value}`);
  }
  if (fileName && normalized.toLowerCase().endsWith(`/${fileName.toLowerCase()}`)) {
    normalized = normalized.slice(0, -fileName.length - 1);
  }
  return normalized;
}

/**
 * Closes the `_Review` loop: list pending items, move or approve them, and
 * record the user's decision as feedback for both short- and long-term memory.
 */
export class ReviewService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly executor: FileExecutor;
  private readonly learning: LearningService;

  constructor(deps: ReviewServiceDeps) {
    this.config = deps.config;
    this.ledger = deps.ledger;
    this.executor = deps.executor;
    this.learning = deps.learning;
  }

  private get reviewRoot(): string {
    return joinUnderRoot(this.config.agent.sandbox.root, this.config.agent.sandbox.reviewDir);
  }

  async list(limit = 20): Promise<ReviewItem[]> {
    const records = this.ledger.listReviewTransactions(Number.isFinite(limit) ? limit : 20);
    const items: ReviewItem[] = [];

    for (const record of records) {
      const operation = record.operations.find((entry) => entry.dstPath);
      const currentPath = operation?.dstPath;
      if (!currentPath || !isInsideRoot(this.reviewRoot, currentPath)) continue;

      const originalName = record.originalName ?? path.basename(currentPath);
      const mime = record.mime ?? mimeFromFileName(currentPath);
      let suggestedPath: string | undefined;
      let suggestedDir: string | undefined;
      if (record.suggestedDir) {
        try {
          suggestedDir = normalizeWorkspaceDir(record.suggestedDir, originalName);
          suggestedPath = joinUnderRoot(
            this.config.agent.sandbox.root,
            `${suggestedDir}/${originalName}`,
          );
        } catch {
          suggestedDir = undefined;
        }
      }

      items.push({
        txId: record.txId,
        createdAt: record.createdAt,
        currentPath,
        exists: await pathExists(currentPath),
        originalName,
        mime,
        ...(record.category ? { category: record.category } : {}),
        ...(record.confidence !== undefined ? { confidence: record.confidence } : {}),
        ...(suggestedDir ? { suggestedDir } : {}),
        ...(suggestedPath ? { suggestedPath } : {}),
        ...(record.notes ? { notes: record.notes } : {}),
        tags: record.tags ?? [],
      });
    }

    return items;
  }

  async resolve(txId: string, options: ReviewResolveOptions): Promise<ReviewResolution> {
    if (Boolean(options.toDir) === Boolean(options.approve)) {
      throw new FsGuardError("INVALID_PATH", "Pass exactly one of toDir or approve");
    }

    const record = this.ledger.requireTransaction(txId);
    if (record.resolvedAt) {
      throw new FsGuardError("REVIEW_ALREADY_RESOLVED", `Review ${txId} was already resolved`);
    }
    if (record.status !== "applied") {
      throw new FsGuardError("REVIEW_NOT_PENDING", `Review ${txId} is ${record.status}`);
    }
    if (!record.review && record.category !== "Review") {
      throw new FsGuardError("NOT_REVIEW_TX", `Transaction ${txId} is not a review transaction`);
    }

    const operation = record.operations.find((entry) => entry.dstPath);
    const currentPath = operation?.dstPath;
    if (!currentPath || !isInsideRoot(this.reviewRoot, currentPath)) {
      throw new FsGuardError("NOT_REVIEW_TX", `Transaction ${txId} has no file inside _Review`);
    }
    if (!(await pathExists(currentPath))) {
      throw new FsGuardError("OP_FAILED", `Review file is missing: ${currentPath}`);
    }

    const originalName = record.originalName ?? path.basename(currentPath);
    const mime = record.mime ?? mimeFromFileName(currentPath);
    const currentDir = toPosixPath(path.relative(this.config.agent.sandbox.root, path.dirname(currentPath)));

    let suggestedDir: string | undefined;
    if (record.suggestedDir) {
      try {
        suggestedDir = normalizeWorkspaceDir(record.suggestedDir, originalName);
      } catch {
        suggestedDir = undefined;
      }
    }
    if (options.approve && !suggestedDir) {
      throw new FsGuardError(
        "NO_SUGGESTED_TARGET",
        `Review ${txId} has no suggested directory; use review move --to <dir> instead`,
      );
    }

    let desiredDir: string | undefined;
    if (options.toDir) {
      desiredDir = normalizeWorkspaceDir(options.toDir, originalName);
    } else if (options.approve && suggestedDir) {
      desiredDir = suggestedDir;
    }

    let targetPath = currentPath;
    let newTxId: string | undefined;
    if (desiredDir) {
      const target = joinUnderRoot(this.config.agent.sandbox.root, `${desiredDir}/${originalName}`);
      const result = await this.executor.execute({
        sourcePath: currentPath,
        targetPath: target,
        strategy: "move",
        sourceId: record.sourceId,
        adapterId: record.adapterId,
        confidence: record.confidence ?? 1,
        ...(record.ruleId ? { ruleId: record.ruleId } : {}),
        mime,
        category: categoryFromTargetDir(desiredDir),
        tags: record.tags ?? [],
        summary: record.summary ?? "",
        originalName,
        router: record.router ?? "fallback",
        ...(record.textPreview ? { textPreview: record.textPreview } : {}),
        targetDir: desiredDir,
        suggestedDir: desiredDir,
        review: false,
        ...(operation?.hashBefore ? { sourceSha256: operation.hashBefore } : {}),
      });
      targetPath = result.targetPath ?? target;
      newTxId = result.record.txId;
    }

    const predictedDir = suggestedDir ?? currentDir;
    const predictedPath = suggestedDir
      ? joinUnderRoot(this.config.agent.sandbox.root, `${suggestedDir}/${originalName}`)
      : currentPath;
    const correctedDir = desiredDir ?? currentDir;
    const feedback = this.ledger.recordFeedback({
      kind: options.approve ? "review_resolve" : "manual_move",
      txId,
      fileName: originalName,
      fileExt: path.extname(originalName).toLowerCase(),
      mime,
      ...(operation?.hashBefore ? { sha256: operation.hashBefore } : {}),
      predictedDir,
      predictedPath,
      correctedDir,
      correctedPath: targetPath,
      category: desiredDir ? categoryFromTargetDir(desiredDir) : (record.category ?? "Review"),
      tags: record.tags ?? [],
      summary: record.summary ?? "",
      ...(options.reason ? { reason: options.reason } : {}),
      learnable: Boolean(desiredDir),
    });

    const resolution = options.approve ? "approved" : "moved";
    this.ledger.markTransactionResolved(txId, {
      resolution,
      ...(newTxId ? { resolutionTxId: newTxId } : {}),
    });

    // Proposal generation is best-effort: the user's move must not be rolled
    // back because a proposal file could not be written.
    let promoted: PromotedRule[] = [];
    let promotionError: string | undefined;
    try {
      promoted = await this.learning.promote();
    } catch (error) {
      promotionError = error instanceof Error ? error.message : String(error);
    }

    return {
      originalTxId: txId,
      resolution,
      ...(newTxId ? { txId: newTxId } : {}),
      targetPath,
      feedback,
      promoted,
      ...(promotionError ? { promotionError } : {}),
    };
  }
}
