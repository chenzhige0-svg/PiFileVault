import type {
  ApplyPlanResponse,
  CopilotDriver,
  CopilotMessage,
  CopilotMessageResponse,
  CopilotSession,
  CopilotSessionPatch,
  CopilotSessionSummary,
} from "@pifv/api-contract";
import type { PipelineRuntime } from "@pifv/pipeline";
import type { AnyL3ToolDefinition } from "@pifv/pi-file-tools";
import { parseCommandText, resolveCommand } from "@pifv/pi-file-tools";
import { ignoreExpectedError } from "@pifv/shared";
import { createPiSdkSessionFactory } from "@pifv/pi-bridge";

import { abortSession, requestApproval, resolveApproval } from "./copilot-approvals.js";
import { CopilotCommandService } from "./copilot-command-service.js";
import { matchesSessionQuery, runCopilotCommand, type CopilotCommandOutcome } from "./copilot-commands.js";
import { runMockTurn } from "./copilot-mock.js";
import { PiTurnRunner } from "./copilot-pi-runner.js";
import { applyAutoTitle, restoreCopilotSession } from "./copilot-restore.js";
import { InternalSession, newId } from "./copilot-session.js";
import {
  CopilotSessionStore,
  assertCopilotSessionId,
  copilotMetaFromRecord,
  copilotSessionSummary,
  defaultCopilotMeta,
  type CopilotSessionMeta,
} from "./copilot-store.js";
import { ServerError } from "./errors.js";
import type { EventBus } from "./event-bus.js";

export interface CopilotManagerOptions {
  getRuntime: () => PipelineRuntime;
  events: EventBus;
  defaultDriver?: CopilotDriver;
  /** Resolves the default when `defaultDriver` is omitted; follows router mode. */
  getDefaultDriver?: () => CopilotDriver;
  applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  /** Transport-neutral L3 tools shared with the TUI extension. */
  l3Tools?: readonly AnyL3ToolDefinition[];
  /** Skill roots loaded into each Web Copilot pi session. */
  skillRoots?: string[];
  /** Test seam; production uses the pi TypeScript SDK. */
  piSessionFactory?: typeof createPiSdkSessionFactory;
  /** Application-state repository; usually built from `dataDir`. */
  store?: CopilotSessionStore;
  /** `<repo>/data/copilot` by default from ServerHost. */
  dataDir?: string;
}

export interface CopilotListOptions {
  limit?: number;
  offset?: number;
  q?: string;
  archived?: boolean;
  pinned?: boolean;
}

function cloneSession(session: CopilotSession): CopilotSession {
  return structuredClone(session);
}

/**
 * Web Copilot manager. The HTTP identity is `CopilotSession.id`; pi JSONL
 * transcripts are the model context and live in a separate directory. Session
 * projections persist under `data/copilot/sessions`, and at most three live pi
 * handles stay open, with idle ones evicted by `updatedAt` LRU.
 */
export class CopilotManager {
  private readonly getRuntime: () => PipelineRuntime;
  private readonly events: EventBus;
  private readonly defaultDriver?: CopilotDriver;
  private readonly getDefaultDriver?: () => CopilotDriver;
  private readonly applyPlan?: (planId: string, sourcePaths?: string[]) => Promise<ApplyPlanResponse>;
  private readonly l3Tools: readonly AnyL3ToolDefinition[];
  private readonly skillRoots: string[];
  private readonly piSessionFactory: typeof createPiSdkSessionFactory;
  private readonly store?: CopilotSessionStore;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly meta = new Map<string, CopilotSessionMeta>();
  private readonly saveTimers = new Map<string, NodeJS.Timeout>();
  private readonly unsubscribeEvents: () => void;
  private readonly piRunner: PiTurnRunner;
  private readonly commandService: CopilotCommandService;
  private piFactory?: ReturnType<typeof createPiSdkSessionFactory>;
  private activeSessionId?: string;
  private initialized = false;

  constructor(options: CopilotManagerOptions) {
    this.getRuntime = options.getRuntime;
    this.events = options.events;
    this.defaultDriver = options.defaultDriver;
    this.getDefaultDriver = options.getDefaultDriver;
    this.applyPlan = options.applyPlan;
    this.l3Tools = options.l3Tools ?? [];
    this.skillRoots = options.skillRoots ?? [];
    this.piSessionFactory = options.piSessionFactory ?? createPiSdkSessionFactory;
    this.store = options.store ?? (options.dataDir ? new CopilotSessionStore(options.dataDir) : undefined);
    this.unsubscribeEvents = this.events.subscribe((event) => {
      if (event.type === "copilot.event" && this.store) this.scheduleSave(event.payload.sessionId);
    });
    this.piRunner = new PiTurnRunner({
      getRuntime: () => this.getRuntime(),
      getPiFactory: () => this.getPiFactory(),
      l3Tools: this.l3Tools,
      ...(this.store ? { store: this.store } : {}),
      metaFor: (sessionId) => this.metaFor(sessionId),
      requestApproval,
      saveSession: (sessionId) => this.saveSession(sessionId),
      scheduleSave: (sessionId) => this.scheduleSave(sessionId),
      evictIdleHandles: (reserve) => this.evictIdleHandles(reserve),
    });
    this.commandService = new CopilotCommandService({
      // NEIGHBOR-OVERLAP: command runtime needs the manager's list/get; no approval logic touched.
      list: (options) => this.list(options ?? {}),
      get: (sessionId) => this.get(sessionId),
      require: (sessionId) => this.require(sessionId),
      create: (input) => this.create(input),
      patchSession: (sessionId, patch) => this.patchSession(sessionId, patch),
      saveSession: (sessionId) => this.saveSession(sessionId),
      setActiveSession: (sessionId) => this.setActiveSession(sessionId),
      metaFor: (sessionId) => this.metaFor(sessionId),
      piRunner: this.piRunner,
      getRuntime: () => this.getRuntime(),
    });
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.store) return;
    await this.store.init();
    for (const record of this.store.recordsSnapshot()) {
      const restored = restoreCopilotSession(record.session);
      this.sessions.set(restored.session.id, new InternalSession(restored.session, this.events));
      this.meta.set(restored.session.id, copilotMetaFromRecord(record));
      if (restored.changed) await this.saveSession(restored.session.id).catch(ignoreExpectedError);
    }
    const prefs = this.store.getPrefs();
    this.activeSessionId =
      prefs.activeSessionId && this.sessions.has(prefs.activeSessionId) ? prefs.activeSessionId : undefined;
    if (prefs.activeSessionId && !this.activeSessionId) {
      await this.store.setPrefs({}).catch(ignoreExpectedError);
    }
  }

  list(options: CopilotListOptions = {}): { items: CopilotSessionSummary[]; total: number } {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const filtered = [...this.sessions.values()]
      .filter((internal) => {
        const meta = this.metaFor(internal.public.id);
        if (options.archived !== undefined && meta.archived !== options.archived) return false;
        if (options.pinned !== undefined && meta.pinned !== options.pinned) return false;
        if (options.q && !matchesSessionQuery(internal.public, options.q)) return false;
        return true;
      })
      .sort((left, right) => {
        const leftPinned = this.metaFor(left.public.id).pinned ? 1 : 0;
        const rightPinned = this.metaFor(right.public.id).pinned ? 1 : 0;
        return rightPinned - leftPinned || right.public.updatedAt - left.public.updatedAt;
      });
    return {
      items: filtered
        .slice(offset, offset + limit)
        .map((internal) => copilotSessionSummary(internal.public, this.metaFor(internal.public.id))),
      total: filtered.length,
    };
  }

  get(sessionId: string): CopilotSession {
    return cloneSession(this.require(sessionId).public);
  }

  async create(
    input: { title?: string; driver?: CopilotDriver; context?: CopilotSession["context"] } = {},
  ): Promise<CopilotSession> {
    const driver = input.driver ?? this.defaultDriver ?? this.getDefaultDriver?.() ?? "mock";
    const title = input.title?.trim() || "New session";
    const now = Date.now();
    const session: CopilotSession = {
      id: newId("cop"),
      title,
      driver,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      messages: [],
      pendingApprovals: [],
      ...(input.context ? { context: input.context } : {}),
    };
    this.sessions.set(session.id, new InternalSession(session, this.events));
    this.meta.set(session.id, { ...defaultCopilotMeta(), ...(input.title ? { titleSource: "user" } : {}) });
    this.activeSessionId = session.id;
    try {
      await this.saveSession(session.id);
      await this.store?.setPrefs({ activeSessionId: session.id });
    } catch (error) {
      this.sessions.delete(session.id);
      this.meta.delete(session.id);
      if (this.activeSessionId === session.id) this.activeSessionId = undefined;
      throw error;
    }
    return cloneSession(session);
  }

  async sendMessage(sessionId: string, content: string): Promise<CopilotMessageResponse> {
    const internal = this.require(sessionId);
    const parsed = parseCommandText(content);
    if (parsed && resolveCommand(parsed.name, parsed.args)) {
      const outcome = await this.executeCommand(sessionId, parsed.name, parsed.args);
      return { session: cloneSession(outcome.session), command: outcome.result };
    }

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
    applyAutoTitle(internal.public, this.metaFor(sessionId));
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
        const outcome = await this.piRunner.run(internal, content);
        if (outcome.waitingApproval || internal.pendingActions.size > 0) {
          const pending = [...internal.pendingActions.values()][0];
          return {
            session: cloneSession(session),
            ...(pending ? { pendingApproval: structuredClone(pending.approval) } : {}),
          };
        }
        internal.completeAssistant(outcome.text);
      } else {
        const outcome = await runMockTurn(internal, content, {
          getRuntime: this.getRuntime,
          ...(this.applyPlan ? { applyPlan: this.applyPlan } : {}),
        });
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
    } finally {
      this.piRunner.syncSessionFile(internal);
      await this.saveSession(sessionId).catch(ignoreExpectedError);
      this.evictIdleHandles();
    }

    internal.activeMessageId = undefined;
    const reply = session.messages.find((message) => message.id === assistant.id);
    return {
      session: cloneSession(session),
      ...(reply ? { reply: structuredClone(reply) } : {}),
    };
  }

  // NEIGHBOR-OVERLAP: app/host still call reloadSkills; recreate idle handles so new skills are picked up.
  async reloadSkills(): Promise<void> {
    for (const internal of this.sessions.values()) {
      if (internal.public.status === "running" || internal.public.status === "waiting_approval") continue;
      internal.piHandle?.dispose();
      internal.piHandle = undefined;
    }
    await this.piFactory?.reload?.();
  }

  // NEIGHBOR-OVERLAP: app.ts still calls exportSession; delegate to the command service.
  exportSession(sessionId: string, format: "jsonl" | "md"): Promise<string> {
    return this.commandService.exportSession(sessionId, format);
  }

  async executeCommand(
    sessionId: string,
    name: string,
    args = "",
    options: { force?: boolean } = {},
  ): Promise<CopilotCommandOutcome> {
    return runCopilotCommand(this.commandService, sessionId, name, args, options);
  }

  async patchSession(sessionId: string, patch: CopilotSessionPatch): Promise<CopilotSessionSummary> {
    const internal = this.require(sessionId);
    const meta = this.metaFor(sessionId);
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new ServerError(400, "BAD_REQUEST", "Session title must not be empty");
      internal.public.title = title;
      meta.titleSource = "user";
    }
    if (patch.pinned !== undefined) meta.pinned = patch.pinned;
    if (patch.archived !== undefined) meta.archived = patch.archived;
    internal.touch();
    await this.saveSession(sessionId);
    return copilotSessionSummary(internal.public, meta);
  }

  async setActiveSession(sessionId: string | undefined): Promise<void> {
    if (sessionId !== undefined) this.require(sessionId);
    this.activeSessionId = sessionId;
    await this.store?.setPrefs(sessionId ? { activeSessionId: sessionId } : {});
  }

  getActiveSession(): string | undefined {
    return this.activeSessionId;
  }

  async resolveApproval(
    sessionId: string,
    approvalId: string,
    approved: boolean,
    reason?: string,
  ): Promise<CopilotSession> {
    const owner = [...this.sessions.values()].find((candidate) => candidate.pendingActions.has(approvalId));
    return resolveApproval(this.require(sessionId), approvalId, approved, reason, (id) =>
      owner?.pendingActions.has(id) ? owner : undefined,
    );
  }

  abort(sessionId: string): CopilotSession {
    return abortSession(this.require(sessionId));
  }

  async delete(sessionId: string): Promise<boolean> {
    const internal = this.sessions.get(sessionId);
    if (!internal) return false;
    for (const pending of internal.pendingActions.values()) pending.settle?.(false);
    internal.pendingActions.clear();
    await Promise.resolve(internal.piHandle?.abort()).catch(ignoreExpectedError);
    internal.piHandle?.dispose();
    internal.piHandle = undefined;
    this.clearSaveTimer(sessionId);
    this.sessions.delete(sessionId);
    this.meta.delete(sessionId);
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = undefined;
      await this.store?.setPrefs({}).catch(ignoreExpectedError);
    }
    if (this.store) await this.store.softDelete(sessionId);
    return true;
  }

  async close(): Promise<void> {
    this.unsubscribeEvents();
    for (const internal of this.sessions.values()) {
      for (const pending of internal.pendingActions.values()) pending.settle?.(false);
      internal.pendingActions.clear();
      if (internal.public.status === "running" || internal.public.status === "waiting_approval") {
        await Promise.resolve(internal.piHandle?.abort()).catch(ignoreExpectedError);
        internal.public.status = "aborted";
        internal.public.lastError = "Server shut down before the turn completed.";
      }
      this.piRunner.syncSessionFile(internal);
      await this.saveSession(internal.public.id).catch(ignoreExpectedError);
      internal.piHandle?.dispose();
      internal.piHandle = undefined;
    }
    for (const timer of this.saveTimers.values()) clearTimeout(timer);
    this.saveTimers.clear();
    this.sessions.clear();
    this.meta.clear();
    this.activeSessionId = undefined;
    await this.piFactory?.close?.();
  }

  private metaFor(sessionId: string): CopilotSessionMeta {
    assertCopilotSessionId(sessionId);
    let meta = this.meta.get(sessionId);
    if (!meta) {
      meta = defaultCopilotMeta();
      this.meta.set(sessionId, meta);
    }
    return meta;
  }

  private require(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ServerError(404, "COPILOT_SESSION_NOT_FOUND", `Unknown Copilot session ${sessionId}`);
    }
    return session;
  }

  private scheduleSave(sessionId: string): void {
    if (!this.store) return;
    this.clearSaveTimer(sessionId);
    const timer = setTimeout(() => {
      this.saveTimers.delete(sessionId);
      void this.saveSession(sessionId).catch(ignoreExpectedError);
    }, 500);
    timer.unref();
    this.saveTimers.set(sessionId, timer);
  }

  private clearSaveTimer(sessionId: string): void {
    const timer = this.saveTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.saveTimers.delete(sessionId);
  }

  private async saveSession(sessionId: string): Promise<void> {
    const internal = this.sessions.get(sessionId);
    if (!internal || !this.store) return;
    this.clearSaveTimer(sessionId);
    await this.store.save(internal.public, this.metaFor(sessionId));
  }

  private evictIdleHandles(reserve = 0): void {
    const limit = Math.max(0, 3 - reserve);
    const live = [...this.sessions.values()].filter((internal) => internal.piHandle);
    if (live.length <= limit) return;
    const idle = live
      .filter(
        (internal) => internal.public.status !== "running" && internal.public.status !== "waiting_approval",
      )
      .sort((left, right) => left.public.updatedAt - right.public.updatedAt);
    let count = live.length;
    for (const candidate of idle) {
      if (count <= limit) break;
      candidate.piHandle?.dispose();
      candidate.piHandle = undefined;
      count -= 1;
    }
  }

  private getPiFactory(): ReturnType<typeof createPiSdkSessionFactory> {
    if (!this.piFactory) {
      const runtime = this.getRuntime();
      this.piFactory = this.piSessionFactory(runtime.config.agent.router.pi, runtime.config.repoRoot, {
        skillRoots: this.skillRoots,
        configDir: runtime.config.configDir,
      });
    }
    return this.piFactory;
  }
}
