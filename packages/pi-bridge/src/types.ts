import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  ActionPlan,
  DirectoryGovernanceConfig,
  DirectorySnapshot,
  FeedbackEvent,
  FileProfile,
  PythonSidecarPool,
  SourceStrategy,
} from "@pifv/shared";

import type { SubmitTargetPolicy } from "./submit-target.js";

export interface RouterDirectoryPolicy extends DirectoryGovernanceConfig {
  /** Directory under the sandbox root that holds archived files. */
  workspaceDir: string;
}

/**
 * The enabled L1/L2 source that produced the file. The router only sees this
 * as context; the deterministic pipeline still enforces the strategy.
 */
export interface RouterSourcePolicy {
  id: string;
  kind: "l1" | "l2";
  adapter: string;
  strategy: SourceStrategy;
  root: string;
  /** asset / cache / mixed; explains why a cache entry is observed in place. */
  role?: "asset" | "cache" | "mixed";
  software?: string;
  lifecycle?: {
    minAgeDays: number;
    archiveStrategy: "copy" | "hardlink" | "zip";
    archiveGrouping?: "none" | "month" | "project";
  };
  hardlinkFallback?: "fail" | "copy";
}

export interface RouterInput {
  profile: FileProfile;
  taxonomy: string;
  existingDirs: DirectorySnapshot[];
  /** Directory growth limits; omitted means the shipped defaults. */
  directoryPolicy?: RouterDirectoryPolicy;
  /**
   * Recent user corrections relevant to this file. Injected into the pi prompt
   * as few-shot evidence and used by the offline MockRouter as a short-term
   * preference cache.
   */
  feedback?: FeedbackEvent[];
  /**
   * Source policy that owns this file. L1 inbox files are move-only; L2 cache
   * files are copy/hardlink/index-only. Included in the prompt so the model
   * does not suggest a strategy the pipeline will override.
   */
  sourcePolicy?: RouterSourcePolicy;
  /**
   * Sandbox root used to confine read-only exploration tools. Optional so
   * callers that only build prompts do not need to supply it.
   */
  sandboxRoot?: string;
  /**
   * Stable allow-list of source roots. Supplying all enabled sources keeps the
   * persistent pi session's read roots constant across files in different
   * folders instead of restarting it per directory.
   */
  sourceRoots?: string[];
}

export interface ClassifyOptions {
  /** Cancels the queue wait and the running pi prompt. */
  signal?: AbortSignal;
}

export interface BatchClassifyOptions extends ClassifyOptions {
  /**
   * Keep going after a failed classification and report the failure in the
   * result. Defaults to true; set false to reject the whole batch.
   */
  continueOnError?: boolean;
}

export type BatchClassifyResult =
  { index: number; status: "ok"; plan: ActionPlan } | { index: number; status: "error"; error: string };

export interface RouterTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface RouterStats {
  /** Configured concurrency slots. */
  workers: number;
  /** Classifications running a prompt right now. */
  busy: number;
  /** Classifications waiting for a worker slot. */
  queued: number;
  started: number;
  completed: number;
  failed: number;
  aborted: number;
  timedOut: number;
  tokens: RouterTokenUsage;
  cost: number;
  /** Number of per-file sessions that reported token usage. */
  sessions: number;
}

/** Minimal event shape the runtime host needs from a pi session. */
export interface PiSessionEvent {
  type?: string;
  aborted?: boolean;
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  parentToolCallId?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type?: string; text?: string }>;
    stopReason?: string;
    errorMessage?: string;
  };
}

export interface PiSessionStats {
  tokens: RouterTokenUsage;
  cost: number;
}

/**
 * One isolation unit: a fresh transcript plus the confined tools for a single
 * file. The RPC transport maps this to a worker process reset; the SDK
 * transport maps it to AgentSession + SessionManager.inMemory().
 */
export interface PiSessionHandle {
  prompt(message: string, images: Array<{ type: "image"; data: string; mimeType: string }>): Promise<void>;
  /** Queue a steering message while the current run is still streaming. */
  steer?(message: string): Promise<void>;
  subscribe(listener: (event: PiSessionEvent) => void): () => void;
  abort(): Promise<void> | void;
  /** Structured plan from pifv_submit_plan, when the model used the tool. */
  getSubmittedPlan?(): unknown;
  getStats?(): PiSessionStats | undefined | Promise<PiSessionStats | undefined>;
  /** Persisted pi transcript, once the session has produced a message. */
  getSessionFile?(): string | undefined;
  /** Summarize the live model context in place. */
  compact?(instructions?: string): Promise<void>;
  dispose(): void;
}

export interface LedgerSearchHit {
  path: string;
  originalName?: string;
  ext: string;
  mime: string;
  category?: string;
  tags: string[];
  summary?: string;
  targetDir?: string;
  sourceId?: string;
}

export type RouterLedgerSearchFn = (query: {
  query?: string;
  extension?: string;
  category?: string;
  limit?: number;
}) => LedgerSearchHit[] | Promise<LedgerSearchHit[]>;

export interface PiSessionRequest {
  /** Read roots for the confined tools; never taken from model output. */
  roots: string[];
  /** Exact files outside `roots` that may be read/probed (the file being classified). */
  readableFiles?: string[];
  /** Directories allowed only for shallow depth<=1 listing (the file's parent dir). */
  listOnlyDirs?: string[];
  /** Foreign source roots explicitly blocked even if nested inside sandboxRoot. */
  excludedRoots?: string[];
  tools: boolean;
  /** L3 tool definitions supplied by the caller (Web Copilot / headless agent). */
  customTools?: ToolDefinition[];
  /** Cache-stable system prompt for this classification. */
  systemPrompt?: string;
  /** Optional read-only ledger lookup injected by the runtime host. */
  searchLedger?: RouterLedgerSearchFn;
  /** Shared Python sidecar pool for deep document/office/archive/image probes. */
  sidecarPool?: PythonSidecarPool;
  /** Runtime workspace policy used to validate pifv_submit_plan before acceptance. */
  targetPolicy?: SubmitTargetPolicy;
  /**
   * Persistent transcript location. `file` resumes that JSONL transcript,
   * `dir` alone starts a new one in that directory, and omitting both keeps
   * the session in memory (router default).
   */
  session?: { dir: string; file?: string };
}

export interface PiSessionFactory {
  (request: PiSessionRequest): Promise<PiSessionHandle>;
  /** Re-scan skill roots so newly scaffolded skills appear in later prompts. */
  reload?(): Promise<void>;
  close?(): Promise<void>;
}

export interface SemanticRouter {
  readonly id: "mock" | "pi";
  /** True when the router provides interactive exploration probe tools. */
  readonly supportsTools?: boolean;
  classify(input: RouterInput, options?: ClassifyOptions): Promise<ActionPlan>;
  /** Batch mode for callers that already have a list of files. */
  classifyBatch?(inputs: RouterInput[], options?: BatchClassifyOptions): Promise<BatchClassifyResult[]>;
  /** Runtime counters; used by status output and tests. */
  stats?(): RouterStats;
  close?(): Promise<void> | void;
}

export type RouterErrorCode = "timeout" | "aborted" | "protocol" | "config" | "closed";

export class RouterError extends Error {
  readonly code?: RouterErrorCode;

  constructor(message: string, options?: { cause?: unknown; code?: RouterErrorCode }) {
    super(message, options);
    this.name = "RouterError";
    this.code = options?.code;
  }
}
