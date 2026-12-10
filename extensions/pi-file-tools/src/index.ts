/**
 * PiFileVault L3 extension entrypoint (`extensions/pi-file-tools/index.ts` re-exports this module).
 * Registers read/plan/review/rule/cache/skill tools, system-prompt context injection, and safety guardrails.
 *
 * Tool bodies live in `l3-tools.ts` so the same registry also powers the Web
 * Copilot; this file only adapts pi's ExtensionAPI, config reloads, guardrails
 * and cross-process daemon notifications.
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  findRepoRoot,
  ignoreExpectedError,
  isGuardMode,
  loadProjectConfig,
  pipelineLockPath,
  publishDaemonReload,
  resolveGuardMode,
  withProcessLock,
  type DaemonReloadReason,
  type LoadedConfig,
  type RouterMode,
} from "@pifv/shared";
import { createRuntime, type PipelineRuntime } from "@pifv/pipeline";

import { evaluateToolCall, evaluateUserBash, isMutatingTool } from "./guard.js";
import { createGuardPolicy, type GuardPolicy } from "./guard-policy.js";
import { L3_COMMANDS, parseCommandText, resolveCommand, type L3CommandResult } from "./l3-commands.js";
import { registerL3Context } from "./l3-context.js";
import { createDaemonL4Bridge } from "./l4-daemon-client.js";
import {
  createL3ToolDefinitions,
  errorText,
  resolveInputPath,
  type L3Mutation,
  type L3ToolContext,
  type L3ToolDeps,
  type L3ToolResult,
} from "./l3-tools.js";
import { registerReusableCommands } from "./command-registry.js";
import { PlanStore } from "./plan-store.js";

const planStore = new PlanStore();
const runtimePromises = new Map<RouterMode, Promise<PipelineRuntime>>();
let configPromise: Promise<LoadedConfig> | undefined;
let cachedConfigStamp: string | undefined;
let guardPromise: Promise<GuardPolicy> | undefined;
let cachedGuardStamp: string | undefined;

const requestedGuardMode = process.env.PIFV_GUARD_MODE?.trim();
const guardMode = resolveGuardMode();
if (requestedGuardMode && !isGuardMode(requestedGuardMode)) {
  process.stderr.write(
    `[pifv-guard] invalid PIFV_GUARD_MODE="${requestedGuardMode}"; falling back to safe mode.\n`,
  );
}

function repoConfigDir(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const candidate = path.join(findRepoRoot(here), "config");
    return existsSync(path.join(candidate, "agent.yaml")) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function resolveActiveConfigDir(): string {
  return process.env.PIFV_CONFIG_DIR ?? repoConfigDir() ?? path.resolve(process.cwd(), "config");
}

function configStamp(): string {
  const dir = resolveActiveConfigDir();
  const files = ["agent.yaml", "sources.yaml", "rules.yaml", "taxonomy.md"];
  const mtimes = files.map((file) => {
    try {
      const info = statSync(path.join(dir, file));
      return `${file}:${info.mtimeMs}:${info.size}`;
    } catch {
      return `${file}:missing`;
    }
  });
  return `${dir}|mode=${guardMode}|${mtimes.join(",")}`;
}

async function reloadActiveRuntimes(): Promise<void> {
  for (const runtimePromise of runtimePromises.values()) {
    try {
      const runtime = await runtimePromise;
      await runtime.pipeline.reloadConfig(true);
    } catch (reloadError) {
      // Ignore uninitialized or closed runtimes during hot reload.
      ignoreExpectedError(reloadError);
    }
  }
}

async function loadExtensionConfig(): Promise<LoadedConfig> {
  if (process.env.PIFV_CONFIG_DIR) return loadProjectConfig();
  const configDir = repoConfigDir();
  return configDir ? loadProjectConfig({ configDir }) : loadProjectConfig();
}

/** Caches config until underlying YAML/taxonomy files or guard env flags change. */
function extensionConfig(): Promise<LoadedConfig> {
  const stamp = configStamp();
  if (configPromise && cachedConfigStamp === stamp) return configPromise;

  const isRefresh = cachedConfigStamp !== undefined && cachedConfigStamp !== stamp;
  cachedConfigStamp = stamp;
  guardPromise = undefined;
  cachedGuardStamp = undefined;
  const pending = loadExtensionConfig()
    .then(async (config) => {
      planStore.configurePersistence(path.join(path.dirname(config.paths.database), "plans.json"));
      if (isRefresh) await reloadActiveRuntimes();
      return config;
    })
    .catch((error) => {
      if (configPromise === pending) {
        configPromise = undefined;
        cachedConfigStamp = undefined;
      }
      throw error;
    });
  configPromise = pending;
  return pending;
}

function invalidateConfigAndGuard(): void {
  configPromise = undefined;
  cachedConfigStamp = undefined;
  guardPromise = undefined;
  cachedGuardStamp = undefined;
}

function runtimeFor(mode: RouterMode): Promise<PipelineRuntime> {
  const existing = runtimePromises.get(mode);
  if (existing) return existing;

  const created = extensionConfig().then((config) => createRuntime(config, { routerMode: mode }));
  const pending = created.catch((error) => {
    if (runtimePromises.get(mode) === pending) runtimePromises.delete(mode);
    throw error;
  });
  runtimePromises.set(mode, pending);
  return pending;
}

async function closeRuntimes(): Promise<void> {
  const pending = [...runtimePromises.values()];
  runtimePromises.clear();
  for (const runtimePromise of pending) {
    try {
      await (await runtimePromise).close();
    } catch (closeError) {
      // A runtime that failed to start has nothing to close.
      ignoreExpectedError(closeError);
    }
  }
}

function guardPolicy(): Promise<GuardPolicy> {
  const stamp = configStamp();
  if (guardPromise && cachedGuardStamp === stamp) return guardPromise;

  cachedGuardStamp = stamp;
  const pending = extensionConfig()
    .then((config) => createGuardPolicy(config))
    .catch((error) => {
      if (guardPromise === pending) {
        guardPromise = undefined;
        cachedGuardStamp = undefined;
      }
      throw error;
    });
  guardPromise = pending;
  return pending;
}

function text(value: string): L3ToolResult {
  return { content: [{ type: "text", text: value }], details: {} };
}

/** Fields of pi's native tool context that the L3 adapter forwards. */
export interface L3NativeToolContext {
  cwd: string;
  hasUI: boolean;
  signal?: AbortSignal | undefined;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}

/**
 * Adapts pi's tool context to the narrow L3 contract. With auto-approval on
 * (unrestricted mode) every confirmation resolves true without a dialog.
 */
export function l3ToolContext(ctx: L3NativeToolContext, autoApprove: boolean): L3ToolContext {
  const auto = autoApprove;
  return {
    cwd: ctx.cwd,
    hasUI: auto || ctx.hasUI,
    ui: {
      confirm: auto ? () => Promise.resolve(true) : (title, message) => ctx.ui.confirm(title, message),
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
}

function blockedBash(reason: string): {
  result: { output: string; exitCode: number; cancelled: boolean; truncated: boolean };
} {
  return {
    result: {
      output: `[pifv-guard] ${reason}`,
      exitCode: 1,
      cancelled: false,
      truncated: false,
    },
  };
}

function daemonReasons(mutation: L3Mutation): DaemonReloadReason[] {
  switch (mutation.kind) {
    case "rules-promoted":
    case "rules-updated":
      return ["rules"];
    case "source-promoted":
      return ["sources"];
    case "skill-scaffolded":
    case "skill-updated":
      return ["skills"];
    default:
      return [];
  }
}

async function withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const config = await extensionConfig();
  return withProcessLock(pipelineLockPath(config.paths.database), operation, {
    owner: `pifv-l3:${process.pid}`,
  });
}

function registerL3Tools(pi: ExtensionAPI, deps: L3ToolDeps, autoApprove: boolean): void {
  for (const tool of createL3ToolDefinitions(deps)) {
    if (tool.scope === "library" && !deps.library) continue;
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return tool.execute(toolCallId, params, signal, onUpdate, l3ToolContext(ctx, autoApprove));
      },
    });
  }
}

/**
 * /clear is PiFileVault's own session switch. pi already owns /new, /resume,
 * /compact, /name and /export, so only this adapter is registered.
 */
function registerSessionCommands(pi: ExtensionAPI): void {
  pi.registerCommand("clear", {
    description: "Start a new session; the current transcript stays on disk",
    async handler(_rawArgs, ctx) {
      if (!ctx.isIdle()) {
        ctx.abort();
        await ctx.waitForIdle();
      }
      const parentSession = ctx.sessionManager.getSessionFile();
      const result = await ctx.newSession(parentSession ? { parentSession } : {});
      const message = result.cancelled
        ? "Clear cancelled."
        : "Started a new session. The previous transcript is still in the shared session directory.";
      if (ctx.hasUI) ctx.ui.notify(message, result.cancelled ? "warning" : "info");
      else pi.sendMessage({ customType: "pifv-clear", content: message, display: true });
    },
  });

  pi.registerCommand("pifv-help", {
    description: "List PiFileVault session commands",
    handler(_rawArgs, ctx) {
      const text = L3_COMMANDS.map((command) => {
        const aliases = "aliases" in command && command.aliases ? command.aliases : [];
        const alias = aliases.length ? ` (aliases: ${aliases.join(", ")})` : "";
        return `/${command.name}${alias} - ${command.description}`;
      }).join("\n");
      if (ctx.hasUI) ctx.ui.notify(text, "info");
      else pi.sendMessage({ customType: "pifv-help", content: text, display: true });
      return Promise.resolve();
    },
  });
}

export default async function piFileTools(pi: ExtensionAPI): Promise<void> {
  const autoApprove = guardMode === "unrestricted";
  const l3Context = registerL3Context(pi, {
    runtimeFor,
    guardMode,
  });

  const deps: L3ToolDeps = {
    config: extensionConfig,
    runtimeFor,
    planStore,
    text,
    errorText,
    resolveInputPath,
    withMutationLock,
    l4: createDaemonL4Bridge(extensionConfig),
    async afterMutation(mutation) {
      if (["rules-promoted", "rules-proposed", "rules-updated", "source-promoted"].includes(mutation.kind)) {
        invalidateConfigAndGuard();
        await reloadActiveRuntimes();
      }
      l3Context.invalidate();
      const reasons = daemonReasons(mutation);
      if (reasons.length === 0) return;
      const config = await extensionConfig();
      await publishDaemonReload(config.paths.database, reasons, {
        origin: `tui:${process.pid}`,
      }).catch(() => undefined);
    },
  };
  registerL3Tools(pi, deps, autoApprove);
  registerSessionCommands(pi);
  await registerReusableCommands(pi, deps, autoApprove);

  if (guardMode === "unrestricted") {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.mode !== "tui") return;
      ctx.ui.notify(
        "UNRESTRICTED: native tools can write anywhere, including D:\\PiFileVault. Vault writes are not ledger-tracked and cannot be undone by pifv.",
        "warning",
      );
    });
  } else {
    pi.on("tool_call", async (event, ctx) => {
      if (!isMutatingTool(event.toolName)) return;
      try {
        const policy = await guardPolicy();
        const decision = evaluateToolCall(event.toolName, event.input, { cwd: ctx.cwd }, policy);
        if (decision.block) {
          return { block: true, reason: `pifv-guard: ${decision.reason ?? "operation blocked"}` };
        }
        if (decision.confirm) {
          if (!ctx.hasUI) {
            return {
              block: true,
              reason: `pifv-guard: ${decision.reason ?? "interactive confirmation required in safe mode"}`,
            };
          }
          const rawCommand = "command" in event.input ? event.input.command : undefined;
          const preview = typeof rawCommand === "string" ? rawCommand.slice(0, 260) : event.toolName;
          const approved = await ctx.ui.confirm(
            "Run non-allowlisted shell command?",
            `${decision.reason ?? "Non-allowlisted shell command"}\n\nCommand: ${preview}\n\nAllow once?`,
          );
          if (!approved) {
            return { block: true, reason: "pifv-guard: user declined shell command confirmation." };
          }
        }
      } catch (error) {
        return {
          block: true,
          reason: `pifv-guard: cannot load PiFileVault config (${errorText(error)}); refusing mutating native tools.`,
        };
      }
    });

    pi.on("user_bash", async (event) => {
      try {
        const policy = await guardPolicy();
        const decision = evaluateUserBash(event.command, event.cwd, policy);
        if (!decision.block) return;
        return blockedBash(decision.reason ?? "command blocked");
      } catch (error) {
        return blockedBash(`cannot load PiFileVault config (${errorText(error)}); command not run`);
      }
    });
  }

  pi.on("tool_execution_end", async (event) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    invalidateConfigAndGuard();
    await reloadActiveRuntimes();
    l3Context.invalidate();
  });

  pi.on("session_shutdown", async () => {
    await closeRuntimes();
  });
}

export {
  createL3ToolDefinitions,
  errorText,
  resolveInputPath,
  toolText,
  L4ToolError,
  l4ToolStateForCode,
} from "./l3-tools.js";
export { createDaemonL4Bridge } from "./l4-daemon-client.js";
// NEIGHBOR-OVERLAP: server/copilot-commands imports these names from the package root.
export { L3_COMMANDS, parseCommandText, resolveCommand };
export type { L3CommandResult };
export type {
  AnyL3ToolDefinition,
  L3ConfirmDetails,
  L3Mutation,
  L3ToolContext,
  L3ToolDeps,
  L3ToolResult,
  L4ToolBridge,
  L4ToolState,
  L4ToolStatus,
  L4ToolIndexSummary,
  L4ToolHit,
  L4ToolSearchInput,
  L4ToolSearchResult,
  L4ToolReadInput,
  L4ToolReadResult,
  ProjectLibraryCategoryPayload,
  ProjectLibraryRulePayload,
  ProjectLibraryRulesPayload,
  ProjectLibraryToolBridge,
} from "./l3-tools.js";
