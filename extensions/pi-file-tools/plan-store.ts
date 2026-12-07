/**
 * In-memory staging area for the two-phase L3 workflow:
 * `plan_batch` produces a dry-run plan, a human confirms it, and
 * `apply_plan` executes exactly that plan through fs-guard.
 *
 * Plans are deliberately short-lived: a stale plan could move files that
 * changed since the preview. `apply_plan` additionally re-checks the source
 * size/mtime through fs-guard before every operation.
 */
import { randomBytes } from "node:crypto";

import type { ActionPlan, FileProfile, RouterMode, SourcePolicy } from "@pifv/shared";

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
}

export interface PlanStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_ENTRIES = 5;

export class PlanStore {
  private readonly plans = new Map<string, StoredPlan>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: PlanStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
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
    while (this.plans.size > this.maxEntries) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
    return plan;
  }

  get(id: string): StoredPlan | undefined {
    this.prune();
    return this.plans.get(id);
  }

  markApplied(id: string): void {
    const plan = this.plans.get(id);
    if (plan) plan.applied = true;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, plan] of this.plans) {
      if (plan.createdAt < cutoff) this.plans.delete(id);
    }
  }
}
