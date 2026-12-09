import path from "node:path";

import type { CacheSubtype } from "@pifv/shared";
import { CACHE_SUBTYPES } from "@pifv/shared";
import type { CacheAuditReport, CacheStatusReport, PatternAnalysis, RuleReplayReport } from "@pifv/pipeline";

import type { StoredPlan } from "./plan-store.js";

export function formatPlan(plan: StoredPlan): string {
  const lines = [
    `planId=${plan.id}`,
    `router=${plan.routerMode} (preview only; apply_plan re-validates with fs-guard)`,
    `planned=${plan.files.length} skipped=${plan.skipped.length}`,
  ];

  const visibleLimit = 40;
  plan.files.slice(0, visibleLimit).forEach((entry, index) => {
    const confidence = entry.plan.confidence.toFixed(2);
    const review = entry.plan.review ? " REVIEW" : "";
    const rule = entry.plan.ruleId ? ` rule=${entry.plan.ruleId}` : "";
    lines.push(
      `${index + 1}. ${entry.profile.path}`,
      `   -> ${entry.targetPath}`,
      `   category=${entry.plan.category} confidence=${confidence} strategy=${entry.plan.strategy}${review}${rule}`,
    );
    for (const reason of entry.plan.reasons.slice(0, 4)) lines.push(`   - ${reason}`);
    for (const warning of entry.profile.warnings.slice(0, 3)) lines.push(`   ! ${warning}`);
  });

  if (plan.files.length > visibleLimit) {
    const bucketCounts = new Map<string, number>();
    for (const entry of plan.files.slice(visibleLimit)) {
      bucketCounts.set(entry.plan.targetDir, (bucketCounts.get(entry.plan.targetDir) ?? 0) + 1);
    }
    lines.push(`... and ${plan.files.length - visibleLimit} more file(s):`);
    for (const [dir, count] of [...bucketCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
      lines.push(`   ${dir}: ${count} file(s)`);
    }
  }

  for (const entry of plan.skipped.slice(0, 20)) lines.push(`SKIPPED ${entry.sourcePath}: ${entry.reason}`);
  if (plan.skipped.length > 20) lines.push(`... and ${plan.skipped.length - 20} more skipped`);

  return lines.join("\n");
}

export function formatConfirmation(plan: StoredPlan): string {
  const bucketCounts = new Map<string, number>();
  for (const entry of plan.files) {
    bucketCounts.set(entry.plan.targetDir, (bucketCounts.get(entry.plan.targetDir) ?? 0) + 1);
  }
  const lines: string[] = [];
  if (plan.files.length > 12) {
    lines.push(`Batch size: ${plan.files.length} file(s) across ${bucketCounts.size} destination folder(s):`);
    for (const [dir, count] of [...bucketCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      lines.push(`- ${dir}: ${count} file(s)`);
    }
    lines.push("", "Sample destinations:");
  }
  const preview = plan.files.slice(0, 12).map((entry, index) => {
    const review = entry.plan.review ? " [REVIEW]" : "";
    return `${index + 1}. ${entry.profile.name} -> ${entry.plan.targetDir}/${path.basename(entry.targetPath)} (${entry.plan.confidence.toFixed(2)})${review}`;
  });
  lines.push(...preview);
  if (plan.files.length > preview.length) lines.push(`... and ${plan.files.length - preview.length} more`);
  lines.push("", "This moves/copies real files through fs-guard. Apply?");
  return lines.join("\n");
}

export function formatAnalysis(analysis: PatternAnalysis): string {
  const lines = [
    `Examined ${analysis.examined.corrections} correction preference(s) and ${analysis.examined.tier2Decisions} Tier-2 decision(s).`,
  ];
  if (analysis.candidates.length === 0) {
    lines.push("No recurring pattern reached the threshold.");
    return lines.join("\n");
  }
  lines.push(`Candidates (${analysis.candidates.length}):`);
  for (const candidate of analysis.candidates) {
    const broad = candidate.broad ? "  [BROAD: needs a name pattern or source scope]" : "";
    const costNote =
      candidate.totalTokens || candidate.costUsd
        ? ` tokens=${candidate.totalTokens ?? 0} cost=$${(candidate.costUsd ?? 0).toFixed(4)}`
        : "";
    lines.push(
      `  [${candidate.source}] ${candidate.sampleCount}x -> ${candidate.targetDir}${broad}${costNote}`,
      `    rule: ${candidate.ruleId}${candidate.alreadyProposed ? " (already proposed)" : ""}`,
    );
    const matchers: string[] = [];
    if (candidate.fileExt) matchers.push(`ext=${candidate.fileExt}`);
    if (candidate.mime) matchers.push(`mime=${candidate.mime}`);
    if (candidate.contentPattern) matchers.push(`content=/${candidate.contentPattern}/i`);
    if (candidate.archiveEntries) matchers.push(`archive=${candidate.archiveEntries.join(",")}`);
    if (candidate.namePattern) matchers.push(`name=/${candidate.namePattern}/i`);
    if (candidate.sourceIds) matchers.push(`sources=${candidate.sourceIds.join(",")}`);
    if (matchers.length) lines.push(`    match: ${matchers.join(" ")}`);
    for (const reason of candidate.reasons.slice(0, 3)) lines.push(`    - ${reason}`);
  }
  return lines.join("\n");
}

export function formatReplay(report: RuleReplayReport): string {
  const lines = [
    `Historical samples: ${report.samples}`,
    `Active rules: matched ${report.active.matched}; expected-direction mismatches ${report.active.expectedMismatches}`,
    `After merge: matched ${report.combined.matched}; new hits ${report.combined.newHits}`,
  ];
  if (report.proposals.length === 0) {
    lines.push("No proposals to replay.");
  } else {
    lines.push(`Proposals (${report.proposals.length}):`);
    for (const proposal of report.proposals) {
      lines.push(
        `  ${proposal.ruleId} -> ${proposal.targetDir}`,
        `    matched=${proposal.matchedSamples} new=${proposal.newHits} redundant=${proposal.redundant} shadowed=${proposal.shadowed} undoConflicts=${proposal.undoConflicts ?? 0} expected-match=${proposal.expectedMatches} expected-miss=${proposal.expectedMismatches}`,
      );
      for (const conflict of proposal.conflicts.slice(0, 5)) {
        const tag = conflict.kind === "undo-regression" ? "UNDO-CONFLICT" : "CONFLICT";
        lines.push(
          `    ${tag} ${conflict.sampleName}: active ${conflict.activeRuleId} -> ${conflict.activeTargetDir}, proposal -> ${conflict.proposedTargetDir}, expected ${conflict.expectedDir}`,
        );
      }
    }
  }
  for (const warning of report.warnings) lines.push(`! ${warning}`);
  return lines.join("\n");
}

export function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 || value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function parseCacheSubtypeFilter(
  values: string[] | undefined,
): { ok: true; values?: CacheSubtype[] } | { ok: false; message: string } {
  if (!values?.length) return { ok: true };
  const allowed = new Set<string>(CACHE_SUBTYPES);
  const invalid = values.filter((value) => !allowed.has(value));
  if (invalid.length > 0) {
    return {
      ok: false,
      message: `Unknown cache subtype(s): ${invalid.join(", ")}. Valid: ${CACHE_SUBTYPES.join(", ")}`,
    };
  }
  return { ok: true, values: [...new Set(values)] as CacheSubtype[] };
}

export function formatCacheAudit(report: CacheAuditReport, includeEntries: boolean): string {
  const lines = [
    `L2 cache audit at ${new Date(report.generatedAt).toISOString()}`,
    `Policy: cold>=${report.policy.coldAfterDays}d hot<=${report.policy.hotWindowDays}d observe=${report.policy.observationDays}d threshold=${formatSize(report.policy.bloatThresholdBytes)}`,
    `Totals: ${report.summary.files} file(s), ${formatSize(report.summary.bytes)}; releasable ${report.summary.releasableFiles} file(s), ${formatSize(report.summary.releasableBytes)}`,
    `Safety: kept=${report.summary.keptFiles} protected=${report.summary.protectedFiles} locked=${report.summary.lockedFiles} temporary=${report.summary.temporaryFiles}`,
  ];
  for (const software of report.software) {
    lines.push(
      `Software ${software.software}: ${software.files} file(s), ${formatSize(software.bytes)}; release ${software.releasableFiles}/${formatSize(software.releasableBytes)}${software.overThreshold ? ` BLOAT +${formatSize(software.overByBytes)}` : ""} (sources=${software.sourceIds.join(",")})`,
    );
  }
  for (const source of report.sources) {
    const state = source.enabled ? "on" : "off";
    const suffix =
      source.status === "ok" ? "" : `  [${source.status}${source.error ? `: ${source.error}` : ""}]`;
    lines.push(
      `${source.sourceId} (${source.software}, ${source.adapter}, ${source.strategy}, ${state})${suffix}`,
      `  ${source.files} file(s), ${formatSize(source.bytes)}${source.overThreshold ? `  BLOAT +${formatSize(source.overByBytes)}` : ""}`,
    );
    for (const subtype of source.subtypes) {
      if (subtype.files === 0) continue;
      lines.push(
        `  ${subtype.subtype}: ${subtype.files} file(s), ${formatSize(subtype.bytes)}; hot=${subtype.hotFiles} warm=${subtype.warmFiles} cold=${subtype.coldFiles}; release=${subtype.releasableFiles}/${formatSize(subtype.releasableBytes)}${subtype.overThreshold ? " BLOAT" : ""}`,
      );
    }
  }
  lines.push(
    `Manifest ${report.manifest.manifestId}: ${report.manifest.totals.candidates} candidate(s), ${formatSize(report.manifest.totals.candidateBytes)}${report.manifest.truncated ? " (truncated)" : ""}`,
  );
  if (includeEntries) {
    for (const entry of report.manifest.candidates.slice(0, 40)) {
      lines.push(
        `  ${entry.subtype.padEnd(16)} ${formatSize(entry.sizeBytes).padStart(9)}  ${entry.ageDays}d  ${entry.path}`,
      );
    }
    if (report.manifest.candidates.length > 40) {
      lines.push(`  ... and ${report.manifest.candidates.length - 40} more`);
    }
  }
  for (const warning of report.warnings) lines.push(`! ${warning}`);
  return lines.join("\n");
}

export function formatCacheStatus(report: CacheStatusReport): string {
  const { summary } = report;
  const lines = [
    `Cache observations at ${new Date(report.now).toISOString()}`,
    `Observing ${summary.observing} batch(es), ${formatSize(summary.observingBytes)}; due ${summary.due} batch(es), ${formatSize(summary.dueBytes)}`,
    `History: released=${summary.released} restored=${summary.restored} failed=${summary.failed}`,
  ];
  if (report.observations.length === 0) {
    lines.push("No observations yet. Run stage_cache_cleanup after audit_caches.");
    return lines.join("\n");
  }
  for (const observation of report.observations) {
    const record = observation.record;
    const state =
      record.status === "observing"
        ? observation.due
          ? "DUE FOR RELEASE"
          : `${observation.remainingDays.toFixed(1)} day(s) left`
        : record.status.toUpperCase();
    lines.push(
      `${record.txId}  ${state}`,
      `  ${record.fileCount} file(s), ${formatSize(record.totalBytes)}; created=${new Date(record.createdAt).toISOString()} releaseAfter=${new Date(record.releaseAfter).toISOString()}`,
      `  sources=${record.sourceIds.join(",") || "(none)"}${observation.observationDirExists ? "" : "  STAGING DIRECTORY MISSING"}`,
    );
    if (record.status === "observing" && observation.due) {
      lines.push(
        `  release: release_cache_observation txId=${record.txId} (interactive confirmation) or pifv cache release ${record.txId} --confirm`,
      );
    } else if (record.status === "observing") {
      lines.push(`  restore/abort: pifv undo ${record.txId}`);
    }
    if (record.notes) lines.push(`  notes: ${record.notes}`);
  }
  if (summary.due > 0) {
    lines.push(
      "",
      "Release is permanent: it deletes only the staged observation copy. Verify the host software still works before confirming.",
    );
  }
  return lines.join("\n");
}

export function formatCorrection(entry: {
  kind: string;
  fileName: string;
  mime: string;
  predictedDir?: string;
  predictedPath?: string;
  correctedDir?: string;
  correctedPath?: string;
  reason?: string;
}): string {
  const proposed = entry.predictedDir ?? entry.predictedPath ?? "(unknown)";
  const final = entry.correctedDir ?? entry.correctedPath ?? "(unknown)";
  const reason = entry.reason ? `  reason: ${entry.reason}` : "";
  return `- [${entry.kind}] ${entry.fileName} (${entry.mime}): ${proposed} -> ${final}${reason}`;
}

export function formatSkillValidation(result: {
  valid: boolean;
  skillDir: string;
  filesChecked: number;
  name?: string;
  issues: Array<{ severity: string; code: string; message: string; file?: string; line?: number }>;
}): string {
  const lines = [
    `${result.valid ? "VALID" : "INVALID"} ${result.skillDir} (${result.filesChecked} file(s) scanned)`,
  ];
  if (result.name) lines.push(`name: ${result.name}`);
  for (const issue of result.issues) {
    const location = issue.file ? ` ${issue.file}${issue.line ? `:${issue.line}` : ""}` : "";
    lines.push(`  ${issue.severity.toUpperCase()} ${issue.code}${location}: ${issue.message}`);
  }
  if (result.issues.length === 0) lines.push("No safety or frontmatter issues found.");
  return lines.join("\n");
}
