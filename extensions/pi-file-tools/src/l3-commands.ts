/**
 * Transport-neutral L3 command catalog shared by the TUI extension and the
 * Web Copilot. Commands never reach the model: the server resolves them before
 * any prompt is sent.
 */
export interface L3CommandDescriptor {
  name: string;
  aliases?: readonly string[];
  description: string;
  argumentHint?: string;
  requiresIdle: boolean;
  requiresConfirmation: boolean;
  scope: "session" | "workspace";
}

export type L3CommandAction =
  { type: "switch"; sessionId: string } | { type: "refresh"; target: "session" | "list" };

export interface L3CommandResult {
  ok: boolean;
  text?: string;
  data?: Record<string, unknown>;
  action?: L3CommandAction;
}

export interface ResolvedL3Command {
  descriptor: L3CommandDescriptor;
  args: string;
}

export const L3_COMMANDS: readonly L3CommandDescriptor[] = [
  {
    name: "clear",
    aliases: ["new"],
    description: "Start a new session and keep the current one on disk",
    requiresIdle: true,
    requiresConfirmation: true,
    scope: "session",
  },
  {
    name: "compact",
    description: "Compact the current pi model context",
    argumentHint: "optional summary instructions",
    requiresIdle: true,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "rename",
    aliases: ["name"],
    description: "Rename the current session",
    argumentHint: "new title",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "resume",
    description: "Switch to a session by id or title prefix",
    argumentHint: "session id or title prefix",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "abort",
    description: "Abort the active turn",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "export",
    description: "Export the current transcript",
    argumentHint: "jsonl | md",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "help",
    description: "List PiFileVault commands",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
  {
    name: "status",
    description: "Show session driver, status, tokens and cost",
    requiresIdle: false,
    requiresConfirmation: false,
    scope: "session",
  },
];

function normalizeName(name: string): string {
  return name.trim().replace(/^\//, "").toLowerCase();
}

/** Resolve a command name or alias and return its descriptor plus trimmed args. */
export function resolveCommand(name: string, args: string): ResolvedL3Command | undefined {
  const normalized = normalizeName(name);
  if (!normalized) return undefined;
  const descriptor = L3_COMMANDS.find(
    (candidate) =>
      candidate.name === normalized || (candidate.aliases ?? []).some((alias) => alias === normalized),
  );
  return descriptor ? { descriptor, args: args.trim() } : undefined;
}

/** Parse `/name args` text without deciding whether the command exists. */
export function parseCommandText(content: string): { name: string; args: string } | undefined {
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(content);
  const name = match?.[1];
  if (!name) return undefined;
  return { name, args: (match?.[2] ?? "").trim() };
}
