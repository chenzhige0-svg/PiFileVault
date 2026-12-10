import { stat } from "node:fs/promises";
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
import { listExistingDirs } from "./dirs.js";
import { evaluateDirectoryTarget } from "./governance.js";
import { mimeFromFileName } from "./mime.js";
import { isSecurityQuarantineTransaction } from "./review-security.js";

export interface ReviewItem {
  txId: string;
  createdAt: number;
  currentPath: string;
  exists: boolean;
  originalName: string;
  suggestedName?: string;
  mime: string;
  category?: string;
  confidence?: number;
  suggestedDir?: string;
  suggestedPath?: string;
  notes?: string;
  tags: string[];
  sourceId?: string;
  size?: number;
  textPreview?: string;
  summary?: string;
  /** Ledger file index id when the pending path is already indexed. */
  fileId?: number;
}

export interface ReviewResolveOptions {
  /** Relative `Workspace/**` directory chosen by the user. */
  toDir?: string;
  /** Accept the router's original suggestion. */
  approve?: boolean;
  /** Override the destination filename when resolving from _Review. */
  targetName?: string;
  /** Explicitly restore and use `originalName` instead of any suggested rename. */
  restoreName?: boolean;
  reason?: string;
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function sanitizeResolvedName(requested: string, fallback: string, sourceExtension: string): string {
  const raw = requested.replace(/\\/g, "/");
  let candidate = path.posix
    .basename(raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!candidate || candidate === "." || candidate === "..") return fallback;
  const ext = path.extname(candidate).toLowerCase();
  const origExt = sourceExtension.toLowerCase();
  if (origExt && ext !== origExt) {
    const stem = ext ? candidate.slice(0, -ext.length) : candidate;
    candidate = `${stem.replace(/[. ]+$/g, "")}${origExt}`;
  }
  if (WINDOWS_RESERVED_NAME.test(candidate)) candidate = `_${candidate}`;
  return candidate || fallback;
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
  let normalized = toPosixPath(value.trim())
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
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

/** Reads the pending file's current size; unreadable paths omit the field. */
async function fileSizeOrUndefined(filePath: string): Promise<number | undefined> {
  const info = await stat(filePath).catch(() => undefined);
  return info?.isFile() ? info.size : undefined;
}

export interface BatchReviewApprovalResult {
  suggestedDir: string;
  matched: number;
  resolved: ReviewResolution[];
  failures: Array<{ txId: string; error: string }>;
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
      const size = await fileSizeOrUndefined(currentPath);
      const fileId = this.ledger.findByPath(currentPath)?.id;
      let suggestedPath: string | undefined;
      let suggestedDir: string | undefined;
      if (record.suggestedDir) {
        try {
          suggestedDir = normalizeWorkspaceDir(record.suggestedDir, originalName);
          suggestedPath = joinUnderRoot(
            this.config.agent.sandbox.root,
            `${suggestedDir}/${record.suggestedName ?? originalName}`,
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
        ...(record.suggestedName ? { suggestedName: record.suggestedName } : {}),
        mime,
        ...(record.category ? { category: record.category } : {}),
        ...(record.confidence !== undefined ? { confidence: record.confidence } : {}),
        ...(suggestedDir ? { suggestedDir } : {}),
        ...(suggestedPath ? { suggestedPath } : {}),
        ...(record.notes ? { notes: record.notes } : {}),
        tags: record.tags ?? [],
        ...(record.sourceId ? { sourceId: record.sourceId } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(record.textPreview ? { textPreview: record.textPreview } : {}),
        ...(record.summary ? { summary: record.summary } : {}),
        ...(fileId !== undefined ? { fileId } : {}),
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
    if (options.approve && isSecurityQuarantineTransaction(record)) {
      throw new FsGuardError("SECURITY_QUARANTINE", `Review ${txId} is a security isolation record`);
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
    const entryType: "file" | "directory" = operation?.type === "move-dir" ? "directory" : "file";
    const companionPaths = record.operations
      .filter(
        (entry): entry is typeof entry & { dstPath: string } =>
          entry.seq > 0 && entry.status === "done" && Boolean(entry.dstPath),
      )
      .map((entry) => entry.dstPath);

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
      const normalizedDesiredDir = normalizeWorkspaceDir(options.toDir, originalName);
      desiredDir = normalizedDesiredDir;
      const workspaceDir = this.config.agent.sandbox.workspaceDir;
      const existingDirs = await listExistingDirs(this.config.agent.sandbox.root, {
        workspaceDir,
        maxDepth: Math.max(this.config.agent.directoryGovernance.maxDepth, 4),
        maxSamples: 0,
      });
      const existingMatch = existingDirs.find(
        (entry) => entry.path.toLowerCase() === normalizedDesiredDir.toLowerCase(),
      );
      if (existingMatch) {
        desiredDir = existingMatch.path;
      } else {
        const wsDepth = workspaceDir.split("/").filter(Boolean).length;
        const segments = desiredDir.split("/");
        const allowlist = new Set(
          this.config.agent.directoryGovernance.topLevelAllowlist.map((entry) => entry.toLowerCase()),
        );
        const topLevelName = segments[wsDepth];
        const isAllowlistedTopLevel =
          segments.length === wsDepth + 1 &&
          Boolean(topLevelName && allowlist.has(topLevelName.toLowerCase()));
        if (!isAllowlistedTopLevel) {
          const parentPath = segments.slice(0, wsDepth + 1).join("/");
          const dirsForGate =
            topLevelName &&
            allowlist.has(topLevelName.toLowerCase()) &&
            !existingDirs.some((entry) => entry.path.toLowerCase() === parentPath.toLowerCase())
              ? [...existingDirs, { path: parentPath, fileCount: 0, sampleFiles: [] }]
              : existingDirs;
          const governance = evaluateDirectoryTarget({
            targetDir: desiredDir,
            workspaceDir,
            existingDirs: dirsForGate,
            confidence: 1,
            policy: {
              ...this.config.agent.directoryGovernance,
              requireConfirmationForNewDirs: false,
            },
            modelClaimedNewDir: true,
          });
          if (!governance.allowed) {
            throw new FsGuardError(
              "INVALID_PATH",
              `Directory governance rejected target "${desiredDir}": ${governance.reasons.join("; ")}`,
            );
          }
          desiredDir = governance.targetDir;
        }
      }
    } else if (options.approve && suggestedDir) {
      desiredDir = suggestedDir;
    }

    const sourceExtension = entryType === "directory" ? "" : path.extname(originalName);
    const resolvedName = options.restoreName
      ? originalName
      : options.targetName
        ? sanitizeResolvedName(options.targetName, originalName, sourceExtension)
        : options.approve && record.suggestedName
          ? sanitizeResolvedName(record.suggestedName, originalName, sourceExtension)
          : originalName;

    const originalSourcePath = record.operations.find((entry) => entry.srcPath)?.srcPath;
    let targetPath = currentPath;
    let newTxId: string | undefined;
    if (desiredDir) {
      const target = joinUnderRoot(this.config.agent.sandbox.root, `${desiredDir}/${resolvedName}`);
      const result = await this.executor.execute({
        sourcePath: currentPath,
        ...(originalSourcePath ? { originalSourcePath } : {}),
        targetPath: target,
        strategy: "move",
        entryType,
        ...(companionPaths.length ? { companionPaths } : {}),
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
        ...(record.sourceContext ? { sourceContext: record.sourceContext } : {}),
        ...(record.displayTitle ? { displayTitle: record.displayTitle } : {}),
        ...(record.project ? { project: record.project } : {}),
        targetDir: desiredDir,
        suggestedDir: desiredDir,
        review: false,
        postArchive: true,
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
      ...(record.sourceId ? { sourceId: record.sourceId } : {}),
      ...(record.sourceContext?.software ? { software: record.sourceContext.software } : {}),
      ...(record.sourceContext?.channelOrProject
        ? { channelOrProject: record.sourceContext.channelOrProject }
        : {}),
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

  /**
   * Batch-approves every pending `_Review` item whose `suggestedDir` matches the
   * supplied relative workspace path (case-insensitively).
   */
  async approveBySuggestedDir(
    suggestedDir: string,
    options: { reason?: string; toDir?: string; targetName?: string; restoreName?: boolean } = {},
  ): Promise<BatchReviewApprovalResult> {
    const normalized = normalizeWorkspaceDir(suggestedDir);
    const pending = await this.list(10_000);
    const matching = pending.filter(
      (item) => item.exists && item.suggestedDir?.toLowerCase() === normalized.toLowerCase(),
    );
    const resolved: ReviewResolution[] = [];
    const failures: Array<{ txId: string; error: string }> = [];

    for (const item of matching) {
      try {
        const res = await this.resolve(item.txId, {
          ...(options.toDir ? { toDir: options.toDir } : { approve: true }),
          ...(options.targetName ? { targetName: options.targetName } : {}),
          ...(options.restoreName ? { restoreName: true } : {}),
          ...(options.reason ? { reason: options.reason } : {}),
        });
        resolved.push(res);
      } catch (error) {
        failures.push({
          txId: item.txId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      suggestedDir: normalized,
      matched: matching.length,
      resolved,
      failures,
    };
  }
}
