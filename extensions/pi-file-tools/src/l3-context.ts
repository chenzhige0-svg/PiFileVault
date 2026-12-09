/**
 * L3 context assembly and review/override tools.
 *
 * `before_agent_start` injects a bounded system-prompt block containing the
 * taxonomy constitution, sandbox summary, vault tree, _Review backlog, active
 * rules and correction memory. The same block is refreshed after mutating
 * tools, and a compact counter is kept in the TUI footer via setStatus().
 */
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ignoreExpectedError, type RouterMode } from "@pifv/shared";
import { overrideStoredPlanItem, type PifvContextSnapshot, type PipelineRuntime } from "@pifv/pipeline";
import { Type, type Static } from "typebox";

import type { PlanStore } from "./plan-store.js";

const CONTEXT_START = "<!-- PIFV_CONTEXT_START -->";
const CONTEXT_END = "<!-- PIFV_CONTEXT_END -->";
const CONTEXT_TTL_MS = 5_000;
const STATUS_KEY = "pifv";
const MUTATING_TOOLS = new Set([
  "plan_batch",
  "preview_plan",
  "apply_plan",
  "undo_tx",
  "resolve_review",
  "override_plan",
  "propose_rule",
  "promote_rules",
  "stage_cache_cleanup",
  "release_cache_observation",
]);

export interface L3ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

export interface L3ContextDeps {
  runtimeFor: (mode: RouterMode) => Promise<PipelineRuntime>;
  planStore: PlanStore;
  text: (value: string) => L3ToolResult;
  errorText: (error: unknown) => string;
  resolveInputPath: (raw: string, cwd: string) => string;
}

interface ContextBundle {
  at: number;
  keyword?: string;
  snapshot: PifvContextSnapshot;
  system: string;
  status: string;
}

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

function stripContextBlock(prompt: string): string {
  const start = prompt.indexOf(CONTEXT_START);
  if (start < 0) return prompt;
  const end = prompt.indexOf(CONTEXT_END, start);
  if (end < 0) return prompt;
  return `${prompt.slice(0, start)}${prompt.slice(end + CONTEXT_END.length)}`.trimEnd();
}

/**
 * Replaces any previous PIFV block so repeated `before_agent_start` calls do
 * not accumulate copies of the context.
 */
export function appendPifvContext(systemPrompt: string, context: string): string {
  const base = stripContextBlock(systemPrompt).trimEnd();
  const block = `${CONTEXT_START}\n${context.trim()}\n${CONTEXT_END}`;
  return base ? `${base}\n\n${block}` : block;
}

function setFooterStatus(ctx: ExtensionContext, value: string | undefined): void {
  if (ctx.mode !== "tui") return;
  try {
    ctx.ui.setStatus(STATUS_KEY, value);
  } catch (statusError) {
    // The UI may already be tearing down; status is best-effort.
    ignoreExpectedError(statusError);
  }
}

function formatCorrection(entry: {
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

/**
 * Owns the cached context snapshot and registers the lifecycle handlers and
 * correction-memory tools. Returning the manager lets the rest of the
 * extension invalidate the cache after a successful mutation.
 */
export function registerL3Context(pi: ExtensionAPI, deps: L3ContextDeps): L3ContextManager {
  const manager = new L3ContextManager(deps);
  manager.register(pi);
  return manager;
}

export class L3ContextManager {
  private readonly deps: L3ContextDeps;
  private structuralCache?: { at: number; snapshot: PifvContextSnapshot };
  private cache?: ContextBundle;

  constructor(deps: L3ContextDeps) {
    this.deps = deps;
  }

  register(pi: ExtensionAPI): void {
    const deps = this.deps;

    pi.on("before_agent_start", async (event, ctx) => {
      try {
        const keyword = event.messageType === "user" ? event.prompt : undefined;
        const bundle = await this.bundle(false, keyword);
        setFooterStatus(ctx, bundle.status);
        return { systemPrompt: appendPifvContext(event.systemPrompt, bundle.system) };
      } catch {
        setFooterStatus(ctx, "PIFV: context unavailable");
        return;
      }
    });

    pi.on("session_start", async (_event, ctx) => {
      await this.refreshStatus(ctx, true);
    });

    pi.on("agent_end", async (_event, ctx) => {
      await this.refreshStatus(ctx, true);
    });

    pi.on("tool_execution_end", async (event, ctx) => {
      if (!MUTATING_TOOLS.has(event.toolName)) return;
      this.invalidate();
      await this.refreshStatus(ctx, true);
    });

    pi.on("session_shutdown", (_event, ctx) => {
      this.invalidate();
      setFooterStatus(ctx, undefined);
    });

    pi.registerTool({
      name: "recall_corrections",
      label: "Recall PiFileVault corrections",
      description:
        "Find past user corrections by path, extension or keyword. Returns the router's proposal, the user's final destination and the recorded reason. Read-only.",
      parameters: RecallSchema,
      execute: async (_toolCallId, params: RecallArgs, _signal, _onUpdate, ctx) => {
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
    });

    pi.registerTool({
      name: "review_list",
      label: "List PiFileVault _Review items",
      description:
        "List files parked in _Review that have not been approved, moved or undone. Shows the suggested destination and the original routing reasons. Read-only.",
      parameters: ReviewListSchema,
      execute: async (_toolCallId, params: ReviewListArgs) => {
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
    });

    pi.registerTool({
      name: "resolve_review",
      label: "Resolve a PiFileVault _Review item",
      description:
        "Move one _Review item (or batch-approve items matching suggestedDir) to the router's suggested directory (approve) or a user-chosen Workspace/... directory, after interactive confirmation. Records a review_resolve/manual_move correction.",
      parameters: ResolveReviewSchema,
      execute: async (_toolCallId, params: ResolveReviewArgs, _signal, _onUpdate, ctx) => {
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
            const batch = await runtime.review.approveBySuggestedDir(params.suggestedDir, {
              ...(params.toDir ? { toDir: params.toDir } : {}),
              ...(params.targetName ? { targetName: params.targetName } : {}),
              ...(params.restoreName ? { restoreName: true } : {}),
              ...(params.reason ? { reason: params.reason } : {}),
            });
            this.invalidate();
            await this.refreshStatus(ctx, true);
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
          const result = await runtime.review.resolve(txId, {
            ...(params.toDir ? { toDir: params.toDir } : {}),
            ...(params.approve ? { approve: true } : {}),
            ...(params.targetName ? { targetName: params.targetName } : {}),
            ...(params.restoreName ? { restoreName: true } : {}),
            ...(params.reason ? { reason: params.reason } : {}),
          });
          this.invalidate();
          await this.refreshStatus(ctx, true);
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
    });

    pi.registerTool({
      name: "override_plan",
      label: "Override a staged PiFileVault plan",
      description:
        "Change one entry in a plan_batch plan before it is applied. Validates the new directory against the same governance gate, records an override correction (proposal -> final destination + reason), and keeps the plan staged for apply_plan.",
      parameters: OverridePlanSchema,
      execute: async (_toolCallId, params: OverridePlanArgs, _signal, _onUpdate, ctx) => {
        try {
          const runtime = await deps.runtimeFor("mock");
          const resolved = deps.resolveInputPath(params.sourcePath, ctx.cwd);
          const result = await overrideStoredPlanItem({
            planStore: deps.planStore,
            planId: params.planId,
            sourcePath: resolved,
            targetDir: params.targetDir,
            ...(params.targetName !== undefined ? { targetName: params.targetName } : {}),
            reason: params.reason,
            runtime,
          });
          if (!result.ok) {
            return deps.text(result.message);
          }

          this.invalidate();
          await this.refreshStatus(ctx, true);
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
    });
  }

  invalidate(): void {
    this.cache = undefined;
    this.structuralCache = undefined;
  }

  async refreshStatus(ctx: ExtensionContext, force = false): Promise<void> {
    if (ctx.mode !== "tui") return;
    try {
      const bundle = await this.bundle(force);
      setFooterStatus(ctx, bundle.status);
    } catch {
      setFooterStatus(ctx, "PIFV: context unavailable");
    }
  }

  private async bundle(force = false, keyword?: string): Promise<ContextBundle> {
    const now = Date.now();
    if (!force && this.cache && this.cache.keyword === keyword && now - this.cache.at < CONTEXT_TTL_MS) {
      return this.cache;
    }
    const runtime = await this.deps.runtimeFor("mock");
    let structural = this.structuralCache;
    if (force || !structural || now - structural.at >= CONTEXT_TTL_MS) {
      const fresh = await runtime.context.snapshot({
        maxReviewItems: 12,
        maxCorrections: 12,
        maxPreferences: 8,
      });
      structural = { at: Date.now(), snapshot: fresh };
      this.structuralCache = structural;
    }
    const snapshot = keyword
      ? runtime.context.withKeywordCorrections(structural.snapshot, keyword, 12)
      : structural.snapshot;
    const system = runtime.context.renderSystemPrompt(snapshot);
    const status = runtime.context.renderStatus(snapshot);
    this.cache = {
      at: structural.at,
      ...(keyword ? { keyword } : {}),
      snapshot,
      system,
      status,
    };
    return this.cache;
  }
}
