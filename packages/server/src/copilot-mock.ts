import type { ApplyPlanResponse, CopilotApprovalRequest } from "@pifv/api-contract";
import type { PipelineRuntime } from "@pifv/pipeline";

import { newId, type InternalSession, type PendingAction } from "./copilot-session.js";

export interface MockTurnOptions {
  getRuntime(): PipelineRuntime;
  applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
}

export type MockTurnOutcome =
  { kind: "text"; text: string } | { kind: "approval"; approval: CopilotApprovalRequest };

/** Deterministic offline driver; keeps Web and CLI sessions usable without pi. */
export async function runMockTurn(
  internal: InternalSession,
  content: string,
  options: MockTurnOptions,
): Promise<MockTurnOutcome> {
  const applyMatch = /^\s*\/(?:apply|confirm)\s+(\S+)/i.exec(content);
  if (applyMatch?.[1]) {
    const planId = applyMatch[1];
    const approval: CopilotApprovalRequest = {
      id: newId("apr"),
      toolName: "apply_plan",
      reason: `Apply staged plan ${planId} through fs-guard`,
      input: { planId },
      createdAt: Date.now(),
      status: "pending",
    };
    const pending: PendingAction = {
      approval,
      kind: "execute",
      run: async () => {
        if (!options.applyPlan) {
          return `Plan ${planId} was approved, but no plan executor is attached to this server.`;
        }
        const result = await options.applyPlan(planId);
        return `Applied ${result.applied.length} file(s), failed ${result.failed.length}, skipped ${result.skipped.length}.`;
      },
    };
    internal.pendingActions.set(approval.id, pending);
    internal.public.pendingApprovals.push(approval);
    internal.touch();
    internal.emit({
      type: "approval.requested",
      sessionId: internal.public.id,
      approval,
      timestamp: Date.now(),
    });
    internal.streamText("Waiting for approval to apply the staged plan.");
    return { kind: "approval", approval };
  }

  const runtime = options.getRuntime();
  const snapshot = await runtime.context.snapshot({ maxReviewItems: 5, maxCorrections: 5 });
  const reply = [
    "PiFileVault mock copilot is connected.",
    `Sandbox: ${snapshot.sandboxRoot}`,
    `Workspace: ${snapshot.counts.workspaceFiles} file(s) across ${snapshot.counts.workspaceDirectories} folder(s).`,
    `Review backlog: ${snapshot.counts.reviewPending} pending transaction(s).`,
    `Indexed files: ${snapshot.counts.indexedFiles}.`,
    "",
    `You said: ${content}`,
    "",
    "Use /apply <planId> to request an approval-gated plan execution.",
  ].join("\n");
  internal.streamText(reply);
  return { kind: "text", text: reply };
}
