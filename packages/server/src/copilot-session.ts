import { randomBytes } from "node:crypto";

import type {
  CopilotApprovalRequest,
  CopilotMessage,
  CopilotSession,
  CopilotSessionStatus,
  CopilotStreamEvent,
} from "@pifv/api-contract";
import type { PiSessionHandle } from "@pifv/pi-bridge";

import type { EventBus } from "./event-bus.js";

export interface PendingAction {
  approval: CopilotApprovalRequest;
  /** "execute" runs immediately after approval; "approval" resumes a tool call. */
  kind: "execute" | "approval";
  run?: () => Promise<string>;
  settle?: (approved: boolean) => void;
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) result[key] = entry;
  return result;
}

function summarizeToolResult(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 500);
  if (!value || typeof value !== "object") return "";
  const content = asRecord(value).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) => {
      const record = asRecord(block);
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .join("")
    .slice(0, 500);
}

export class InternalSession {
  readonly public: CopilotSession;
  readonly pendingActions = new Map<string, PendingAction>();
  piHandle?: PiSessionHandle;
  activeMessageId?: string;
  abortRequested = false;
  approvalSignal?: () => void;
  /** Cumulative text of the current pi assistant message, used for deltas. */
  piMessageText = "";
  /** Provider/transport error reported by the assistant message, if any. */
  piErrorMessage?: string;

  constructor(
    session: CopilotSession,
    private readonly events: EventBus,
  ) {
    this.public = session;
  }

  pushMessage(message: CopilotMessage): void {
    this.public.messages.push(message);
    this.touch();
  }

  touch(): void {
    this.public.updatedAt = Date.now();
  }

  setStatus(status: CopilotSessionStatus): void {
    this.public.status = status;
    this.touch();
    this.emit({
      type: "session.status",
      sessionId: this.public.id,
      status,
      timestamp: Date.now(),
    });
  }

  currentAssistant(): CopilotMessage {
    const messageId = this.activeMessageId;
    const existing = messageId ? this.public.messages.find((message) => message.id === messageId) : undefined;
    if (existing) return existing;
    const assistant: CopilotMessage = {
      id: messageId ?? newId("msg"),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
    };
    this.public.messages.push(assistant);
    this.activeMessageId = assistant.id;
    return assistant;
  }

  completeAssistant(text: string): void {
    const target = this.currentAssistant();
    target.content = text;
    if (!this.public.messages.some((message) => message.id === target.id)) {
      this.public.messages.push(target);
    }
    this.activeMessageId = undefined;
    this.piMessageText = "";
    this.emit({
      type: "message.completed",
      sessionId: this.public.id,
      messageId: target.id,
      content: text,
      timestamp: Date.now(),
    });
    if (this.pendingActions.size > 0) {
      this.setStatus("waiting_approval");
    } else if (!this.abortRequested) {
      this.setStatus("idle");
      this.emit({
        type: "session.done",
        sessionId: this.public.id,
        status: "idle",
        timestamp: Date.now(),
      });
    }
    this.touch();
  }

  emit(event: CopilotStreamEvent): void {
    this.events.publish({
      type: "copilot.event",
      payload: { sessionId: this.public.id, event },
    });
  }

  handlePiEvent(event: {
    type?: string;
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    result?: unknown;
    isError?: boolean;
    message?: {
      role?: string;
      content?: string | Array<{ type?: string; text?: string }>;
      stopReason?: string;
      errorMessage?: string;
    };
  }): void {
    if (event.type === "tool_execution_start" && event.toolName) {
      this.emit({
        type: "tool.start",
        sessionId: this.public.id,
        toolCallId: event.toolCallId ?? newId("tool"),
        toolName: event.toolName,
        input: asRecord(event.args),
        timestamp: Date.now(),
      });
      return;
    }
    if (event.type === "tool_execution_end" && event.toolName) {
      this.emit({
        type: "tool.end",
        sessionId: this.public.id,
        toolCallId: event.toolCallId ?? newId("tool"),
        toolName: event.toolName,
        outputSummary: summarizeToolResult(event.result),
        isError: event.isError === true,
        timestamp: Date.now(),
      });
      return;
    }
    if (event.type === "message_start") {
      this.piMessageText = "";
      this.piErrorMessage = undefined;
      return;
    }
    const message = event.message;
    if (!message || message.role !== "assistant") return;
    if (message.stopReason === "error" && message.errorMessage) {
      this.piErrorMessage = message.errorMessage;
      return;
    }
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
    const previous = this.piMessageText;
    const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
    if (!delta) return;
    const target = this.currentAssistant();
    target.content += delta;
    this.piMessageText = text.startsWith(previous) ? text : `${previous}${text}`;
    this.emit({
      type: "message.delta",
      sessionId: this.public.id,
      messageId: target.id,
      delta,
      timestamp: Date.now(),
    });
  }

  failSession(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const codeValue = error instanceof Error && "code" in error ? asRecord(error).code : undefined;
    const code =
      typeof codeValue === "string" || typeof codeValue === "number" ? String(codeValue) : undefined;
    this.public.lastError = message;
    this.setStatus("error");
    this.emit({
      type: "session.error",
      sessionId: this.public.id,
      message,
      ...(code !== undefined ? { code } : {}),
      timestamp: Date.now(),
    });
    this.emit({
      type: "session.done",
      sessionId: this.public.id,
      status: "error",
      timestamp: Date.now(),
    });
  }

  streamText(text: string): void {
    const target = this.currentAssistant();
    if (!this.public.messages.some((message) => message.id === target.id)) {
      this.public.messages.push(target);
    }
    const chunkSize = 96;
    for (let offset = 0; offset < text.length; offset += chunkSize) {
      const delta = text.slice(offset, offset + chunkSize);
      target.content += delta;
      this.emit({
        type: "message.delta",
        sessionId: this.public.id,
        messageId: target.id,
        delta,
        timestamp: Date.now(),
      });
    }
  }
}
