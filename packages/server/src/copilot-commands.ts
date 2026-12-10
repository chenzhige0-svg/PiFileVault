import type { CopilotSession } from "@pifv/api-contract";
import { L3_COMMANDS, resolveCommand, type L3CommandResult } from "@pifv/pi-file-tools";

import { ServerError } from "./errors.js";

export const COPILOT_TITLE_LIMIT = 48;

export interface CopilotCommandRuntime {
  list(options?: { limit?: number }): { items: CopilotSession[] };
  get(sessionId: string): CopilotSession;
  clearSession(sessionId: string, force: boolean): Promise<CopilotSession>;
  compactSession(sessionId: string, instructions?: string): Promise<void>;
  renameSession(sessionId: string, title: string): Promise<CopilotSession>;
  abortSession(sessionId: string): CopilotSession;
  exportSession(sessionId: string, format: "jsonl" | "md"): Promise<string>;
  statusData(sessionId: string): Promise<Record<string, unknown>>;
  switchActive(sessionId: string): Promise<void>;
}

export interface CopilotCommandOutcome {
  session: CopilotSession;
  result: L3CommandResult;
}

/** Collapse whitespace and clip the first user message into a session title. */
export function titleFromMessage(content: string): string {
  return content.replace(/\s+/g, " ").trim().slice(0, COPILOT_TITLE_LIMIT);
}

export function parseExportFormat(args: string): "jsonl" | "md" | undefined {
  const normalized = args.trim().toLowerCase();
  if (!normalized || normalized === "jsonl" || normalized === "json") return "jsonl";
  if (normalized === "md" || normalized === "markdown") return "md";
  return undefined;
}

export function serializeProjectionJsonl(session: CopilotSession): string {
  const lines = session.messages.map((message) =>
    JSON.stringify({ role: message.role, content: message.content, createdAt: message.createdAt }),
  );
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function renderSessionMarkdown(session: CopilotSession): string {
  const header = `# ${session.title}\n`;
  const body = session.messages.map((message) => `\n## ${message.role}\n\n${message.content}`).join("");
  return `${header}${body}\n`;
}

export function matchesSessionQuery(session: CopilotSession, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (session.title.toLowerCase().includes(needle)) return true;
  return session.messages.some((message) => message.content.toLowerCase().includes(needle));
}

export async function runCopilotCommand(
  runtime: CopilotCommandRuntime,
  sessionId: string,
  name: string,
  args = "",
  options: { force?: boolean } = {},
): Promise<CopilotCommandOutcome> {
  const resolved = resolveCommand(name, args);
  if (!resolved) {
    throw new ServerError(404, "COPILOT_COMMAND_NOT_FOUND", `Unknown Copilot command /${name}`);
  }
  const current = runtime.get(sessionId);
  const commandArgs = resolved.args;

  switch (resolved.descriptor.name) {
    case "clear": {
      const force = options.force === true || commandArgs.toLowerCase() === "force";
      const session = await runtime.clearSession(sessionId, force);
      return {
        session,
        result: {
          ok: true,
          text: `Started session ${session.id}. Session ${sessionId} is still available.`,
          action: { type: "switch", sessionId: session.id },
        },
      };
    }
    case "compact": {
      await runtime.compactSession(sessionId, commandArgs || undefined);
      return {
        session: runtime.get(sessionId),
        result: {
          ok: true,
          text: "Compacted the pi model context.",
          action: { type: "refresh", target: "session" },
        },
      };
    }
    case "rename": {
      if (!commandArgs) {
        throw new ServerError(400, "BAD_REQUEST", "Usage: /rename <title>");
      }
      const session = await runtime.renameSession(sessionId, commandArgs);
      return {
        session,
        result: {
          ok: true,
          text: `Renamed session to ${session.title}.`,
          action: { type: "refresh", target: "list" },
        },
      };
    }
    case "resume": {
      const query = commandArgs;
      if (!query) {
        const sessions = runtime.list({ limit: 50 }).items;
        return {
          session: current,
          result: {
            ok: true,
            text: `${sessions.length} session(s) available.`,
            data: { sessions },
          },
        };
      }
      const all = runtime.list({ limit: 200 }).items;
      const exact = all.find((session) => session.id === query);
      const matches = exact
        ? [exact]
        : all.filter((session) => session.title.toLowerCase().startsWith(query.toLowerCase()));
      if (matches.length === 0) {
        throw new ServerError(404, "COPILOT_SESSION_NOT_FOUND", `No Copilot session matches "${query}"`);
      }
      if (matches.length > 1) {
        return {
          session: current,
          result: {
            ok: true,
            text: `${matches.length} sessions match "${query}". Refine the id or title prefix.`,
            data: { candidates: matches },
          },
        };
      }
      const target = matches[0];
      if (!target) {
        throw new ServerError(404, "COPILOT_SESSION_NOT_FOUND", `No Copilot session matches "${query}"`);
      }
      await runtime.switchActive(target.id);
      return {
        session: target,
        result: {
          ok: true,
          text: `Resumed ${target.id}.`,
          data: { sessionId: target.id },
          action: { type: "switch", sessionId: target.id },
        },
      };
    }
    case "abort": {
      const session = runtime.abortSession(sessionId);
      return {
        session,
        result: {
          ok: true,
          text: "Aborted the active turn.",
          action: { type: "refresh", target: "session" },
        },
      };
    }
    case "export": {
      const format = parseExportFormat(commandArgs);
      if (!format) {
        throw new ServerError(400, "BAD_REQUEST", "Usage: /export [jsonl|md]");
      }
      const text = await runtime.exportSession(sessionId, format);
      return {
        session: current,
        result: { ok: true, text, data: { format } },
      };
    }
    case "status": {
      const data = await runtime.statusData(sessionId);
      const status = typeof data.status === "string" ? data.status : current.status;
      return {
        session: current,
        result: {
          ok: true,
          text: `${current.id} is ${status}.`,
          data,
        },
      };
    }
    case "help": {
      const text = L3_COMMANDS.map((command) => {
        const aliases = "aliases" in command && command.aliases ? command.aliases : [];
        const alias = aliases.length ? ` (aliases: ${aliases.join(", ")})` : "";
        return `/${command.name}${alias} - ${command.description}`;
      }).join("\n");
      return {
        session: current,
        result: { ok: true, text, data: { items: L3_COMMANDS } },
      };
    }
    default:
      throw new ServerError(404, "COPILOT_COMMAND_NOT_FOUND", `Unknown Copilot command /${name}`);
  }
}
