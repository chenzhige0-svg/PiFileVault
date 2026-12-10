/**
 * L3 context assembly for the TUI.
 *
 * `before_agent_start` injects a bounded system-prompt block containing the
 * taxonomy constitution, sandbox summary, vault tree, _Review backlog, active
 * rules and correction memory. The same block is refreshed after mutating
 * tools, and a compact counter is kept in the TUI footer via setStatus().
 *
 * Tool bodies themselves live in `l3-tools.ts`, shared with the Web Copilot.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ignoreExpectedError, type GuardMode, type RouterMode } from "@pifv/shared";
import type { PifvContextSnapshot, PipelineRuntime } from "@pifv/pipeline";

const CONTEXT_START = "<!-- PIFV_CONTEXT_START -->";
const CONTEXT_END = "<!-- PIFV_CONTEXT_END -->";
const CONTEXT_TTL_MS = 5_000;
const STATUS_KEY = "pifv";
const MUTATING_TOOLS = new Set([
  "plan_batch",
  "preview_plan",
  "apply_plan",
  "undo_tx",
  "resolve_review",
  "override_plan",
  "propose_rule",
  "promote_rules",
  "stage_cache_cleanup",
  "release_cache_observation",
]);

export interface L3ContextDeps {
  runtimeFor: (mode: RouterMode) => Promise<PipelineRuntime>;
  /** Fixed for the process lifetime; `/reload` does not change it. */
  guardMode: GuardMode;
}

interface ContextBundle {
  at: number;
  keyword?: string;
  snapshot: PifvContextSnapshot;
  system: string;
  status: string;
}

function stripContextBlock(prompt: string): string {
  const start = prompt.indexOf(CONTEXT_START);
  if (start < 0) return prompt;
  const end = prompt.indexOf(CONTEXT_END, start);
  if (end < 0) return prompt;
  return `${prompt.slice(0, start)}${prompt.slice(end + CONTEXT_END.length)}`.trimEnd();
}

/**
 * Replaces any previous PIFV block so repeated `before_agent_start` calls do
 * not accumulate copies of the context.
 */
export function appendPifvContext(systemPrompt: string, context: string): string {
  const base = stripContextBlock(systemPrompt).trimEnd();
  const block = `${CONTEXT_START}\n${context.trim()}\n${CONTEXT_END}`;
  return base ? `${base}\n\n${block}` : block;
}

function setFooterStatus(ctx: ExtensionContext, value: string | undefined): void {
  if (ctx.mode !== "tui") return;
  try {
    ctx.ui.setStatus(STATUS_KEY, value);
  } catch (statusError) {
    // The UI may already be tearing down; status is best-effort.
    ignoreExpectedError(statusError);
  }
}

/**
 * Owns the cached context snapshot and registers lifecycle handlers. The
 * manager is invalidated by mutating L3 tools so the next turn sees fresh
 * review/rules counts.
 */
export function registerL3Context(pi: ExtensionAPI, deps: L3ContextDeps): L3ContextManager {
  const manager = new L3ContextManager(deps);
  manager.register(pi);
  return manager;
}

export class L3ContextManager {
  private readonly deps: L3ContextDeps;
  private readonly guardMode: GuardMode;
  private structuralCache?: { at: number; snapshot: PifvContextSnapshot };
  private cache?: ContextBundle;

  constructor(deps: L3ContextDeps) {
    this.deps = deps;
    this.guardMode = deps.guardMode;
  }

  register(pi: ExtensionAPI): void {
    pi.on("before_agent_start", async (event, ctx) => {
      try {
        const keyword = event.messageType === "user" ? event.prompt : undefined;
        const bundle = await this.bundle(false, keyword);
        setFooterStatus(ctx, bundle.status);
        return { systemPrompt: appendPifvContext(event.systemPrompt, bundle.system) };
      } catch {
        setFooterStatus(ctx, "PIFV: context unavailable");
        return;
      }
    });

    pi.on("session_start", async (_event, ctx) => {
      await this.refreshStatus(ctx, true);
    });

    pi.on("agent_end", async (_event, ctx) => {
      await this.refreshStatus(ctx, true);
    });

    pi.on("tool_execution_end", async (event, ctx) => {
      if (!MUTATING_TOOLS.has(event.toolName)) return;
      this.invalidate();
      await this.refreshStatus(ctx, true);
    });

    pi.on("session_shutdown", (_event, ctx) => {
      this.invalidate();
      setFooterStatus(ctx, undefined);
    });
  }

  invalidate(): void {
    this.cache = undefined;
    this.structuralCache = undefined;
  }

  async refreshStatus(ctx: ExtensionContext, force = false): Promise<void> {
    if (ctx.mode !== "tui") return;
    try {
      const bundle = await this.bundle(force);
      setFooterStatus(ctx, bundle.status);
    } catch {
      setFooterStatus(ctx, "PIFV: context unavailable");
    }
  }

  private async bundle(force = false, keyword?: string): Promise<ContextBundle> {
    const now = Date.now();
    if (!force && this.cache && this.cache.keyword === keyword && now - this.cache.at < CONTEXT_TTL_MS) {
      return this.cache;
    }
    const runtime = await this.deps.runtimeFor("mock");
    let structural = this.structuralCache;
    if (force || !structural || now - structural.at >= CONTEXT_TTL_MS) {
      const fresh = await runtime.context.snapshot({
        maxReviewItems: 12,
        maxCorrections: 12,
        maxPreferences: 8,
      });
      structural = { at: Date.now(), snapshot: fresh };
      this.structuralCache = structural;
    }
    const snapshot = keyword
      ? runtime.context.withKeywordCorrections(structural.snapshot, keyword, 12)
      : structural.snapshot;
    const system = runtime.context.renderSystemPrompt(snapshot, { guardMode: this.guardMode });
    const status = runtime.context.renderStatus(snapshot);
    this.cache = {
      at: structural.at,
      ...(keyword ? { keyword } : {}),
      snapshot,
      system,
      status,
    };
    return this.cache;
  }
}
