import { statSync } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  assessUntrustedContent,
  SourcePolicySchema,
  findMatchingWebpageFileForCompanionDir,
  findWebpageCompanionDir,
  isInsideRoot,
  isJunkFileName,
  isObservationOnly,
  isTemporaryFileName,
  joinUnderRoot,
  loadProjectConfig,
  loadRulesFile,
  resolveSourceStrategy,
  type ActionPlan,
  type ConcreteSourceStrategy,
  type DirectorySnapshot,
  type FileProfile,
  type LoadedConfig,
  type RulesFile,
  type SourceContext,
  type SourcePolicy,
  type TransactionRecord,
} from "@pifv/shared";
import {
  FsGuardError,
  findContainingRoot,
  pathExists,
  WorkflowStore,
  type FileExecutor,
  type Ledger,
} from "@pifv/fs-guard";
import type { RouterInput, SemanticRouter } from "@pifv/pi-bridge";

import { ContextAssembler } from "./context.js";
import { archiveGroupingDir, sanitizeTargetName } from "./archive-layout.js";
import { buildExecuteRequest, profileSummary, sidecarTitle } from "./execute-request.js";
import { listExistingDirs } from "./dirs.js";
import {
  buildBasicProfile,
  buildDirectoryProfile,
  isClearFromLightProfile,
  type ExtractorClient,
} from "./extractor.js";
import { evaluateDirectoryTarget, isInsideWorkspaceDir, normalizeTargetDir } from "./governance.js";
import type { LearningService } from "./learning.js";
import { isTextLike } from "./mime.js";
import { RuleMatcher } from "./rules.js";
import { contentSniffFromMetadata } from "./sniff.js";
import { resolveSourceContext, sourceAdapterFor } from "./source-adapters.js";
import type { ProjectOwnershipResolver } from "./project-ownership.js";

export { buildExecuteRequest, profileSummary };

export interface ConfigReloadEvent {
  rulesChanged: boolean;
  taxonomyChanged: boolean;
  sourcesChanged?: boolean;
  agentChanged?: boolean;
  error?: string;
}

export interface PipelineDependencies {
  config: LoadedConfig;
  ledger: Ledger;
  executor: FileExecutor;
  extractor: ExtractorClient;
  router: SemanticRouter;
  learning: LearningService;
  /** Shared context builder; defaults to one owned by this pipeline. */
  context?: ContextAssembler;
  /** Notified when the watched rules.yaml/taxonomy.md change or fail to load. */
  onReload?: (event: ConfigReloadEvent) => void;
  /** Injected by the server host; pipeline never imports the project library. */
  projectOwnership?: ProjectOwnershipResolver;
}

export interface ProcessOptions {
  dryRun?: boolean;
  sourceId?: string;
  adapterId?: string;
  /** File (default) or atomic directory entry. */
  entryType?: "file" | "directory";
  /** Companion resource paths moved/copied alongside the primary entry. */
  companionPaths?: string[];
  /** Adapter-derived classification/lifecycle/sidecar evidence. */
  sourceContext?: SourceContext;
  /** Cancels a running semantic classification; the file stays put. */
  signal?: AbortSignal;
}

export interface PipelineSkipped {
  status: "skipped";
  tier: 0;
  reason: string;
  policy: SourcePolicy;
  profile?: FileProfile;
}

export interface PipelineProcessed {
  status: "planned" | "applied";
  tier: 0 | 1 | 1.5 | 2;
  policy: SourcePolicy;
  profile: FileProfile;
  plan: ActionPlan;
  targetPath: string | null;
  record: TransactionRecord;
}

export type PipelineResult = PipelineSkipped | PipelineProcessed;

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function fileStamp(file: string): string {
  try {
    const info = statSync(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

function statStamp(file: string): Promise<string> {
  return stat(file).then(
    (info) => `${info.mtimeMs}:${info.size}`,
    () => "missing",
  );
}

const TRANSIENT_ERROR_RE =
  /\b(EBUSY|EAGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|429|502|503|504)\b|timed?\s*out|rate\s*limit|temporarily\s+unavailable|locked|sidecar/i;
const DEFAULT_MAX_RETRY_ATTEMPTS = 5;
const BASE_RETRY_DELAY_MS = 1_500;
const MAX_RETRY_DELAY_MS = 60_000;

export function isTransientTaskError(error: unknown): boolean {
  if (error instanceof FsGuardError) {
    if (error.code === "FILE_LOCKED" || error.code === "SOURCE_CHANGED") return true;
    if (error.code === "OP_FAILED" && TRANSIENT_ERROR_RE.test(error.message)) return true;
    return false;
  }
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const rawCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const code = typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : "";
  return TRANSIENT_ERROR_RE.test(`${code} ${message}`);
}

export interface RetryTaskOutcome {
  path: string;
  sourceId: string;
  status: "retried" | "removed" | "failed";
  result?: PipelineResult;
  error?: string;
}

export class FilePipeline {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly executor: FileExecutor;
  private readonly extractor: ExtractorClient;
  private readonly router: SemanticRouter;
  private readonly learning: LearningService;
  private readonly context: ContextAssembler;
  private readonly onReload?: (event: ConfigReloadEvent) => void;
  private matcher: RuleMatcher;
  private taxonomy: string;
  private ruleStamp: string;
  private taxonomyStamp: string;
  private sourcesStamp: string;
  private agentStamp: string;
  private reloading?: Promise<void>;
  private readonly retryingTasks = new Set<string>();
  private finalizeChain: Promise<void> = Promise.resolve();
  private projectOwnership?: ProjectOwnershipResolver;

  constructor(dependencies: PipelineDependencies) {
    this.config = dependencies.config;
    this.ledger = dependencies.ledger;
    this.executor = dependencies.executor;
    this.extractor = dependencies.extractor;
    this.router = dependencies.router;
    this.learning = dependencies.learning;
    this.projectOwnership = dependencies.projectOwnership;
    this.context =
      dependencies.context ??
      new ContextAssembler(this.config, this.ledger, (profile, sourcePolicy) =>
        this.learning.recall(profile, sourcePolicy?.id),
      );
    this.onReload = dependencies.onReload;
    this.matcher = new RuleMatcher(this.config.rules.rules);
    this.taxonomy = this.config.taxonomy;
    this.ruleStamp = fileStamp(this.config.paths.rules);
    this.taxonomyStamp = fileStamp(this.config.paths.taxonomy);
    this.sourcesStamp = fileStamp(this.config.paths.sources);
    this.agentStamp = fileStamp(this.config.paths.agent);
  }

  currentSources(): SourcePolicy[] {
    return [...this.config.sources.sources];
  }

  updateSourcePolicies(sources: LoadedConfig["sources"]): void {
    this.config.sources = sources;
    const roots = sources.sources
      .filter((source) => source.enabled || source.kind === "l2")
      .map((source) => source.root);
    this.executor.setAllowedSourceRoots([...this.config.agent.sandbox.allowedRoots, ...roots]);
  }

  /** Host wiring point; replacing the resolver is safe between events. */
  setProjectOwnershipResolver(resolver: ProjectOwnershipResolver | undefined): void {
    this.projectOwnership = resolver;
  }

  /**
   * Re-reads rules.yaml and taxonomy.md when their mtime/size changed. The
   * watch daemon calls process() for every file, so a zero-token rule added
   * by `pifv rules promote` becomes active without restarting the daemon.
   * Invalid YAML keeps the last known-good copy instead of disabling routing.
   */
  async reloadConfig(force = false): Promise<void> {
    if (this.reloading) {
      await this.reloading;
      if (!force) return;
    }
    const pending = this.doReload(force).finally(() => {
      if (this.reloading === pending) this.reloading = undefined;
    });
    this.reloading = pending;
    await pending;
  }

  private async doReload(force: boolean): Promise<void> {
    const [rulesStamp, taxonomyStamp, sourcesStamp, agentStamp] = await Promise.all([
      statStamp(this.config.paths.rules),
      statStamp(this.config.paths.taxonomy),
      statStamp(this.config.paths.sources),
      statStamp(this.config.paths.agent),
    ]);
    const rulesChanged = force || rulesStamp !== this.ruleStamp;
    const taxonomyChanged = force || taxonomyStamp !== this.taxonomyStamp;
    const sourcesChanged = force || sourcesStamp !== this.sourcesStamp;
    const agentChanged = force || agentStamp !== this.agentStamp;
    if (!rulesChanged && !taxonomyChanged && !sourcesChanged && !agentChanged) return;

    let error: string | undefined;
    let appliedRules = false;
    let appliedTaxonomy = false;
    let appliedSources = false;
    let appliedAgent = false;

    if (sourcesChanged && sourcesStamp !== "missing") {
      this.sourcesStamp = sourcesStamp;
      try {
        const reloaded = await loadProjectConfig({
          configDir: this.config.configDir,
          overrides: {
            sandboxRoot: this.config.agent.sandbox.root,
            databasePath: this.config.paths.database,
            routerMode: this.config.agent.router.mode,
          },
        });
        this.updateSourcePolicies(reloaded.sources);
        appliedSources = true;
      } catch (cause) {
        error = `sources.yaml reload failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }

    if (agentChanged && agentStamp !== "missing") {
      this.agentStamp = agentStamp;
      try {
        const reloaded = await loadProjectConfig({
          configDir: this.config.configDir,
          overrides: {
            sandboxRoot: this.config.agent.sandbox.root,
            databasePath: this.config.paths.database,
            routerMode: this.config.agent.router.mode,
          },
        });
        this.config.agent = {
          ...reloaded.agent,
          sandbox: {
            ...reloaded.agent.sandbox,
            root: this.config.agent.sandbox.root,
            allowedRoots: this.config.agent.sandbox.allowedRoots,
          },
        };
        appliedAgent = true;
      } catch (cause) {
        const msg = `agent.yaml reload failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        error = error ? `${error}; ${msg}` : msg;
      }
    }

    if (rulesChanged) {
      this.ruleStamp = rulesStamp;
      if (rulesStamp === "missing") {
        const msg = `rules.yaml is missing at ${this.config.paths.rules}; keeping the last loaded rules`;
        error = error ? `${error}; ${msg}` : msg;
      } else {
        try {
          const rules: RulesFile = loadRulesFile(this.config.paths.rules, {
            sourceIds: this.config.sources.sources.map((source) => source.id),
            workspaceDir: this.config.agent.sandbox.workspaceDir,
          });
          this.matcher = new RuleMatcher(rules.rules);
          this.config.rules = rules;
          appliedRules = true;
        } catch (cause) {
          const msg = `rules.yaml reload failed: ${cause instanceof Error ? cause.message : String(cause)}`;
          error = error ? `${error}; ${msg}` : msg;
        }
      }
    }

    if (taxonomyChanged) {
      this.taxonomyStamp = taxonomyStamp;
      if (taxonomyStamp === "missing") {
        const msg = "taxonomy.md is missing; keeping the last loaded taxonomy";
        error = error ? `${error}; ${msg}` : msg;
      } else {
        try {
          this.taxonomy = await readFile(this.config.paths.taxonomy, "utf8");
          this.config.taxonomy = this.taxonomy;
          appliedTaxonomy = true;
        } catch (cause) {
          const msg = `taxonomy.md reload failed: ${cause instanceof Error ? cause.message : String(cause)}`;
          error = error ? `${error}; ${msg}` : msg;
        }
      }
    }

    if (error) {
      this.onReload?.({
        rulesChanged: appliedRules,
        taxonomyChanged: appliedTaxonomy,
        ...(appliedSources ? { sourcesChanged: true } : {}),
        ...(appliedAgent ? { agentChanged: true } : {}),
        error,
      });
    } else if (appliedRules || appliedTaxonomy || appliedSources || appliedAgent) {
      this.onReload?.({
        rulesChanged: appliedRules,
        taxonomyChanged: appliedTaxonomy,
        ...(appliedSources ? { sourcesChanged: true } : {}),
        ...(appliedAgent ? { agentChanged: true } : {}),
      });
    }
  }

  async process(filePath: string, options: ProcessOptions = {}): Promise<PipelineResult> {
    await this.reloadConfig();
    const resolved = path.resolve(filePath);
    const dryRun = options.dryRun ?? this.config.agent.dryRun;
    const policy = this.resolvePolicy(resolved, options.sourceId);
    const queueSourceId = options.sourceId ? policy.id : undefined;
    const workspace = path.join(this.config.agent.sandbox.root, this.config.agent.sandbox.workspaceDir);
    if (isInsideRoot(workspace, resolved) && new WorkflowStore(this.ledger).ownsOutput(resolved)) {
      if (queueSourceId && !dryRun) this.ledger.completeTask(resolved, queueSourceId);
      return { status: "skipped", tier: 0, reason: "Managed workflow output", policy };
    }

    const currentAttempts =
      queueSourceId && !dryRun ? (this.ledger.getTask(resolved, queueSourceId)?.attempts ?? 0) : 0;

    if (queueSourceId && !dryRun) {
      this.ledger.enqueueTask(resolved, queueSourceId);
    }

    try {
      const result = await this.run(resolved, policy, dryRun, options);
      if (queueSourceId && !dryRun) {
        this.ledger.completeTask(resolved, queueSourceId);
      }
      return result;
    } catch (error) {
      if (queueSourceId && !dryRun) {
        const message = error instanceof Error ? error.message : String(error);
        let nextRetryAt: number | null = null;
        if (options.signal?.aborted) {
          nextRetryAt = Date.now() + 1_000;
        } else if (isTransientTaskError(error) && currentAttempts < DEFAULT_MAX_RETRY_ATTEMPTS) {
          const delayMs = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** currentAttempts);
          nextRetryAt = Date.now() + delayMs;
        }
        this.ledger.failTask(resolved, queueSourceId, message, { nextRetryAt });
      }
      throw error;
    }
  }

  /** Consumes due `task_queue` retries scheduled with exponential backoff. */
  async retryDueTasks(
    options: {
      now?: number;
      limit?: number;
      maxAttempts?: number;
      dryRun?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<RetryTaskOutcome[]> {
    await this.reloadConfig();
    const dryRun = options.dryRun ?? this.config.agent.dryRun;
    const due = this.ledger.listRetryableTasks(options.now ?? Date.now(), {
      maxAttempts: options.maxAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS,
      limit: options.limit ?? 20,
    });
    const outcomes: RetryTaskOutcome[] = [];

    for (const task of due) {
      if (options.signal?.aborted) break;
      const key = `${task.sourceId}::${task.path}`;
      if (this.retryingTasks.has(key)) continue;

      const enabledSource = task.sourceId
        ? this.config.sources.sources.find((entry) => entry.enabled && entry.id === task.sourceId)
        : undefined;
      if (task.sourceId && !enabledSource) continue;

      if (!(await pathExists(task.path))) {
        if (!dryRun) this.ledger.completeTask(task.path, task.sourceId);
        outcomes.push({ path: task.path, sourceId: task.sourceId, status: "removed" });
        continue;
      }

      this.retryingTasks.add(key);
      try {
        const result = await this.process(task.path, {
          ...(task.sourceId ? { sourceId: task.sourceId } : {}),
          entryType: "file",
          ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        outcomes.push({ path: task.path, sourceId: task.sourceId, status: "retried", result });
      } catch (error) {
        outcomes.push({
          path: task.path,
          sourceId: task.sourceId,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.retryingTasks.delete(key);
      }
    }

    return outcomes;
  }

  private resolvePolicy(filePath: string, sourceId?: string): SourcePolicy {
    const enabled = this.config.sources.sources.filter((source) => source.enabled);

    if (sourceId) {
      const source = enabled.find((entry) => entry.id === sourceId);
      if (!source) {
        throw new FsGuardError("INVALID_PATH", `Unknown or disabled source: ${sourceId}`);
      }
      if (!isInsideRoot(source.root, filePath)) {
        throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `File is outside source ${source.id}: ${filePath}`);
      }
      return source;
    }

    const matching = enabled
      .filter((source) => isInsideRoot(source.root, filePath))
      .sort((a, b) => path.resolve(b.root).length - path.resolve(a.root).length)[0];
    if (matching) return matching;

    const root = findContainingRoot(filePath, this.config.agent.sandbox.allowedRoots);
    if (!root) {
      throw new FsGuardError(
        "PATH_OUTSIDE_SANDBOX",
        `Refusing to process a file outside the sandbox and configured sources: ${filePath}`,
      );
    }

    return SourcePolicySchema.parse({
      id: "manual",
      kind: "l1",
      adapter: "manual",
      root,
      strategy: "move",
      enabled: true,
      maxDepth: 0,
      ignoreExtensions: [],
      ignoreNamePatterns: [],
    });
  }

  private async run(
    filePath: string,
    policy: SourcePolicy,
    dryRun: boolean,
    options: ProcessOptions,
  ): Promise<PipelineResult> {
    const startedAt = Date.now();
    const name = path.basename(filePath);
    const lstatInfo = options.entryType ? undefined : await lstat(filePath).catch(() => undefined);
    const entryType: "file" | "directory" =
      options.entryType ?? (lstatInfo?.isDirectory() ? "directory" : "file");
    // A queued event may carry context from an earlier custom adapter mount.
    const currentContext = policy.customAdapter ? undefined : options.sourceContext;
    const sourceAdapter = currentContext ? undefined : sourceAdapterFor(policy);

    // Tier 0: ignored noise and in-progress downloads.
    if (
      (entryType === "file" && isTemporaryFileName(name, this.config.agent.watcher.ignoreExtensions)) ||
      isJunkFileName(name)
    ) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored temporary/junk file: ${name}`,
        policy,
      };
    }
    if (name.startsWith(".")) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored hidden ${entryType === "directory" ? "directory" : "file"}: ${name}`,
        policy,
      };
    }
    if (
      entryType === "directory" &&
      policy.kind === "l1" &&
      policy.strategy === "move" &&
      (await findMatchingWebpageFileForCompanionDir(filePath))
    ) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored webpage companion directory (${name}); managed with HTML sibling`,
        policy,
      };
    }

    const extension = entryType === "directory" ? "" : path.extname(name).toLowerCase();
    if (entryType === "file" && policy.ignoreExtensions.some((entry) => entry.toLowerCase() === extension)) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored by source policy extension: ${extension}`,
        policy,
      };
    }
    if (policy.ignoreNamePatterns.some((pattern) => new RegExp(pattern).test(name))) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored by source policy pattern: ${name}`,
        policy,
      };
    }
    const adapterReason =
      currentContext?.entryClass === "protected"
        ? `protected by source adapter: ${currentContext.classificationReason ?? "adapter filter"}`
        : entryType === "file" && sourceAdapter?.shouldIgnore(filePath)
          ? `ignored by source adapter (${policy.adapter}): ${name}`
          : entryType === "directory" && sourceAdapter?.shouldIgnoreDirectory(filePath)
            ? `ignored source adapter directory (${policy.adapter}): ${name}`
            : undefined;
    if (adapterReason) {
      return { status: "skipped", tier: 0, reason: adapterReason, policy };
    }

    const companionPaths =
      entryType === "file"
        ? options.companionPaths?.length
          ? options.companionPaths
          : policy.kind === "l1" && policy.strategy === "move"
            ? await findWebpageCompanionDir(filePath).then((dir) => (dir ? [dir] : undefined))
            : undefined
        : undefined;

    let basic =
      entryType === "directory" ? await buildDirectoryProfile(filePath) : await buildBasicProfile(filePath);
    const sourceMtimeMs = typeof basic.metadata.mtimeMs === "number" ? basic.metadata.mtimeMs : undefined;
    const sourceContext = await resolveSourceContext({
      policy,
      filePath,
      ...(currentContext ? { context: currentContext } : {}),
      ...(sourceAdapter ? { adapter: sourceAdapter } : {}),
      ...(sourceMtimeMs !== undefined ? { mtimeMs: sourceMtimeMs } : {}),
      size: basic.size,
    });
    basic = {
      ...basic,
      ...(companionPaths?.length ? { companionPaths } : {}),
      sourceContext,
    };
    if (policy.minSizeBytes !== undefined && basic.size < policy.minSizeBytes) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored below minSizeBytes (${basic.size} < ${policy.minSizeBytes})`,
        policy,
        profile: basic,
      };
    }
    if (policy.maxSizeBytes !== undefined && basic.size > policy.maxSizeBytes) {
      return {
        status: "skipped",
        tier: 0,
        reason: `ignored above maxSizeBytes (${basic.size} > ${policy.maxSizeBytes})`,
        policy,
        profile: basic,
      };
    }

    // A document extension hiding executable or HTML/script bytes is not a
    // classification problem; it is a quarantine case. Do this before Tier-1
    // so a filename rule cannot smuggle it into the archive.
    const basicSniff = entryType === "file" ? contentSniffFromMetadata(basic.metadata) : undefined;
    if (basicSniff?.dangerous) {
      const plan = this.reviewPlan(
        filePath,
        policy,
        `Content looks like ${basicSniff.kind} despite extension ${extension || "(none)"}; quarantined before routing`,
      );
      return this.finalize(plan, basic, basic, policy, dryRun, options, 2, [], Date.now() - startedAt);
    }

    // Tier 0: L2 source fingerprint ledger. The fingerprint is keyed by
    // (source_id, source_path), so an unchanged software file is skipped even
    // when the user deleted/edited the Workspace copy, and two different
    // sources with identical bytes never erase each other's index row.
    if (policy.kind === "l2" && sourceMtimeMs !== undefined) {
      const fingerprint = this.ledger.getSourceFingerprint(policy.id, filePath);
      if (
        fingerprint &&
        fingerprint.status !== "missing" &&
        fingerprint.mtimeMs === sourceMtimeMs &&
        fingerprint.size === basic.size &&
        (!fingerprint.sha256 || fingerprint.sha256 === basic.sha256)
      ) {
        return {
          status: "skipped",
          tier: 0,
          reason: `L2 source unchanged since ${fingerprint.status === "deduplicated" ? "deduplication" : "ingest"} (${fingerprint.sourcePath})`,
          policy,
          profile: basic,
        };
      }
    }

    // Tier 0: SHA-256 deduplication against the ledger. Only L1 inbox files use
    // global content dedupe; L2 files are owned by their source fingerprint,
    // because identical bytes from two software roots are distinct records.
    // A row is only trusted while its path still exists, is not this source
    // path, and is NOT merely awaiting confirmation inside `_Review`.
    const reviewRoot = joinUnderRoot(this.config.agent.sandbox.root, this.config.agent.sandbox.reviewDir);
    const existing = policy.kind === "l1" ? this.ledger.findByHash(basic.sha256, basic.size) : undefined;
    if (existing) {
      const isSameFile = samePath(existing.path, filePath);
      const inReview = isInsideRoot(reviewRoot, existing.path);
      if (!isSameFile && !inReview && (await pathExists(existing.path))) {
        const dedupStrategy = resolveSourceStrategy(policy, sourceContext);
        if (policy.kind === "l1" && dedupStrategy === "move") {
          if (dryRun) {
            return {
              status: "skipped",
              tier: 0,
              reason: `duplicate content already indexed at ${existing.path} (dry-run: would move duplicate to ${this.config.agent.sandbox.trashDir})`,
              policy,
              profile: basic,
            };
          }
          const trashed = await this.executor.trashDuplicate({
            sourcePath: filePath,
            existingPath: existing.path,
            entryType,
            ...(companionPaths?.length ? { companionPaths } : {}),
            sourceId: policy.id,
            adapterId: options.adapterId ?? policy.adapter,
            sha256: basic.sha256,
            mime: basic.mime,
          });
          return {
            status: "skipped",
            tier: 0,
            reason: `duplicate content already indexed at ${existing.path}; moved duplicate to ${trashed.targetPath ?? this.config.agent.sandbox.trashDir}`,
            policy,
            profile: basic,
          };
        }
        return {
          status: "skipped",
          tier: 0,
          reason: `duplicate content already indexed at ${existing.path}`,
          policy,
          profile: basic,
        };
      }
      if (!dryRun && !isSameFile && !inReview) {
        // Dry-run must not write to the ledger; the stale row is only a
        // dedupe cache entry and can be cleaned on the next real run.
        this.ledger.removeFileById(existing.id);
      }
    }

    // Ownership is a project-contract decision, not a classification shortcut.
    // It runs after dedupe and before Tier 1, and only for L2 sources; the L1
    // inbox has no project bindings and must keep its generic behavior.
    if (policy.kind === "l2" && this.projectOwnership) {
      const ownership = await this.projectOwnership.resolve({ sourceId: policy.id, filePath });
      if (ownership.kind === "owned") {
        return {
          status: "skipped",
          tier: 0,
          reason: `owned by project ${ownership.libraryId}; intake is handled by the project contract`,
          policy,
          profile: basic,
        };
      }
      if (ownership.kind === "ambiguous") {
        return {
          status: "skipped",
          tier: 0,
          reason: `multiple project bindings overlap (${ownership.candidates
            .map((candidate) => `${candidate.libraryId}/${candidate.subdir}`)
            .join(", ")}); needs confirmation`,
          policy,
          profile: basic,
        };
      }
    }

    // Observation-only entries (cache / hot lifecycle files) are decided before
    // global Tier-1 rules. Only a rule that explicitly names this source may
    // annotate them; everything else stays in place without extraction or a call.
    const observationOnly = policy.kind === "l2" && isObservationOnly(policy, sourceContext);
    const rulePlan = this.matcher.matchTier1(basic, policy.strategy, policy.id, {
      explicitSourceOnly: observationOnly,
    });
    if (rulePlan) {
      return this.finalize(rulePlan, basic, basic, policy, dryRun, options, 1, [], Date.now() - startedAt);
    }
    if (observationOnly) {
      const plan = this.observationPlan(filePath, sourceContext);
      return this.finalize(plan, basic, basic, policy, dryRun, options, 0, [], Date.now() - startedAt);
    }

    // Tier 1.5 / Tier 2 content preparation:
    const routerCanProbe = this.router.supportsTools === true;
    const clearFromLight = isClearFromLightProfile(basic);
    let profile = basic;
    let plan: ActionPlan;

    if (entryType === "file") {
      try {
        let extracted: FileProfile;
        if (routerCanProbe && clearFromLight && !this.matcher.hasContentRules) {
          extracted = isTextLike(filePath, basic.mime)
            ? await this.extractor.extractWithTypeScript(filePath, undefined, basic.sha256)
            : basic;
        } else if (routerCanProbe) {
          extracted = await this.extractor.extract(filePath, basic.sha256, { light: true });
        } else {
          extracted = await this.extractor.extract(filePath, basic.sha256);
        }
        const companionNote = companionPaths?.length
          ? `Webpage companion assets: ${companionPaths.map((p) => path.basename(p)).join(", ")}`
          : "";
        profile = {
          ...extracted,
          entryType: "file",
          ...(companionPaths?.length ? { companionPaths } : {}),
          sourceContext,
          textPreview: companionNote
            ? `${companionNote}\n${extracted.textPreview}`.trim().slice(0, 4_000)
            : extracted.textPreview,
          warnings: [...new Set([...extracted.warnings, ...basic.warnings])],
          metadata: {
            ...extracted.metadata,
            ...(companionPaths?.length
              ? { companionPaths: companionPaths.map((p) => path.basename(p)) }
              : {}),
            ...(basicSniff ? { contentSniff: basicSniff } : {}),
          },
        };
      } catch (error) {
        if (options.signal?.aborted || isTransientTaskError(error)) throw error;
        plan = this.reviewPlan(
          filePath,
          policy,
          `Extractor failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return this.finalize(plan, profile, basic, policy, dryRun, options, 2, [], Date.now() - startedAt);
      }
    }

    // Tier 1.5: deterministic lightweight content/archive-manifest rules.
    const contentRulePlan = this.matcher.matchTier1_5(profile, policy.strategy, policy.id);
    if (contentRulePlan) {
      return this.finalize(
        contentRulePlan,
        profile,
        basic,
        policy,
        dryRun,
        options,
        1.5,
        [],
        Date.now() - startedAt,
      );
    }

    // Text and metadata are file-controlled. A payload that explicitly tells
    // the router to ignore rules, change targetDir/targetName or burn probes is
    // quarantined before it can spend a model call.
    const injection = assessUntrustedContent(
      `${profile.textPreview.slice(0, 20_000)}\n${JSON.stringify(profile.metadata).slice(0, 20_000)}\n${JSON.stringify(profile.sourceContext ?? {}).slice(0, 20_000)}`,
    );
    if (injection.risk === "high") {
      plan = this.reviewPlan(
        filePath,
        policy,
        `Prompt-injection signals in file content (${injection.signals.join("; ")}); quarantined before routing`,
      );
      return this.finalize(plan, profile, basic, policy, dryRun, options, 2, [], Date.now() - startedAt);
    }
    if (injection.risk === "low") {
      profile = {
        ...profile,
        warnings: [
          ...profile.warnings,
          `Untrusted-content scan found weak instruction-like text (${injection.signals.join("; ")}); content is data only.`,
        ],
      };
    }

    let directoryMap: DirectorySnapshot[] = [];
    let routerInput: RouterInput;
    try {
      const built = await this.context.buildRouterInput({ profile, sourcePolicy: policy });
      directoryMap = built.directoryMap;
      routerInput = {
        ...built.input,
        // reloadConfig() may have replaced taxonomy.md; use the live copy.
        taxonomy: this.taxonomy,
      };
    } catch (error) {
      if (options.signal?.aborted || isTransientTaskError(error)) throw error;
      plan = this.reviewPlan(
        filePath,
        policy,
        `Directory context failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return this.finalize(plan, profile, basic, policy, dryRun, options, 2, [], Date.now() - startedAt);
    }

    const routerAttempts =
      options.sourceId && !dryRun ? (this.ledger.getTask(filePath, policy.id)?.attempts ?? 0) : 0;
    try {
      plan = await this.router.classify(routerInput, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      // Transient failures with an active task_queue entry retry via exponential
      // backoff; once retry budget is exhausted (or without task_queue), park in _Review.
      if (
        options.signal?.aborted ||
        (options.sourceId && !dryRun && isTransientTaskError(error) && routerAttempts < 3)
      ) {
        throw error;
      }
      plan = this.reviewPlan(
        filePath,
        policy,
        `Semantic router failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return this.finalize(
      plan,
      profile,
      basic,
      policy,
      dryRun,
      options,
      2,
      directoryMap,
      Date.now() - startedAt,
    );
  }

  /**
   * Zero-token plan for files that stay where they are: cache entries and
   * recent files under a lifecycle-archive policy. The ledger still records
   * one index-only transaction, so search and cache governance can see them.
   */
  private observationPlan(filePath: string, context: SourceContext): ActionPlan {
    const cache = context.entryClass === "cache";
    const reasons = cache
      ? [`L2 cache entry observed in place (${context.classificationReason ?? "cache"})`]
      : [`Lifecycle keeps the file in place (${(context.lifecycle?.ageDays ?? 0).toFixed(1)} days old)`];
    if (context.lifecycle?.reason) reasons.push(context.lifecycle.reason);
    return {
      sourcePath: filePath,
      targetDir: `${this.config.agent.sandbox.workspaceDir}/Unsorted`,
      category: cache ? "Cache" : "Deferred",
      confidence: 1,
      strategy: "index-only",
      reasons,
      tags: cache ? ["cache", "observation"] : ["lifecycle", "hot"],
      review: false,
      router: "fallback",
    };
  }

  private reviewPlan(filePath: string, policy: SourcePolicy, reason: string): ActionPlan {
    return {
      sourcePath: filePath,
      targetDir: "Workspace/Unsorted",
      category: "Unsorted",
      confidence: 0,
      strategy: resolveSourceStrategy(policy),
      reasons: [reason],
      tags: [],
      review: true,
      router: "fallback",
    };
  }

  private runWithFinalizeLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.finalizeChain;
    let release!: () => void;
    this.finalizeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous
      .catch(() => undefined)
      .then(fn)
      .finally(() => release());
  }

  private async finalize(
    inputPlan: ActionPlan,
    profile: FileProfile,
    source: FileProfile,
    policy: SourcePolicy,
    dryRun: boolean,
    options: ProcessOptions,
    tier: 0 | 1 | 1.5 | 2,
    directoryMap: readonly DirectorySnapshot[] = [],
    latencyMs?: number,
  ): Promise<PipelineProcessed> {
    return this.runWithFinalizeLock(async () => {
      const reasons = [...inputPlan.reasons];
      const workspaceDir = this.config.agent.sandbox.workspaceDir;
      const reviewDir = this.config.agent.sandbox.reviewDir;
      let targetDir = normalizeTargetDir(inputPlan.targetDir);
      let isNewDir = inputPlan.isNewDir ?? false;

      // L2 adapters own their strategy. A rule or model can never turn a copy /
      // index-only source into a move.
      const policyStrategy = resolveSourceStrategy(policy, profile.sourceContext);
      // Index-only is a pure index operation: no directory is created and the
      // file never leaves the vault. Running the move/review gate here would
      // flood _Review with files that were never at risk.
      const indexOnly = policy.kind === "l2" && policyStrategy === "index-only";

      // Refresh directory snapshot inside the finalize mutex so concurrent files
      // see directories created milliseconds earlier instead of racing.
      const effectiveDirs =
        !indexOnly && tier === 2 && inputPlan.router !== "rule" && inputPlan.router !== "fallback"
          ? await listExistingDirs(this.config.agent.sandbox.root, {
              workspaceDir,
              maxDepth: this.config.agent.directoryGovernance.maxDepth,
              maxSamples: 0,
            }).catch(() => [...directoryMap])
          : directoryMap;
      // The semantic router is untrusted output. Only <workspace>/** is acceptable
      // for normal archival; everything else is redirected to review.
      const workspaceSafe = isInsideWorkspaceDir(targetDir, workspaceDir);
      // Keep the router's suggestion even when the file is redirected to _Review;
      // the review CLI needs it for `approve`. Fallback plans and the placeholder
      // Workspace/Unsorted are not real suggestions.
      const unsortedTarget = `${workspaceDir.toLowerCase()}/unsorted`;
      const canSuggest =
        workspaceSafe && inputPlan.router !== "fallback" && targetDir.toLowerCase() !== unsortedTarget;
      let suggestedDir = canSuggest ? targetDir : undefined;
      let review =
        !indexOnly && (inputPlan.review || inputPlan.confidence < this.config.agent.confidenceThreshold);
      if (indexOnly) {
        if (!workspaceSafe) {
          targetDir = `${workspaceDir}/Unsorted`;
          reasons.push(
            `Unsafe or non-workspace targetDir "${inputPlan.targetDir}" replaced with ${targetDir} for index-only`,
          );
        }
        if (isNewDir) {
          reasons.push("index-only source: predicted new directory is not created");
          isNewDir = false;
        }
        reasons.push("index-only source: file stays in place; review and new-directory gates are skipped");
      } else if (!workspaceSafe) {
        review = true;
        const targetsReviewDir = targetDir.toLowerCase() === normalizeTargetDir(reviewDir).toLowerCase();
        reasons.push(
          targetsReviewDir
            ? `Model selected ${reviewDir} directly; no Workspace suggestion was recorded`
            : `Unsafe or non-workspace targetDir "${inputPlan.targetDir}" redirected to review`,
        );
      } else if (inputPlan.router !== "rule" && inputPlan.router !== "fallback") {
        // Directory Governance Gate: reuse existing directories at the normal
        // threshold; new directories need structural and naming checks and the
        // higher confidence bar, plus one confirmation when configured.
        // This also validates a review plan's suggested target: `review approve`
        // must never create a path the gate would reject.
        const governance = evaluateDirectoryTarget({
          targetDir,
          workspaceDir,
          existingDirs: effectiveDirs,
          confidence: inputPlan.confidence,
          policy: this.config.agent.directoryGovernance,
          ...(inputPlan.isNewDir !== undefined ? { modelClaimedNewDir: inputPlan.isNewDir } : {}),
        });
        targetDir = governance.targetDir;
        isNewDir = governance.isNewDir;
        if (governance.suggestedNewDir) {
          suggestedDir = governance.suggestedNewDir;
        } else if (!governance.isNewDir || governance.allowed) {
          suggestedDir = governance.targetDir;
        } else {
          // Structurally invalid new directory: do not offer `review approve` a
          // path that the gate just rejected. `review move --to` still works.
          suggestedDir = undefined;
        }
        reasons.push(...governance.reasons);
        if (!governance.allowed) review = true;
      }
      if (!indexOnly && inputPlan.confidence < this.config.agent.confidenceThreshold) {
        reasons.push(
          `Confidence ${inputPlan.confidence.toFixed(2)} is below threshold ${this.config.agent.confidenceThreshold.toFixed(2)}`,
        );
      }
      if (review && isNewDir && suggestedDir && !reasons.some((reason) => reason.includes(suggestedDir))) {
        reasons.push(`Suggested new directory awaiting confirmation: ${suggestedDir}`);
      }

      if (review) {
        targetDir = this.config.agent.sandbox.reviewDir;
      }

      let strategy: ConcreteSourceStrategy =
        policy.kind === "l2"
          ? policyStrategy
          : inputPlan.router === "rule"
            ? inputPlan.strategy
            : policyStrategy;
      if (policy.kind === "l2" && strategy === "move") {
        strategy = "copy";
        reasons.push("L2 move request downgraded to copy");
      }

      // Cold-archive grouping is a deterministic suffix of an already validated
      // Workspace target. It never applies to `_Review` items.
      if (
        !review &&
        policy.kind === "l2" &&
        policy.strategy === "lifecycle-archive" &&
        profile.sourceContext?.lifecycle?.state === "cold"
      ) {
        const grouped = archiveGroupingDir(
          targetDir,
          policy.lifecycle?.archiveGrouping ?? "none",
          profile.sourceContext,
          typeof source.metadata.mtimeMs === "number" ? source.metadata.mtimeMs : undefined,
        );
        if (grouped !== targetDir) {
          targetDir = grouped;
          reasons.push(`Cold-archive grouping: ${grouped}`);
        }
      }

      const sourceName = path.basename(profile.path);
      let computedTargetName = sanitizeTargetName(
        inputPlan.targetName,
        sourceName,
        profile.entryType === "directory" ? "" : path.extname(sourceName),
      );
      if (strategy === "zip" && path.extname(computedTargetName).toLowerCase() !== ".zip") {
        const extension = path.extname(computedTargetName);
        const stem = extension ? computedTargetName.slice(0, -extension.length) : computedTargetName;
        computedTargetName = `${stem || sourceName}.zip`;
      }
      // Do not destructively apply an unconfirmed/low-confidence rename in `_Review`.
      // Keep the original filename on disk and record any proposed rename as `suggestedName`.
      const suggestedName = review && computedTargetName !== sourceName ? computedTargetName : undefined;
      const targetName = review ? sourceName : computedTargetName;
      const targetPath = joinUnderRoot(this.config.agent.sandbox.root, `${targetDir}/${targetName}`);

      const displayTitle = inputPlan.displayTitle ?? sidecarTitle(profile);
      const project = inputPlan.project ?? profile.sourceContext?.channelOrProject;
      const plan: ActionPlan = {
        ...inputPlan,
        sourcePath: profile.path,
        targetDir,
        targetName,
        category: review ? "Review" : inputPlan.category,
        strategy,
        reasons,
        review,
        isNewDir,
        ...(displayTitle ? { displayTitle } : {}),
        ...(project ? { project } : {}),
        ...(review && isNewDir && suggestedDir ? { suggestedNewDir: suggestedDir } : {}),
      };

      const result = await this.executor.execute({
        ...buildExecuteRequest({
          profile,
          plan,
          policy,
          targetPath,
          targetDir,
          ...(suggestedDir ? { suggestedDir } : {}),
          ...(suggestedName ? { suggestedName } : {}),
          sourceSha256: source.sha256,
          sourceSize: source.size,
          ...(typeof source.metadata.mtimeMs === "number" ? { sourceMtimeMs: source.metadata.mtimeMs } : {}),
          ...(options.adapterId ? { adapterId: options.adapterId } : {}),
          dryRun,
          tier,
          ...(latencyMs !== undefined ? { latencyMs } : {}),
        }),
        postArchive: true,
      });

      if (policy.kind === "l2" && !dryRun && typeof source.metadata.mtimeMs === "number") {
        this.ledger.recordSourceFingerprint({
          sourceId: policy.id,
          sourcePath: source.path,
          sha256: source.sha256,
          size: source.size,
          mtimeMs: source.metadata.mtimeMs,
          status: "ingested",
          txId: result.record.txId,
        });
      }

      return {
        status: result.dryRun ? "planned" : "applied",
        tier,
        policy,
        profile,
        plan,
        targetPath: result.targetPath,
        record: result.record,
      };
    });
  }
}
