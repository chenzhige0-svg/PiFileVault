/**
 * Guard facade: picks the native tool check for a policy mode.
 *
 * `unrestricted` returns before any path enumeration or command regex runs;
 * `safe` and `dev` delegate to the write/command policy modules.
 */
import { checkCommand } from "./guard-command.js";
import { ALLOW, type GuardDecision, type GuardPolicy } from "./guard-policy.js";
import { checkWrite } from "./guard-write.js";

function stringProp(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object" || !(key in value)) return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" ? candidate : undefined;
}

export function evaluateToolCall(
  toolName: string,
  input: unknown,
  context: { cwd: string },
  policy: GuardPolicy,
): GuardDecision {
  if (policy.mode === "unrestricted") return ALLOW;
  if (toolName === "write" || toolName === "edit") {
    const raw = stringProp(input, "path") ?? stringProp(input, "file_path") ?? stringProp(input, "filePath");
    if (!raw?.trim()) return ALLOW;
    return checkWrite(raw, context.cwd, policy);
  }
  if (toolName === "bash" || toolName === "powershell") {
    const command = stringProp(input, "command");
    return command !== undefined ? checkCommand(command, context.cwd, policy) : ALLOW;
  }
  return ALLOW;
}

export function evaluateUserBash(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  if (policy.mode === "unrestricted") return ALLOW;
  return checkCommand(command, cwd, policy);
}

export function isMutatingTool(toolName: string): boolean {
  return toolName === "write" || toolName === "edit" || toolName === "bash" || toolName === "powershell";
}
