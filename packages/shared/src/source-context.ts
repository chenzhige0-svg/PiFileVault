import type {
  ConcreteSourceStrategy,
  SourceContext,
  SourceEntryClass,
  SourceLifecycleSnapshot,
  SourcePolicy,
} from "./schemas.js";
import { DEFAULT_SOURCE_CACHE_GOVERNANCE, DEFAULT_SOURCE_LIFECYCLE } from "./schemas.js";

const DAY_MS = 86_400_000;

export interface EvaluateLifecycleInput {
  entryClass: SourceEntryClass;
  /** Source mtime. Omitted means "age unknown": never treat it as cold. */
  mtimeMs?: number;
  now?: number;
}

function ageInDays(mtimeMs: number | undefined, now: number): number {
  if (mtimeMs === undefined || !Number.isFinite(mtimeMs)) return 0;
  return Math.max(0, (now - mtimeMs) / DAY_MS);
}

function roundAge(ageDays: number): number {
  return Math.round(ageDays * 100) / 100;
}

/**
 * One deterministic lifecycle decision shared by adapters, `scan` and the
 * pipeline. The adapter reports entry classification; the policy owns the
 * thresholds. Protected entries are never candidates for archival.
 */
export function evaluateSourceLifecycle(
  policy: SourcePolicy,
  input: EvaluateLifecycleInput,
): SourceLifecycleSnapshot {
  const now = input.now ?? Date.now();
  const ageDays = roundAge(ageInDays(input.mtimeMs, now));
  const coldAfterDays =
    policy.cacheGovernance?.coldAfterDays ?? DEFAULT_SOURCE_CACHE_GOVERNANCE.coldAfterDays;
  const lifecycle = policy.lifecycle ?? DEFAULT_SOURCE_LIFECYCLE;
  const archiveStrategy = lifecycle.archiveStrategy;
  const minAgeDays = lifecycle.minAgeDays;

  if (input.entryClass === "protected") {
    return {
      state: "protected",
      ageDays,
      strategy: "index-only",
      reason: "protected entries are filtered before archival",
    };
  }

  // Cache entries are never archival candidates. lifecycle-archive applies to
  // assets only; a mixed source must still index its cache in place.
  if (input.entryClass === "cache" && policy.role !== "asset") {
    return {
      state: ageDays >= coldAfterDays ? "cold" : "hot",
      ageDays,
      strategy: "index-only",
      minAgeDays: coldAfterDays,
      reason: "cache entries are observed in place; lifecycle-archive applies only to assets",
    };
  }

  if (policy.strategy === "lifecycle-archive") {
    const cold = input.mtimeMs !== undefined && ageDays >= minAgeDays;
    return {
      state: cold ? "cold" : "hot",
      ageDays,
      strategy: cold ? archiveStrategy : "index-only",
      archiveStrategy,
      minAgeDays,
      reason: cold
        ? `older than lifecycle.minAgeDays (${minAgeDays}d); archive via ${archiveStrategy}`
        : `younger than lifecycle.minAgeDays (${minAgeDays}d); keep in place`,
    };
  }

  return {
    state: ageDays >= minAgeDays ? "cold" : "hot",
    ageDays,
    strategy: policy.strategy,
    minAgeDays,
    reason: "policy strategy applies directly",
  };
}

/**
 * Resolves the concrete strategy the executor may use. L2 cache observations
 * never become moves, and `lifecycle-archive` is always reduced to
 * copy/hardlink/index-only before reaching fs-guard.
 */
export function resolveSourceStrategy(policy: SourcePolicy, context?: SourceContext): ConcreteSourceStrategy {
  const entryClass = context?.entryClass ?? (policy.role === "cache" ? "cache" : "asset");

  if (policy.kind === "l2") {
    if (entryClass === "protected") return "index-only";
    if (entryClass === "cache" && policy.role !== "asset") return "index-only";
    if (policy.strategy === "lifecycle-archive") {
      return context?.lifecycle?.strategy ?? evaluateSourceLifecycle(policy, { entryClass }).strategy;
    }
    if (policy.strategy === "move") return "copy";
    return policy.strategy;
  }

  return policy.strategy === "lifecycle-archive" ? "copy" : policy.strategy;
}

/** True when archive should be skipped entirely and the file merely observed. */
export function isObservationOnly(policy: SourcePolicy, context?: SourceContext): boolean {
  if (policy.kind !== "l2") return false;
  if (context?.entryClass === "cache" && policy.role !== "asset") return true;
  return policy.strategy === "lifecycle-archive" && resolveSourceStrategy(policy, context) === "index-only";
}
