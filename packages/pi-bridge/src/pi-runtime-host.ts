import path from "node:path";

import {
  ignoreExpectedError,
  isInsideRoot,
  type ActionPlan,
  type PiRouterConfig,
  type PythonSidecarPool,
} from "@pifv/shared";

import { planFromDecision } from "./pi-decision.js";
import {
  DEFAULT_MAX_TOOL_CALLS,
  HARD_TOOL_LIMIT_EXTRA,
  buildRouterPromptParts,
  collectPromptImages,
  extractJsonObject,
  type PromptImage,
} from "./pi-rpc-router.js";
import { createPiSdkSessionFactory } from "./pi-sdk-session.js";
import { ROUTER_SUBMIT_TOOL } from "./router-tool-names.js";
import {
  RouterError,
  type BatchClassifyOptions,
  type BatchClassifyResult,
  type ClassifyOptions,
  type PiSessionFactory,
  type PiSessionHandle,
  type PiSessionStats,
  type RouterInput,
  type RouterLedgerSearchFn,
  type RouterStats,
  type SemanticRouter,
} from "./types.js";

const DEFAULT_CONCURRENCY = 2;
const ABORT_GRACE_MS = 2_000;

export interface PiRuntimeHostOptions {
  cwd?: string;
  /** Stable read roots for the confined tools (Workspace / allowed vault roots). */
  roots?: string[];
  /** Optional read-only ledger search callback for L1/L2 routing probes. */
  searchLedger?: RouterLedgerSearchFn;
  /** Shared Python sidecar pool for on-demand document/archive/image probes. */
  sidecarPool?: PythonSidecarPool;
  /**
   * Injection point for tests or an alternative transport. Defaults to the
   * in-process pi TypeScript SDK.
   */
  createSession?: PiSessionFactory;
}

interface SessionOutcome {
  text: string;
  submittedPlan?: unknown;
  toolCalls: number;
  latencyMs: number;
  stats?: PiSessionStats;
}

function uniquePaths(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const resolved = path.resolve(value);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function assistantText(event: { message?: { role?: string; content?: unknown } }): string | undefined {
  const message = event.message;
  if (!message || message.role !== "assistant") return undefined;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return undefined;
  const text = message.content
    .filter((block): block is { type?: string; text?: string } => Boolean(block) && typeof block === "object")
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text || undefined;
}

function abortError(signal?: AbortSignal): RouterError {
  const reason: unknown = signal?.reason;
  const detail = reason instanceof Error && reason.message ? `: ${reason.message}` : "";
  return new RouterError(`pi classification aborted${detail}`, {
    ...(reason !== undefined ? { cause: reason } : {}),
    code: "aborted",
  });
}

function timeoutError(timeoutMs: number): RouterError {
  return new RouterError(`pi classification timed out after ${timeoutMs}ms`, { code: "timeout" });
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Bounded worker pool for headless classifications.
 *
 * The default session factory is the pi TypeScript SDK: one AgentSession with
 * an in-memory session manager per file, while model runtime, settings and the
 * resource loader are shared. That removes the per-file process cold start
 * without letting transcripts or read roots leak across files.
 */
export class PiRuntimeHost implements SemanticRouter {
  readonly id = "pi" as const;
  private readonly config: PiRouterConfig;
  private readonly cwd: string;
  private readonly baseRoots: string[];
  private readonly tools: boolean;
  private readonly concurrency: number;
  private readonly factory: PiSessionFactory;
  private readonly searchLedger?: RouterLedgerSearchFn;
  private readonly sidecarPool?: PythonSidecarPool;
  private readonly activeSessions = new Set<PiSessionHandle>();
  private readonly waiters: Waiter[] = [];
  private active = 0;
  private closed = false;

  private startedCount = 0;
  private completedCount = 0;
  private failedCount = 0;
  private abortedCount = 0;
  private timedOutCount = 0;
  private sessionCount = 0;
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  private cost = 0;

  constructor(config: PiRouterConfig, options: PiRuntimeHostOptions = {}) {
    this.config = config;
    this.cwd = options.cwd ?? process.cwd();
    this.baseRoots = uniquePaths(options.roots ?? []);
    this.tools = config.tools !== false;
    this.concurrency = Math.max(1, Math.min(8, config.concurrency ?? DEFAULT_CONCURRENCY));
    this.factory = options.createSession ?? createPiSdkSessionFactory(config, this.cwd);
    this.searchLedger = options.searchLedger;
    this.sidecarPool = options.sidecarPool;
  }

  get supportsTools(): boolean {
    return this.tools;
  }

  async classify(input: RouterInput, options: ClassifyOptions = {}): Promise<ActionPlan> {
    if (this.closed) throw new RouterError("pi runtime host is closed", { code: "closed" });
    if (options.signal?.aborted) throw abortError(options.signal);

    const { systemPrompt, userPrompt } = buildRouterPromptParts(input, {
      tools: this.tools,
      maxToolCalls: this.config.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
      ...(this.config.promptBudget ? { budget: this.config.promptBudget } : {}),
    });
    const images = this.config.images === false ? [] : collectPromptImages(input.profile);
    const scope = this.scopeFor(input);

    this.startedCount += 1;
    try {
      const outcome = await this.runSession(systemPrompt, userPrompt, images, scope, options);
      const raw =
        outcome.submittedPlan !== undefined ? outcome.submittedPlan : extractJsonObject(outcome.text);
      const plan = planFromDecision(input, raw);
      this.completedCount += 1;
      return {
        ...plan,
        tier: 2,
        metrics: {
          ...(outcome.stats
            ? {
                inputTokens: outcome.stats.tokens.input,
                outputTokens: outcome.stats.tokens.output,
                cacheReadTokens: outcome.stats.tokens.cacheRead,
                cacheWriteTokens: outcome.stats.tokens.cacheWrite,
                totalTokens: outcome.stats.tokens.total,
                costUsd: outcome.stats.cost,
              }
            : {}),
          toolCalls: outcome.toolCalls,
          latencyMs: outcome.latencyMs,
        },
      };
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  async classifyBatch(
    inputs: RouterInput[],
    options: BatchClassifyOptions = {},
  ): Promise<BatchClassifyResult[]> {
    const continueOnError = options.continueOnError ?? true;
    const results = await Promise.all(
      inputs.map(async (input, index): Promise<BatchClassifyResult> => {
        try {
          return { index, status: "ok", plan: await this.classify(input, options) };
        } catch (error) {
          if (!continueOnError) throw error;
          return {
            index,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    return results.sort((left, right) => left.index - right.index);
  }

  stats(): RouterStats {
    return {
      workers: this.concurrency,
      busy: this.active,
      queued: this.waiters.length,
      started: this.startedCount,
      completed: this.completedCount,
      failed: this.failedCount,
      aborted: this.abortedCount,
      timedOut: this.timedOutCount,
      tokens: { ...this.usage },
      cost: this.cost,
      sessions: this.sessionCount,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const error = new RouterError("pi runtime host was closed", { code: "closed" });
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(error);
    }
    const sessions = [...this.activeSessions];
    this.activeSessions.clear();
    await Promise.allSettled(
      sessions.map(async (session) => {
        try {
          await session.abort();
        } catch (abortError) {
          // the session may already be settled
          ignoreExpectedError(abortError);
        }
        session.dispose();
      }),
    );
    await this.factory.close?.();
  }

  private scopeFor(input: RouterInput): {
    roots: string[];
    readableFiles: string[];
    listOnlyDirs: string[];
    excludedRoots: string[];
  } {
    const file = path.resolve(input.profile.path);
    const workspaceDir = input.directoryPolicy?.workspaceDir ?? "Workspace";
    const workspaceRoot = input.sandboxRoot ? path.join(input.sandboxRoot, workspaceDir) : undefined;
    // Narrow read roots per classification: allow Workspace (existing destination
    // folders) plus the exact file being classified and a shallow depth-1 listing
    // of its parent directory. Foreign L1/L2 source roots are explicitly excluded.
    const roots = uniquePaths([...this.baseRoots, ...(workspaceRoot ? [workspaceRoot] : [])]);
    const excludedRoots = uniquePaths(
      (input.sourceRoots ?? []).filter((sourceRoot) => !isInsideRoot(sourceRoot, file)),
    );
    return {
      roots,
      readableFiles: [file],
      listOnlyDirs: [path.dirname(file)],
      excludedRoots,
    };
  }

  private async runSession(
    systemPrompt: string,
    prompt: string,
    images: PromptImage[],
    scope: {
      roots: string[];
      readableFiles: string[];
      listOnlyDirs: string[];
      excludedRoots: string[];
    },
    options: ClassifyOptions,
  ): Promise<SessionOutcome> {
    const release = await this.acquireSlot(options.signal);
    const startedAt = Date.now();
    let session: PiSessionHandle | undefined;
    let needsAbort = false;
    try {
      session = await this.factory({
        roots: scope.roots,
        readableFiles: scope.readableFiles,
        listOnlyDirs: scope.listOnlyDirs,
        excludedRoots: scope.excludedRoots,
        tools: this.tools,
        systemPrompt,
        ...(this.searchLedger ? { searchLedger: this.searchLedger } : {}),
        ...(this.sidecarPool ? { sidecarPool: this.sidecarPool } : {}),
      });
      this.activeSessions.add(session);
      const collected = await this.collect(session, prompt, images, options.signal, (abort) => {
        needsAbort = abort;
      });
      const stats = await this.recordUsage(session);
      return {
        ...collected,
        latencyMs: Date.now() - startedAt,
        ...(stats ? { stats } : {}),
      };
    } finally {
      if (session) {
        this.activeSessions.delete(session);
        if (needsAbort) {
          try {
            await session.abort();
          } catch (abortError) {
            // the provider may have already closed the run
            ignoreExpectedError(abortError);
          }
        }
        session.dispose();
      }
      release();
    }
  }

  private collect(
    session: PiSessionHandle,
    prompt: string,
    images: PromptImage[],
    signal: AbortSignal | undefined,
    setNeedsAbort: (value: boolean) => void,
  ): Promise<{ text: string; submittedPlan?: unknown; toolCalls: number }> {
    const timeoutMs =
      this.waiters.length > 0 && this.config.contendedTimeoutMs
        ? Math.min(this.config.timeoutMs, this.config.contendedTimeoutMs)
        : this.config.timeoutMs;
    const softToolLimit = Math.max(1, this.config.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);
    const hardToolLimit = Math.max(
      softToolLimit + 1,
      this.config.hardMaxToolCalls ?? softToolLimit + HARD_TOOL_LIMIT_EXTRA,
    );
    return new Promise((resolve, reject) => {
      let settled = false;
      let aborting = false;
      let timedOut = false;
      let assistantTexts: string[] = [];
      let toolCalls = 0;
      let steered = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let unsubscribe = (): void => undefined;

      const finish = (
        error?: Error,
        value?: { text: string; submittedPlan?: unknown; toolCalls: number },
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value ?? { text: assistantTexts.join("\n\n"), toolCalls });
      };

      const failure = (): RouterError => (timedOut ? timeoutError(timeoutMs) : abortError(signal));

      const beginAbort = (): void => {
        if (aborting || settled) return;
        aborting = true;
        setNeedsAbort(true);
        void Promise.resolve(session.abort()).catch(() => undefined);
        graceTimer = setTimeout(() => finish(failure()), ABORT_GRACE_MS);
      };

      const onAbort = (): void => beginAbort();

      const timer = setTimeout(() => {
        timedOut = true;
        beginAbort();
      }, timeoutMs);

      if (signal?.aborted) {
        setNeedsAbort(true);
        finish(abortError(signal));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      unsubscribe = session.subscribe((event) => {
        if (settled) return;
        if (event.type === "tool_execution_start") {
          // Nested probes are part of the same logical tool call; the submit
          // tool is the exit, not a probe.
          if (event.parentToolCallId || event.toolName === ROUTER_SUBMIT_TOOL) return;
          toolCalls += 1;
          if (toolCalls >= softToolLimit && !steered) {
            steered = true;
            void Promise.resolve(
              session.steer?.(
                `Probe budget (${softToolLimit}) is exhausted. Do not call more tools; submit your best routing plan now with ${ROUTER_SUBMIT_TOOL}.`,
              ),
            ).catch(() => undefined);
          }
          if (toolCalls > hardToolLimit) {
            setNeedsAbort(true);
            finish(
              new RouterError(`pi exceeded the ${hardToolLimit}-probe hard limit before submitting a plan`, {
                code: "protocol",
              }),
            );
            void Promise.resolve(session.abort()).catch(() => undefined);
          }
          return;
        }
        if (event.type === "message_end") {
          const text = assistantText(event);
          if (text) assistantTexts = [...assistantTexts, text];
          return;
        }
        if (event.type === "agent_settled") {
          if (aborting) {
            finish(failure());
            return;
          }
          if (event.aborted) {
            finish(new RouterError("pi aborted the routing run", { code: "protocol" }));
            return;
          }
          const submittedPlan = session.getSubmittedPlan?.();
          finish(undefined, {
            text: assistantTexts.join("\n\n"),
            toolCalls,
            ...(submittedPlan !== undefined ? { submittedPlan } : {}),
          });
          return;
        }
        if (event.type === "extension_ui_request") {
          setNeedsAbort(true);
          finish(
            new RouterError(
              "pi requested interactive extension UI; headless routing must stay non-interactive",
              {
                code: "protocol",
              },
            ),
          );
        }
      });

      void session.prompt(prompt, images).catch((error: unknown) => {
        finish(
          error instanceof RouterError
            ? error
            : new RouterError(
                `pi SDK prompt failed: ${error instanceof Error ? error.message : String(error)}`,
                {
                  cause: error,
                  code: "protocol",
                },
              ),
        );
      });
    });
  }

  private async recordUsage(session: PiSessionHandle): Promise<PiSessionStats | undefined> {
    try {
      const stats: PiSessionStats | undefined = await session.getStats?.();
      if (!stats) return undefined;
      this.sessionCount += 1;
      this.usage.input += stats.tokens.input;
      this.usage.output += stats.tokens.output;
      this.usage.cacheRead += stats.tokens.cacheRead;
      this.usage.cacheWrite += stats.tokens.cacheWrite;
      this.usage.total += stats.tokens.total;
      this.cost += stats.cost;
      return stats;
    } catch {
      // Usage is observability, never a reason to fail a classification.
      return undefined;
    }
  }

  private recordFailure(error: unknown): void {
    if (error instanceof RouterError && error.code === "timeout") this.timedOutCount += 1;
    else if (error instanceof RouterError && error.code === "aborted") this.abortedCount += 1;
    else this.failedCount += 1;
  }

  private acquireSlot(signal?: AbortSignal): Promise<() => void> {
    if (this.closed) return Promise.reject(new RouterError("pi runtime host is closed", { code: "closed" }));
    if (signal?.aborted) return Promise.reject(abortError(signal));

    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(abortError(signal));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      this.drainWaiters();
    });
  }

  private drainWaiters(): void {
    while (!this.closed && this.active < this.concurrency && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      if (waiter.onAbort && waiter.signal) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(abortError(waiter.signal));
        continue;
      }
      this.active += 1;
      waiter.resolve(() => {
        this.active -= 1;
        this.drainWaiters();
      });
    }
  }
}
