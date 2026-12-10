import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import type { CopilotSession, CopilotSessionPatch } from "@pifv/api-contract";
import type { PipelineRuntime } from "@pifv/pipeline";
import { ignoreExpectedError } from "@pifv/shared";

import { abortSession } from "./copilot-approvals.js";
import { renderSessionMarkdown, serializeProjectionJsonl } from "./copilot-commands.js";
import type { PiTurnRunner } from "./copilot-pi-runner.js";
import type { InternalSession } from "./copilot-session.js";
import type { CopilotSessionMeta } from "./copilot-store.js";
import { ServerError } from "./errors.js";

export interface CopilotCommandServiceDeps {
  list: (options?: { limit?: number }) => { items: CopilotSession[] };
  get: (sessionId: string) => CopilotSession;
  require: (sessionId: string) => InternalSession;
  create: (input: {
    driver: CopilotSession["driver"];
    context?: CopilotSession["context"];
  }) => Promise<CopilotSession>;
  patchSession: (sessionId: string, patch: CopilotSessionPatch) => Promise<CopilotSession>;
  saveSession: (sessionId: string) => Promise<void>;
  setActiveSession: (sessionId?: string) => Promise<void>;
  metaFor: (sessionId: string) => CopilotSessionMeta;
  piRunner: PiTurnRunner;
  getRuntime: () => PipelineRuntime;
}

/** Implements the command-runtime half of `runCopilotCommand`. */
export class CopilotCommandService {
  private readonly deps: CopilotCommandServiceDeps;

  constructor(deps: CopilotCommandServiceDeps) {
    this.deps = deps;
  }

  // NEIGHBOR-OVERLAP: the command runtime contract still includes list/get; delegate only.
  list(options?: { limit?: number }): { items: CopilotSession[] } {
    return this.deps.list(options);
  }

  get(sessionId: string): CopilotSession {
    return this.deps.get(sessionId);
  }

  async clearSession(sessionId: string, force: boolean): Promise<CopilotSession> {
    const internal = this.deps.require(sessionId);
    const session = internal.public;
    const busy = session.status === "running" || session.status === "waiting_approval";
    if (busy && !force) {
      throw new ServerError(409, "COPILOT_BUSY", `Session ${sessionId} is ${session.status}`);
    }
    if (busy) {
      await Promise.resolve(internal.piHandle?.abort()).catch(ignoreExpectedError);
      for (const pending of internal.pendingActions.values()) pending.settle?.(false);
      internal.pendingActions.clear();
      session.pendingApprovals = [];
      internal.setStatus("aborted");
    }
    this.deps.piRunner.syncSessionFile(internal);
    internal.piHandle?.dispose();
    internal.piHandle = undefined;
    await this.deps.saveSession(sessionId).catch(ignoreExpectedError);
    return this.deps.create({
      driver: session.driver,
      ...(session.context ? { context: session.context } : {}),
    });
  }

  async compactSession(sessionId: string, instructions?: string): Promise<void> {
    const internal = this.deps.require(sessionId);
    if (internal.public.status === "running" || internal.public.status === "waiting_approval") {
      throw new ServerError(409, "COPILOT_BUSY", `Session ${sessionId} is ${internal.public.status}`);
    }
    if (internal.public.driver !== "pi") {
      throw new ServerError(409, "COPILOT_COMMAND_UNSUPPORTED", "Compaction requires a live pi session");
    }
    const handle = await this.deps.piRunner.ensureHandle(internal);
    if (!handle.compact) {
      throw new ServerError(409, "COPILOT_COMMAND_UNSUPPORTED", "This pi session cannot compact");
    }
    await handle.compact(instructions);
    this.deps.piRunner.syncSessionFile(internal);
    await this.deps.saveSession(sessionId).catch(ignoreExpectedError);
  }

  async renameSession(sessionId: string, title: string): Promise<CopilotSession> {
    return this.deps.patchSession(sessionId, { title });
  }

  abortSession(sessionId: string): CopilotSession {
    return abortSession(this.deps.require(sessionId));
  }

  async exportSession(sessionId: string, format: "jsonl" | "md"): Promise<string> {
    const internal = this.deps.require(sessionId);
    if (format === "md") return renderSessionMarkdown(internal.public);
    const file = this.deps.metaFor(sessionId).piSessionFile;
    if (file && existsSync(file)) {
      try {
        return await readFile(file, "utf8");
      } catch (error) {
        ignoreExpectedError(error);
      }
    }
    return serializeProjectionJsonl(internal.public);
  }

  async statusData(sessionId: string): Promise<Record<string, unknown>> {
    const internal = this.deps.require(sessionId);
    const session = internal.public;
    const data: Record<string, unknown> = {
      id: session.id,
      driver: session.driver,
      status: session.status,
    };
    if (session.driver === "mock") data.model = "mock";
    else {
      const model = this.deps.getRuntime().config.agent.router.pi.model;
      if (model) data.model = model;
    }
    if (internal.piHandle?.getStats) {
      try {
        const stats = await internal.piHandle.getStats();
        if (stats) {
          data.tokens = stats.tokens;
          data.cost = stats.cost;
        }
      } catch (error) {
        ignoreExpectedError(error);
      }
    }
    return data;
  }

  async switchActive(sessionId: string): Promise<void> {
    await this.deps.setActiveSession(sessionId);
  }
}
