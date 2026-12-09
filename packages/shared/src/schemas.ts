import { z } from "zod";

import { adapterPreset } from "./adapter-presets.js";

/** File handling strategy. L2 adapters should never default to `move`. */
export const SourceStrategySchema = z.enum([
  "move",
  "copy",
  "hardlink",
  "index-only",
  "lifecycle-archive",
]);
export type SourceStrategy = z.infer<typeof SourceStrategySchema>;

/**
 * Strategies that may reach the filesystem. `lifecycle-archive` is a
 * source-level policy: the adapter resolves it to copy/hardlink for cold files
 * and index-only for hot files before a plan is executed.
 */
export const ConcreteSourceStrategySchema = z.enum(["move", "copy", "hardlink", "index-only"]);
export type ConcreteSourceStrategy = z.infer<typeof ConcreteSourceStrategySchema>;

/** How an L2 source is used. Role drives cache-vs-asset routing defaults. */
export const SourceRoleSchema = z.enum(["asset", "cache", "mixed"]);
export type SourceRole = z.infer<typeof SourceRoleSchema>;

export const SourceLifecyclePolicySchema = z
  .object({
    /** Files at least this old are archived; newer files stay in place. */
    minAgeDays: z.number().min(0).max(36_500).default(30),
    archiveStrategy: z.enum(["copy", "hardlink"]).default("copy"),
  })
  .strict();
export type SourceLifecyclePolicy = z.infer<typeof SourceLifecyclePolicySchema>;

/** Thresholds used to observe and govern third-party cache directories. */
export const CacheGovernanceSchema = z
  .object({
    /** Warn when a cache source grows beyond this many megabytes. */
    bloatWarnThresholdMb: z.number().int().min(1).max(10_000_000).default(2048),
    /** A cache entry this old is considered cold. */
    coldCacheDays: z.number().min(0).max(36_500).default(30),
    /** Quarantined cache files may be restored during this observation window. */
    softDeleteObservationDays: z.number().min(0).max(3_650).default(7),
  })
  .strict();
export type CacheGovernance = z.infer<typeof CacheGovernanceSchema>;

export const DEFAULT_SOURCE_LIFECYCLE: SourceLifecyclePolicy = {
  minAgeDays: 30,
  archiveStrategy: "copy",
};

export const DEFAULT_CACHE_GOVERNANCE: CacheGovernance = {
  bloatWarnThresholdMb: 2048,
  coldCacheDays: 30,
  softDeleteObservationDays: 7,
};

export const SourceEntryClassSchema = z.enum(["asset", "cache", "protected"]);
export type SourceEntryClass = z.infer<typeof SourceEntryClassSchema>;

export const SourceLifecycleStateSchema = z.enum(["hot", "cold", "protected"]);
export type SourceLifecycleState = z.infer<typeof SourceLifecycleStateSchema>;

/**
 * Compact lifecycle decision attached to an event/profile. `strategy` is
 * always concrete: the pipeline never hands `lifecycle-archive` to fs-guard.
 */
export const SourceLifecycleSnapshotSchema = z
  .object({
    state: SourceLifecycleStateSchema,
    ageDays: z.number().min(0),
    strategy: ConcreteSourceStrategySchema,
    archiveStrategy: z.enum(["copy", "hardlink"]).optional(),
    minAgeDays: z.number().min(0).optional(),
    reason: z.string().min(1).max(300).optional(),
  })
  .strict();
export type SourceLifecycleSnapshot = z.infer<typeof SourceLifecycleSnapshotSchema>;

/**
 * Structured adapter evidence about where a file came from. Path segments and
 * sidecar metadata are untrusted data: prompts must wrap them in explicit data
 * boundaries and never treat them as instructions.
 */
export const SourceContextSchema = z
  .object({
    /** Third-party software name, e.g. "WeChat" or "Feishu". */
    software: z.string().min(1).max(120).optional(),
    /** Path relative to the source root, POSIX separators. */
    relativePath: z.string().min(1).max(1_024).optional(),
    /** Date inferred from the path or sidecar, formatted YYYY-MM-DD. */
    inferredDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    /** Channel, conversation, project or account segment near the file. */
    channelOrProject: z.string().min(1).max(160).optional(),
    /** Redacted, size-bounded sidecar metadata (`.json` / `.meta`). */
    sidecarMetadata: z.record(z.string(), z.unknown()).optional(),
    /** Short machine-readable evidence notes, never instructions. */
    hints: z.array(z.string().min(1).max(200)).max(24).optional(),
    entryClass: SourceEntryClassSchema.optional(),
    classificationReason: z.string().min(1).max(240).optional(),
    lifecycle: SourceLifecycleSnapshotSchema.optional(),
  })
  .strict();
export type SourceContext = z.infer<typeof SourceContextSchema>;

export const RouterModeSchema = z.enum(["mock", "pi"]);
export type RouterMode = z.infer<typeof RouterModeSchema>;

export const WatcherConfigSchema = z
  .object({
    stabilityMs: z.number().int().min(0).default(1500),
    pollIntervalMs: z.number().int().min(25).default(250),
    /**
     * Stall timeout, not an absolute deadline: the timer restarts whenever the
     * file's size or mtime changes. Long downloads are allowed to keep growing.
     */
    stabilityTimeoutMs: z.number().int().min(1_000).default(60_000),
    /** Number of files the watcher processes at the same time. */
    concurrency: z.number().int().min(1).max(8).default(2),
    ignoreExtensions: z.array(z.string().min(1)).default([]),
  })
  .prefault({});

export const SandboxConfigSchema = z.object({
  root: z.string().min(1),
  allowedRoots: z.array(z.string().min(1)).min(1),
  workspaceDir: z.string().min(1).default("Workspace"),
  reviewDir: z.string().min(1).default("_Review"),
  trashDir: z.string().min(1).default("_Trash"),
});

export const DatabaseConfigSchema = z
  .object({
    path: z.string().min(1).default("data/ledger.db"),
    driver: z.enum(["auto", "better-sqlite3", "node-sqlite"]).default("auto"),
  })
  .prefault({});

export const ExtractionConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    command: z.string().min(1).default("uv"),
    pythonCommand: z.string().min(1).default("python"),
    projectDir: z.string().min(1).default("workers/extractor"),
    timeoutMs: z.number().int().min(500).default(20_000),
    maxPreviewChars: z.number().int().min(0).max(200_000).default(2_000),
    /** Maximum persistent Python sidecar workers in the shared pool. */
    concurrency: z.number().int().min(1).max(8).optional(),
  })
  .prefault({});

export const PromptBudgetConfigSchema = z
  .object({
    /** Characters of extracted text sent to the router. */
    maxPreviewChars: z.number().int().min(0).max(200_000).optional(),
    /** Serialized metadata characters sent to the router. */
    maxMetadataChars: z.number().int().min(0).max(200_000).optional(),
    /** Directory rows before ranking and truncation. */
    maxDirectoryEntries: z.number().int().min(1).max(2_000).optional(),
    /** Total characters spent on the directory map. */
    maxDirectoryChars: z.number().int().min(200).max(200_000).optional(),
    /** Directories that keep sample file names; the rest show counts only. */
    maxDirectorySampleEntries: z.number().int().min(0).max(500).optional(),
    /** Characters of taxonomy.md included per classification. */
    maxTaxonomyChars: z.number().int().min(0).max(200_000).optional(),
    /** Final guardrail for the whole prompt. */
    maxPromptChars: z.number().int().min(1_000).max(500_000).optional(),
  })
  .partial()
  .optional();

export const PiRouterConfigSchema = z
  .object({
    command: z.string().min(1).default("pi"),
    args: z.array(z.string()).default([]),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(1_000).default(120_000),
    /**
     * While another file is already queued behind a running classification,
     * cap that run at this many milliseconds so one bad file cannot hold the
     * whole FIFO for the full timeout. Omit to disable.
     */
    contendedTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    /**
     * Clear the RPC session between files while keeping the process warm.
     * Defaults to true; disabling it reintroduces cross-file context growth.
     */
    resetSessionPerFile: z.boolean().optional(),
    /**
     * Give the router confined read-only exploration tools (list dirs, read
     * text, read ZIP entries) plus the structured submit tool. Optional for
     * backwards-compatible configs; the router treats an omitted value as true.
     */
    tools: z.boolean().optional(),
    /**
     * Soft cap on read-only probe calls per file (default 8). The submit call
     * is not counted. At the cap the router steers the model to submit instead
     * of aborting; only the hard limit (maxToolCalls + 4 by default) aborts.
     */
    maxToolCalls: z.number().int().min(1).max(30).optional(),
    /** Absolute probe ceiling; defaults to maxToolCalls + 4. */
    hardMaxToolCalls: z.number().int().min(2).max(50).optional(),
    /** Input-size limits for the classification prompt. */
    promptBudget: PromptBudgetConfigSchema,
    /**
     * Maximum concurrent headless classifications. Each classification gets a
     * fresh in-memory session; the model runtime is shared. Defaults to 2.
     */
    concurrency: z.number().int().min(1).max(8).optional(),
    /** Attach image/scanned-PDF thumbnails to the routing prompt. */
    images: z.boolean().optional(),
  })
  .prefault({});

export const RouterConfigSchema = z
  .object({
    mode: RouterModeSchema.default("mock"),
    pi: PiRouterConfigSchema,
  })
  .prefault({});

export const LearningConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    feedbackRecallLimit: z.number().int().min(1).max(20).default(5),
    promotionThreshold: z.number().int().min(1).max(20).default(2),
  })
  .prefault({});

/**
 * Cache subtypes used by the L2 audit. The order is the order used when a
 * path matches more than one heuristic; the first matching subtype wins.
 */
export const CACHE_SUBTYPES = [
  "temporary",
  "databases",
  "update-leftovers",
  "thumbnails",
  "avatars",
  "media-cache",
  "logs",
  "documents",
  "other",
] as const;

export const CacheSubtypeSchema = z.enum(CACHE_SUBTYPES);
export type CacheSubtype = z.infer<typeof CacheSubtypeSchema>;

/**
 * Subtypes that may ever enter a staged cleanup. `disposition` still has to be
 * `release`; this list is the outer safety gate, so unknown/documents caches
 * are always report-only.
 */
export const DEFAULT_CACHE_STAGING_SUBTYPES: CacheSubtype[] = [
  "thumbnails",
  "avatars",
  "media-cache",
  "update-leftovers",
  "logs",
];

export const DEFAULT_CACHE_PROTECTED_EXTENSIONS = [
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite3",
  ".ldb",
  ".sst",
  ".ini",
  ".lock",
  ".dll",
  ".sys",
  ".drv",
  ".plist",
  ".reg",
];

export const DEFAULT_CACHE_PROTECTED_NAME_PATTERNS = [
  "^(?:config|settings|account|accounts|session|credential|secret|token|cookies?|login data|web data|preferences|local state)(?:[. _-]|$)",
];

export const DEFAULT_CACHE_PROTECTED_PATH_PATTERNS = [
  "(?:^|[\\\\/])(?:config|settings|accounts?|credentials?|secrets?)(?:[\\\\/]|$)",
  "(?:^|[\\\\/])(?:\\.git|\\.svn)(?:[\\\\/]|$)",
];

export const CacheGovernanceConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Files untouched for this many days may leave the source into _Trash. */
    coldAfterDays: z.number().int().min(1).max(3650).default(30),
    /** Files touched within this window are reported as hot and never staged. */
    hotWindowDays: z.number().int().min(0).max(3650).default(7),
    /** Observation window before a staged cleanup may be explicitly released. */
    observationDays: z.number().int().min(0).max(365).default(7),
    /** Aggregate size at which one subtype is reported as bloated. */
    bloatThresholdBytes: z.number().int().min(1).default(512 * 1024 * 1024),
    /** Hard cap for one audit pass, so a runaway cache cannot hang the CLI. */
    maxScanFiles: z.number().int().min(1).max(2_000_000).default(250_000),
    /** Default cap for one staged cleanup. */
    maxStageFiles: z.number().int().min(1).max(100_000).default(5_000),
    /** Only these subtypes are ever staged; all others stay report-only. */
    stagingSubtypes: z.array(CacheSubtypeSchema).default([...DEFAULT_CACHE_STAGING_SUBTYPES]),
    protectedExtensions: z.array(z.string().min(1)).default([...DEFAULT_CACHE_PROTECTED_EXTENSIONS]),
    protectedNamePatterns: z.array(z.string().min(1)).default([...DEFAULT_CACHE_PROTECTED_NAME_PATTERNS]),
    protectedPathPatterns: z.array(z.string().min(1)).default([...DEFAULT_CACHE_PROTECTED_PATH_PATTERNS]),
    /** Relative to the sandbox _Trash directory. */
    observationDir: z.string().min(1).default("cache-observation"),
  })
  .strict()
  .refine((value) => value.hotWindowDays <= value.coldAfterDays, {
    message: "cacheGovernance.hotWindowDays must be less than or equal to coldAfterDays",
    path: ["hotWindowDays"],
  })
  .prefault({});

export type CacheGovernanceConfig = z.infer<typeof CacheGovernanceConfigSchema>;

export const CacheObservationStatusSchema = z.enum(["observing", "released", "restored", "failed"]);
export type CacheObservationStatus = z.infer<typeof CacheObservationStatusSchema>;

/** One staged cache cleanup waiting for its observation window to expire. */
export const CacheObservationRecordSchema = z.object({
  txId: z.string().min(1),
  sourceIds: z.array(z.string().min(1)),
  observationDir: z.string().min(1),
  manifestPath: z.string().min(1).optional(),
  createdAt: z.number().int().min(0),
  releaseAfter: z.number().int().min(0),
  status: CacheObservationStatusSchema,
  fileCount: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  releasedAt: z.number().int().min(0).optional(),
  restoredAt: z.number().int().min(0).optional(),
  notes: z.string().optional(),
});

export type CacheObservationRecord = z.infer<typeof CacheObservationRecordSchema>;

/** Top-level domains the semantic router may grow a second-level directory under. */
export const DEFAULT_DIRECTORY_TOP_LEVELS = [
  "Documents",
  "Media",
  "Archives",
  "Software",
  "Design",
  "Code",
  "Finance",
  "Career",
  "Personal",
] as const;

export const DirectoryGovernanceSchema = z
  .object({
    enabled: z.boolean().default(true),
    /**
     * Maximum directory depth, counting the workspace itself as depth 1.
     * With the default of 3, Workspace/<TopLevel>/<Name> is the deepest path.
     */
    maxDepth: z.number().int().min(1).max(8).default(3),
    /** Confidence required before a model-proposed new directory may be created. */
    newDirConfidenceThreshold: z.number().min(0).max(1).default(0.9),
    /**
     * Safest default. New directories are parked in _Review with
     * suggestedDir recorded until the user creates them once.
     */
    requireConfirmationForNewDirs: z.boolean().default(true),
    /** New directories are only allowed under one of these existing top-level domains. */
    topLevelAllowlist: z.array(z.string().min(1)).default([...DEFAULT_DIRECTORY_TOP_LEVELS]),
    /** Optional custom synonym groups (each group of equivalent terms) treated as near-duplicates. */
    synonymGroups: z.array(z.array(z.string().min(1).max(80)).min(2).max(20)).max(100).default([]),
  })
  .strict()
  .prefault({});

export const AgentConfigSchema = z
  .object({
    sandbox: SandboxConfigSchema,
    dryRun: z.boolean().default(false),
    confidenceThreshold: z.number().min(0).max(1).default(0.7),
    directoryGovernance: DirectoryGovernanceSchema,
    watcher: WatcherConfigSchema,
    database: DatabaseConfigSchema,
    extraction: ExtractionConfigSchema,
    router: RouterConfigSchema,
    learning: LearningConfigSchema,
    cacheGovernance: CacheGovernanceConfigSchema,
  })
  .strict();

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type WatcherConfig = z.infer<typeof WatcherConfigSchema>;
export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;
export type ExtractionConfig = z.infer<typeof ExtractionConfigSchema>;
export type PiRouterConfig = z.infer<typeof PiRouterConfigSchema>;
export type LearningConfig = z.infer<typeof LearningConfigSchema>;
export type DirectoryGovernanceConfig = z.infer<typeof DirectoryGovernanceSchema>;

export const SourcePolicyShape = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["l1", "l2"]),
    adapter: z.string().min(1),
    root: z.string().min(1),
    /**
     * Omitted means "use the adapter preset". A real software adapter may
     * default to copy, lifecycle-archive or index-only; an unknown declarative
     * adapter falls back to copy.
     */
    strategy: SourceStrategySchema.optional(),
    enabled: z.boolean().default(true),
    /** Per-source override for the cache bloat threshold. */
    bloatThresholdBytes: z.number().int().min(0).optional(),
    /**
     * asset: user documents; cache: disposable/observable cache; mixed: the
     * adapter classifies each entry. L1 defaults to asset, L2 to mixed.
     */
    role: SourceRoleSchema.optional(),
    /** Only meaningful with strategy `lifecycle-archive`; filled by defaults. */
    lifecycle: SourceLifecyclePolicySchema.optional(),
    cacheGovernance: CacheGovernanceSchema.optional(),
    /**
     * What to do when a hardlink cannot be created (typically Windows when
     * the cache and sandbox are on different drives). `fail` keeps the
     * operation honest; `copy` degrades to a verified copy.
     */
    hardlinkFallback: z.enum(["fail", "copy"]).optional(),
    /** Explicit display name for prompts; inferred from the adapter otherwise. */
    software: z.string().min(1).max(120).optional(),
    /**
     * L1 defaults to 0 (top-level files only). Until directory-level
     * transactions exist, recursively moving files out of an extracted folder
     * would dismantle it. L2 sources keep the historical depth of 3.
     */
    maxDepth: z.number().int().min(0).max(32).optional(),
    ignoreExtensions: z.array(z.string().min(1)).default([]),
    ignoreNamePatterns: z.array(z.string()).default([]),
    /** Optional declarative filters for generic third-party L2 sources. */
    includeExtensions: z.array(z.string().min(1)).optional(),
    includeNamePatterns: z.array(z.string().min(1)).optional(),
    ignoreDirNames: z.array(z.string().min(1)).optional(),
    ignorePathPatterns: z.array(z.string().min(1)).optional(),
    minSizeBytes: z.number().int().min(0).optional(),
    maxSizeBytes: z.number().int().min(0).optional(),
  })
  .strict();

export const SourcePolicySchema = SourcePolicyShape.transform((source) => {
  const preset = adapterPreset(source.adapter);
  const strategy: SourceStrategy = source.strategy ?? preset?.defaultStrategy ?? "copy";
  const role: SourceRole =
    source.role ?? preset?.defaultRole ?? (source.kind === "l1" ? "asset" : "mixed");
  const lifecycle =
    source.lifecycle ?? (strategy === "lifecycle-archive" ? { ...DEFAULT_SOURCE_LIFECYCLE } : undefined);
  return {
    ...source,
    strategy,
    role,
    ...(lifecycle ? { lifecycle } : {}),
    // Keep this optional: a source without an explicit block inherits the
    // agent-level cacheGovernance thresholds instead of freezing the defaults.
    ...(source.cacheGovernance ? { cacheGovernance: source.cacheGovernance } : {}),
    hardlinkFallback: source.hardlinkFallback ?? "fail",
    maxDepth:
      source.maxDepth ?? (source.kind === "l1" ? 0 : (preset?.defaultMaxDepth ?? 3)),
  };
});

export type SourcePolicy = z.infer<typeof SourcePolicySchema>;

/** Alias kept for the vocabulary used in config files and docs. */
export const SourceConfigSchema = SourcePolicySchema;
export type SourceConfig = SourcePolicy;

export const SourcesFileSchema = z
  .object({
    sources: z.array(SourcePolicySchema).min(1),
  })
  .strict();

export type SourcesFile = z.infer<typeof SourcesFileSchema>;

export const RuleMatchSchema = z
  .object({
    extensions: z.array(z.string().min(1)).optional(),
    mimePrefixes: z.array(z.string().min(1)).optional(),
    namePattern: z.string().min(1).optional(),
    /**
     * Filename regexes that veto this rule and let the file fall through to
     * Tier-2. Used for generic or auto-generated names that carry no signal.
     */
    excludeNamePatterns: z.array(z.string().min(1)).optional(),
    minSizeBytes: z.number().int().min(0).optional(),
    maxSizeBytes: z.number().int().min(0).optional(),
    /**
     * Source ids this rule is allowed to match. Empty/omitted means any
     * source; setting it scopes the rule to one L2 cache or download site.
     */
    sourceIds: z.array(z.string().min(1)).optional(),
    /**
     * Tier-1.5 content matchers: archive entry names (e.g. `package.json`,
     * `pyproject.toml`) and a regex over extracted preview text.
     */
    archiveEntries: z.array(z.string().min(1)).optional(),
    contentPattern: z.string().min(1).optional(),
    excludeContentPatterns: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine(
    (match) =>
      Boolean(
        match.extensions?.length ||
          match.mimePrefixes?.length ||
          match.namePattern ||
          match.minSizeBytes !== undefined ||
          match.maxSizeBytes !== undefined ||
          match.sourceIds?.length ||
          match.archiveEntries?.length ||
          match.contentPattern,
      ),
    { message: "A rule match needs at least one matcher" },
  );

export const RuleActionSchema = z
  .object({
    category: z.string().min(1),
    targetDir: z.string().min(1),
    strategy: ConcreteSourceStrategySchema.optional(),
    /**
     * Deterministic filename template for Tier-1 renames. Supported tokens:
     * {name}/{stem}, {ext}, {date}, {year}, {month}, {day}, {category}.
     * The pipeline still enforces the original extension and Windows-safe
     * characters, so `{date}_{name}` is enough for `2026-12-07_invoice.pdf`.
     */
    renameTemplate: z.string().min(1).max(200).optional(),
    confidence: z.number().min(0).max(1).default(1),
  })
  .strict();

export const RuleConfigSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().optional(),
    enabled: z.boolean().default(true),
    /** Higher priority rules evaluate earlier; ties keep YAML order. */
    priority: z.number().int().min(-1_000).max(1_000).optional(),
    match: RuleMatchSchema,
    action: RuleActionSchema,
  })
  .strict();

export type RuleConfig = z.infer<typeof RuleConfigSchema>;

export const RulesFileSchema = z
  .object({
    rules: z.array(RuleConfigSchema),
  })
  .strict();

export type RulesFile = z.infer<typeof RulesFileSchema>;

export const FileEventSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  sourceId: z.string().min(1),
  adapterId: z.string().min(1),
  entryType: z.enum(["file", "directory"]).default("file"),
  companionPaths: z.array(z.string().min(1)).optional(),
  size: z.number().int().min(0),
  mtimeMs: z.number().min(0),
  detectedAt: z.number().int().min(0),
  stable: z.boolean().default(true),
  /** Adapter-derived ownership/lifecycle evidence for L2 sources. */
  sourceContext: SourceContextSchema.optional(),
});

export type FileEvent = z.infer<typeof FileEventSchema>;

export const FileProfileSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  ext: z.string(),
  mime: z.string().min(1),
  entryType: z.enum(["file", "directory"]).optional(),
  companionPaths: z.array(z.string().min(1)).optional(),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  textPreview: z.string().default(""),
  metadata: z.record(z.string(), z.unknown()).default({}),
  warnings: z.array(z.string()).default([]),
  /** Adapter-derived ownership/lifecycle evidence, when available. */
  sourceContext: SourceContextSchema.optional(),
});

export type FileProfile = z.infer<typeof FileProfileSchema>;

/**
 * One directory in the semantic router's map. `fileCount` and `sampleFiles`
 * describe direct children only, so the model can see which directory actually
 * holds similar material instead of guessing from a bare path.
 */
export const DirectorySnapshotSchema = z.object({
  path: z.string().min(1),
  fileCount: z.number().int().min(0),
  sampleFiles: z.array(z.string()).default([]),
});

export type DirectorySnapshot = z.infer<typeof DirectorySnapshotSchema>;

export const ActionPlanSchema = z.object({
  sourcePath: z.string().min(1),
  targetDir: z.string().min(1),
  targetName: z.string().min(1).optional(),
  category: z.string().min(1),
  confidence: z.number().min(0).max(1),
  strategy: ConcreteSourceStrategySchema,
  reasons: z.array(z.string()).default([]),
  ruleId: z.string().min(1).optional(),
  tags: z.array(z.string()).default([]),
  review: z.boolean().default(false),
  /** Model self-report; the pipeline verifies it against the real directory map. */
  isNewDir: z.boolean().optional(),
  /**
   * New directory requested by the model, parked for user confirmation. The
   * executor persists this as TransactionRecord.suggestedDir so `review
   * approve` can create it once.
   */
  suggestedNewDir: z.string().min(1).optional(),
  router: z.enum(["rule", "mock", "pi", "fallback"]),
  tier: z.union([z.literal(1), z.literal(1.5), z.literal(2)]).optional(),
  metrics: z
    .object({
      inputTokens: z.number().int().min(0).optional(),
      outputTokens: z.number().int().min(0).optional(),
      cacheReadTokens: z.number().int().min(0).optional(),
      cacheWriteTokens: z.number().int().min(0).optional(),
      totalTokens: z.number().int().min(0).optional(),
      costUsd: z.number().min(0).optional(),
      toolCalls: z.number().int().min(0).optional(),
      latencyMs: z.number().int().min(0).optional(),
    })
    .optional(),
});

export type ActionPlan = z.infer<typeof ActionPlanSchema>;

export const OperationTypeSchema = z.enum([
  "move",
  "copy",
  "hardlink",
  "soft-delete",
  "index",
  "move-dir",
  "copy-dir",
]);
export type OperationType = z.infer<typeof OperationTypeSchema>;

export const OperationStatusSchema = z.enum(["pending", "done", "failed", "undone"]);
export type OperationStatus = z.infer<typeof OperationStatusSchema>;

export const OperationRecordSchema = z.object({
  seq: z.number().int().min(0),
  type: OperationTypeSchema,
  strategy: ConcreteSourceStrategySchema,
  status: OperationStatusSchema,
  srcPath: z.string().min(1).optional(),
  dstPath: z.string().min(1).optional(),
  hashBefore: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  hashAfter: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  error: z.string().optional(),
  createdAt: z.number().int().min(0),
});

export type OperationRecord = z.infer<typeof OperationRecordSchema>;

export const TransactionStatusSchema = z.enum(["planned", "pending", "applied", "failed", "undone"]);
export type TransactionStatus = z.infer<typeof TransactionStatusSchema>;

export const TransactionRecordSchema = z.object({
  txId: z.string().min(1),
  createdAt: z.number().int().min(0),
  status: TransactionStatusSchema,
  dryRun: z.boolean(),
  sourceId: z.string().min(1).optional(),
  adapterId: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  ruleId: z.string().min(1).optional(),
  notes: z.string().optional(),
  category: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  summary: z.string().optional(),
  originalName: z.string().min(1).optional(),
  mime: z.string().min(1).optional(),
  router: z.enum(["rule", "mock", "pi", "fallback"]).optional(),
  textPreview: z.string().optional(),
  targetDir: z.string().min(1).optional(),
  suggestedDir: z.string().min(1).optional(),
  suggestedName: z.string().min(1).optional(),
  review: z.boolean().optional(),
  resolvedAt: z.number().int().min(0).optional(),
  resolution: z.enum(["approved", "moved", "undone"]).optional(),
  resolutionTxId: z.string().min(1).optional(),
  operations: z.array(OperationRecordSchema),
  undoneAt: z.number().int().min(0).optional(),
  tier: z.union([z.literal(0), z.literal(1), z.literal(1.5), z.literal(2)]).optional(),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  cacheReadTokens: z.number().int().min(0).optional(),
  costUsd: z.number().min(0).optional(),
  toolCalls: z.number().int().min(0).optional(),
  latencyMs: z.number().int().min(0).optional(),
  /** Adapter evidence that produced this transaction (also indexed in files). */
  sourceContext: SourceContextSchema.optional(),
});

export type TransactionRecord = z.infer<typeof TransactionRecordSchema>;

export const FeedbackKindSchema = z.enum(["undo", "review_resolve", "manual_move", "override"]);
export type FeedbackKind = z.infer<typeof FeedbackKindSchema>;

/**
 * One raw correction signal. `predictedDir` / `correctedDir` are routing
 * directories relative to the sandbox root when the path lives inside it;
 * `predictedPath` / `correctedPath` keep the absolute filesystem paths for
 * audit. Undo events carry no positive target and never feed rule promotion.
 */
export const FeedbackEventSchema = z.object({
  id: z.number().int().positive().optional(),
  createdAt: z.number().int().min(0),
  kind: FeedbackKindSchema,
  txId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
  fileName: z.string().min(1),
  fileExt: z.string(),
  mime: z.string().min(1),
  size: z.number().int().min(0).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  predictedDir: z.string().optional(),
  predictedPath: z.string().optional(),
  correctedDir: z.string().optional(),
  correctedPath: z.string().optional(),
  category: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  summary: z.string().optional(),
  reason: z.string().optional(),
});

export type FeedbackEvent = z.infer<typeof FeedbackEventSchema>;

export const PreferenceRecordSchema = z.object({
  id: z.number().int().positive(),
  signature: z.string().min(1),
  fileExt: z.string(),
  mime: z.string().min(1),
  correctedDir: z.string().min(1),
  category: z.string().min(1).optional(),
  sampleCount: z.number().int().min(1),
  firstSeenAt: z.number().int().min(0),
  lastSeenAt: z.number().int().min(0),
  proposedAt: z.number().int().min(0).optional(),
  lastEvaluatedCount: z.number().int().min(0).optional(),
});

export type PreferenceRecord = z.infer<typeof PreferenceRecordSchema>;
