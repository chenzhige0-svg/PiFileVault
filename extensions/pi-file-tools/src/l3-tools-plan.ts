import { buildExecuteRequest } from "@pifv/pipeline";
import { Type, type Static } from "typebox";

import { formatConfirmation, formatPlan } from "./l3-format.js";
import {
  dedupePaths,
  normalizeExtensionFilter,
  resolvePlanRouterMode,
  type AnyL3ToolDefinition,
  type L3ToolDeps,
} from "./l3-tools-contract.js";
import { collectDirectoryFiles, collectPlan } from "./plan-collect.js";
import type { PlannedFile } from "./plan-store.js";
import { createVaultPlanTools } from "./vault-plan-tools.js";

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
    Type.Integer({
      minimum: 1,
      maximum: 500,
      description: "Max files collected from dir (default 100, max 500)",
    }),
  ),
  router: Type.Optional(
    Type.Union([Type.Literal("mock"), Type.Literal("pi")], {
      description:
        "Semantic router for this preview. Omit to use agent.router.mode from config; pass mock to stay offline.",
    }),
  ),
});
type PlanBatchArgs = Static<typeof PlanBatchSchema>;

const ApplyPlanSchema = Type.Object({
  planId: Type.String({ minLength: 1, maxLength: 120, description: "planId returned by plan_batch" }),
});
type ApplyPlanArgs = Static<typeof ApplyPlanSchema>;

const PreviewSchema = Type.Object({
  path: Type.String({ description: "File to preview (absolute, or relative to the current pi cwd)" }),
  router: Type.Optional(
    Type.Union([Type.Literal("mock"), Type.Literal("pi")], {
      description: "Semantic router for this preview; defaults to agent.router.mode.",
    }),
  ),
});
type PreviewArgs = Static<typeof PreviewSchema>;

const UndoSchema = Type.Object({
  txId: Type.Optional(Type.String({ description: "Transaction id to undo" })),
  last: Type.Optional(Type.Boolean({ description: "Undo the most recent applied transaction" })),
  reason: Type.Optional(
    Type.String({
      maxLength: 500,
      description: "Why the routing decision was wrong; stored with the correction",
    }),
  ),
});
type UndoArgs = Static<typeof UndoSchema>;

function applyRequest(entry: PlannedFile): ReturnType<typeof buildExecuteRequest> {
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

export function planTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const custom = createVaultPlanTools(deps);
  return [
    ...custom.tools,
    {
      name: "plan_batch",
      label: "Preview a PiFileVault plan",
      description:
        "Run files or a directory scan through the Tier 0/1/1.5/2 pipeline in dry-run mode (up to 500 files). Returns a persisted planId and exact destinations; nothing is changed. Call apply_plan with that planId after the user confirms. The semantic router defaults to agent.router.mode; pass router=mock to force the offline router or router=pi to force Tier-2.",
      parameters: PlanBatchSchema,
      async execute(_toolCallId, params: PlanBatchArgs, _signal, _onUpdate, ctx) {
        if (!params.paths?.length && !params.dir) {
          return deps.text("Pass paths and/or dir to build a batch plan.");
        }
        let nameRegex: RegExp | undefined;
        if (params.namePattern) {
          try {
            nameRegex = new RegExp(params.namePattern, "i");
          } catch (error) {
            return deps.text(`Invalid namePattern regex: ${deps.errorText(error)}`);
          }
        }

        const config = await deps.config();
        const routerMode = resolvePlanRouterMode(config.agent.router.mode, params.router);
        const runtime = await deps.runtimeFor(routerMode);
        const collected: string[] = [];
        if (params.paths?.length) {
          collected.push(...params.paths.map((entry) => deps.resolveInputPath(entry, ctx.cwd)));
        }
        if (params.dir) {
          const dirRoot = deps.resolveInputPath(params.dir, ctx.cwd);
          const dirFiles = await collectDirectoryFiles(runtime.config.sources.sources, dirRoot, {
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
          return deps.text("No matching files found for the specified paths/directory.");
        }

        const { files, skipped } = await collectPlan(runtime, paths);
        if (files.length === 0) {
          const details = skipped.map((entry) => `SKIPPED ${entry.sourcePath}: ${entry.reason}`).join("\n");
          return deps.text(`No applicable files; nothing was staged.\n${details || "(no paths)"}`);
        }

        const plan = deps.planStore.add({ routerMode, files, skipped });
        return deps.text(
          `${formatPlan(plan)}\n\nNothing has changed. After the user confirms, call apply_plan with planId=${plan.id}.`,
        );
      },
    },
    {
      name: "apply_plan",
      label: "Apply a staged PiFileVault plan",
      description:
        "Execute a plan from plan_batch, stage_custom_plan or stage_artifact after interactive confirmation. Custom plans and artifacts use one reversible fs-guard transaction.",
      parameters: ApplyPlanSchema,
      async execute(_toolCallId, params: ApplyPlanArgs, _signal, _onUpdate, ctx) {
        await deps.config();
        const plan = deps.planStore.get(params.planId);
        if (!plan) {
          return deps.text(
            `Unknown or expired plan ${params.planId}. Run plan_batch again to produce a fresh preview.`,
          );
        }
        if (plan.applied) return deps.text(`Plan ${plan.id} was already applied.`);
        if (plan.vaultBatch) {
          return custom.apply(
            plan.id,
            ctx.hasUI ? (title, message) => ctx.ui.confirm(title, message) : undefined,
            ctx.signal ?? _signal,
          );
        }
        if (plan.files.length === 0) return deps.text(`Plan ${plan.id} has no applicable files.`);

        if (!ctx.hasUI) {
          return deps.text(
            "No interactive confirmation is available in this mode. Planned files were not changed; run pi interactively or use the CLI with --dry-run first.",
          );
        }

        let confirmed: boolean;
        try {
          confirmed = await ctx.ui.confirm("Apply PiFileVault plan?", formatConfirmation(plan));
        } catch (error) {
          return deps.text(`Confirmation failed (${deps.errorText(error)}). No files changed.`);
        }
        if (!confirmed) return deps.text("Cancelled. No files changed.");

        if (deps.guardWorkspaceTargets && plan.files.length > 0) {
          try {
            await deps.guardWorkspaceTargets(
              plan.files.flatMap((entry) => [entry.sourcePath, entry.targetPath]),
            );
          } catch (error) {
            return deps.text(`Plan targets a managed project library: ${deps.errorText(error)}`);
          }
        }

        const applyPlan = async () => {
          const runtime = await deps.runtimeFor(plan.routerMode);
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
              entry.failure = deps.errorText(error);
              lines.push(`FAILED ${entry.sourcePath}: ${entry.failure}`);
            }
          }

          if (plan.files.every((entry) => entry.appliedTxId)) {
            deps.planStore.markApplied(plan.id);
          } else {
            deps.planStore.save();
          }
          await deps.afterMutation?.({ kind: "plan-applied", planId: plan.id });
          return deps.text(lines.join("\n"));
        };

        return deps.withMutationLock ? await deps.withMutationLock(applyPlan) : await applyPlan();
      },
    },
    {
      name: "preview_plan",
      label: "Preview one PiFileVault plan (deprecated)",
      description:
        "Deprecated single-file alias for plan_batch. Dry-run only; returns a planId for apply_plan. Kept so older prompts keep working.",
      parameters: PreviewSchema,
      async execute(_toolCallId, params: PreviewArgs, _signal, _onUpdate, ctx) {
        const config = await deps.config();
        const routerMode = resolvePlanRouterMode(config.agent.router.mode, params.router);
        const runtime = await deps.runtimeFor(routerMode);
        const resolved = deps.resolveInputPath(params.path, ctx.cwd);
        const { files, skipped } = await collectPlan(runtime, [resolved]);

        if (files.length === 0) {
          const reason = skipped[0]?.reason ?? "no plan produced";
          return deps.text(`SKIPPED: ${reason}`);
        }

        const plan = deps.planStore.add({ routerMode, files, skipped });
        return deps.text(
          `${formatPlan(plan)}\n\nDry run only. Use plan_batch for new work; apply_plan with planId=${plan.id} executes this plan.`,
        );
      },
    },
    {
      name: "undo_tx",
      label: "Undo PiFileVault transaction",
      description:
        "Undo one transaction (or the last applied one) through fs-guard. Restores moves, trashes copies into _Trash, updates the ledger, and stores the optional reason as a negative correction.",
      parameters: UndoSchema,
      async execute(_toolCallId, params: UndoArgs) {
        if (Boolean(params.txId) === Boolean(params.last)) {
          return deps.text("Pass exactly one of txId or last.");
        }
        try {
          await deps.assertUndoAllowed?.({
            ...(params.txId ? { txId: params.txId } : {}),
            ...(params.last ? { last: true } : {}),
          });
          const runtime = await deps.runtimeFor("mock");
          const reasonOptions = params.reason ? { reason: params.reason } : {};
          const undo = async () =>
            params.last
              ? await runtime.executor.undoLast(reasonOptions)
              : await runtime.executor.undo(requireTxId(params.txId), reasonOptions);
          const result = deps.withMutationLock ? await deps.withMutationLock(undo) : await undo();
          await deps.afterMutation?.({
            kind: "undo",
            ...(params.txId ? { txId: params.txId } : { txId: result.record.txId }),
          });
          const lines = [`Undone ${result.record.txId}`];
          for (const restored of result.restored) lines.push(`restored ${restored}`);
          for (const trashed of result.trashed) lines.push(`copy moved to trash ${trashed}`);
          if (!result.restored.length && !result.trashed.length) lines.push("no filesystem changes");
          lines.push(`recorded ${result.feedback.length} negative correction(s)`);
          return deps.text(lines.join("\n"));
        } catch (error) {
          return deps.text(`Undo failed: ${deps.errorText(error)}`);
        }
      },
    },
  ];
}

export { resolvePlanRouterMode };

function requireTxId(value: string | undefined): string {
  if (!value) throw new Error("txId is required when last is not set");
  return value;
}
