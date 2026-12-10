import path from "node:path";

import {
  categoryFromTargetDir,
  isInsideRoot,
  isSafeRelativePath,
  isWorkspaceTargetDir,
  joinUnderRoot,
  toPosixPath,
  type LoadedConfig,
} from "@pifv/shared";
import { pathExists, type Ledger } from "@pifv/fs-guard";

import { buildDirectoryProfile } from "./directory-profile.js";
import { buildBasicProfile } from "./extractor.js";
import type { FilePipeline } from "./pipeline.js";
import { isSecurityQuarantineTransaction } from "./review-security.js";
import type { ReviewService } from "./review.js";

export type RejudgePreviewStatus =
  | "ready"
  | "no-target"
  | "security-quarantine"
  | "already-resolved"
  | "not-pending"
  | "missing-file"
  | "file-changed"
  | "duplicate"
  | "classify-failed";

export interface RejudgeFingerprint {
  size: number;
  sha256: string;
}

export interface RejudgePreview {
  txId: string;
  status: RejudgePreviewStatus;
  currentPath?: string;
  originalName?: string;
  /** The notes recorded when the item was first parked in _Review. */
  originalReason?: string;
  targetDir?: string;
  targetPath?: string;
  suggestedName?: string;
  confidence?: number;
  category?: string;
  reasons: string[];
  fingerprint?: RejudgeFingerprint;
  message?: string;
}

export interface RejudgeApplyResult {
  txId: string;
  status: "applied" | "skipped" | "failed";
  targetPath?: string;
  resolutionTxId?: string;
  message?: string;
}

export interface RejudgeServiceDeps {
  config: LoadedConfig;
  ledger: Ledger;
  review: ReviewService;
  pipeline: FilePipeline;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function samePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeArchiveDir(value: string | undefined, workspaceDir: string): string | undefined {
  if (!value) return undefined;
  const normalized = toPosixPath(value)
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  if (!normalized || !isSafeRelativePath(normalized)) return undefined;
  if (normalized.toLowerCase() === workspaceDir.toLowerCase()) return undefined;
  return isWorkspaceTargetDir(normalized, workspaceDir) ? normalized : undefined;
}

function fingerprintOf(size: number, sha256: string): RejudgeFingerprint {
  return { size, sha256 };
}

/**
 * Re-runs the current classifier against an existing `_Review` transaction
 * without touching the filesystem or ledger. Confirmation reuses
 * `ReviewService.resolve`, so directory governance, fs-guard hashing and undo
 * remain the single execution path.
 */
export class RejudgeService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly review: ReviewService;
  private readonly pipeline: FilePipeline;

  constructor(deps: RejudgeServiceDeps) {
    this.config = deps.config;
    this.ledger = deps.ledger;
    this.review = deps.review;
    this.pipeline = deps.pipeline;
  }

  private get reviewRoot(): string {
    return joinUnderRoot(this.config.agent.sandbox.root, this.config.agent.sandbox.reviewDir);
  }

  async preview(txIds: readonly string[]): Promise<RejudgePreview[]> {
    const seen = new Set<string>();
    const previews: RejudgePreview[] = [];
    for (const txId of txIds) {
      if (seen.has(txId)) {
        previews.push({
          txId,
          status: "duplicate",
          reasons: ["Duplicate transaction id in this selection; only the first occurrence is considered"],
        });
        continue;
      }
      seen.add(txId);
      previews.push(await this.previewOne(txId));
    }
    return previews;
  }

  private async previewOne(txId: string): Promise<RejudgePreview> {
    const record = this.ledger.getTransaction(txId);
    if (!record) {
      return {
        txId,
        status: "not-pending",
        reasons: [`Transaction ${txId} was not found in the ledger`],
        message: "Nothing was changed.",
      };
    }

    const base: RejudgePreview = {
      txId,
      status: "not-pending",
      ...(record.originalName ? { originalName: record.originalName } : {}),
      ...(record.notes ? { originalReason: record.notes } : {}),
      reasons: [],
    };

    if (record.resolvedAt) {
      return {
        ...base,
        status: "already-resolved",
        reasons: [`Transaction was already resolved at ${new Date(record.resolvedAt).toISOString()}`],
        message: "This item was already approved, moved or undone; no file was touched.",
      };
    }
    if (record.status !== "applied" || (!record.review && record.category !== "Review")) {
      return {
        ...base,
        status: "not-pending",
        reasons: [`Transaction status is ${record.status} and it is not an active _Review item`],
        message: "This transaction is not awaiting review; no file was touched.",
      };
    }
    if (isSecurityQuarantineTransaction(record)) {
      return {
        ...base,
        status: "security-quarantine",
        reasons: [
          "Security isolation record; malware-shaped content and prompt-injection cases never enter rejudge or bulk approval",
        ],
        message: "Left exactly as-is for explicit security review.",
      };
    }

    const operation = record.operations.find((entry) => entry.dstPath);
    const currentPath = operation?.dstPath;
    if (!currentPath || !isInsideRoot(this.reviewRoot, currentPath)) {
      return {
        ...base,
        status: "missing-file",
        reasons: [`Transaction ${txId} has no file inside ${this.config.agent.sandbox.reviewDir}`],
        message: "No file was touched.",
      };
    }
    if (!(await pathExists(currentPath))) {
      return {
        ...base,
        currentPath,
        status: "missing-file",
        reasons: [`Review file is missing: ${currentPath}`],
        message: "No file was touched.",
      };
    }

    const entryType: "file" | "directory" = operation?.type === "move-dir" ? "directory" : "file";
    const previewBase: RejudgePreview = {
      ...base,
      currentPath,
      ...(base.originalName ? {} : { originalName: path.basename(currentPath) }),
    };

    let result;
    try {
      result = await this.pipeline.process(currentPath, {
        dryRun: true,
        entryType,
        ...(record.adapterId ? { adapterId: record.adapterId } : {}),
        ...(record.sourceContext ? { sourceContext: record.sourceContext } : {}),
      });
    } catch (error) {
      const message = errorMessage(error);
      if (/same path/i.test(message)) {
        return {
          ...previewBase,
          status: "no-target",
          reasons: ["Rejudge produced no usable archive target; the item would remain in _Review"],
          message: "The file stays in _Review.",
        };
      }
      return {
        ...previewBase,
        status: "classify-failed",
        reasons: [`Reclassification failed: ${message}`],
        message: "No file was touched.",
      };
    }

    if (result.status === "skipped") {
      return {
        ...previewBase,
        status: "no-target",
        reasons: [result.reason],
        message: "Rejudge produced no archive target; the file stays in _Review.",
      };
    }

    if (operation?.hashBefore && result.profile.sha256 !== operation.hashBefore) {
      return {
        ...previewBase,
        status: "file-changed",
        confidence: result.plan.confidence,
        reasons: ["File content no longer matches the hash recorded when it was parked in _Review"],
        message:
          "Run review move --to explicitly after inspecting the changed file; rejudge will not archive it.",
      };
    }

    const plan = result.plan;
    const dryRecord = result.record;
    const candidate = normalizeArchiveDir(
      dryRecord.suggestedDir ?? (plan.review ? undefined : plan.targetDir),
      this.config.agent.sandbox.workspaceDir,
    );
    if (!candidate) {
      return {
        ...previewBase,
        status: "no-target",
        confidence: plan.confidence,
        category: plan.category,
        reasons: [...plan.reasons, "No valid Workspace archive directory survived current governance"],
        message: "Rejudge produced no valid target; the file stays in _Review.",
      };
    }

    const suggestedName = dryRecord.suggestedName ?? (plan.review ? undefined : plan.targetName);
    const originalName = previewBase.originalName ?? path.basename(currentPath);
    const targetPath = joinUnderRoot(
      this.config.agent.sandbox.root,
      `${candidate}/${suggestedName ?? originalName}`,
    );
    const fingerprint = fingerprintOf(result.profile.size, result.profile.sha256);
    const confidenceNote =
      plan.review && plan.confidence < this.config.agent.confidenceThreshold
        ? `Current confidence ${plan.confidence.toFixed(2)} is below ${this.config.agent.confidenceThreshold.toFixed(2)}; confirming will archive it under this target anyway.`
        : undefined;

    return {
      ...previewBase,
      status: "ready",
      targetDir: candidate,
      targetPath,
      ...(suggestedName ? { suggestedName } : {}),
      confidence: plan.confidence,
      category: categoryFromTargetDir(candidate),
      reasons: plan.reasons,
      fingerprint,
      ...(confidenceNote ? { message: confidenceNote } : {}),
    };
  }

  /**
   * Applies only the supplied previews. Every item is re-checked against the
   * live ledger, file hash and review state before the existing resolver moves
   * it, so a stale preview can never archive a changed or already-handled file.
   */
  async apply(
    previews: readonly RejudgePreview[],
    options: { reason?: string } = {},
  ): Promise<RejudgeApplyResult[]> {
    const seen = new Set<string>();
    const results: RejudgeApplyResult[] = [];
    for (const preview of previews) {
      if (seen.has(preview.txId)) {
        results.push({
          txId: preview.txId,
          status: "skipped",
          message: "Duplicate transaction id in this run; only the first occurrence was processed",
        });
        continue;
      }
      seen.add(preview.txId);
      results.push(await this.applyOne(preview, options));
    }
    return results;
  }

  private async applyOne(preview: RejudgePreview, options: { reason?: string }): Promise<RejudgeApplyResult> {
    if (preview.status !== "ready" || !preview.targetDir) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: `Preview status is ${preview.status}; nothing was moved`,
      };
    }

    const record = this.ledger.getTransaction(preview.txId);
    if (!record) {
      return { txId: preview.txId, status: "skipped", message: "Transaction was not found" };
    }
    if (record.resolvedAt) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: `Transaction was already resolved at ${new Date(record.resolvedAt).toISOString()}`,
      };
    }
    if (record.status !== "applied" || (!record.review && record.category !== "Review")) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: `Transaction is no longer pending review (status ${record.status})`,
      };
    }
    if (isSecurityQuarantineTransaction(record)) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: "Security isolation records are excluded from rejudge",
      };
    }

    const operation = record.operations.find((entry) => entry.dstPath);
    const currentPath = operation?.dstPath;
    if (!currentPath || !(await pathExists(currentPath))) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: "Review file is missing; nothing was moved",
      };
    }
    if (preview.currentPath && !samePath(currentPath, preview.currentPath)) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: `Review file moved after preview: ${currentPath}`,
      };
    }

    const entryType: "file" | "directory" = operation?.type === "move-dir" ? "directory" : "file";
    if (preview.fingerprint) {
      try {
        const profile =
          entryType === "directory"
            ? await buildDirectoryProfile(currentPath)
            : await buildBasicProfile(currentPath);
        if (profile.sha256 !== preview.fingerprint.sha256 || profile.size !== preview.fingerprint.size) {
          return {
            txId: preview.txId,
            status: "skipped",
            message:
              "File changed after preview; nothing was moved. Run rejudge again to refresh the target.",
          };
        }
      } catch (error) {
        return {
          txId: preview.txId,
          status: "failed",
          message: `Could not re-hash the file before archiving: ${errorMessage(error)}`,
        };
      }
    }

    const targetDir = normalizeArchiveDir(preview.targetDir, this.config.agent.sandbox.workspaceDir);
    if (!targetDir) {
      return {
        txId: preview.txId,
        status: "skipped",
        message: `Preview target is no longer a valid Workspace directory: ${preview.targetDir}`,
      };
    }

    try {
      const resolved = await this.review.resolve(preview.txId, {
        toDir: targetDir,
        ...(preview.suggestedName ? { targetName: preview.suggestedName } : { restoreName: true }),
        ...(options.reason ? { reason: options.reason } : {}),
      });
      return {
        txId: preview.txId,
        status: "applied",
        targetPath: resolved.targetPath,
        ...(resolved.txId ? { resolutionTxId: resolved.txId } : {}),
        message: resolved.txId
          ? `Archived via ${resolved.txId}; undo with: pifv undo ${resolved.txId}`
          : "Archived; the resolver did not return a child transaction id",
      };
    } catch (error) {
      const message = errorMessage(error);
      const stale =
        /SOURCE_CHANGED|REVIEW_ALREADY_RESOLVED|REVIEW_NOT_PENDING|NOT_REVIEW_TX|NO_SUGGESTED_TARGET/.test(
          message,
        );
      return {
        txId: preview.txId,
        status: stale ? "skipped" : "failed",
        message,
      };
    }
  }
}
