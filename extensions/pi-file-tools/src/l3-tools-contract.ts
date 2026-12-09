import path from "node:path";

import type { LoadedConfig, RouterMode } from "@pifv/shared";
import type { PipelineRuntime, PlanStore } from "@pifv/pipeline";
import type { Static, TSchema } from "typebox";

export interface L3ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

/** The only UI capability L3 tools need; TUI and Web supply different bridges. */
export interface L3ConfirmUi {
  confirm(title: string, message: string): Promise<boolean>;
}

export interface L3ToolContext {
  cwd: string;
  hasUI: boolean;
  ui: L3ConfirmUi;
  signal?: AbortSignal;
}

export type L3Mutation =
  | { kind: "plan-applied"; planId: string }
  | { kind: "plan-overridden"; planId: string }
  | { kind: "undo"; txId?: string }
  | { kind: "rules-promoted"; promoted: number }
  | { kind: "rules-updated" }
  | { kind: "source-promoted"; sourceId: string }
  | { kind: "rules-proposed"; ruleId: string }
  | { kind: "skill-scaffolded"; skillId: string }
  | { kind: "skill-updated"; skillId: string }
  | { kind: "cache-staged"; txId?: string }
  | { kind: "cache-released"; txId: string }
  | { kind: "review-resolved"; txId: string };

export type L4ToolState = "ready" | "indexing" | "disabled" | "offline" | "error";

export interface L4ToolIndexSummary {
  state: "empty" | "indexing" | "ready" | "stale" | "error";
  documents?: number;
  indexedDocuments?: number;
  progress?: number;
  lastError?: string;
}

export interface L4ToolStatus {
  state: L4ToolState;
  enabled: boolean;
  message?: string;
  scan?: {
    status: "idle" | "scanning" | "complete" | "failed";
    scanId?: string;
    files: number;
    error?: string;
  };
  index?: L4ToolIndexSummary;
  plugin?: { name: string; version: string; url?: string };
}

export interface L4ToolHit {
  ref: string;
  version: string;
  relativePath: string;
  title: string;
  page?: number;
  section?: string;
  excerpt: string;
  score?: number;
}

export interface L4ToolSearchInput {
  query: string;
  limit?: number;
  maxExcerptChars?: number;
  filters?: {
    kinds?: Array<"markdown" | "text" | "pdf" | "docx">;
    project?: string;
    category?: string;
  };
}

export interface L4ToolSearchResult {
  hits: L4ToolHit[];
  filtered: number;
  index?: L4ToolIndexSummary;
}

export interface L4ToolReadInput {
  ref: string;
  version?: string;
  maxChars?: number;
  page?: number;
  section?: string;
}

export interface L4ToolReadResult {
  ref: string;
  version: string;
  relativePath: string;
  title: string;
  page?: number;
  section?: string;
  text: string;
  truncated: boolean;
}

/** Transport-neutral bridge: Web uses the host directly, the TUI uses daemon.json. */
export interface L4ToolBridge {
  status(signal?: AbortSignal): Promise<L4ToolStatus>;
  search(input: L4ToolSearchInput, signal?: AbortSignal): Promise<L4ToolSearchResult>;
  read(input: L4ToolReadInput, signal?: AbortSignal): Promise<L4ToolReadResult>;
}

export class L4ToolError extends Error {
  readonly code: string;
  readonly state: L4ToolState;
  readonly details?: Record<string, unknown>;

  constructor(code: string, state: L4ToolState, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "L4ToolError";
    this.code = code;
    this.state = state;
    this.details = details;
  }
}

export function l4ToolStateForCode(code: string): L4ToolState {
  if (code === "L4_DISABLED" || code === "L4_NOT_ENABLED" || code === "L4_NOT_AUTHORIZED") return "disabled";
  if (
    code === "L4_PLUGIN_OFFLINE" ||
    code === "L4_TIMEOUT" ||
    code === "L4_CANCELLED" ||
    code === "L4_PLUGIN_ERROR"
  ) {
    return "offline";
  }
  if (code === "L4_INDEX_NOT_READY" || code === "L4_SCAN_IN_PROGRESS" || code === "L4_SCAN_CHANGED") {
    return "indexing";
  }
  return "error";
}

export interface L3ToolDeps {
  /** Fresh config; the extension caches it until the YAML stamps change. */
  config(): Promise<LoadedConfig>;
  runtimeFor(mode: RouterMode): Promise<PipelineRuntime>;
  planStore: PlanStore;
  text(value: string): L3ToolResult;
  errorText(error: unknown): string;
  resolveInputPath(raw: string, cwd: string): string;
  /** Cross-process lease shared with the background watcher; optional in tests. */
  withMutationLock?<T>(operation: () => Promise<T>): Promise<T>;
  /**
   * Called after a tool changed durable state. The TUI invalidates its context
   * cache and hot-reloads runtimes; the Web host reloads and notifies daemons.
   */
  afterMutation?(mutation: L3Mutation): Promise<void> | void;
  /** Optional L4 retrieval bridge; absent means the L4 tools report disabled. */
  l4?: L4ToolBridge;
}

export interface L3ToolDefinition<TParams extends TSchema = TSchema> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: L3ToolContext,
  ): Promise<L3ToolResult>;
}

export type AnyL3ToolDefinition = L3ToolDefinition<TSchema>;

export function defineL3Tool<T extends TSchema>(definition: L3ToolDefinition<T>): AnyL3ToolDefinition {
  return definition;
}

export interface L3ToolRegistrar {
  registerTool(definition: AnyL3ToolDefinition): void;
}

export function toolText(value: string): L3ToolResult {
  return { content: [{ type: "text", text: value }], details: {} };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resolveInputPath(raw: string, cwd: string): string {
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

export function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of paths) {
    const key = process.platform === "win32" ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

export function normalizeExtensionFilter(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

export function resolvePlanRouterMode(configured: RouterMode, requested: RouterMode | undefined): RouterMode {
  return requested ?? configured;
}
