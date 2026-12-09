import path from "node:path";

import type {
  ApplyPlanResponse,
  CopilotApprovalRequest,
  CopilotDriver,
  CopilotMessage,
  CopilotMessageResponse,
  CopilotSession,
} from "@pifv/api-contract";
import type { PipelineRuntime } from "@pifv/pipeline";
import type { AnyL3ToolDefinition } from "@pifv/pi-file-tools";
import { ignoreExpectedError } from "@pifv/shared";
import { createPiSdkSessionFactory } from "@pifv/pi-bridge";

import { toPiToolDefinitions } from "./copilot-l3.js";
import { InternalSession, newId, type PendingAction } from "./copilot-session.js";
import { ServerError } from "./errors.js";
import type { EventBus } from "./event-bus.js";

export interface CopilotManagerOptions {
  getRuntime: () => PipelineRuntime;
  events: EventBus;
  defaultDriver?: CopilotDriver;
  applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  /** Transport-neutral L3 tools shared with the TUI extension. */
  l3Tools?: readonly AnyL3ToolDefinition[];
  /** Skill roots loaded into each Web Copilot pi session. */
  skillRoots?: string[];
  /** Test seam; production uses the pi TypeScript SDK. */
  piSessionFactory?: typeof createPiSdkSessionFactory;
}

function cloneSession(session: CopilotSession): CopilotSession {
  return structuredClone(session);
}

/**
 * In-memory Web Copilot. The mock driver is deterministic and offline; the pi
 * driver opens one confined SDK session per conversation with the shared L3
 * tool set and skills loaded. Mutating actions always surface as a pending
 * approval and resume only after an explicit `approvals/:approvalId` decision.
 */
export class CopilotManager {
  private readonly getRuntime: () => PipelineRuntime;
  private readonly events: EventBus;
  private readonly defaultDriver: CopilotDriver;
  private readonly applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  private readonly l3Tools: readonly AnyL3ToolDefinition[];
  private readonly skillRoots: string[];
  private readonly piSessionFactory: typeof createPiSdkSessionFactory;
  private readonly sessions = new Map<string, InternalSession>();
  private piFactory?: ReturnType<typeof createPiSdkSessionFactory>;

  constructor(options: CopilotManagerOptions) {
    this.getRuntime = options.getRuntime;
    this.events = options.events;
    this.defaultDriver = options.defaultDriver ?? "mock";
    this.applyPlan = options.applyPlan;
    this.l3Tools = options.l3Tools ?? [];
    this.skillRoots = options.skillRoots ?? [];
    this.piSessionFactory = options.piSessionFactory ?? createPiSdkSessionFactory;
  }

  list(): CopilotSession[] {
    return [...this.sessions.values()]
      .map((session) => cloneSession(session.public))
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  get(sessionId: string): CopilotSession {
    return cloneSession(this.require(sessionId).public);
  }

  create(input: { title?: string; driver?: CopilotDriver } = {}): CopilotSession {
    const driver = input.driver ?? this.defaultDriver;
    const now = Date.now();
    const session: CopilotSession = {
      id: newId("cop"),
      title: input.title ?? `Copilot session ${this.sessions.size + 1}`,
      driver,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
    };
    this.sessions.set(session.id, new InternalSession(session, this.events));
    return cloneSession(session);
  }

  async sendMessage(sessionId: string, content: string): Promise<CopilotMessageResponse> {
    const internal = this.require(sessionId);
    const session = internal.public;
    if (session.status === "running" || session.status === "waiting_approval") {
      throw new ServerError(409, "COPILOT_BUSY", `Session ${sessionId} is ${session.status}`);
    }

    internal.abortRequested = false;
    internal.pushMessage({
      id: newId("msg"),
      role: "user",
      content,
      createdAt: Date.now(),
    });
    internal.setStatus("running");

    const assistant: CopilotMessage = {
      id: newId("msg"),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
    };
    internal.activeMessageId = assistant.id;

    try {
      if (session.driver === "pi") {
        const outcome = await this.runPi(internal, content);
        if (outcome.waitingApproval || internal.pendingActions.size > 0) {
          const pending = [...internal.pendingActions.values()][0];
          return {
            session: cloneSession(session),
            ...(pending ? { pendingApproval: structuredClone(pending.approval) } : {}),
          };
        }
        internal.completeAssistant(outcome.text);
      } else {
        const outcome = await this.runMock(internal, content);
        if (outcome.kind === "approval") {
          internal.setStatus("waiting_approval");
          return {
            session: cloneSession(session),
            pendingApproval: outcome.approval,
          };
        }
        internal.completeAssistant(outcome.text);
      }
    } catch (error) {
      if (!internal.abortRequested) internal.failSession(error);
      throw error;
    }

    internal.activeMessageId = undefined;
    const reply = session.messages.find((message) => message.id === assistant.id);
    return {
      session: cloneSession(session),
      ...(reply ? { reply: structuredClone(reply) } : {}),
    };
  }

  async resolveApproval(
    sessionId: string,
    approvalId: string,
    approved: boolean,
    reason?: string,
  ): Promise<CopilotSession> {
    const internal = this.require(sessionId);
    const session = internal.public;
    const pending = internal.pendingActions.get(approvalId);
    if (!pending) {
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
        return cloneSession(session);
      }
      internal.completeAssistant(
        reason ? `Approval denied: ${reason}` : "Approval denied. No files changed.",
      );
      return cloneSession(session);
    }

    internal.setStatus("running");
    if (pending.kind === "approval") {
      pending.settle?.(true);
      return cloneSession(session);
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
        return cloneSession(session);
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
    return cloneSession(session);
  }

  abort(sessionId: string): CopilotSession {
    const internal = this.require(sessionId);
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
    return cloneSession(internal.public);
  }

  delete(sessionId: string): boolean {
    const internal = this.sessions.get(sessionId);
    if (!internal) return false;
    for (const pending of internal.pendingActions.values()) pending.settle?.(false);
    internal.pendingActions.clear();
    internal.piHandle?.dispose();
    this.sessions.delete(sessionId);
    return true;
  }

  async close(): Promise<void> {
    for (const internal of this.sessions.values()) {
      for (const pending of internal.pendingActions.values()) pending.settle?.(false);
      internal.pendingActions.clear();
      internal.piHandle?.dispose();
    }
    this.sessions.clear();
    await this.piFactory?.close?.();
  }

  private require(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ServerError(404, "COPILOT_SESSION_NOT_FOUND", `Unknown Copilot session ${sessionId}`);
    }
    return session;
  }

  private async runMock(
    internal: InternalSession,
    content: string,
  ): Promise<{ kind: "text"; text: string } | { kind: "approval"; approval: CopilotApprovalRequest }> {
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
          if (!this.applyPlan) {
            return `Plan ${planId} was approved, but no plan executor is attached to this server.`;
          }
          const result = await this.applyPlan(planId);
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

    const runtime = this.getRuntime();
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

  private async runPi(
    internal: InternalSession,
    content: string,
  ): Promise<{ waitingApproval: boolean; text: string }> {
    const runtime = this.getRuntime();
    if (!internal.piHandle) {
      const factory = this.getPiFactory();
      const snapshot = await runtime.context.snapshot({ maxReviewItems: 8, maxCorrections: 8 });
      const workspace = path.join(
        runtime.config.agent.sandbox.root,
        runtime.config.agent.sandbox.workspaceDir,
      );
      const systemPrompt = [
        runtime.context.renderSystemPrompt(snapshot, { maxChars: 20_000 }),
        "",
        "You are the PiFileVault L3 Web Copilot. Use the PiFileVault tools to search the index, preview batches, resolve _Review items, evolve rules, and inspect caches. Skills under extensions/skills are loaded and may be invoked by name.",
        "Every mutating tool asks the user for approval in the web UI. Wait for the tool result; never claim a file changed or a rule was promoted unless the tool result says so.",
      ].join("\n");
      internal.piHandle = await factory({
        roots: [workspace],
        tools: false,
        customTools: toPiToolDefinitions(this.l3Tools, {
          cwd: runtime.config.repoRoot,
          confirm: (toolName, title, message) =>
            this.requestApproval(internal, toolName, `${title}\n\n${message}`, {
              title,
              message,
            }),
        }),
        systemPrompt,
      });
      internal.piHandle.subscribe((event) => internal.handlePiEvent(event));
    }
    const approval = new Promise<"approval">((resolve) => {
      internal.approvalSignal = () => resolve("approval");
    });
    const prompt = internal.piHandle.prompt(content, []);
    let winner: "done" | "approval";
    try {
      winner = await Promise.race([prompt.then(() => "done" as const), approval]);
    } finally {
      internal.approvalSignal = undefined;
    }
    if (winner === "approval" || internal.pendingActions.size > 0) {
      void this.finishPiRun(internal, prompt);
      return { waitingApproval: true, text: internal.currentAssistant().content };
    }
    if (internal.abortRequested) {
      return { waitingApproval: false, text: internal.currentAssistant().content };
    }
    const final = internal.currentAssistant();
    if (!final.content) {
      const fallback = "pi returned no assistant text.";
      internal.streamText(fallback);
      return { waitingApproval: false, text: fallback };
    }
    return { waitingApproval: false, text: final.content };
  }

  /** Completes an L3 run that resumed after one or more approvals. */
  private async finishPiRun(internal: InternalSession, prompt: Promise<void>): Promise<void> {
    try {
      await prompt;
      if (internal.abortRequested) return;
      const final = internal.currentAssistant();
      const text = final.content || "pi returned no assistant text.";
      if (!final.content) internal.streamText(text);
      internal.completeAssistant(text);
    } catch (error) {
      if (!internal.abortRequested) internal.failSession(error);
    }
  }

  private requestApproval(
    internal: InternalSession,
    toolName: string,
    reason: string,
    input: Record<string, unknown>,
  ): Promise<boolean> {
    if (internal.abortRequested) return Promise.resolve(false);
    const approval: CopilotApprovalRequest = {
      id: newId("apr"),
      toolName,
      reason,
      input,
      createdAt: Date.now(),
      status: "pending",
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

  /** Re-scan skill roots; new Copilot sessions see scaffolded skills. */
  async reloadSkills(): Promise<void> {
    await this.piFactory?.reload?.();
  }

  private getPiFactory(): ReturnType<typeof createPiSdkSessionFactory> {
    if (!this.piFactory) {
      const runtime = this.getRuntime();
      this.piFactory = this.piSessionFactory(runtime.config.agent.router.pi, runtime.config.repoRoot, {
        skillRoots: this.skillRoots,
      });
    }
    return this.piFactory;
  }
}
