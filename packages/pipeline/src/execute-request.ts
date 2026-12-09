import path from "node:path";

import type { ActionPlan, FileProfile, SourcePolicy } from "@pifv/shared";
import type { ExecuteFileRequest } from "@pifv/fs-guard";

export function profileSummary(profile: FileProfile, plan: ActionPlan): string {
  const preview = profile.textPreview.replace(/\s+/g, " ").trim();
  if (preview) return preview.slice(0, 280);
  if (plan.summary) return plan.summary.slice(0, 280);
  const semantic = [plan.displayTitle, plan.project].filter(Boolean).join(" | ");
  if (semantic) return semantic.slice(0, 280);
  return plan.reasons.slice(0, 2).join("; ").slice(0, 280);
}

/** Sidecar title lifted from adapter evidence; used when the model omitted one. */
export function sidecarTitle(profile: FileProfile): string | undefined {
  const metadata = profile.sourceContext?.sidecarMetadata;
  if (!metadata) return undefined;
  for (const key of ["title", "displayTitle", "name", "subject"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
  }
  return undefined;
}

/** Shared builder so pipeline and L3 extension write identical ledger fields. */
export function buildExecuteRequest(input: {
  profile: FileProfile;
  plan: ActionPlan;
  policy: SourcePolicy;
  targetPath: string;
  targetDir: string;
  suggestedDir?: string;
  suggestedName?: string;
  sourceSha256: string;
  sourceSize: number;
  sourceMtimeMs?: number;
  adapterId?: string;
  dryRun?: boolean;
  tier?: 0 | 1 | 1.5 | 2;
  latencyMs?: number;
}): ExecuteFileRequest {
  const { profile, plan, policy } = input;
  const effectiveSuggestedDir = plan.review ? input.suggestedDir : input.targetDir;
  const sourceName = path.basename(profile.path);
  return {
    sourcePath: profile.path,
    targetPath: input.targetPath,
    strategy: plan.strategy,
    ...(profile.entryType ? { entryType: profile.entryType } : {}),
    ...(profile.companionPaths?.length ? { companionPaths: profile.companionPaths } : {}),
    ...(policy.hardlinkFallback ? { hardlinkFallback: policy.hardlinkFallback } : {}),
    ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
    sourceId: policy.id,
    adapterId: input.adapterId ?? policy.adapter,
    confidence: plan.confidence,
    ...(plan.ruleId ? { ruleId: plan.ruleId } : {}),
    mime: profile.mime,
    category: plan.category,
    tags: plan.tags,
    summary: profileSummary(profile, plan),
    ...(plan.displayTitle ? { displayTitle: plan.displayTitle } : {}),
    ...(plan.project ? { project: plan.project } : {}),
    originalName: sourceName,
    router: plan.router,
    ...(profile.textPreview ? { textPreview: profile.textPreview.slice(0, 1_000) } : {}),
    ...(profile.sourceContext ? { sourceContext: profile.sourceContext } : {}),
    targetDir: input.targetDir,
    ...(effectiveSuggestedDir ? { suggestedDir: effectiveSuggestedDir } : {}),
    ...(input.suggestedName ? { suggestedName: input.suggestedName } : {}),
    review: plan.review,
    sourceSha256: input.sourceSha256,
    sourceSize: input.sourceSize,
    ...(input.sourceMtimeMs !== undefined ? { sourceMtimeMs: input.sourceMtimeMs } : {}),
    notes: plan.reasons.slice(0, 6).join(" | ").slice(0, 1_000),
    ...(input.tier !== undefined ? { tier: input.tier } : {}),
    ...(plan.metrics?.inputTokens !== undefined ? { inputTokens: plan.metrics.inputTokens } : {}),
    ...(plan.metrics?.outputTokens !== undefined ? { outputTokens: plan.metrics.outputTokens } : {}),
    ...(plan.metrics?.cacheReadTokens !== undefined ? { cacheReadTokens: plan.metrics.cacheReadTokens } : {}),
    ...(plan.metrics?.costUsd !== undefined ? { costUsd: plan.metrics.costUsd } : {}),
    ...(plan.metrics?.toolCalls !== undefined ? { toolCalls: plan.metrics.toolCalls } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
  };
}
