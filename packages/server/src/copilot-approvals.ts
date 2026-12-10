import type { CopilotApprovalRequest, CopilotSession } from "@pifv/api-contract";
import { ProjectLibraryApprovalContextSchema } from "@pifv/api-contract";
import type { L3ConfirmDetails } from "@pifv/pi-file-tools";
import { ignoreExpectedError } from "@pifv/shared";

import { newId, type InternalSession, type PendingAction } from "./copilot-session.js";
import { ServerError } from "./errors.js";

export function requestApproval(
  internal: InternalSession,
  toolName: string,
  reason: string,
  input: Record<string, unknown>,
  details?: L3ConfirmDetails,
): Promise<boolean> {
  if (internal.abortRequested) return Promise.resolve(false);
  const parsedContext = details?.context
    ? ProjectLibraryApprovalContextSchema.safeParse(details.context)
    : undefined;
  const approval: CopilotApprovalRequest = {
    id: newId("apr"),
    toolName,
    reason,
    input: { ...(details?.input ?? {}), ...input },
    createdAt: Date.now(),
    status: "pending",
    ...(parsedContext?.success ? { context: parsedContext.data } : {}),
  };
  return new Promise<boolean>((resolve) => {
    const pending: PendingAction = { approval, kind: "approval", settle: resolve };
    internal.pendingActions.set(approval.id, pending);
    internal.public.pendingApprovals.push(approval);
    internal.touch();
    internal.setStatus("waiting_approval");
    internal.emit({
      type: "approval.requested",
      sessionId: internal.public.id,
      approval,
      timestamp: Date.now(),
    });
    const signal = internal.approvalSignal;
    internal.approvalSignal = undefined;
    signal?.();
  });
}

export function abortSession(internal: InternalSession): CopilotSession {
  const sessionId = internal.public.id;
  internal.abortRequested = true;
  for (const pending of internal.pendingActions.values()) {
    pending.approval.status = "denied";
    pending.approval.decisionReason = "aborted";
    pending.approval.resolvedAt = Date.now();
    pending.settle?.(false);
    internal.emit({
      type: "approval.resolved",
      sessionId,
      approvalId: pending.approval.id,
      approved: false,
      reason: "aborted",
      timestamp: Date.now(),
    });
  }
  internal.pendingActions.clear();
  internal.public.pendingApprovals = [];
  void Promise.resolve(internal.piHandle?.abort()).catch((abortError: unknown) =>
    ignoreExpectedError(abortError),
  );
  internal.setStatus("aborted");
  internal.emit({
    type: "session.done",
    sessionId,
    status: "aborted",
    timestamp: Date.now(),
  });
  return structuredClone(internal.public);
}

export async function resolveApproval(
  internal: InternalSession,
  approvalId: string,
  approved: boolean,
  reason: string | undefined,
  findOwner: (approvalId: string) => InternalSession | undefined,
): Promise<CopilotSession> {
  const sessionId = internal.public.id;
  const session = internal.public;
  const pending = internal.pendingActions.get(approvalId);
  if (!pending) {
    if (findOwner(approvalId)) {
      throw new ServerError(
        404,
        "COPILOT_APPROVAL_NOT_FOUND",
        `Approval ${approvalId} belongs to another session`,
      );
    }
    if (session.status !== "waiting_approval") {
      throw new ServerError(409, "COPILOT_NOT_WAITING", `Session ${sessionId} is not waiting for approval`);
    }
    throw new ServerError(404, "COPILOT_APPROVAL_NOT_FOUND", `Unknown approval ${approvalId}`);
  }

  internal.pendingActions.delete(approvalId);
  session.pendingApprovals = session.pendingApprovals.filter((entry) => entry.id !== approvalId);
  pending.approval.status = approved ? "approved" : "denied";
  pending.approval.resolvedAt = Date.now();
  if (reason) pending.approval.decisionReason = reason;
  internal.touch();
  internal.emit({
    type: "approval.resolved",
    sessionId,
    approvalId,
    approved,
    ...(reason ? { reason } : {}),
    timestamp: Date.now(),
  });

  if (!approved) {
    if (pending.kind === "approval") {
      internal.setStatus("running");
      pending.settle?.(false);
      return structuredClone(session);
    }
    internal.completeAssistant(reason ? `Approval denied: ${reason}` : "Approval denied. No files changed.");
    return structuredClone(session);
  }

  internal.setStatus("running");
  if (pending.kind === "approval") {
    pending.settle?.(true);
    return structuredClone(session);
  }
  try {
    internal.emit({
      type: "tool.start",
      sessionId,
      toolCallId: newId("tool"),
      toolName: pending.approval.toolName,
      input: pending.approval.input,
      timestamp: Date.now(),
    });
    if (!pending.run) {
      internal.completeAssistant(`Approval for ${pending.approval.toolName} has no executor.`);
      return structuredClone(session);
    }
    const resultText = await pending.run();
    internal.emit({
      type: "tool.end",
      sessionId,
      toolCallId: newId("tool"),
      toolName: pending.approval.toolName,
      outputSummary: resultText.slice(0, 500),
      isError: false,
      timestamp: Date.now(),
    });
    internal.completeAssistant(resultText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    internal.emit({
      type: "tool.end",
      sessionId,
      toolCallId: newId("tool"),
      toolName: pending.approval.toolName,
      outputSummary: message,
      isError: true,
      timestamp: Date.now(),
    });
    if (!internal.abortRequested) internal.failSession(error);
  }
  return structuredClone(session);
}
