import { statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  assessUntrustedContent,
  isInsideRoot,
  isJunkFileName,
  isTemporaryFileName,
  joinUnderRoot,
  loadRulesFile,
  type ActionPlan,
  type DirectorySnapshot,
  type FileProfile,
  type LoadedConfig,
  type RulesFile,
  type SourcePolicy,
  type SourceStrategy,
  type TransactionRecord,
} from "@pifv/shared";
import { FsGuardError, findContainingRoot, pathExists, type FileExecutor, type Ledger } from "@pifv/fs-guard";
import type { RouterInput, SemanticRouter } from "@pifv/pi-bridge";

import { ContextAssembler } from "./context.js";
import { ExtractorClient, buildBasicProfile } from "./extractor.js";
import { evaluateDirectoryTarget, isInsideWorkspaceDir, normalizeTargetDir } from "./governance.js";
import type { LearningService } from "./learning.js";
import { RuleMatcher } from "./rules.js";
import { contentSniffFromMetadata } from "./sniff.js";

export interface ConfigReloadEvent {
  rulesChanged: boolean;
  taxonomyChanged: boolean;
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
}

export interface ProcessOptions {
  dryRun?: boolean;
  sourceId?: string;
  adapterId?: string;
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
  tier: 1 | 2;
  policy: SourcePolicy;
  profile: FileProfile;
  plan: ActionPlan;
  targetPath: string | null;
  record: TransactionRecord;
}

export type PipelineResult = PipelineSkipped | PipelineProcessed;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function sanitizeTargetName(
  requested: string | undefined,
  fallback: string,
  sourceExtension: string,
): string {
  const raw = (requested ?? fallback).replace(/\\/g, "/");
  let candidate = path.posix
    .basename(raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!candidate || candidate === "." || candidate === "..") return fallback;

  // The model may rename, but it never changes the file type. Force the
  // original extension so a vision/typo mistake cannot turn a PDF into .exe.
  const extension = path.extname(candidate).toLowerCase();
  const originalExtension = sourceExtension.toLowerCase();
  if (originalExtension && extension !== originalExtension) {
    const stem = extension ? candidate.slice(0, -extension.length) : candidate;
    candidate = `${stem.replace(/[. ]+$/g, "")}${originalExtension}`;
  }
  if (WINDOWS_RESERVED_NAME.test(candidate)) candidate = `_${candidate}`;
  if (candidate.length > 180) {
    const suffix = path.extname(candidate);
    candidate = `${candidate.slice(0, 180 - suffix.length)}${suffix}`;
  }
  return candidate || fallback;
}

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

function profileSummary(profile: FileProfile, plan: ActionPlan): string {
  const preview = profile.textPreview.replace(/\s+/g, " ").trim();
  if (preview) return preview.slice(0, 280);
  return plan.reasons.slice(0, 2).join("; ").slice(0, 280);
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
  private reloading?: Promise<void>;

  constructor(dependencies: PipelineDependencies) {
    this.config = dependencies.config;
    this.ledger = dependencies.ledger;
    this.executor = dependencies.executor;
    this.extractor = dependencies.extractor;
    this.router = dependencies.router;
    this.learning = dependencies.learning;
    this.context =
      dependencies.context ??
      new ContextAssembler(this.config, this.ledger, (profile) => this.learning.recall(profile));
    this.onReload = dependencies.onReload;
    this.matcher = new RuleMatcher(this.config.rules.rules);
    this.taxonomy = this.config.taxonomy;
    this.ruleStamp = fileStamp(this.config.paths.rules);
    this.taxonomyStamp = fileStamp(this.config.paths.taxonomy);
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
    const [rulesStamp, taxonomyStamp] = await Promise.all([
      statStamp(this.config.paths.rules),
      statStamp(this.config.paths.taxonomy),
    ]);
    const rulesChanged = force || rulesStamp !== this.ruleStamp;
    const taxonomyChanged = force || taxonomyStamp !== this.taxonomyStamp;
    if (!rulesChanged && !taxonomyChanged) return;

    let error: string | undefined;
    let appliedRules = false;
    let appliedTaxonomy = false;

    if (rulesChanged) {
      this.ruleStamp = rulesStamp;
      if (rulesStamp === "missing") {
        error = `rules.yaml is missing at ${this.config.paths.rules}; keeping the last loaded rules`;
      } else {
        try {
          const rules: RulesFile = loadRulesFile(this.config.paths.rules, {
            sourceIds: this.config.sources.sources.map((source) => source.id),
          });
          this.matcher = new RuleMatcher(rules.rules);
          this.config.rules = rules;
          appliedRules = true;
        } catch (cause) {
          error = `rules.yaml reload failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        }
      }
    }

    if (taxonomyChanged) {
      this.taxonomyStamp = taxonomyStamp;
      if (taxonomyStamp === "missing") {
        error = `${error ? `${error}; ` : ""}taxonomy.md is missing; keeping the last loaded taxonomy`;
      } else {
        try {
          this.taxonomy = await readFile(this.config.paths.taxonomy, "utf8");
          this.config.taxonomy = this.taxonomy;
          appliedTaxonomy = true;
        } catch (cause) {
          error = `${error ? `${error}; ` : ""}taxonomy.md reload failed: ${
            cause instanceof Error ? cause.message : String(cause)
          }`;
        }
      }
    }

    if (error) {
      this.onReload?.({
        rulesChanged: appliedRules,
        taxonomyChanged: appliedTaxonomy,
        error,
      });
    } else if (appliedRules || appliedTaxonomy) {
      this.onReload?.({
        rulesChanged: appliedRules,
        taxonomyChanged: appliedTaxonomy,
      });
    }
  }

  async process(filePath: string, options: ProcessOptions = {}): Promise<PipelineResult> {
    await this.reloadConfig();
    const resolved = path.resolve(filePath);
    const dryRun = options.dryRun ?? this.config.agent.dryRun;
    const policy = this.resolvePolicy(resolved, options.sourceId);
    const queueSourceId = options.sourceId ? policy.id : undefined;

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
        this.ledger.failTask(resolved, queueSourceId, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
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

    return {
      id: "manual",
      kind: "l1",
      adapter: "manual",
      root,
      strategy: "move",
      enabled: true,
      maxDepth: 0,
      ignoreExtensions: [],
      ignoreNamePatterns: [],
    };
  }

  private async run(
    filePath: string,
    policy: SourcePolicy,
    dryRun: boolean,
    options: ProcessOptions,
  ): Promise<PipelineResult> {
    const name = path.basename(filePath);

    // Tier 0: ignored noise and in-progress downloads.
    if (isTemporaryFileName(name, this.config.agent.watcher.ignoreExtensions) || isJunkFileName(name)) {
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
        reason: `ignored hidden file: ${name}`,
        policy,
      };
    }

    const extension = path.extname(name).toLowerCase();
    if (policy.ignoreExtensions.some((entry) => entry.toLowerCase() === extension)) {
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

    const basic = await buildBasicProfile(filePath);

    // A document extension hiding executable or HTML/script bytes is not a
    // classification problem; it is a quarantine case. Do this before Tier-1
    // so a filename rule cannot smuggle it into the archive.
    const basicSniff = contentSniffFromMetadata(basic.metadata);
    if (basicSniff?.dangerous) {
      const plan = this.reviewPlan(
        filePath,
        policy,
        `Content looks like ${basicSniff.kind} despite extension ${extension || "(none)"}; quarantined before routing`,
      );
      return this.finalize(plan, basic, basic, policy, dryRun, options, 2);
    }

    // Tier 0: SHA-256 deduplication against the ledger. A row is only trusted
    // while its path still exists and is not this source path: undo removes the
    // rows it created, but a crash or manual move can leave a stale row behind.
    const existing = this.ledger.findByHash(basic.sha256, basic.size);
    if (existing) {
      const isSameFile = samePath(existing.path, filePath);
      if (!isSameFile && (await pathExists(existing.path))) {
        return {
          status: "skipped",
          tier: 0,
          reason: `duplicate content already indexed at ${existing.path}`,
          policy,
          profile: basic,
        };
      }
      if (!dryRun) {
        // Dry-run must not write to the ledger; the stale row is only a
        // dedupe cache entry and can be cleaned on the next real run.
        this.ledger.removeFileById(existing.id);
      }
    }
    // Tier 1: deterministic YAML rules. No extractor, no model call. The rule
    // set is intentionally limited to unambiguous container formats and
    // extension + filename combinations. A rule whose excludeNamePatterns
    // matches returns undefined here, so the file continues to Tier-2.
    const rulePlan = this.matcher.match(basic, policy.strategy, policy.id);
    if (rulePlan) {
      return this.finalize(rulePlan, basic, basic, policy, dryRun, options, 1);
    }

    // Tier 2: content extraction + semantic routing.
    let profile = basic;
    let plan: ActionPlan;

    try {
      const extracted = await this.extractor.extract(filePath, basic.sha256);
      profile = {
        ...extracted,
        warnings: [...new Set([...extracted.warnings, ...basic.warnings])],
        metadata: {
          ...extracted.metadata,
          ...(basicSniff ? { contentSniff: basicSniff } : {}),
        },
      };
    } catch (error) {
      plan = this.reviewPlan(filePath, policy, `Extractor failed: ${error instanceof Error ? error.message : String(error)}`);
      return this.finalize(plan, profile, basic, policy, dryRun, options, 2);
    }

    // Text and metadata are file-controlled. A payload that explicitly tells
    // the router to ignore rules, change targetDir/targetName or burn probes is
    // quarantined before it can spend a model call.
    const injection = assessUntrustedContent(
      `${profile.textPreview.slice(0, 20_000)}\n${JSON.stringify(profile.metadata).slice(0, 20_000)}`,
    );
    if (injection.risk === "high") {
      plan = this.reviewPlan(
        filePath,
        policy,
        `Prompt-injection signals in file content (${injection.signals.join("; ")}); quarantined before routing`,
      );
      return this.finalize(plan, profile, basic, policy, dryRun, options, 2);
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
      plan = this.reviewPlan(
        filePath,
        policy,
        `Directory context failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return this.finalize(plan, profile, basic, policy, dryRun, options, 2, []);
    }

    try {
      plan = await this.router.classify(
        routerInput,
        { ...(options.signal ? { signal: options.signal } : {}) },
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      plan = this.reviewPlan(filePath, policy, `Semantic router failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    return this.finalize(plan, profile, basic, policy, dryRun, options, 2, directoryMap);
  }

  private reviewPlan(filePath: string, policy: SourcePolicy, reason: string): ActionPlan {
    return {
      sourcePath: filePath,
      targetDir: "Workspace/Unsorted",
      category: "Unsorted",
      confidence: 0,
      strategy: policy.strategy,
      reasons: [reason],
      tags: [],
      review: true,
      router: "fallback",
    };
  }

  private async finalize(
    inputPlan: ActionPlan,
    profile: FileProfile,
    source: FileProfile,
    policy: SourcePolicy,
    dryRun: boolean,
    options: ProcessOptions,
    tier: 1 | 2,
    directoryMap: readonly DirectorySnapshot[] = [],
  ): Promise<PipelineProcessed> {
    const reasons = [...inputPlan.reasons];
    const workspaceDir = this.config.agent.sandbox.workspaceDir;
    let targetDir = normalizeTargetDir(inputPlan.targetDir);
    let isNewDir = inputPlan.isNewDir ?? false;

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
    let review = inputPlan.review || inputPlan.confidence < this.config.agent.confidenceThreshold;
    if (!workspaceSafe) {
      review = true;
      reasons.push(`Unsafe or non-workspace targetDir "${inputPlan.targetDir}" redirected to review`);
    } else if (inputPlan.router !== "rule" && inputPlan.router !== "fallback") {
      // Directory Governance Gate: reuse existing directories at the normal
      // threshold; new directories need structural and naming checks, a higher
      // confidence bar, and (by default) one user confirmation in _Review.
      // This also validates a review plan's suggested target: `review approve`
      // must never create a path the gate would reject.
      const governance = evaluateDirectoryTarget({
        targetDir,
        workspaceDir,
        existingDirs: directoryMap,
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
    if (inputPlan.confidence < this.config.agent.confidenceThreshold) {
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

    // L2 adapters own their strategy. A rule or model can never turn a copy /
    // index-only source into a move.
    let strategy: SourceStrategy =
      policy.kind === "l2"
        ? policy.strategy
        : inputPlan.router === "rule"
          ? inputPlan.strategy
          : policy.strategy;
    if (policy.kind === "l2" && strategy === "move") {
      strategy = "copy";
      reasons.push("L2 move request downgraded to copy");
    }
    if (strategy === "index-only") {
      reasons.push("index-only policy keeps the file in place");
    }

    const sourceName = path.basename(profile.path);
    const targetName = sanitizeTargetName(inputPlan.targetName, sourceName, path.extname(sourceName));
    const targetPath = joinUnderRoot(this.config.agent.sandbox.root, `${targetDir}/${targetName}`);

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
      ...(review && isNewDir && suggestedDir ? { suggestedNewDir: suggestedDir } : {}),
    };

    const effectiveSuggestedDir = review ? suggestedDir : targetDir;
    const result = await this.executor.execute({
      sourcePath: profile.path,
      targetPath,
      strategy,
      dryRun,
      sourceId: policy.id,
      adapterId: options.adapterId ?? policy.adapter,
      confidence: plan.confidence,
      ...(plan.ruleId ? { ruleId: plan.ruleId } : {}),
      mime: profile.mime,
      category: plan.category,
      tags: plan.tags,
      summary: profileSummary(profile, plan),
      originalName: sourceName,
      router: plan.router,
      ...(profile.textPreview ? { textPreview: profile.textPreview.slice(0, 1_000) } : {}),
      targetDir,
      ...(effectiveSuggestedDir ? { suggestedDir: effectiveSuggestedDir } : {}),
      review,
      sourceSha256: source.sha256,
      sourceSize: source.size,
      ...(typeof source.metadata.mtimeMs === "number" ? { sourceMtimeMs: source.metadata.mtimeMs } : {}),
      notes: reasons.slice(0, 6).join(" | ").slice(0, 1_000),
    });

    return {
      status: result.dryRun ? "planned" : "applied",
      tier,
      policy,
      profile,
      plan,
      targetPath: result.targetPath,
      record: result.record,
    };
  }
}
