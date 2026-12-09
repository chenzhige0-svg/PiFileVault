/**
 * PiFileVault L3 extension.
 *
 * Load it inside pi with:
 *   pi -e <repo>/extensions/pi-file-tools/index.ts
 *
 * For auto-discovery and `/reload`, create `.pi/extensions/pifv.ts` containing
 * a re-export of this file (see README.md). Build the workspace first so the
 * `@pifv/*` imports resolve to dist/.
 *
 * Tools:
 *   - query_index   read the SQLite index across every source
 *   - plan_batch    dry-run one or more files and stage an immutable plan
 *   - apply_plan    confirm a staged plan, then execute it through fs-guard
 *   - preview_plan  deprecated single-file alias for plan_batch
 *   - undo_tx       undo a transaction through fs-guard
 *   - audit_caches  read-only L2 cache audit and cleanup manifest
 *   - stage_cache_cleanup  confirm, then move cold cache files into an
 *     observation directory under _Trash
 *   - propose_rule  append a matcher-rich rule to rules.proposed.yaml
 *   - analyze_patterns / test_rule_proposal / promote_rules  mine, replay and
 *     atomically merge Tier-1 rules (never silently edit rules.yaml)
 *   - validate_skill / scaffold_skill  enforce the Skill safety contract
 *   - recall_corrections  query the correction memory by path/ext/keyword
 *   - review_list / resolve_review  close the _Review loop
 *   - override_plan change a staged destination and record the correction
 *
 * Context:
 *   - `before_agent_start` injects taxonomy, vault tree, _Review backlog,
 *     active rules and correction memory into the system prompt;
 *   - `ctx.ui.setStatus` keeps the sandbox/review counters in the footer.
 *
 * Guardrails:
 *   - `tool_call` blocks native write/edit/bash/powershell access to the vault,
 *     the ledger, active config and paths outside the repository;
 *   - `user_bash` reports the same violations instead of executing the command;
 *   - one PipelineRuntime is reused per router mode until session_shutdown, so
 *     SQLite and YAML are not reopened on every tool call.
 */
import { existsSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CACHE_SUBTYPES,
  type CacheSubtype,
  type LoadedConfig,
  type RouterMode,
} from "@pifv/shared";
import {
  appendProposedRule,
  defaultSkillsRoot,
  findRepoRoot,
  isInsideRoot,
  loadProjectConfig,
  scaffoldSkill,
  validateSkillDirectory,
} from "@pifv/shared";
import { FsGuardError, type ExecuteFileRequest } from "@pifv/fs-guard";
import type { CacheAuditReport, PatternAnalysis, RuleReplayReport } from "@pifv/pipeline";
import { buildExecuteRequest, createRuntime, type PipelineRuntime } from "@pifv/pipeline";
import { Type, type Static } from "typebox";

import {
  createGuardPolicy,
  evaluateToolCall,
  evaluateUserBash,
  isMutatingTool,
  type GuardPolicy,
} from "./guard.js";
import { registerL3Context } from "./l3-context.js";
import { PlanStore, type PlannedFile, type SkippedFile, type StoredPlan } from "./plan-store.js";

const QuerySchema = Type.Object({
  query: Type.Optional(
    Type.String({ description: "Search path, original filename, category, tags, or summary (FTS5 + substring)" }),
  ),
  extension: Type.Optional(Type.String({ description: "Extension filter, for example .pdf" })),
  category: Type.Optional(Type.String({ description: "Category prefix filter, for example Finance" })),
  sources: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Restrict to these source ids (L1 inbox, L2 cache, etc.). Omit to search every indexed source.",
    }),
  ),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })),
});
type QueryArgs = Static<typeof QuerySchema>;

const AuditCachesSchema = Type.Object({
  sources: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "L2 source ids to audit. Omit for every enabled L2 source; an explicit id may be disabled.",
    }),
  ),
  subtypes: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Limit manifest candidates to these cache subtypes, e.g. thumbnails or media-cache",
    }),
  ),
  includeEntries: Type.Optional(
    Type.Boolean({ description: "Include top per-file candidates, not just aggregates (default false)" }),
  ),
  maxManifestEntries: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  bloatThresholdBytes: Type.Optional(Type.Integer({ minimum: 1 })),
});
type AuditCachesArgs = Static<typeof AuditCachesSchema>;

const StageCacheCleanupSchema = Type.Object({
  sources: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "L2 source ids to stage. Omit for every enabled L2 source.",
    }),
  ),
  subtypes: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Limit staging to these cache subtypes",
    }),
  ),
  maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
});
type StageCacheCleanupArgs = Static<typeof StageCacheCleanupSchema>;

const PlanBatchSchema = Type.Object({
  paths: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: 500,
      description: "Files to preview. Absolute, or relative to the current pi cwd.",
    }),
  ),
  dir: Type.Optional(
    Type.String({
      minLength: 1,
      description: "Directory to scan into a batch plan (usable alone or alongside paths).",
    }),
  ),
  extension: Type.Optional(
    Type.String({ description: "Optional extension filter when scanning dir, e.g. .pdf or pdf" }),
  ),
  namePattern: Type.Optional(
    Type.String({ description: "Optional case-insensitive filename regex when scanning dir" }),
  ),
  recursive: Type.Optional(
    Type.Boolean({ description: "Scan subdirectories recursively when dir is given (default false)" }),
  ),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 500, description: "Max files collected from dir (default 100, max 500)" }),
  ),
});
type PlanBatchArgs = Static<typeof PlanBatchSchema>;

const ApplyPlanSchema = Type.Object({
  planId: Type.String({ minLength: 1, maxLength: 120, description: "planId returned by plan_batch" }),
});
type ApplyPlanArgs = Static<typeof ApplyPlanSchema>;

const PreviewSchema = Type.Object({
  path: Type.String({ description: "File to preview (absolute, or relative to the current pi cwd)" }),
});
type PreviewArgs = Static<typeof PreviewSchema>;

const UndoSchema = Type.Object({
  txId: Type.Optional(Type.String({ description: "Transaction id to undo" })),
  last: Type.Optional(Type.Boolean({ description: "Undo the most recent applied transaction" })),
  reason: Type.Optional(
    Type.String({ maxLength: 500, description: "Why the routing decision was wrong; stored with the correction" }),
  ),
});
type UndoArgs = Static<typeof UndoSchema>;

const ProposeRuleSchema = Type.Object({
  id: Type.String({ description: "Stable rule id, kebab-case" }),
  description: Type.String({ description: "Human explanation of the rule" }),
  extensions: Type.Optional(
    Type.Array(Type.String(), { description: "Extensions, with or without a leading dot" }),
  ),
  mimePrefixes: Type.Optional(
    Type.Array(Type.String(), {
      description: "MIME prefixes, e.g. application/pdf; matches parameters after the prefix",
    }),
  ),
  namePattern: Type.Optional(
    Type.String({ description: "Case-insensitive filename regex; keep it narrow" }),
  ),
  excludeNamePatterns: Type.Optional(
    Type.Array(Type.String(), { description: "Filename regexes that veto this rule" }),
  ),
  archiveEntries: Type.Optional(
    Type.Array(Type.String(), {
      description: "Archive entry suffixes that match inside .zip/.7z/.rar (Tier-1.5)",
    }),
  ),
  contentPattern: Type.Optional(
    Type.String({ description: "Case-insensitive regex matched against light extracted textPreview (Tier-1.5)" }),
  ),
  excludeContentPatterns: Type.Optional(
    Type.Array(Type.String(), { description: "Extracted textPreview regexes that veto this rule (Tier-1.5)" }),
  ),
  sourceIds: Type.Optional(
    Type.Array(Type.String(), { description: "Source ids this rule applies to, e.g. a WeChat L2 cache" }),
  ),
  priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000, description: "Higher evaluates first" })),
  minSizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  maxSizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  targetDir: Type.String({ description: "Relative target under Workspace/, no .. or drive letters" }),
  category: Type.String({ description: "Human-readable category" }),
  strategy: Type.Optional(
    Type.Union([Type.Literal("move"), Type.Literal("copy"), Type.Literal("hardlink"), Type.Literal("index-only")], {
      description: "Action strategy for L1 matches; L2 source policy still wins",
    }),
  ),
  renameTemplate: Type.Optional(
    Type.String({
      description: "Deterministic rename template, e.g. {date}_{name}; tokens: {name},{ext},{date},{year},{month},{day},{category}",
    }),
  ),
  confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
});
type ProposeRuleArgs = Static<typeof ProposeRuleSchema>;

const AnalyzePatternsSchema = Type.Object({
  minSamples: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Minimum recurring samples" })),
  sampleLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  writeProposals: Type.Optional(
    Type.Boolean({ description: "Append safe candidates to rules.proposed.yaml (default true)" }),
  ),
  includeBroad: Type.Optional(
    Type.Boolean({ description: "Also propose extension-only candidates for ambiguous formats" }),
  ),
});
type AnalyzePatternsArgs = Static<typeof AnalyzePatternsSchema>;

const TestRuleProposalSchema = Type.Object({
  sampleLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
});
type TestRuleProposalArgs = Static<typeof TestRuleProposalSchema>;

const PromoteRulesSchema = Type.Object({
  ids: Type.Optional(Type.Array(Type.String(), { description: "Only promote these proposal ids" })),
  allowConflicts: Type.Optional(
    Type.Boolean({ description: "Merge even when replay shows an active rule or undo counter-example conflict" }),
  ),
  position: Type.Optional(
    Type.Union([Type.Literal("append"), Type.Literal("prepend")], {
      description: "Insert at the start (prepend) or end (append) of rules.yaml",
    }),
  ),
  beforeRuleId: Type.Optional(
    Type.String({ description: "Insert promoted rules immediately before this existing rule id" }),
  ),
});
type PromoteRulesArgs = Static<typeof PromoteRulesSchema>;

const ValidateSkillSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Skill directory (absolute or relative to the pi cwd)" })),
  id: Type.Optional(Type.String({ description: "Skill id under extensions/skills" })),
});
type ValidateSkillArgs = Static<typeof ValidateSkillSchema>;

const ScaffoldSkillSchema = Type.Object({
  id: Type.String({ description: "New skill id, lowercase kebab-case" }),
  description: Type.String({
    description: "What the skill does and when it applies; used as the routing description",
  }),
  title: Type.Optional(Type.String({ description: "Optional Markdown title" })),
});
type ScaffoldSkillArgs = Static<typeof ScaffoldSkillSchema>;

const planStore = new PlanStore();
const runtimePromises = new Map<RouterMode, Promise<PipelineRuntime>>();
let configPromise: Promise<LoadedConfig> | undefined;
let cachedConfigStamp: string | undefined;
let guardPromise: Promise<GuardPolicy> | undefined;
let cachedGuardStamp: string | undefined;

function repoConfigDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const candidate = path.join(findRepoRoot(here), "config");
    return existsSync(path.join(candidate, "agent.yaml")) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function resolveActiveConfigDir(): string {
  return process.env.PIFV_CONFIG_DIR ?? repoConfigDir() ?? path.resolve(process.cwd(), "config");
}

function configStamp(): string {
  const dir = resolveActiveConfigDir();
  const files = ["agent.yaml", "sources.yaml", "rules.yaml", "taxonomy.md"];
  const mtimes = files.map((file) => {
    try {
      const info = statSync(path.join(dir, file));
      return `${file}:${info.mtimeMs}:${info.size}`;
    } catch {
      return `${file}:missing`;
    }
  });
  return `${dir}|strict=${process.env.PIFV_GUARD_STRICT ?? "default"}|${mtimes.join(",")}`;
}

async function reloadActiveRuntimes(): Promise<void> {
  for (const runtimePromise of runtimePromises.values()) {
    try {
      const runtime = await runtimePromise;
      await runtime.pipeline.reloadConfig(true);
    } catch {
      // Ignore uninitialized or closed runtimes during hot reload.
    }
  }
}

async function loadExtensionConfig(): Promise<LoadedConfig> {
  if (process.env.PIFV_CONFIG_DIR) return loadProjectConfig();
  const configDir = repoConfigDir();
  return configDir ? loadProjectConfig({ configDir }) : loadProjectConfig();
}

/** Caches config until underlying YAML/taxonomy files or guard env flags change. */
function extensionConfig(): Promise<LoadedConfig> {
  const stamp = configStamp();
  if (configPromise && cachedConfigStamp === stamp) return configPromise;

  const isRefresh = cachedConfigStamp !== undefined && cachedConfigStamp !== stamp;
  cachedConfigStamp = stamp;
  guardPromise = undefined;
  cachedGuardStamp = undefined;
  const pending = loadExtensionConfig()
    .then(async (config) => {
      planStore.configurePersistence(path.join(path.dirname(config.paths.database), "plans.json"));
      if (isRefresh) await reloadActiveRuntimes();
      return config;
    })
    .catch((error) => {
      if (configPromise === pending) {
        configPromise = undefined;
        cachedConfigStamp = undefined;
      }
      throw error;
    });
  configPromise = pending;
  return pending;
}

function invalidateConfigAndGuard(): void {
  configPromise = undefined;
  cachedConfigStamp = undefined;
  guardPromise = undefined;
  cachedGuardStamp = undefined;
}

function runtimeFor(mode: RouterMode): Promise<PipelineRuntime> {
  const existing = runtimePromises.get(mode);
  if (existing) return existing;

  const created = extensionConfig().then((config) => createRuntime(config, { routerMode: mode }));
  const pending = created.catch((error) => {
    if (runtimePromises.get(mode) === pending) runtimePromises.delete(mode);
    throw error;
  });
  runtimePromises.set(mode, pending);
  return pending;
}

async function closeRuntimes(): Promise<void> {
  const pending = [...runtimePromises.values()];
  runtimePromises.clear();
  for (const runtimePromise of pending) {
    try {
      await (await runtimePromise).close();
    } catch {
      // A runtime that failed to start has nothing to close.
    }
  }
}

function guardPolicy(): Promise<GuardPolicy> {
  const stamp = configStamp();
  if (guardPromise && cachedGuardStamp === stamp) return guardPromise;

  cachedGuardStamp = stamp;
  const pending = extensionConfig()
    .then((config) => createGuardPolicy(config))
    .catch((error) => {
      if (guardPromise === pending) {
        guardPromise = undefined;
        cachedGuardStamp = undefined;
      }
      throw error;
    });
  guardPromise = pending;
  return pending;
}

function text(value: string): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  return { content: [{ type: "text", text: value }], details: {} };
}

function errorText(error: unknown): string {
  if (error instanceof FsGuardError) return `[${error.code}] ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

function blockedBash(reason: string): { result: { output: string; exitCode: number; cancelled: boolean; truncated: boolean } } {
  return {
    result: {
      output: `[pifv-guard] ${reason}`,
      exitCode: 1,
      cancelled: false,
      truncated: false,
    },
  };
}

function resolveInputPath(raw: string, cwd: string): string {
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of paths) {
    const key = process.platform === "win32" ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function normalizeExtensionFilter(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

async function collectDirectoryFiles(
  rootDir: string,
  options: {
    recursive: boolean;
    extension?: string;
    nameRegex?: RegExp;
    limit: number;
  },
): Promise<string[]> {
  const queue = [rootDir];
  const collected: string[] = [];
  const skipDirs = new Set([".git", "node_modules", "_Trash", "_Review", "_Incoming"]);

  while (queue.length > 0 && collected.length < options.limit) {
    const dir = queue.shift()!;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (collected.length >= options.limit) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (options.recursive && !skipDirs.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.extension && path.extname(entry.name).toLowerCase() !== options.extension) continue;
      if (options.nameRegex && !options.nameRegex.test(entry.name)) continue;
      collected.push(fullPath);
    }
  }

  return collected;
}

async function collectPlan(
  runtime: PipelineRuntime,
  paths: string[],
): Promise<{ files: PlannedFile[]; skipped: SkippedFile[] }> {
  const files: PlannedFile[] = [];
  const skipped: SkippedFile[] = [];

  for (const sourcePath of paths) {
    const result = await runtime.pipeline.process(sourcePath, { dryRun: true });
    if (result.status === "skipped") {
      skipped.push({ sourcePath, reason: result.reason });
      continue;
    }
    if (!result.targetPath) {
      skipped.push({ sourcePath, reason: "index-only plan has no destination; nothing to apply" });
      continue;
    }
    const sourceInfo = await stat(sourcePath);
    files.push({
      sourcePath,
      profile: result.profile,
      plan: result.plan,
      policy: result.policy,
      targetPath: result.targetPath,
      sourceSize: sourceInfo.size,
      sourceMtimeMs: sourceInfo.mtimeMs,
    });
  }

  return { files, skipped };
}

function formatPlan(plan: StoredPlan): string {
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

function formatConfirmation(plan: StoredPlan): string {
  const bucketCounts = new Map<string, number>();
  for (const entry of plan.files) {
    bucketCounts.set(entry.plan.targetDir, (bucketCounts.get(entry.plan.targetDir) ?? 0) + 1);
  }
  const lines: string[] = [];
  if (plan.files.length > 12) {
    lines.push(
      `Batch size: ${plan.files.length} file(s) across ${bucketCounts.size} destination folder(s):`,
    );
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

function formatAnalysis(analysis: PatternAnalysis): string {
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
    if (candidate.namePattern) matchers.push(`name=/${candidate.namePattern}/i`);
    if (candidate.sourceIds) matchers.push(`sources=${candidate.sourceIds.join(",")}`);
    if (matchers.length) lines.push(`    match: ${matchers.join(" ")}`);
    for (const reason of candidate.reasons.slice(0, 3)) lines.push(`    - ${reason}`);
  }
  return lines.join("\n");
}

function formatReplay(report: RuleReplayReport): string {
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

function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 || value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function parseCacheSubtypeFilter(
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

function formatCacheAudit(report: CacheAuditReport, includeEntries: boolean): string {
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
    const suffix = source.status === "ok" ? "" : `  [${source.status}${source.error ? `: ${source.error}` : ""}]`;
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
      lines.push(`  ${entry.subtype.padEnd(16)} ${formatSize(entry.sizeBytes).padStart(9)}  ${entry.ageDays}d  ${entry.path}`);
    }
    if (report.manifest.candidates.length > 40) {
      lines.push(`  ... and ${report.manifest.candidates.length - 40} more`);
    }
  }
  for (const warning of report.warnings) lines.push(`! ${warning}`);
  return lines.join("\n");
}

function formatSkillValidation(result: Awaited<ReturnType<typeof validateSkillDirectory>>): string {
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

function applyRequest(entry: PlannedFile): ExecuteFileRequest {
  // No txId: fs-guard generates a fresh one per attempt, so a retry after a
  // partial failure does not collide with the failed transaction row.
  return buildExecuteRequest({
    profile: entry.profile,
    plan: entry.plan,
    policy: entry.policy,
    targetPath: entry.targetPath,
    targetDir: entry.plan.targetDir,
    ...(entry.plan.suggestedNewDir ? { suggestedDir: entry.plan.suggestedNewDir } : {}),
    sourceSha256: entry.profile.sha256,
    sourceSize: entry.sourceSize,
    sourceMtimeMs: entry.sourceMtimeMs,
  });
}

export default function piFileTools(pi: ExtensionAPI): void {
  const l3Context = registerL3Context(pi, {
    runtimeFor,
    planStore,
    text,
    errorText,
    resolveInputPath,
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isMutatingTool(event.toolName)) return;
    try {
      const policy = await guardPolicy();
      const input = event.input as unknown as Record<string, unknown>;
      const decision = evaluateToolCall(event.toolName, input, { cwd: ctx.cwd }, policy);
      if (decision.block) {
        return { block: true, reason: `pifv-guard: ${decision.reason ?? "operation blocked"}` };
      }
      if (decision.confirm) {
        if (!ctx.hasUI) {
          return {
            block: true,
            reason: `pifv-guard: ${decision.reason ?? "interactive confirmation required in safe mode"}`,
          };
        }
        const preview = typeof input.command === "string" ? input.command.slice(0, 260) : event.toolName;
        const approved = await ctx.ui.confirm(
          "Run non-allowlisted shell command?",
          `${decision.reason ?? "Non-allowlisted shell command"}\n\nCommand: ${preview}\n\nAllow once?`,
        );
        if (!approved) {
          return { block: true, reason: "pifv-guard: user declined shell command confirmation." };
        }
      }
    } catch (error) {
      return {
        block: true,
        reason: `pifv-guard: cannot load PiFileVault config (${errorText(error)}); refusing mutating native tools.`,
      };
    }
  });

  pi.on("tool_execution_end", async (event) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    invalidateConfigAndGuard();
    await reloadActiveRuntimes();
    l3Context.invalidate();
  });

  pi.on("user_bash", async (event) => {
    try {
      const policy = await guardPolicy();
      const decision = evaluateUserBash(event.command, event.cwd, policy);
      if (!decision.block) return;
      return blockedBash(decision.reason ?? "command blocked");
    } catch (error) {
      return blockedBash(`cannot load PiFileVault config (${errorText(error)}); command not run`);
    }
  });

  pi.on("session_shutdown", async () => {
    await closeRuntimes();
  });

  pi.registerTool({
    name: "query_index",
    label: "Query PiFileVault index",
    description:
      "Search the PiFileVault SQLite ledger across every source (L1 inbox, L2 caches, manual imports) by path, original filename, category, tags, summary (FTS5), source context (software, relative path, inferred date, channel/project, bibliographic title/creators/subjects), extension, or an explicit source filter. Read-only.",
    parameters: QuerySchema,
    async execute(_toolCallId, params: QueryArgs) {
      const runtime = await runtimeFor("mock");
      const files = runtime.ledger.searchFiles({
        ...(params.query ? { query: params.query } : {}),
        ...(params.extension ? { extension: params.extension } : {}),
        ...(params.category ? { category: params.category } : {}),
        ...(params.sources?.length ? { sourceIds: params.sources } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      });
      const sources = runtime.ledger.listFileSources();
      const sourceSummary = sources.length
        ? sources
            .map((entry) => `${entry.sourceId ?? "(unattributed)"}=${entry.files}`)
            .join(", ")
        : "(empty index)";

      if (files.length === 0) {
        return text(`No indexed files matched. Indexed sources: ${sourceSummary}`);
      }
      const lines = files.map((file) => {
        const meta: string[] = [];
        if (file.sourceId) meta.push(`source=${file.sourceId}`);
        if (file.originalName && file.originalName !== path.basename(file.path)) {
          meta.push(`orig=${file.originalName}`);
        }
        if (file.category) meta.push(`category=${file.category}`);
        if (file.tags.length) meta.push(`tags=${file.tags.join(",")}`);
        if (file.sourceContext) {
          const context = file.sourceContext;
          const evidence = [
            context.software,
            context.channelOrProject,
            context.inferredDate,
            context.relativePath,
          ].filter((value): value is string => typeof value === "string" && value.length > 0);
          if (evidence.length) meta.push(`context=${evidence.join(" | ")}`);
          const title = context.sidecarMetadata?.title;
          if (typeof title === "string" && title.trim()) meta.push(`title=${title.slice(0, 80)}`);
        }
        const detail = meta.length ? `\n  ${meta.join("  ")}` : "";
        const summary = file.summary ? `\n  summary=${file.summary.slice(0, 140)}` : "";
        return `${file.ext || "(no ext)"}  ${file.path}${detail}${summary}\n  sha256=${file.sha256}  size=${file.size}  lastTx=${file.lastTxId ?? "-"}`;
      });
      const scope = params.sources?.length ? `sources=${params.sources.join(",")}` : "all sources";
      return text(`${files.length} file(s) (${scope}):\n${lines.join("\n")}\n\nIndexed sources: ${sourceSummary}`);
    },
  });

  pi.registerTool({
    name: "audit_caches",
    label: "Audit L2 caches",
    description:
      "Read-only audit of enabled L2 caches. Aggregates by software and cache subtype (thumbnails, avatars, media cache, update leftovers, logs, databases) with size, file count, hot/warm/cold split and bloat thresholds. Returns a reversible cleanup manifest; nothing is moved.",
    parameters: AuditCachesSchema,
    async execute(_toolCallId, params: AuditCachesArgs) {
      const parsed = parseCacheSubtypeFilter(params.subtypes);
      if (!parsed.ok) return text(parsed.message);
      try {
        const runtime = await runtimeFor("mock");
        const report = await runtime.cache.audit({
          ...(params.sources?.length ? { sourceIds: params.sources } : {}),
          ...(parsed.values ? { subtypes: parsed.values } : {}),
          ...(params.includeEntries !== undefined ? { includeEntries: params.includeEntries } : {}),
          ...(params.maxManifestEntries !== undefined
            ? { maxManifestEntries: params.maxManifestEntries }
            : {}),
          ...(params.bloatThresholdBytes !== undefined
            ? { bloatThresholdBytes: params.bloatThresholdBytes }
            : {}),
        });
        return text(formatCacheAudit(report, params.includeEntries ?? false));
      } catch (error) {
        return text(`Cache audit failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "stage_cache_cleanup",
    label: "Stage an observed L2 cache cleanup",
    description:
      "Move cold, safe L2 cache candidates into _Trash/cache-observation/<txId>/ after an interactive confirmation. Nothing is permanently deleted: `undo_tx` restores the exact files during the observation window, and release is a separate explicit CLI step.",
    parameters: StageCacheCleanupSchema,
    async execute(_toolCallId, params: StageCacheCleanupArgs, _signal, _onUpdate, ctx) {
      const parsed = parseCacheSubtypeFilter(params.subtypes);
      if (!parsed.ok) return text(parsed.message);
      if (!ctx.hasUI) {
        return text(
          "No interactive confirmation is available. Nothing was staged; run pi interactively or use `pifv cache stage --dry-run` first.",
        );
      }
      try {
        const runtime = await runtimeFor("mock");
        const preview = await runtime.cache.audit({
          ...(params.sources?.length ? { sourceIds: params.sources } : {}),
          ...(parsed.values ? { subtypes: parsed.values } : {}),
          maxManifestEntries: 50,
        });
        if (preview.manifest.totals.candidates === 0) {
          return text(`${formatCacheAudit(preview, false)}\n\nNo safe cold candidates; nothing was staged.`);
        }
        const summary = [
          `Candidates: ${preview.manifest.totals.candidates} file(s), ${formatSize(preview.manifest.totals.candidateBytes)}`,
          `Max staged this run: ${params.maxFiles ?? "policy default"} file(s)${
            params.maxBytes ? `, ${formatSize(params.maxBytes)}` : ""
          }`,
          preview.warnings.length ? `Warnings: ${preview.warnings.join("; ")}` : "",
          `Observation window: ${preview.policy.observationDays} day(s).`,
          "Files move into _Trash/cache-observation/<txId>/; undo restores them.",
          "Stage now?",
        ]
          .filter(Boolean)
          .join("\n");
        const confirmed = await ctx.ui.confirm("Stage L2 cache cleanup?", summary);
        if (!confirmed) return text("Cancelled. No cache files were moved.");

        const result = await runtime.cache.stage({
          ...(params.sources?.length ? { sourceIds: params.sources } : {}),
          ...(parsed.values ? { subtypes: parsed.values } : {}),
          ...(params.maxFiles !== undefined ? { maxFiles: params.maxFiles } : {}),
          ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
        });
        l3Context.invalidate();
        const lines = [
          `Staged ${result.totals.files} file(s), ${formatSize(result.totals.bytes)}.`,
        ];
        if (result.txId) lines.push(`transaction: ${result.txId}`);
        if (result.observationDir) lines.push(`observation: ${result.observationDir}`);
        if (result.releaseAfter) lines.push(`release after: ${new Date(result.releaseAfter).toISOString()}`);
        if (result.txId) lines.push(`undo with: undo_tx txId=${result.txId} or pifv undo ${result.txId}`);
        if (result.skipped.length) lines.push(`skipped: ${result.skipped.length} (changed, locked or unreadable)`);
        if (result.failures.length) lines.push(`failed: ${result.failures.length}`);
        if (!result.txId) lines.push("No files were staged.");
        return text(lines.join("\n"));
      } catch (error) {
        return text(`Cache staging failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "plan_batch",
    label: "Preview a PiFileVault plan",
    description:
      "Run files or a directory scan through the Tier 0/1/1.5/2 pipeline in dry-run mode (up to 500 files). Returns a persisted planId and exact destinations; nothing is changed. Call apply_plan with that planId after the user confirms.",
    parameters: PlanBatchSchema,
    async execute(_toolCallId, params: PlanBatchArgs, _signal, _onUpdate, ctx) {
      if (!params.paths?.length && !params.dir) {
        return text("Pass paths and/or dir to build a batch plan.");
      }
      let nameRegex: RegExp | undefined;
      if (params.namePattern) {
        try {
          nameRegex = new RegExp(params.namePattern, "i");
        } catch (error) {
          return text(`Invalid namePattern regex: ${errorText(error)}`);
        }
      }

      const runtime = await runtimeFor("mock");
      const collected: string[] = [];
      if (params.paths?.length) {
        collected.push(...params.paths.map((entry) => resolveInputPath(entry, ctx.cwd)));
      }
      if (params.dir) {
        const dirRoot = resolveInputPath(params.dir, ctx.cwd);
        const dirFiles = await collectDirectoryFiles(dirRoot, {
          recursive: params.recursive ?? false,
          ...(normalizeExtensionFilter(params.extension)
            ? { extension: normalizeExtensionFilter(params.extension) }
            : {}),
          ...(nameRegex ? { nameRegex } : {}),
          limit: Math.min(params.limit ?? 100, 500),
        });
        collected.push(...dirFiles);
      }

      const paths = dedupePaths(collected).slice(0, 500);
      if (paths.length === 0) {
        return text("No matching files found for the specified paths/directory.");
      }

      const { files, skipped } = await collectPlan(runtime, paths);
      if (files.length === 0) {
        const details = skipped.map((entry) => `SKIPPED ${entry.sourcePath}: ${entry.reason}`).join("\n");
        return text(`No applicable files; nothing was staged.\n${details || "(no paths)"}`);
      }

      const plan = planStore.add({ routerMode: "mock", files, skipped });
      return text(
        `${formatPlan(plan)}\n\nNothing has changed. After the user confirms, call apply_plan with planId=${plan.id}.`,
      );
    },
  });

  pi.registerTool({
    name: "apply_plan",
    label: "Apply a staged PiFileVault plan",
    description:
      "Execute a plan produced by plan_batch through fs-guard, after an interactive confirmation. Revalidates source size/mtime and allowed roots; never deletes files.",
    parameters: ApplyPlanSchema,
    async execute(_toolCallId, params: ApplyPlanArgs, _signal, _onUpdate, ctx) {
      await extensionConfig();
      const plan = planStore.get(params.planId);
      if (!plan) {
        return text(`Unknown or expired plan ${params.planId}. Run plan_batch again to produce a fresh preview.`);
      }
      if (plan.applied) return text(`Plan ${plan.id} was already applied.`);
      if (plan.files.length === 0) return text(`Plan ${plan.id} has no applicable files.`);

      if (!ctx.hasUI) {
        return text(
          "No interactive confirmation is available in this mode. Planned files were not changed; run pi interactively or use the CLI with --dry-run first.",
        );
      }

      let confirmed: boolean;
      try {
        confirmed = await ctx.ui.confirm("Apply PiFileVault plan?", formatConfirmation(plan));
      } catch (error) {
        return text(`Confirmation failed (${errorText(error)}). No files changed.`);
      }
      if (!confirmed) return text("Cancelled. No files changed.");

      const runtime = await runtimeFor(plan.routerMode);
      const lines: string[] = [];

      for (const entry of plan.files) {
        if (entry.appliedTxId) {
          lines.push(`SKIP (already applied) ${entry.sourcePath} -> ${entry.targetPath}`);
          continue;
        }
        try {
          const result = await runtime.executor.execute(applyRequest(entry));
          entry.appliedTxId = result.record.txId;
          entry.failure = undefined;
          lines.push(
            `APPLIED ${result.record.txId} ${entry.sourcePath} -> ${result.targetPath ?? entry.targetPath}`,
          );
        } catch (error) {
          entry.failure = errorText(error);
          lines.push(`FAILED ${entry.sourcePath}: ${entry.failure}`);
        }
      }

      if (plan.files.every((entry) => entry.appliedTxId)) {
        planStore.markApplied(plan.id);
      } else {
        planStore.save();
      }
      return text(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "preview_plan",
    label: "Preview one PiFileVault plan (deprecated)",
    description:
      "Deprecated single-file alias for plan_batch. Dry-run only; returns a planId for apply_plan. Kept so older prompts keep working.",
    parameters: PreviewSchema,
    async execute(_toolCallId, params: PreviewArgs, _signal, _onUpdate, ctx) {
      const runtime = await runtimeFor("mock");
      const resolved = resolveInputPath(params.path, ctx.cwd);
      const { files, skipped } = await collectPlan(runtime, [resolved]);

      if (files.length === 0) {
        const reason = skipped[0]?.reason ?? "no plan produced";
        return text(`SKIPPED: ${reason}`);
      }

      const plan = planStore.add({ routerMode: "mock", files, skipped });
      return text(
        `${formatPlan(plan)}\n\nDry run only. Use plan_batch for new work; apply_plan with planId=${plan.id} executes this plan.`,
      );
    },
  });

  pi.registerTool({
    name: "undo_tx",
    label: "Undo PiFileVault transaction",
    description:
      "Undo one transaction (or the last applied one) through fs-guard. Restores moves, trashes copies into _Trash, updates the ledger, and stores the optional reason as a negative correction.",
    parameters: UndoSchema,
    async execute(_toolCallId, params: UndoArgs) {
      if (Boolean(params.txId) === Boolean(params.last)) {
        return text("Pass exactly one of txId or last.");
      }
      try {
        const runtime = await runtimeFor("mock");
        const result = params.last
          ? await runtime.executor.undoLast(params.reason ? { reason: params.reason } : {})
          : await runtime.executor.undo(
              params.txId as string,
              params.reason ? { reason: params.reason } : {},
            );
        const lines = [`Undone ${result.record.txId}`];
        for (const restored of result.restored) lines.push(`restored ${restored}`);
        for (const trashed of result.trashed) lines.push(`copy moved to trash ${trashed}`);
        if (!result.restored.length && !result.trashed.length) lines.push("no filesystem changes");
        lines.push(`recorded ${result.feedback.length} negative correction(s)`);
        return text(lines.join("\n"));
      } catch (error) {
        return text(`Undo failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "propose_rule",
    label: "Propose a Tier-1 rule",
    description:
      "Append a proposed deterministic rule to config/rules.proposed.yaml. Supports extension, MIME, filename regex, source id, size, strategy and rename-template matchers. Never modifies the active rules.yaml; test with test_rule_proposal, then promote_rules after human confirmation.",
    parameters: ProposeRuleSchema,
    async execute(_toolCallId, params: ProposeRuleArgs) {
      try {
        const config = await extensionConfig();
        const { file, rule } = await appendProposedRule(config.configDir, {
          id: params.id,
          description: params.description,
          ...(params.extensions ? { extensions: params.extensions } : {}),
          ...(params.mimePrefixes ? { mimePrefixes: params.mimePrefixes } : {}),
          ...(params.namePattern ? { namePattern: params.namePattern } : {}),
          ...(params.excludeNamePatterns ? { excludeNamePatterns: params.excludeNamePatterns } : {}),
          ...(params.archiveEntries ? { archiveEntries: params.archiveEntries } : {}),
          ...(params.contentPattern ? { contentPattern: params.contentPattern } : {}),
          ...(params.excludeContentPatterns ? { excludeContentPatterns: params.excludeContentPatterns } : {}),
          ...(params.sourceIds ? { sourceIds: params.sourceIds } : {}),
          ...(params.priority !== undefined ? { priority: params.priority } : {}),
          ...(params.minSizeBytes !== undefined ? { minSizeBytes: params.minSizeBytes } : {}),
          ...(params.maxSizeBytes !== undefined ? { maxSizeBytes: params.maxSizeBytes } : {}),
          ...(params.strategy ? { strategy: params.strategy } : {}),
          ...(params.renameTemplate ? { renameTemplate: params.renameTemplate } : {}),
          targetDir: params.targetDir,
          category: params.category,
          ...(params.confidence !== undefined ? { confidence: params.confidence } : {}),
        });
        return text(
          `Proposed rule ${rule.id} written to ${file}\nRun test_rule_proposal, then promote_rules (with the user's confirmation) to merge it into ${path.join(config.configDir, "rules.yaml")}. Active rules were not changed.`,
        );
      } catch (error) {
        return text(`Rule proposal failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "analyze_patterns",
    label: "Mine recurring routing patterns",
    description:
      "Scan ledger.db for repeated positive corrections and frequent Tier-2 decisions that may deserve a deterministic Tier-1 rule. Returns candidates; safe candidates can be written to rules.proposed.yaml.",
    parameters: AnalyzePatternsSchema,
    async execute(_toolCallId, params: AnalyzePatternsArgs) {
      try {
        const runtime = await runtimeFor("mock");
        const analysis = await runtime.evolution.analyze({
          ...(params.minSamples !== undefined ? { minSamples: params.minSamples } : {}),
          ...(params.sampleLimit !== undefined ? { sampleLimit: params.sampleLimit } : {}),
        });
        const write = params.writeProposals ?? true;
        if (!write) {
          return text(`${formatAnalysis(analysis)}\n\nNo proposals written (writeProposals=false).`);
        }
        const result = await runtime.evolution.writeCandidates(analysis.candidates, {
          ...(params.includeBroad !== undefined ? { includeBroad: params.includeBroad } : {}),
        });
        const lines = [formatAnalysis(analysis)];
        if (result.written.length) {
          lines.push("", `Wrote ${result.written.length} proposal(s) to rules.proposed.yaml:`);
          for (const entry of result.written) lines.push(`  ${entry.ruleId}`);
        } else {
          lines.push("", "No new proposals were written.");
        }
        for (const skipped of result.skipped) {
          lines.push(`  SKIP ${skipped.ruleId}: ${skipped.reason}`);
        }
        return text(lines.join("\n"));
      } catch (error) {
        return text(`Pattern analysis failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "test_rule_proposal",
    label: "Replay rules.proposed.yaml",
    description:
      "Dry-run the active rules plus rules.proposed.yaml against historical ledger decisions. Shows new hits, redundant matches and conflicts where an active rule shadows a proposal. Read-only.",
    parameters: TestRuleProposalSchema,
    async execute(_toolCallId, params: TestRuleProposalArgs) {
      try {
        const runtime = await runtimeFor("mock");
        const report = await runtime.evolution.replay({
          ...(params.sampleLimit !== undefined ? { sampleLimit: params.sampleLimit } : {}),
        });
        return text(formatReplay(report));
      } catch (error) {
        return text(`Rule replay failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "promote_rules",
    label: "Promote rule proposals",
    description:
      "Merge validated rules.proposed.yaml entries into the active rules.yaml after an interactive confirmation. Refuses when replay shows a conflict, unless allowConflicts is explicitly set. The running pipeline hot-reloads the new rules immediately.",
    parameters: PromoteRulesSchema,
    async execute(_toolCallId, params: PromoteRulesArgs, _signal, _onUpdate, ctx) {
      try {
        const preview = await (await runtimeFor("mock")).evolution.replay({});
        const selected = params.ids ? new Set(params.ids) : undefined;
        const relevant = selected
          ? preview.proposals.filter((proposal) => selected.has(proposal.ruleId))
          : preview.proposals;
        const conflicts = relevant.reduce(
          (total, proposal) => total + proposal.shadowed + (proposal.undoConflicts ?? 0),
          0,
        );
        if (conflicts > 0 && !params.allowConflicts) {
          return text(
            `Refusing to promote: replay found ${conflicts} conflict(s).\n${formatReplay(preview)}\n\nFix the proposal or pass allowConflicts only after reviewing the conflicts.`,
          );
        }
        if (!ctx.hasUI) {
          return text(
            `No interactive confirmation is available. Changes were not merged.\n${formatReplay(preview)}`,
          );
        }
        const undoTotal = relevant.reduce((total, proposal) => total + (proposal.undoConflicts ?? 0), 0);
        const summary = [
          params.ids ? `Proposed ids: ${params.ids.join(", ")}` : `All ${preview.proposals.length} proposal(s)`,
          `Replay: ${preview.samples} sample(s), ${preview.totalConflicts} total conflict(s) (${undoTotal} undo regression(s))`,
          "This modifies config/rules.yaml and rules.proposed.yaml through an atomic merge.",
          "Merge now?",
        ].join("\n");
        const confirmed = await ctx.ui.confirm("Promote Tier-1 rules?", summary);
        if (!confirmed) return text("Cancelled. rules.yaml was not changed.");

        const runtime = await runtimeFor("mock");
        const result = await runtime.evolution.promote({
          ...(params.ids ? { ids: params.ids } : {}),
          ...(params.allowConflicts ? { allowConflicts: true } : {}),
          ...(params.position ? { position: params.position } : {}),
          ...(params.beforeRuleId ? { beforeRuleId: params.beforeRuleId } : {}),
        });
        invalidateConfigAndGuard();
        await reloadActiveRuntimes();
        l3Context.invalidate();
        const lines = [
          `Promoted ${result.merge.promoted.length} rule(s) into ${result.merge.file}.`,
          `${result.merge.remaining.length} proposal(s) remain.`,
        ];
        if (result.merge.alreadyActive.length) {
          lines.push(`Already active and cleaned up: ${result.merge.alreadyActive.join(", ")}`);
        }
        return text(lines.join("\n"));
      } catch (error) {
        return text(`Rule promotion failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "validate_skill",
    label: "Validate a PiFileVault skill",
    description:
      "Check a skill's frontmatter and safety contract: no hardcoded keys, no raw deletes, no filesystem moves that bypass fs-guard. Read-only.",
    parameters: ValidateSkillSchema,
    async execute(_toolCallId, params: ValidateSkillArgs, _signal, _onUpdate, ctx) {
      try {
        if (Boolean(params.path) === Boolean(params.id)) {
          return text("Pass exactly one of path or id.");
        }
        const config = await extensionConfig();
        const skillsRoot = defaultSkillsRoot(config.repoRoot);
        const target = params.path
          ? resolveInputPath(params.path, ctx.cwd)
          : path.join(skillsRoot, params.id as string);
        if (!isInsideRoot(skillsRoot, target)) {
          return text(`validate_skill only accepts skills under ${skillsRoot}; refused: ${target}`);
        }
        return text(formatSkillValidation(await validateSkillDirectory(target)));
      } catch (error) {
        return text(`Skill validation failed: ${errorText(error)}`);
      }
    },
  });

  pi.registerTool({
    name: "scaffold_skill",
    label: "Scaffold a PiFileVault skill",
    description:
      "Create extensions/skills/<id>/SKILL.md with the required frontmatter and safety contract, plus references/ and scripts/. Refuses to overwrite an existing skill.",
    parameters: ScaffoldSkillSchema,
    async execute(_toolCallId, params: ScaffoldSkillArgs) {
      try {
        const config = await extensionConfig();
        const result = await scaffoldSkill(defaultSkillsRoot(config.repoRoot), params.id, {
          description: params.description,
          ...(params.title ? { title: params.title } : {}),
        });
        return text(
          `Created skill ${params.id} at ${result.skillDir}\n${result.created.map((entry) => `  ${entry}`).join("\n")}\nRun /reload to load it.`,
        );
      } catch (error) {
        return text(`Skill scaffold failed: ${errorText(error)}`);
      }
    },
  });
}
