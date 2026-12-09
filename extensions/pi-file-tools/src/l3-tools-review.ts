import path from "node:path";

import { overrideStoredPlanItem } from "@pifv/pipeline";
import { Type, type Static } from "typebox";

import { formatCorrection } from "./l3-format.js";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";

const RecallSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Optional file path to match against past corrections" })),
  extension: Type.Optional(Type.String({ description: "Extension filter, for example .pdf" })),
  keyword: Type.Optional(
    Type.String({ description: "Substring matched against names, folders and reasons" }),
  ),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 20, description: "Maximum correction entries returned" }),
  ),
});
type RecallArgs = Static<typeof RecallSchema>;

const ReviewListSchema = Type.Object({
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 100, description: "Maximum pending review items returned" }),
  ),
});
type ReviewListArgs = Static<typeof ReviewListSchema>;

const ResolveReviewSchema = Type.Object({
  txId: Type.Optional(Type.String({ minLength: 1, description: "Review transaction id from review_list" })),
  suggestedDir: Type.Optional(
    Type.String({ minLength: 1, description: "Batch-approve all pending items sharing this suggestedDir" }),
  ),
  approve: Type.Optional(Type.Boolean({ description: "Accept the router's suggested directory" })),
  toDir: Type.Optional(
    Type.String({ minLength: 1, description: "Workspace/... relative directory chosen by the user" }),
  ),
  targetName: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description: "Optional destination filename (preserving original extension)",
    }),
  ),
  restoreName: Type.Optional(
    Type.Boolean({ description: "Keep or restore originalName when moving out of _Review" }),
  ),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why this destination is correct" })),
});
type ResolveReviewArgs = Static<typeof ResolveReviewSchema>;

const OverridePlanSchema = Type.Object({
  planId: Type.String({ minLength: 1, maxLength: 120, description: "planId returned by plan_batch" }),
  sourcePath: Type.String({ minLength: 1, description: "Source path of the entry to override" }),
  targetDir: Type.String({ minLength: 1, description: "New Workspace/... relative directory" }),
  targetName: Type.Optional(
    Type.String({ minLength: 1, maxLength: 200, description: "Optional new basename" }),
  ),
  reason: Type.String({ minLength: 1, maxLength: 500, description: "Why the original proposal was wrong" }),
});
type OverridePlanArgs = Static<typeof OverridePlanSchema>;

export function reviewTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    {
      name: "recall_corrections",
      label: "Recall PiFileVault corrections",
      description:
        "Find past user corrections by path, extension or keyword. Returns the router's proposal, the user's final destination and the recorded reason. Read-only.",
      parameters: RecallSchema,
      async execute(_toolCallId, params: RecallArgs, _signal, _onUpdate, ctx) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const resolvedPath = params.path ? deps.resolveInputPath(params.path, ctx.cwd) : undefined;
          const entries = runtime.ledger.recallFeedback(
            {
              ...(resolvedPath ? { name: path.basename(resolvedPath), path: resolvedPath } : {}),
              ...(params.extension ? { ext: params.extension } : {}),
              ...(params.keyword ? { keyword: params.keyword } : {}),
            },
            params.limit ?? 10,
          );
          if (entries.length === 0) return deps.text("No matching corrections.");
          return deps.text(`${entries.length} correction(s):\n${entries.map(formatCorrection).join("\n")}`);
        } catch (error) {
          return deps.text(`Correction recall failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "review_list",
      label: "List PiFileVault _Review items",
      description:
        "List files parked in _Review that have not been approved, moved or undone. Shows the suggested destination and the original routing reasons. Read-only.",
      parameters: ReviewListSchema,
      async execute(_toolCallId, params: ReviewListArgs) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const items = await runtime.review.list(params.limit ?? 20);
          if (items.length === 0) return deps.text("Review queue is empty.");
          const lines = items.map((item) => {
            const confidence =
              item.confidence !== undefined ? ` confidence=${item.confidence.toFixed(2)}` : "";
            const suggestion = item.suggestedDir ? ` suggested=${item.suggestedDir}` : " suggested=(none)";
            const renameHint = item.suggestedName ? ` suggestedName=${item.suggestedName}` : "";
            const notes = item.notes ? `\n   reasons: ${item.notes}` : "";
            return `${item.txId}  ${item.originalName}${item.exists ? "" : "  (missing!)"}${suggestion}${renameHint}${confidence}${notes}`;
          });
          return deps.text(`${items.length} pending review item(s):\n${lines.join("\n")}`);
        } catch (error) {
          return deps.text(`Review list failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "resolve_review",
      label: "Resolve a PiFileVault _Review item",
      description:
        "Move one _Review item (or batch-approve items matching suggestedDir) to the router's suggested directory (approve) or a user-chosen Workspace/... directory, after interactive confirmation. Records a review_resolve/manual_move correction.",
      parameters: ResolveReviewSchema,
      async execute(_toolCallId, params: ResolveReviewArgs, _signal, _onUpdate, ctx) {
        if (!params.txId && !params.suggestedDir) {
          return deps.text("Pass txId or suggestedDir.");
        }
        if (params.suggestedDir) {
          if (!ctx.hasUI) {
            return deps.text(
              "No interactive confirmation is available; batch review items were not changed.",
            );
          }
          try {
            const runtime = await deps.runtimeFor("mock");
            const confirmed = await ctx.ui.confirm(
              "Batch approve PiFileVault _Review items?",
              `Approve all pending items suggested for: ${params.suggestedDir}`,
            );
            if (!confirmed) return deps.text("Cancelled. No review items were changed.");
            const approve = async () =>
              runtime.review.approveBySuggestedDir(params.suggestedDir ?? "", {
                ...(params.toDir ? { toDir: params.toDir } : {}),
                ...(params.targetName ? { targetName: params.targetName } : {}),
                ...(params.restoreName ? { restoreName: true } : {}),
                ...(params.reason ? { reason: params.reason } : {}),
              });
            const batch = deps.withMutationLock ? await deps.withMutationLock(approve) : await approve();
            await deps.afterMutation?.({
              kind: "review-resolved",
              txId: batch.resolved[0]?.originalTxId ?? params.suggestedDir,
            });
            const lines = [
              `Batch resolved ${batch.resolved.length}/${batch.matched} item(s) -> ${batch.suggestedDir}`,
              ...batch.resolved.map((r) => `- ${r.originalTxId} -> ${r.targetPath}`),
              ...batch.failures.map((f) => `! ${f.txId}: ${f.error}`),
            ];
            return deps.text(lines.join("\n"));
          } catch (error) {
            return deps.text(`Batch review resolution failed: ${deps.errorText(error)}`);
          }
        }
        if (Boolean(params.approve) === Boolean(params.toDir)) {
          return deps.text("Pass exactly one of approve or toDir.");
        }
        const txId = params.txId;
        if (!txId) {
          return deps.text("Pass txId (or suggestedDir for batch approval).");
        }
        if (!ctx.hasUI) {
          return deps.text("No interactive confirmation is available; the review item was not changed.");
        }
        try {
          const runtime = await deps.runtimeFor("mock");
          const target = params.toDir ?? "(the router's suggested directory)";
          const confirmed = await ctx.ui.confirm(
            "Resolve PiFileVault _Review item?",
            `${txId}\nDestination: ${target}\nThis moves a real file out of _Review.`,
          );
          if (!confirmed) return deps.text("Cancelled. The review item was not changed.");
          const resolve = async () =>
            runtime.review.resolve(txId, {
              ...(params.toDir ? { toDir: params.toDir } : {}),
              ...(params.approve ? { approve: true } : {}),
              ...(params.targetName ? { targetName: params.targetName } : {}),
              ...(params.restoreName ? { restoreName: true } : {}),
              ...(params.reason ? { reason: params.reason } : {}),
            });
          const result = deps.withMutationLock ? await deps.withMutationLock(resolve) : await resolve();
          await deps.afterMutation?.({ kind: "review-resolved", txId: result.originalTxId });
          const lines = [
            `Resolved ${result.originalTxId} (${result.resolution})`,
            `target: ${result.targetPath}`,
            `feedback: ${result.feedback.kind}`,
          ];
          if (result.txId) lines.push(`transaction: ${result.txId}`);
          if (result.promotionError) lines.push(`! rule promotion failed: ${result.promotionError}`);
          for (const proposal of result.promoted) {
            lines.push(
              `proposed rule ${proposal.ruleId} -> ${proposal.targetDir} (${proposal.sampleCount} samples)`,
            );
          }
          return deps.text(lines.join("\n"));
        } catch (error) {
          return deps.text(`Review resolution failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "override_plan",
      label: "Override a staged PiFileVault plan",
      description:
        "Change one entry in a plan_batch plan before it is applied. Validates the new directory against the same governance gate, records an override correction (proposal -> final destination + reason), and keeps the plan staged for apply_plan.",
      parameters: OverridePlanSchema,
      async execute(_toolCallId, params: OverridePlanArgs, _signal, _onUpdate, ctx) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const resolved = deps.resolveInputPath(params.sourcePath, ctx.cwd);
          const override = async () =>
            overrideStoredPlanItem({
              planStore: deps.planStore,
              planId: params.planId,
              sourcePath: resolved,
              targetDir: params.targetDir,
              ...(params.targetName !== undefined ? { targetName: params.targetName } : {}),
              reason: params.reason,
              runtime,
            });
          const result = deps.withMutationLock ? await deps.withMutationLock(override) : await override();
          if (!result.ok) {
            return deps.text(result.message);
          }

          await deps.afterMutation?.({ kind: "plan-overridden", planId: result.plan.id });
          return deps.text(
            [
              `Overrode ${result.entry.sourcePath}`,
              `${result.previousPath}`,
              `-> ${result.entry.targetPath}`,
              `Recorded [override] correction${result.feedback.id ? ` #${result.feedback.id}` : ""}.`,
              `Plan ${result.plan.id} is still staged; call apply_plan after the user confirms.`,
            ].join("\n"),
          );
        } catch (error) {
          return deps.text(`Plan override failed: ${deps.errorText(error)}`);
        }
      },
    },
  ];
}
