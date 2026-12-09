import { randomBytes } from "node:crypto";
import path from "node:path";

import type {
  ApplyPlanResponse,
  CopilotApprovalRequest,
  CopilotDriver,
  CopilotMessage,
  CopilotMessageResponse,
  CopilotSession,
  CopilotSessionStatus,
  CopilotStreamEvent,
} from "@pifv/api-contract";
import type { PipelineRuntime } from "@pifv/pipeline";
import { ignoreExpectedError } from "@pifv/shared";
import { createPiSdkSessionFactory, type PiSessionHandle } from "@pifv/pi-bridge";

import { ServerError } from "./errors.js";
import type { EventBus } from "./event-bus.js";

interface PendingAction {
  approval: CopilotApprovalRequest;
  run: () => Promise<string>;
}

interface InternalSession {
  public: CopilotSession;
  pendingActions: Map<string, PendingAction>;
  piHandle?: PiSessionHandle;
  activeMessageId?: string;
  abortRequested: boolean;
}

export interface CopilotManagerOptions {
  getRuntime: () => PipelineRuntime;
  events: EventBus;
  defaultDriver?: CopilotDriver;
  applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  /** Test seam; production uses the pi TypeScript SDK. */
  piSessionFactory?: typeof createPiSdkSessionFactory;
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function cloneSession(session: CopilotSession): CopilotSession {
  return structuredClone(session);
}

/**
 * In-memory Web Copilot. The mock driver is deterministic and offline; the pi
 * driver opens one confined, tool-less SDK session per conversation. Mutating
 * actions always surface as a pending approval and are executed only after an
 * explicit `approvals/:approvalId` decision.
 */
export class CopilotManager {
  private readonly getRuntime: () => PipelineRuntime;
  private readonly events: EventBus;
  private readonly defaultDriver: CopilotDriver;
  private readonly applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  private readonly piSessionFactory: typeof createPiSdkSessionFactory;
  private readonly sessions = new Map<string, InternalSession>();
  private piFactory?: ReturnType<typeof createPiSdkSessionFactory>;

  constructor(options: CopilotManagerOptions) {
    this.getRuntime = options.getRuntime;
    this.events = options.events;
    this.defaultDriver = options.defaultDriver ?? "mock";
    this.applyPlan = options.applyPlan;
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
    this.sessions.set(session.id, {
      public: session,
      pendingActions: new Map(),
      abortRequested: false,
    });
    return cloneSession(session);
  }

  async sendMessage(sessionId: string, content: string): Promise<CopilotMessageResponse> {
    const internal = this.require(sessionId);
    const session = internal.public;
    if (session.status === "running" || session.status === "waiting_approval") {
      throw new ServerError(409, "COPILOT_BUSY", `Session ${sessionId} is ${session.status}`);
    }

    internal.abortRequested = false;
    this.pushMessage(internal, {
      id: newId("msg"),
      role: "user",
      content,
      createdAt: Date.now(),
    });
    this.setStatus(internal, "running");

    const assistant: CopilotMessage = {
      id: newId("msg"),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
    };
    internal.activeMessageId = assistant.id;

    try {
      if (session.driver === "pi") {
        const text = await this.runPi(internal, content);
        if (internal.pendingActions.size === 0) {
          this.completeAssistant(internal, text);
        }
      } else {
        const outcome = await this.runMock(internal, content);
        if (outcome.kind === "approval") {
          this.setStatus(internal, "waiting_approval");
          return {
            session: cloneSession(session),
            pendingApproval: outcome.approval,
          };
        }
        this.completeAssistant(internal, outcome.text);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.lastError = message;
      this.setStatus(internal, "error");
      this.emit(internal, {
        type: "session.error",
        sessionId,
        message,
        ...(error instanceof Error && "code" in error
          ? { code: String((error as { code?: unknown }).code) }
          : {}),
        timestamp: Date.now(),
      });
      this.emit(internal, { type: "session.done", sessionId, status: "error", timestamp: Date.now() });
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
    this.touch(internal);
    this.emit(internal, {
      type: "approval.resolved",
      sessionId,
      approvalId,
      approved,
      ...(reason ? { reason } : {}),
      timestamp: Date.now(),
    });

    if (!approved) {
      this.completeAssistant(
        internal,
        reason ? `Approval denied: ${reason}` : "Approval denied. No files changed.",
      );
      return cloneSession(session);
    }

    this.setStatus(internal, "running");
    try {
      this.emit(internal, {
        type: "tool.start",
        sessionId,
        toolCallId: newId("tool"),
        toolName: pending.approval.toolName,
        input: pending.approval.input,
        timestamp: Date.now(),
      });
      const resultText = await pending.run();
      this.emit(internal, {
        type: "tool.end",
        sessionId,
        toolCallId: newId("tool"),
        toolName: pending.approval.toolName,
        outputSummary: resultText.slice(0, 500),
        isError: false,
        timestamp: Date.now(),
      });
      this.completeAssistant(internal, resultText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit(internal, {
        type: "tool.end",
        sessionId,
        toolCallId: newId("tool"),
        toolName: pending.approval.toolName,
        outputSummary: message,
        isError: true,
        timestamp: Date.now(),
      });
      session.lastError = message;
      this.setStatus(internal, "error");
      this.emit(internal, {
        type: "session.error",
        sessionId,
        message,
        timestamp: Date.now(),
      });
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
      this.emit(internal, {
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
    this.setStatus(internal, "aborted");
    this.emit(internal, {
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
    internal.piHandle?.dispose();
    this.sessions.delete(sessionId);
    return true;
  }

  async close(): Promise<void> {
    for (const internal of this.sessions.values()) {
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

  private pushMessage(internal: InternalSession, message: CopilotMessage): void {
    internal.public.messages.push(message);
    this.touch(internal);
  }

  private touch(internal: InternalSession): void {
    internal.public.updatedAt = Date.now();
  }

  private setStatus(internal: InternalSession, status: CopilotSessionStatus): void {
    internal.public.status = status;
    this.touch(internal);
    this.emit(internal, {
      type: "session.status",
      sessionId: internal.public.id,
      status,
      timestamp: Date.now(),
    });
  }

  private currentAssistant(internal: InternalSession): CopilotMessage {
    const messageId = internal.activeMessageId;
    const existing = messageId
      ? internal.public.messages.find((message) => message.id === messageId)
      : undefined;
    if (existing) return existing;
    const assistant: CopilotMessage = {
      id: messageId ?? newId("msg"),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
    };
    internal.public.messages.push(assistant);
    internal.activeMessageId = assistant.id;
    return assistant;
  }

  private completeAssistant(internal: InternalSession, text: string): void {
    const target = this.currentAssistant(internal);
    target.content = text;
    if (!internal.public.messages.some((message) => message.id === target.id)) {
      internal.public.messages.push(target);
    }
    internal.activeMessageId = undefined;
    this.emit(internal, {
      type: "message.completed",
      sessionId: internal.public.id,
      messageId: target.id,
      content: text,
      timestamp: Date.now(),
    });
    if (internal.pendingActions.size > 0) {
      this.setStatus(internal, "waiting_approval");
    } else if (!internal.abortRequested) {
      this.setStatus(internal, "idle");
      this.emit(internal, {
        type: "session.done",
        sessionId: internal.public.id,
        status: "idle",
        timestamp: Date.now(),
      });
    }
    this.touch(internal);
  }

  private emit(internal: InternalSession, event: CopilotStreamEvent): void {
    this.events.publish({
      type: "copilot.event",
      payload: { sessionId: internal.public.id, event },
    });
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
      this.touch(internal);
      this.emit(internal, {
        type: "approval.requested",
        sessionId: internal.public.id,
        approval,
        timestamp: Date.now(),
      });
      this.streamText(internal, "Waiting for approval to apply the staged plan.");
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
    this.streamText(internal, reply);
    return { kind: "text", text: reply };
  }

  private async runPi(internal: InternalSession, content: string): Promise<string> {
    const runtime = this.getRuntime();
    if (!internal.piHandle) {
      const factory = this.getPiFactory();
      const snapshot = await runtime.context.snapshot({ maxReviewItems: 8, maxCorrections: 8 });
      const workspace = path.join(
        runtime.config.agent.sandbox.root,
        runtime.config.agent.sandbox.workspaceDir,
      );
      const systemPrompt = `${runtime.context.renderSystemPrompt(snapshot, { maxChars: 20_000 })}\n\nYou are the read-only Web Copilot. Mutating operations require an explicit approval action; do not claim to have changed files.`;
      internal.piHandle = await factory({
        roots: [workspace],
        tools: false,
        systemPrompt,
      });
      internal.piHandle.subscribe((event) => {
        const message = event.message;
        if (!message || message.role !== "assistant") return;
        const text =
          typeof message.content === "string"
            ? message.content
            : Array.isArray(message.content)
              ? message.content
                  .filter((block) => block?.type === "text" && typeof block.text === "string")
                  .map((block) => block.text)
                  .join("")
              : "";
        if (!text) return;
        const target = this.currentAssistant(internal);
        if (text.length > target.content.length) {
          const delta = text.slice(target.content.length);
          target.content = text;
          this.emit(internal, {
            type: "message.delta",
            sessionId: internal.public.id,
            messageId: target.id,
            delta,
            timestamp: Date.now(),
          });
        }
      });
    }
    await internal.piHandle.prompt(content, []);
    const final = this.currentAssistant(internal);
    if (!final.content) {
      const fallback = "pi returned no assistant text.";
      this.streamText(internal, fallback);
      return fallback;
    }
    return final.content;
  }

  private getPiFactory(): ReturnType<typeof createPiSdkSessionFactory> {
    if (!this.piFactory) {
      const runtime = this.getRuntime();
      this.piFactory = this.piSessionFactory(runtime.config.agent.router.pi, runtime.config.repoRoot);
    }
    return this.piFactory;
  }

  private streamText(internal: InternalSession, text: string): void {
    const target = this.currentAssistant(internal);
    if (!internal.public.messages.some((message) => message.id === target.id)) {
      internal.public.messages.push(target);
    }
    const chunkSize = 96;
    for (let offset = 0; offset < text.length; offset += chunkSize) {
      const delta = text.slice(offset, offset + chunkSize);
      target.content += delta;
      this.emit(internal, {
        type: "message.delta",
        sessionId: internal.public.id,
        messageId: target.id,
        delta,
        timestamp: Date.now(),
      });
    }
  }
}
