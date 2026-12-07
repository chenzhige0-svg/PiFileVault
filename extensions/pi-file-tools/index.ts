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
 *   - query_index   read the SQLite index
 *   - plan_batch    dry-run one or more files and stage an immutable plan
 *   - apply_plan    confirm a staged plan, then execute it through fs-guard
 *   - preview_plan  deprecated single-file alias for plan_batch
 *   - undo_tx       undo a transaction through fs-guard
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
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LoadedConfig, RouterMode } from "@pifv/shared";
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
import type { PatternAnalysis, RuleReplayReport } from "@pifv/pipeline";
import { createRuntime, type PipelineRuntime } from "@pifv/pipeline";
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
  query: Type.Optional(Type.String({ description: "Substring to find in indexed paths" })),
  extension: Type.Optional(Type.String({ description: "Extension filter, for example .pdf" })),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })),
});
type QueryArgs = Static<typeof QuerySchema>;

const PlanBatchSchema = Type.Object({
  paths: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    maxItems: 10,
    description: "Files to preview. Absolute, or relative to the current pi cwd.",
  }),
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
  sourceIds: Type.Optional(
    Type.Array(Type.String(), { description: "Source ids this rule applies to, e.g. a WeChat L2 cache" }),
  ),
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
    Type.Boolean({ description: "Merge even when replay shows an active rule shadowing a proposal" }),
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
let guardPromise: Promise<GuardPolicy> | undefined;

function repoConfigDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const candidate = path.join(findRepoRoot(here), "config");
    return existsSync(path.join(candidate, "agent.yaml")) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function loadExtensionConfig(): Promise<LoadedConfig> {
  if (process.env.PIFV_CONFIG_DIR) return loadProjectConfig();
  const configDir = repoConfigDir();
  return configDir ? loadProjectConfig({ configDir }) : loadProjectConfig();
}

/** One config read per session; failures are not cached so the user can fix the path. */
function extensionConfig(): Promise<LoadedConfig> {
  if (!configPromise) {
    configPromise = loadExtensionConfig().catch((error) => {
      configPromise = undefined;
      throw error;
    });
  }
  return configPromise;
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
  if (!guardPromise) {
    guardPromise = extensionConfig()
      .then((config) => createGuardPolicy(config))
      .catch((error) => {
        guardPromise = undefined;
        throw error;
      });
  }
  return guardPromise;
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

  plan.files.forEach((entry, index) => {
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

  for (const entry of plan.skipped) lines.push(`SKIPPED ${entry.sourcePath}: ${entry.reason}`);

  return lines.join("\n");
}

function formatConfirmation(plan: StoredPlan): string {
  const preview = plan.files.slice(0, 12).map((entry, index) => {
    const review = entry.plan.review ? " [REVIEW]" : "";
    return `${index + 1}. ${entry.profile.name} -> ${entry.plan.targetDir}/${path.basename(entry.targetPath)} (${entry.plan.confidence.toFixed(2)})${review}`;
  });
  if (plan.files.length > preview.length) preview.push(`... and ${plan.files.length - preview.length} more`);
  preview.push("", "This moves/copies real files through fs-guard. Apply?");
  return preview.join("\n");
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
    lines.push(
      `  [${candidate.source}] ${candidate.sampleCount}x -> ${candidate.targetDir}${broad}`,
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
        `    matched=${proposal.matchedSamples} new=${proposal.newHits} redundant=${proposal.redundant} shadowed=${proposal.shadowed} expected-match=${proposal.expectedMatches} expected-miss=${proposal.expectedMismatches}`,
      );
      for (const conflict of proposal.conflicts.slice(0, 5)) {
        lines.push(
          `    CONFLICT ${conflict.sampleName}: active ${conflict.activeRuleId} -> ${conflict.activeTargetDir}, proposal -> ${conflict.proposedTargetDir}, expected ${conflict.expectedDir}`,
        );
      }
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
  return {
    sourcePath: entry.profile.path,
    targetPath: entry.targetPath,
    strategy: entry.plan.strategy,
    sourceId: entry.policy.id,
    adapterId: entry.policy.adapter,
    confidence: entry.plan.confidence,
    ...(entry.plan.ruleId ? { ruleId: entry.plan.ruleId } : {}),
    mime: entry.profile.mime,
    sourceSha256: entry.profile.sha256,
    sourceSize: entry.sourceSize,
    sourceMtimeMs: entry.sourceMtimeMs,
    notes: entry.plan.reasons.slice(0, 6).join(" | ").slice(0, 1_000),
    category: entry.plan.category,
    tags: entry.plan.tags,
    router: entry.plan.router,
    textPreview: entry.profile.textPreview.slice(0, 2_000),
    targetDir: entry.plan.targetDir,
    review: entry.plan.review,
  };
}

export default function piFileTools(pi: ExtensionAPI): void {
  registerL3Context(pi, {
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
      const decision = evaluateToolCall(
        event.toolName,
        event.input as unknown as Record<string, unknown>,
        { cwd: ctx.cwd },
        policy,
      );
      if (!decision.block) return;
      return { block: true, reason: `pifv-guard: ${decision.reason ?? "operation blocked"}` };
    } catch (error) {
      return {
        block: true,
        reason: `pifv-guard: cannot load PiFileVault config (${errorText(error)}); refusing mutating native tools.`,
      };
    }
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
    description: "Search the PiFileVault SQLite ledger by path substring or extension. Read-only.",
    parameters: QuerySchema,
    async execute(_toolCallId, params: QueryArgs) {
      const runtime = await runtimeFor("mock");
      const files = runtime.ledger.searchFiles({
        ...(params.query ? { query: params.query } : {}),
        ...(params.extension ? { extension: params.extension } : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      });

      if (files.length === 0) return text("No indexed files matched.");
      const lines = files.map(
        (file) =>
          `${file.ext || "(no ext)"}  ${file.path}\n  sha256=${file.sha256}  size=${file.size}  lastTx=${file.lastTxId ?? "-"}`,
      );
      return text(`${files.length} file(s):\n${lines.join("\n")}`);
    },
  });

  pi.registerTool({
    name: "plan_batch",
    label: "Preview a PiFileVault plan",
    description:
      "Run one or more files through the Tier 0/1/2 pipeline in dry-run mode. Returns a planId and exact destinations; nothing is changed. Call apply_plan with that planId after the user confirms.",
    parameters: PlanBatchSchema,
    async execute(_toolCallId, params: PlanBatchArgs, _signal, _onUpdate, ctx) {
      const runtime = await runtimeFor("mock");
      const paths = dedupePaths(params.paths.map((entry) => resolveInputPath(entry, ctx.cwd)));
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

      if (plan.files.every((entry) => entry.appliedTxId)) planStore.markApplied(plan.id);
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
          ...(params.sourceIds ? { sourceIds: params.sourceIds } : {}),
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
        const conflicts = relevant.reduce((total, proposal) => total + proposal.shadowed, 0);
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
        const summary = [
          params.ids ? `Proposed ids: ${params.ids.join(", ")}` : `All ${preview.proposals.length} proposal(s)`,
          `Replay: ${preview.samples} sample(s), ${preview.totalConflicts} conflict(s)`,
          "This modifies config/rules.yaml and rules.proposed.yaml through an atomic merge.",
          "Merge now?",
        ].join("\n");
        const confirmed = await ctx.ui.confirm("Promote Tier-1 rules?", summary);
        if (!confirmed) return text("Cancelled. rules.yaml was not changed.");

        const runtime = await runtimeFor("mock");
        const result = await runtime.evolution.promote({
          ...(params.ids ? { ids: params.ids } : {}),
          ...(params.allowConflicts ? { allowConflicts: true } : {}),
        });
        await runtime.pipeline.reloadConfig(true);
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
