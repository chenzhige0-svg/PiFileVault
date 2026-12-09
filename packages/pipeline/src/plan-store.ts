/**
 * Staging store for the two-phase L3 and Web review workflow:
 * `plan_batch` / `POST /plans` produces a dry-run plan, a human confirms or
 * overrides entries, and `apply_plan` / `POST /plans/:planId/apply` executes
 * the staged entries through fs-guard.
 *
 * When configured with a `persistPath`, plans are persisted atomically to JSON
 * so large batch previews survive session restarts within their TTL, while
 * apply still re-checks source size/mtime through fs-guard before every move.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { VaultBatchPlan } from "@pifv/fs-guard";

import {
  categoryFromTargetDir,
  ignoreExpectedError,
  isSafeRelativePath,
  joinUnderRoot,
  writeFileAtomicSync,
  type ActionPlan,
  type FeedbackEvent,
  type FileProfile,
  type RouterMode,
  type SourcePolicy,
} from "@pifv/shared";

import { listExistingDirs } from "./dirs.js";
import { evaluateDirectoryTarget, isInsideWorkspaceDir, normalizeTargetDir } from "./governance.js";
import type { PipelineRuntime } from "./runtime.js";

export interface PlannedFile {
  sourcePath: string;
  profile: FileProfile;
  plan: ActionPlan;
  policy: SourcePolicy;
  /** Full destination path computed by the dry run. */
  targetPath: string;
  /** Source fingerprint captured at plan time; fs-guard rejects changes. */
  sourceSize: number;
  sourceMtimeMs: number;
  /** Transaction id created when this entry is applied. */
  appliedTxId?: string;
  failure?: string;
}

export interface SkippedFile {
  sourcePath: string;
  reason: string;
}

export interface StoredPlan {
  id: string;
  createdAt: number;
  routerMode: RouterMode;
  files: PlannedFile[];
  skipped: SkippedFile[];
  applied: boolean;
  vaultBatch?: VaultBatchPlan;
}

export interface PlanStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  persistPath?: string;
}

const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 25;

export class PlanStore {
  private readonly plans = new Map<string, StoredPlan>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private persistPath: string | undefined;
  private loadedFromDisk = false;

  constructor(options: PlanStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.persistPath = options.persistPath;
    if (this.persistPath) this.loadFromDisk();
  }

  /** Enables disk persistence lazily once runtime paths are known. */
  configurePersistence(filePath: string): void {
    if (this.persistPath === filePath && this.loadedFromDisk) return;
    this.persistPath = filePath;
    this.loadFromDisk();
  }

  add(entries: Omit<StoredPlan, "id" | "createdAt" | "applied">): StoredPlan {
    this.prune();
    const plan: StoredPlan = {
      ...entries,
      id: `plan_${this.now().toString(36)}_${randomBytes(4).toString("hex")}`,
      createdAt: this.now(),
      applied: false,
    };
    this.plans.set(plan.id, plan);
    this.trimToCapacity();
    if (!plan.vaultBatch) this.save();
    return plan;
  }

  get(id: string): StoredPlan | undefined {
    if (this.persistPath && !this.loadedFromDisk) this.loadFromDisk();
    this.prune();
    return this.plans.get(id);
  }

  list(): StoredPlan[] {
    if (this.persistPath && !this.loadedFromDisk) this.loadFromDisk();
    this.prune();
    return [...this.plans.values()].sort((left, right) => right.createdAt - left.createdAt);
  }

  markApplied(id: string): void {
    const plan = this.plans.get(id);
    if (plan) {
      plan.applied = true;
      if (!plan.vaultBatch) this.save();
    }
  }

  delete(id: string): boolean {
    if (this.persistPath && !this.loadedFromDisk) this.loadFromDisk();
    this.prune();
    const deleted = this.plans.delete(id);
    if (deleted) this.save();
    return deleted;
  }

  /** Flushes modified plan entries (such as partial apply results or overrides) to disk. */
  save(): void {
    if (!this.persistPath) return;
    try {
      this.prune();
      const payload = JSON.stringify({ plans: [...this.plans.values()].filter((plan) => !plan.vaultBatch) });
      writeFileAtomicSync(this.persistPath, payload);
    } catch (persistError) {
      // Persistence is best-effort so staging still functions in restricted test envs.
      ignoreExpectedError(persistError);
    }
  }

  private trimToCapacity(): void {
    while (this.plans.size > this.maxEntries) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
  }

  private loadFromDisk(): void {
    this.loadedFromDisk = true;
    if (!this.persistPath) return;
    try {
      const raw = readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as { plans?: StoredPlan[] };
      if (!Array.isArray(parsed.plans)) return;
      const cutoff = this.now() - this.ttlMs;
      for (const entry of parsed.plans) {
        if (!entry || entry.vaultBatch || typeof entry.id !== "string" || typeof entry.createdAt !== "number")
          continue;
        if (entry.createdAt < cutoff) continue;
        if (!this.plans.has(entry.id)) {
          this.plans.set(entry.id, entry);
        }
      }
      this.trimToCapacity();
    } catch (loadError) {
      // Ignore missing or unreadable cache file on cold start.
      ignoreExpectedError(loadError);
    }
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, plan] of this.plans) {
      if (plan.createdAt < cutoff) this.plans.delete(id);
    }
  }
}

export interface OverridePlanItemInput {
  planStore: PlanStore;
  planId: string;
  sourcePath: string;
  targetDir: string;
  targetName?: string;
  reason: string;
  runtime: Pick<PipelineRuntime, "config" | "ledger">;
}

export type OverridePlanItemFailureCode =
  | "PLAN_NOT_FOUND"
  | "PLAN_ALREADY_APPLIED"
  | "PLAN_ITEM_NOT_FOUND"
  | "PLAN_ITEM_ALREADY_APPLIED"
  | "INVALID_TARGET_DIR"
  | "GOVERNANCE_REJECTED"
  | "INVALID_TARGET_NAME"
  | "EXTENSION_MISMATCH";

export type OverridePlanItemResult =
  | {
      ok: true;
      plan: StoredPlan;
      entry: PlannedFile;
      previousDir: string;
      previousPath: string;
      feedback: FeedbackEvent;
    }
  | {
      ok: false;
      code: OverridePlanItemFailureCode;
      message: string;
    };

function samePlanPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function safeTargetName(requested: string | undefined, fallback: string): string | undefined {
  const raw = (requested ?? fallback).trim();
  const normalized = raw.replace(/\\/g, "/");
  if (!normalized || normalized.includes("/") || normalized === "." || normalized === "..") return undefined;
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(normalized)) return undefined;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(normalized)) return undefined;
  return normalized;
}

/**
 * Validates and overrides a single entry inside a staged plan, recording an
 * `override` feedback event without mutating the filesystem until apply.
 */
export async function overrideStoredPlanItem(input: OverridePlanItemInput): Promise<OverridePlanItemResult> {
  const plan = input.planStore.get(input.planId);
  if (!plan) {
    return {
      ok: false,
      code: "PLAN_NOT_FOUND",
      message: `Unknown or expired plan ${input.planId}. Run plan_batch again.`,
    };
  }
  if (plan.applied) {
    return {
      ok: false,
      code: "PLAN_ALREADY_APPLIED",
      message: `Plan ${plan.id} was already applied.`,
    };
  }

  const resolved = path.resolve(input.sourcePath);
  const entry = plan.files.find((file) => samePlanPath(file.sourcePath, resolved));
  if (!entry) {
    return {
      ok: false,
      code: "PLAN_ITEM_NOT_FOUND",
      message: `Plan ${plan.id} has no entry for ${resolved}.`,
    };
  }
  if (entry.appliedTxId) {
    return {
      ok: false,
      code: "PLAN_ITEM_ALREADY_APPLIED",
      message: `Entry ${entry.sourcePath} was already applied; undo it instead.`,
    };
  }

  const { config, ledger } = input.runtime;
  const workspaceDir = config.agent.sandbox.workspaceDir;
  const requested = normalizeTargetDir(input.targetDir);
  if (!isSafeRelativePath(requested) || !isInsideWorkspaceDir(requested, workspaceDir)) {
    return {
      ok: false,
      code: "INVALID_TARGET_DIR",
      message: `Override target must be a safe path under ${workspaceDir}/: ${input.targetDir}`,
    };
  }

  const directoryMap = await listExistingDirs(config.agent.sandbox.root, {
    workspaceDir,
    maxDepth: config.agent.directoryGovernance.maxDepth,
    maxSamples: 3,
  });
  const governance = evaluateDirectoryTarget({
    targetDir: requested,
    workspaceDir,
    existingDirs: directoryMap,
    confidence: 1,
    policy: config.agent.directoryGovernance,
    modelClaimedNewDir: true,
  });
  // A blocked new directory may still be safe structurally; in that
  // case the explicit user override is the missing confirmation.
  if (!governance.allowed && !governance.suggestedNewDir) {
    return {
      ok: false,
      code: "GOVERNANCE_REJECTED",
      message: `Override rejected by directory governance:\n${governance.reasons.join("\n")}`,
    };
  }

  const targetDir = governance.suggestedNewDir ?? governance.targetDir;
  const originalExt = path.extname(entry.profile.name).toLowerCase();
  const targetName = safeTargetName(input.targetName, path.basename(entry.targetPath));
  if (!targetName) {
    return {
      ok: false,
      code: "INVALID_TARGET_NAME",
      message: `Invalid targetName: ${input.targetName ?? path.basename(entry.targetPath)}`,
    };
  }
  if (originalExt && path.extname(targetName).toLowerCase() !== originalExt) {
    return {
      ok: false,
      code: "EXTENSION_MISMATCH",
      message: `targetName must keep the original extension ${originalExt}.`,
    };
  }

  const targetPath = joinUnderRoot(config.agent.sandbox.root, `${targetDir}/${targetName}`);
  const previousDir = entry.plan.targetDir;
  const previousPath = entry.targetPath;
  const { ruleId: _ruleId, suggestedNewDir: _suggestedNewDir, ...basePlan } = entry.plan;
  entry.targetPath = targetPath;
  entry.plan = {
    ...basePlan,
    targetDir,
    targetName,
    category: categoryFromTargetDir(targetDir),
    confidence: 1,
    review: false,
    isNewDir: governance.isNewDir,
    reasons: [...entry.plan.reasons, `User override: ${input.reason}`],
  };

  const feedback = ledger.recordFeedback({
    kind: "override",
    ...(entry.policy.id && entry.policy.id !== "manual" ? { sourceId: entry.policy.id } : {}),
    fileName: entry.profile.name,
    fileExt: entry.profile.ext,
    mime: entry.profile.mime,
    size: entry.profile.size,
    sha256: entry.profile.sha256,
    predictedDir: previousDir,
    predictedPath: previousPath,
    correctedDir: targetDir,
    correctedPath: targetPath,
    category: categoryFromTargetDir(targetDir),
    tags: entry.plan.tags,
    summary: entry.profile.textPreview.slice(0, 500),
    reason: input.reason,
  });
  input.planStore.save();

  return {
    ok: true,
    plan,
    entry,
    previousDir,
    previousPath,
    feedback,
  };
}
