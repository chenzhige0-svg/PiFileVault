import { z } from "zod";

import { adapterPreset } from "./adapter-presets.js";
import {
  CACHE_SUBTYPES,
  DEFAULT_CACHE_PROTECTED_EXTENSIONS,
  DEFAULT_CACHE_PROTECTED_NAME_PATTERNS,
  DEFAULT_CACHE_PROTECTED_PATH_PATTERNS,
  DEFAULT_CACHE_STAGING_SUBTYPES,
  DEFAULT_DIRECTORY_TOP_LEVELS,
} from "./constants.js";

export {
  CACHE_SUBTYPES,
  DEFAULT_CACHE_PROTECTED_EXTENSIONS,
  DEFAULT_CACHE_PROTECTED_NAME_PATTERNS,
  DEFAULT_CACHE_PROTECTED_PATH_PATTERNS,
  DEFAULT_CACHE_STAGING_SUBTYPES,
  DEFAULT_DIRECTORY_TOP_LEVELS,
};

/** File handling strategy; L2 adapters should never default to `move`. */
export const SourceStrategySchema = z.enum(["move", "copy", "hardlink", "index-only", "lifecycle-archive"]);
export type SourceStrategy = z.infer<typeof SourceStrategySchema>;

/** Concrete filesystem strategies (`lifecycle-archive` resolves before execution). */
export const ConcreteSourceStrategySchema = z.enum(["move", "copy", "hardlink", "index-only"]);
export type ConcreteSourceStrategy = z.infer<typeof ConcreteSourceStrategySchema>;

/** L2 source classification mode controlling cache vs. asset defaults. */
export const SourceRoleSchema = z.enum(["asset", "cache", "mixed"]);
export type SourceRole = z.infer<typeof SourceRoleSchema>;

export const SourceLifecyclePolicySchema = z
  .object({
    minAgeDays: z
      .number()
      .min(0)
      .max(36_500)
      .default(30)
      .describe("Minimum age in days before files are archived; newer files stay index-only"),
    archiveStrategy: z
      .enum(["copy", "hardlink"])
      .default("copy")
      .describe("Concrete transfer strategy used once a file meets minAgeDays"),
  })
  .strict();
export type SourceLifecyclePolicy = z.infer<typeof SourceLifecyclePolicySchema>;

/** Thresholds used to observe and govern third-party cache directories. */
export const CacheGovernanceSchema = z
  .object({
    bloatWarnThresholdMb: z
      .number()
      .int()
      .min(1)
      .max(10_000_000)
      .default(2048)
      .describe("Megabyte threshold above which a cache source emits a bloat warning"),
    coldCacheDays: z
      .number()
      .min(0)
      .max(36_500)
      .default(30)
      .describe("Age in days after which an untouched cache file is classified as cold"),
    softDeleteObservationDays: z
      .number()
      .min(0)
      .max(3_650)
      .default(7)
      .describe("Observation window in days before staged cache entries can be released"),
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

/** Compact lifecycle decision attached to an event/profile before pipeline execution. */
export const SourceLifecycleSnapshotSchema = z
  .object({
    state: SourceLifecycleStateSchema.describe("Computed lifecycle state (hot, cold, or protected)"),
    ageDays: z.number().min(0).describe("File age in days at evaluation time"),
    strategy: ConcreteSourceStrategySchema.describe("Resolved concrete execution strategy for this entry"),
    archiveStrategy: z
      .enum(["copy", "hardlink"])
      .optional()
      .describe("Configured archive strategy when source uses lifecycle-archive"),
    minAgeDays: z
      .number()
      .min(0)
      .optional()
      .describe("Configured minimum age threshold in days for archival"),
    reason: z.string().min(1).max(300).optional().describe("Human-readable lifecycle classification reason"),
  })
  .strict();
export type SourceLifecycleSnapshot = z.infer<typeof SourceLifecycleSnapshotSchema>;

/** Untrusted adapter evidence about source provenance; must be wrapped before prompt injection. */
export const SourceContextSchema = z
  .object({
    software: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe("Third-party software display name, e.g. WeChat"),
    relativePath: z
      .string()
      .min(1)
      .max(1_024)
      .optional()
      .describe("POSIX-normalized path relative to the source root"),
    inferredDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Date inferred from path segments or sidecar metadata (YYYY-MM-DD)"),
    channelOrProject: z
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe("Nearby chat channel, vault collection, or project folder segment"),
    sidecarMetadata: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Redacted, size-bounded companion sidecar metadata (.json / .meta)"),
    hints: z
      .array(z.string().min(1).max(200))
      .max(24)
      .optional()
      .describe("Short machine-readable provenance clues (untrusted data, never instructions)"),
    entryClass: SourceEntryClassSchema.optional().describe(
      "Adapter entry classification (asset, cache, protected)",
    ),
    classificationReason: z
      .string()
      .min(1)
      .max(240)
      .optional()
      .describe("Adapter explanation for entryClass"),
    lifecycle: SourceLifecycleSnapshotSchema.optional().describe(
      "Concrete lifecycle state evaluated for this entry",
    ),
  })
  .strict();
export type SourceContext = z.infer<typeof SourceContextSchema>;

export const RouterModeSchema = z.enum(["mock", "pi"]);
export type RouterMode = z.infer<typeof RouterModeSchema>;

export const WatcherConfigSchema = z
  .object({
    stabilityMs: z
      .number()
      .int()
      .min(0)
      .default(1500)
      .describe("Quiet window in ms after size/mtime stop changing before processing"),
    pollIntervalMs: z
      .number()
      .int()
      .min(25)
      .default(250)
      .describe("Polling interval in ms during file stability checks"),
    stabilityTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .default(60_000)
      .describe("Inactivity stall timeout in ms; resets whenever size or mtime changes"),
    concurrency: z
      .number()
      .int()
      .min(1)
      .max(8)
      .default(2)
      .describe("Maximum number of watched files processed concurrently"),
    ignoreExtensions: z
      .array(z.string().min(1))
      .default([])
      .describe("File extensions ignored by the watcher before queuing"),
  })
  .prefault({});

export const SandboxConfigSchema = z.object({
  root: z.string().min(1).describe("Primary sandbox root path (default D:\\PiFileVault)"),
  allowedRoots: z
    .array(z.string().min(1))
    .min(1)
    .describe("Allowlist of destination roots permitted by @pifv/fs-guard"),
  workspaceDir: z.string().min(1).default("Workspace").describe("Subdirectory name for organized files"),
  reviewDir: z
    .string()
    .min(1)
    .default("_Review")
    .describe("Subdirectory name for low-confidence/quarantined items"),
  trashDir: z
    .string()
    .min(1)
    .default("_Trash")
    .describe("Subdirectory name for reversible soft-deletes and undo"),
});

export const DatabaseConfigSchema = z
  .object({
    path: z.string().min(1).default("data/ledger.db").describe("SQLite ledger database path"),
    driver: z
      .enum(["auto", "better-sqlite3", "node-sqlite"])
      .default("auto")
      .describe("SQLite driver selection; auto falls back from better-sqlite3 to node:sqlite"),
  })
  .prefault({});

export const ExtractionConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe("Enable Python extraction sidecar (false uses TS fallback)"),
    command: z.string().min(1).default("uv").describe("Package runner executable used to launch extractor"),
    pythonCommand: z
      .string()
      .min(1)
      .default("python")
      .describe("Direct Python fallback executable when uv is unavailable"),
    projectDir: z
      .string()
      .min(1)
      .default("workers/extractor")
      .describe("Directory containing the extractor pyproject.toml"),
    timeoutMs: z
      .number()
      .int()
      .min(500)
      .default(20_000)
      .describe("Per-file extraction timeout in milliseconds"),
    maxPreviewChars: z
      .number()
      .int()
      .min(0)
      .max(200_000)
      .default(2_000)
      .describe("Maximum preview characters extracted per file"),
    concurrency: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe("Maximum persistent Python sidecar workers in the shared pool"),
  })
  .prefault({});

export const PromptBudgetConfigSchema = z
  .object({
    maxPreviewChars: z
      .number()
      .int()
      .min(0)
      .max(200_000)
      .optional()
      .describe("Characters of extracted preview text included in the router prompt"),
    maxMetadataChars: z
      .number()
      .int()
      .min(0)
      .max(200_000)
      .optional()
      .describe("Characters of serialized metadata included in the router prompt"),
    maxDirectoryEntries: z
      .number()
      .int()
      .min(1)
      .max(2_000)
      .optional()
      .describe("Maximum workspace directory rows ranked into the prompt"),
    maxDirectoryChars: z
      .number()
      .int()
      .min(200)
      .max(200_000)
      .optional()
      .describe("Total character budget for the workspace directory map"),
    maxDirectorySampleEntries: z
      .number()
      .int()
      .min(0)
      .max(500)
      .optional()
      .describe("Number of directory rows retaining sample filenames"),
    maxTaxonomyChars: z
      .number()
      .int()
      .min(0)
      .max(200_000)
      .optional()
      .describe("Maximum characters of taxonomy.md included per classification"),
    maxPromptChars: z
      .number()
      .int()
      .min(1_000)
      .max(500_000)
      .optional()
      .describe("Hard upper bound on assembled router prompt length"),
  })
  .partial()
  .optional();

export const PiRouterConfigSchema = z
  .object({
    command: z.string().min(1).default("pi").describe("pi executable or CLI script path (protected field)"),
    args: z.array(z.string()).default([]).describe("Extra CLI flags passed to pi (protected field)"),
    provider: z.string().min(1).optional().describe("Model provider identifier used by pi router"),
    model: z.string().min(1).optional().describe("Model name identifier used by pi router"),
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .default(120_000)
      .describe("Per-classification timeout in milliseconds"),
    contendedTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(600_000)
      .optional()
      .describe("Tighter timeout in ms when other files are queued behind this classification"),
    resetSessionPerFile: z
      .boolean()
      .optional()
      .describe("Reset RPC session state between files to avoid cross-file transcript growth"),
    tools: z
      .boolean()
      .optional()
      .describe("Enable confined read-only probe tools plus pifv_submit_plan (defaults to true)"),
    maxToolCalls: z
      .number()
      .int()
      .min(1)
      .max(30)
      .optional()
      .describe("Soft read-only probe limit before steering pi to submit"),
    hardMaxToolCalls: z
      .number()
      .int()
      .min(2)
      .max(50)
      .optional()
      .describe("Hard probe call ceiling before aborting (defaults to maxToolCalls + 4)"),
    promptBudget: PromptBudgetConfigSchema.describe(
      "Character limits applied when rendering the router prompt",
    ),
    concurrency: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe("Maximum concurrent headless classifications (defaults to 2)"),
    images: z
      .boolean()
      .optional()
      .describe("Attach image/scanned-PDF preview blocks when the model supports images"),
  })
  .prefault({});

export const RouterConfigSchema = z
  .object({
    mode: RouterModeSchema.default("mock").describe("Active semantic router implementation (mock or pi)"),
    pi: PiRouterConfigSchema.describe("Settings for pi SDK/RPC semantic routing"),
  })
  .prefault({});

export const LearningConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe("Enable correction memory recall and rule proposal mining"),
    feedbackRecallLimit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5)
      .describe("Maximum recent correction signals recalled per Tier-2 prompt"),
    promotionThreshold: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(2)
      .describe("Positive correction count required to propose a new Tier-1 rule"),
  })
  .prefault({});

export const CacheSubtypeSchema = z.enum(CACHE_SUBTYPES);
export type CacheSubtype = z.infer<typeof CacheSubtypeSchema>;

export const CacheGovernanceConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe("Enable L2 cache audit and observation-based cleanup"),
    coldAfterDays: z
      .number()
      .int()
      .min(1)
      .max(3650)
      .default(30)
      .describe("Minimum untouched age in days before cache files become eligible to stage"),
    hotWindowDays: z
      .number()
      .int()
      .min(0)
      .max(3650)
      .default(7)
      .describe("Recent age window in days reported as hot and excluded from staging"),
    observationDays: z
      .number()
      .int()
      .min(0)
      .max(365)
      .default(7)
      .describe("Days staged cache files stay recoverable in _Trash before release is permitted"),
    bloatThresholdBytes: z
      .number()
      .int()
      .min(1)
      .default(512 * 1024 * 1024)
      .describe("Aggregate subtype byte threshold for reporting cache bloat"),
    maxScanFiles: z
      .number()
      .int()
      .min(1)
      .max(2_000_000)
      .default(250_000)
      .describe("Safety cap on files scanned during a single cache audit pass"),
    maxStageFiles: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(5_000)
      .describe("Maximum number of files moved in one cache stage operation"),
    stagingSubtypes: z
      .array(CacheSubtypeSchema)
      .default([...DEFAULT_CACHE_STAGING_SUBTYPES])
      .describe("Allowlist of cache subtypes eligible to move into observation"),
    protectedExtensions: z
      .array(z.string().min(1))
      .default([...DEFAULT_CACHE_PROTECTED_EXTENSIONS])
      .describe("Extensions always protected from cache cleanup"),
    protectedNamePatterns: z
      .array(z.string().min(1))
      .default([...DEFAULT_CACHE_PROTECTED_NAME_PATTERNS])
      .describe("Filename regexes always protected from cache cleanup"),
    protectedPathPatterns: z
      .array(z.string().min(1))
      .default([...DEFAULT_CACHE_PROTECTED_PATH_PATTERNS])
      .describe("Path regexes always protected from cache cleanup"),
    observationDir: z
      .string()
      .min(1)
      .default("cache-observation")
      .describe("Directory name inside _Trash used to stage reversible cache cleanups"),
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
  txId: z.string().min(1).describe("Ledger transaction identifier owning this observation"),
  sourceIds: z
    .array(z.string().min(1))
    .describe("Configured L2 source identifiers included in this staging run"),
  observationDir: z.string().min(1).describe("Staged directory path under _Trash/cache-observation"),
  manifestPath: z.string().min(1).optional().describe("Path to manifest.json inside observationDir"),
  createdAt: z.number().int().min(0).describe("Epoch ms when observation staging was created"),
  releaseAfter: z.number().int().min(0).describe("Epoch ms after which permanent release may be confirmed"),
  status: CacheObservationStatusSchema.describe("Lifecycle status of the staged cache observation"),
  fileCount: z.number().int().min(0).describe("Number of files quarantined in this observation"),
  totalBytes: z.number().int().min(0).describe("Total byte size quarantined in this observation"),
  releasedAt: z.number().int().min(0).optional().describe("Epoch ms when explicitly released"),
  restoredAt: z.number().int().min(0).optional().describe("Epoch ms when restored via undo"),
  notes: z.string().optional().describe("Optional summary notes or partial-failure counts"),
});

export type CacheObservationRecord = z.infer<typeof CacheObservationRecordSchema>;

export const DirectoryGovernanceSchema = z
  .object({
    enabled: z.boolean().default(true).describe("Enforce workspace depth, naming, and new-directory gates"),
    maxDepth: z
      .number()
      .int()
      .min(1)
      .max(8)
      .default(3)
      .describe("Maximum workspace depth counting Workspace itself as depth 1"),
    newDirConfidenceThreshold: z
      .number()
      .min(0)
      .max(1)
      .default(0.9)
      .describe("Confidence required before creating a proposed new subdirectory"),
    requireConfirmationForNewDirs: z
      .boolean()
      .default(true)
      .describe("Park proposed new directories in _Review until approved once by the user"),
    topLevelAllowlist: z
      .array(z.string().min(1))
      .default([...DEFAULT_DIRECTORY_TOP_LEVELS])
      .describe("Permitted top-level Workspace domains for new subdirectories"),
    synonymGroups: z
      .array(z.array(z.string().min(1).max(80)).min(2).max(20))
      .max(100)
      .default([])
      .describe("Custom synonym groups treated as duplicate sibling directory names"),
  })
  .strict()
  .prefault({});

export const AgentConfigSchema = z
  .object({
    sandbox: SandboxConfigSchema.describe("Sandbox root and permitted destination paths"),
    dryRun: z.boolean().default(false).describe("Global dry-run default unless overridden by CLI"),
    confidenceThreshold: z
      .number()
      .min(0)
      .max(1)
      .default(0.7)
      .describe("Minimum confidence required to execute without parking in _Review"),
    directoryGovernance: DirectoryGovernanceSchema.describe("Workspace directory hierarchy governance rules"),
    watcher: WatcherConfigSchema.describe("Filesystem watcher debounce and concurrency settings"),
    database: DatabaseConfigSchema.describe("SQLite ledger location and driver settings"),
    extraction: ExtractionConfigSchema.describe("Python metadata extractor settings"),
    router: RouterConfigSchema.describe("Semantic router mode and pi configuration"),
    learning: LearningConfigSchema.describe("Correction recall and rule evolution thresholds"),
    cacheGovernance: CacheGovernanceConfigSchema.describe("L2 cache audit and observation settings"),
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
    id: z.string().min(1).describe("Unique configured source identifier"),
    kind: z.enum(["l1", "l2"]).describe("l1 (active inbox move) or l2 (software directory/cache)"),
    adapter: z.string().min(1).describe("Watcher adapter identifier (e.g. generic-download, wechat)"),
    root: z.string().min(1).describe("Watched directory root path"),
    strategy: SourceStrategySchema.optional().describe("Handling strategy; defaults to adapter preset"),
    enabled: z.boolean().default(true).describe("Whether watch/scan/default audit include this source"),
    bloatThresholdBytes: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Per-source byte threshold override for cache bloat reporting"),
    role: SourceRoleSchema.optional().describe("asset, cache, or mixed classification role"),
    lifecycle: SourceLifecyclePolicySchema.optional().describe("Archival age settings for lifecycle-archive"),
    cacheGovernance: CacheGovernanceSchema.optional().describe("Per-source cache governance overrides"),
    hardlinkFallback: z
      .enum(["fail", "copy"])
      .optional()
      .describe("Fallback when cross-volume hardlink fails (fail or verified copy)"),
    software: z.string().min(1).max(120).optional().describe("Display software name shown in prompts/audits"),
    maxDepth: z
      .number()
      .int()
      .min(0)
      .max(32)
      .optional()
      .describe("Directory traversal depth (L1 defaults to 0; L2 uses adapter preset)"),
    ignoreExtensions: z.array(z.string().min(1)).default([]).describe("Extensions skipped on ingest"),
    ignoreNamePatterns: z.array(z.string()).default([]).describe("Filename regexes skipped on ingest"),
    includeExtensions: z
      .array(z.string().min(1))
      .optional()
      .describe("Declarative extension allowlist for generic third-party L2 sources"),
    includeNamePatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Declarative filename regex allowlist for third-party L2 sources"),
    ignoreDirNames: z
      .array(z.string().min(1))
      .optional()
      .describe("Directory names pruned during declarative L2 traversal"),
    ignorePathPatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Relative path regexes skipped in declarative L2 traversal"),
    minSizeBytes: z.number().int().min(0).optional().describe("Minimum file size in bytes to process"),
    maxSizeBytes: z.number().int().min(0).optional().describe("Maximum file size in bytes to process"),
  })
  .strict();

export const SourcePolicySchema = SourcePolicyShape.transform((source) => {
  const preset = adapterPreset(source.adapter);
  const strategy: SourceStrategy = source.strategy ?? preset?.defaultStrategy ?? "copy";
  const role: SourceRole = source.role ?? preset?.defaultRole ?? (source.kind === "l1" ? "asset" : "mixed");
  const lifecycle =
    source.lifecycle ?? (strategy === "lifecycle-archive" ? { ...DEFAULT_SOURCE_LIFECYCLE } : undefined);
  return {
    ...source,
    strategy,
    role,
    ...(lifecycle ? { lifecycle } : {}),
    // Keep omitted so sources without explicit overrides inherit agent.cacheGovernance dynamically.
    ...(source.cacheGovernance ? { cacheGovernance: source.cacheGovernance } : {}),
    hardlinkFallback: source.hardlinkFallback ?? "fail",
    maxDepth: source.maxDepth ?? (source.kind === "l1" ? 0 : (preset?.defaultMaxDepth ?? 3)),
  };
});

export type SourcePolicy = z.infer<typeof SourcePolicySchema>;

/** Alias kept for config files and external docs. */
export const SourceConfigSchema = SourcePolicySchema;
export type SourceConfig = SourcePolicy;

export const SourcesFileSchema = z
  .object({
    sources: z.array(SourcePolicySchema).min(1).describe("Configured L1/L2 watched source policies"),
  })
  .strict();

export type SourcesFile = z.infer<typeof SourcesFileSchema>;

export const RuleMatchSchema = z
  .object({
    extensions: z.array(z.string().min(1)).optional().describe("Matching file extensions"),
    mimePrefixes: z.array(z.string().min(1)).optional().describe("Matching MIME type prefixes"),
    namePattern: z.string().min(1).optional().describe("Case-insensitive filename regex matcher"),
    excludeNamePatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Generic filename regexes that veto this rule and fall through to Tier-2"),
    minSizeBytes: z.number().int().min(0).optional().describe("Minimum matching file size in bytes"),
    maxSizeBytes: z.number().int().min(0).optional().describe("Maximum matching file size in bytes"),
    sourceIds: z
      .array(z.string().min(1))
      .optional()
      .describe("Source identifiers scoping this rule (empty allows any source)"),
    archiveEntries: z
      .array(z.string().min(1))
      .optional()
      .describe("Tier-1.5 archive entry names matched without extraction"),
    contentPattern: z
      .string()
      .min(1)
      .optional()
      .describe("Tier-1.5 regex matched over extracted preview text"),
    excludeContentPatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Preview text regexes that veto a Tier-1.5 content match"),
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
    category: z.string().min(1).describe("Assigned classification category"),
    targetDir: z.string().min(1).describe("Relative destination directory under Workspace/**"),
    strategy: ConcreteSourceStrategySchema.optional().describe(
      "Optional strategy override (L2 policy still wins)",
    ),
    renameTemplate: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Deterministic filename template ({name}/{stem}/{ext}/{date}/{year}/{month}/{day}/{category})",
      ),
    confidence: z.number().min(0).max(1).default(1).describe("Confidence assigned when rule matches"),
  })
  .strict();

export const RuleConfigSchema = z
  .object({
    id: z.string().min(1).describe("Unique kebab-case rule identifier"),
    description: z.string().optional().describe("Human summary of the rule's purpose"),
    enabled: z.boolean().default(true).describe("Whether rule participates in Tier-1/1.5 matching"),
    priority: z
      .number()
      .int()
      .min(-1_000)
      .max(1_000)
      .optional()
      .describe("Evaluation priority (higher first; ties keep YAML order)"),
    match: RuleMatchSchema.describe("Match predicates evaluated against file profile"),
    action: RuleActionSchema.describe("Target directory, category, and optional rename/strategy"),
  })
  .strict();

export type RuleConfig = z.infer<typeof RuleConfigSchema>;

export const RulesFileSchema = z
  .object({
    rules: z.array(RuleConfigSchema).describe("Ordered Tier-1 / Tier-1.5 rules"),
  })
  .strict();

export type RulesFile = z.infer<typeof RulesFileSchema>;

export const FileEventSchema = z.object({
  id: z.string().min(1).describe("Unique filesystem event identifier"),
  path: z.string().min(1).describe("Resolved source file or directory path"),
  sourceId: z.string().min(1).describe("Originating SourcePolicy identifier"),
  adapterId: z.string().min(1).describe("Adapter identifier that emitted this event"),
  entryType: z
    .enum(["file", "directory"])
    .default("file")
    .describe("Whether entry is a file or directory bundle"),
  companionPaths: z
    .array(z.string().min(1))
    .optional()
    .describe("Companion files/folders moved together atomically (e.g. .html + _files)"),
  size: z.number().int().min(0).describe("Entry byte size at detection"),
  mtimeMs: z.number().min(0).describe("Entry mtime in epoch ms at detection"),
  detectedAt: z.number().int().min(0).describe("Epoch ms when stability wait completed"),
  stable: z.boolean().default(true).describe("Whether the entry passed stability checks"),
  sourceContext: SourceContextSchema.optional().describe("Adapter-derived provenance and lifecycle metadata"),
});

export type FileEvent = z.infer<typeof FileEventSchema>;

export const FileProfileSchema = z.object({
  path: z.string().min(1).describe("Absolute path of inspected entry"),
  name: z.string().min(1).describe("Basename including extension"),
  ext: z.string().describe("Lowercase extension including leading dot or empty string"),
  mime: z.string().min(1).describe("Detected or inferred MIME type"),
  entryType: z.enum(["file", "directory"]).optional().describe("Entry kind (file or directory)"),
  companionPaths: z.array(z.string().min(1)).optional().describe("Bound companion sidecar paths"),
  size: z.number().int().min(0).describe("Entry size in bytes"),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe("SHA-256 content or directory manifest digest"),
  textPreview: z.string().default("").describe("Truncated UTF-8/extracted text preview"),
  metadata: z.record(z.string(), z.unknown()).default({}).describe("Structured parser and sniffer metadata"),
  warnings: z.array(z.string()).default([]).describe("Non-fatal extraction or safety warnings"),
  sourceContext: SourceContextSchema.optional().describe("Adapter-derived ownership and lifecycle metadata"),
});

export type FileProfile = z.infer<typeof FileProfileSchema>;

/** Router directory map entry summarizing direct child counts and sample filenames. */
export const DirectorySnapshotSchema = z.object({
  path: z.string().min(1).describe("POSIX path relative to sandbox root under Workspace"),
  fileCount: z.number().int().min(0).describe("Direct file count (excluding nested subdirectories)"),
  sampleFiles: z.array(z.string()).default([]).describe("Representative direct filenames inside directory"),
});

export type DirectorySnapshot = z.infer<typeof DirectorySnapshotSchema>;

export const ActionPlanSchema = z.object({
  sourcePath: z.string().min(1).describe("Absolute path of source entry to route"),
  targetDir: z.string().min(1).describe("Proposed relative directory under Workspace or _Review"),
  targetName: z.string().min(1).optional().describe("Optional sanitized destination filename"),
  category: z.string().min(1).describe("Semantic or rule category label"),
  confidence: z.number().min(0).max(1).describe("Normalized decision confidence [0, 1]"),
  strategy: ConcreteSourceStrategySchema.describe("Concrete execution strategy after source policy gates"),
  reasons: z.array(z.string()).default([]).describe("Concise explanation clauses recorded in ledger"),
  ruleId: z.string().min(1).optional().describe("Matched Tier-1 / Tier-1.5 rule identifier"),
  tags: z.array(z.string()).default([]).describe("Searchable tags stored in the ledger"),
  review: z.boolean().default(false).describe("True when routed to _Review for human confirmation"),
  isNewDir: z
    .boolean()
    .optional()
    .describe("Whether destination creates a new directory (verified by pipeline)"),
  suggestedNewDir: z
    .string()
    .min(1)
    .optional()
    .describe("Proposed new Workspace subdir saved as suggestedDir when parked in _Review"),
  router: z.enum(["rule", "mock", "pi", "fallback"]).describe("Decision maker identifier"),
  tier: z
    .union([z.literal(1), z.literal(1.5), z.literal(2)])
    .optional()
    .describe("Pipeline tier that produced plan"),
  metrics: z
    .object({
      inputTokens: z.number().int().min(0).optional().describe("LLM prompt input token count"),
      outputTokens: z.number().int().min(0).optional().describe("LLM completion token count"),
      cacheReadTokens: z.number().int().min(0).optional().describe("Prompt cache read tokens"),
      cacheWriteTokens: z.number().int().min(0).optional().describe("Prompt cache write tokens"),
      totalTokens: z.number().int().min(0).optional().describe("Total tokens consumed"),
      costUsd: z.number().min(0).optional().describe("Estimated USD cost reported by runtime"),
      toolCalls: z.number().int().min(0).optional().describe("Number of router probe tool invocations"),
      latencyMs: z.number().int().min(0).optional().describe("Routing elapsed wall time in ms"),
    })
    .optional()
    .describe("Optional Tier-2 LLM token, cost, tool-call, and latency telemetry"),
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
  seq: z.number().int().min(0).describe("Zero-based operation sequence index within transaction"),
  type: OperationTypeSchema.describe("Filesystem operation kind executed by fs-guard"),
  strategy: ConcreteSourceStrategySchema.describe("Effective strategy governing this operation"),
  status: OperationStatusSchema.describe("Execution lifecycle state of operation"),
  srcPath: z.string().min(1).optional().describe("Resolved source path before operation"),
  dstPath: z.string().min(1).optional().describe("Resolved destination or _Trash path after operation"),
  hashBefore: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("SHA-256 digest verified before mutation"),
  hashAfter: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("SHA-256 digest verified after mutation"),
  error: z.string().optional().describe("Failure message if operation failed"),
  createdAt: z.number().int().min(0).describe("Operation creation epoch ms"),
});

export type OperationRecord = z.infer<typeof OperationRecordSchema>;

export const TransactionStatusSchema = z.enum(["planned", "pending", "applied", "failed", "undone"]);
export type TransactionStatus = z.infer<typeof TransactionStatusSchema>;

export const TransactionRecordSchema = z.object({
  txId: z.string().min(1).describe("Unique ledger transaction identifier"),
  createdAt: z.number().int().min(0).describe("Transaction start timestamp in epoch ms"),
  status: TransactionStatusSchema.describe("Overall transaction status"),
  dryRun: z.boolean().describe("True when planned only without disk mutation"),
  sourceId: z.string().min(1).optional().describe("Configured source id that originated the file"),
  adapterId: z.string().min(1).optional().describe("Adapter id that observed the entry"),
  confidence: z.number().min(0).max(1).optional().describe("Decision confidence recorded at execution"),
  ruleId: z.string().min(1).optional().describe("Matched Tier-1 / Tier-1.5 rule id"),
  notes: z.string().optional().describe("Decision reasons, fallback notes, or failure diagnostics"),
  category: z.string().min(1).optional().describe("Classification category label"),
  tags: z.array(z.string()).optional().describe("Indexed search tags"),
  summary: z.string().optional().describe("Short generated summary stored for ledger search"),
  originalName: z.string().min(1).optional().describe("Original filename prior to semantic rename"),
  mime: z.string().min(1).optional().describe("Detected MIME type"),
  router: z.enum(["rule", "mock", "pi", "fallback"]).optional().describe("Router that generated the plan"),
  textPreview: z.string().optional().describe("Truncated extracted text preview stored in ledger"),
  targetDir: z.string().min(1).optional().describe("Relative target directory inside sandbox"),
  suggestedDir: z.string().min(1).optional().describe("Suggested Workspace directory for _Review resolution"),
  suggestedName: z
    .string()
    .min(1)
    .optional()
    .describe("Suggested renamed filename when approved from _Review"),
  review: z.boolean().optional().describe("True when queued in _Review awaiting resolution"),
  resolvedAt: z.number().int().min(0).optional().describe("Epoch ms when a _Review item was resolved"),
  resolution: z.enum(["approved", "moved", "undone"]).optional().describe("How a _Review item was resolved"),
  resolutionTxId: z.string().min(1).optional().describe("Child transaction id created by resolving _Review"),
  operations: z.array(OperationRecordSchema).describe("Ordered atomic operations in this transaction"),
  undoneAt: z.number().int().min(0).optional().describe("Epoch ms when transaction was undone"),
  tier: z
    .union([z.literal(0), z.literal(1), z.literal(1.5), z.literal(2)])
    .optional()
    .describe("Pipeline tier (0..2)"),
  inputTokens: z.number().int().min(0).optional().describe("Prompt input tokens billed"),
  outputTokens: z.number().int().min(0).optional().describe("Completion tokens billed"),
  cacheReadTokens: z.number().int().min(0).optional().describe("Prompt cache read tokens"),
  costUsd: z.number().min(0).optional().describe("Reported USD inference cost"),
  toolCalls: z.number().int().min(0).optional().describe("Probe tool calls executed during routing"),
  latencyMs: z.number().int().min(0).optional().describe("Routing latency in milliseconds"),
  sourceContext: SourceContextSchema.optional().describe(
    "Adapter provenance evidence stored alongside files",
  ),
});

export type TransactionRecord = z.infer<typeof TransactionRecordSchema>;

export const FeedbackKindSchema = z.enum(["undo", "review_resolve", "manual_move", "override"]);
export type FeedbackKind = z.infer<typeof FeedbackKindSchema>;

/** Correction or undo signal logged in `feedback_events` (undo carries no positive target). */
export const FeedbackEventSchema = z.object({
  id: z.number().int().positive().optional().describe("Auto-incremented feedback row id"),
  createdAt: z.number().int().min(0).describe("Feedback timestamp in epoch ms"),
  kind: FeedbackKindSchema.describe("Signal kind (undo is negative; others are positive corrections)"),
  txId: z.string().min(1).optional().describe("Related transaction id"),
  sourceId: z.string().min(1).optional().describe("Related source id"),
  fileName: z.string().min(1).describe("Original file basename"),
  fileExt: z.string().describe("File extension with leading dot or empty"),
  mime: z.string().min(1).describe("File MIME type"),
  size: z.number().int().min(0).optional().describe("File size in bytes"),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("File content SHA-256"),
  predictedDir: z.string().optional().describe("Originally proposed relative sandbox directory"),
  predictedPath: z.string().optional().describe("Originally proposed absolute path"),
  correctedDir: z.string().optional().describe("User-corrected relative Workspace directory"),
  correctedPath: z.string().optional().describe("User-corrected absolute path"),
  category: z.string().min(1).optional().describe("Corrected classification category"),
  tags: z.array(z.string()).optional().describe("Associated feedback tags"),
  summary: z.string().optional().describe("Excerpt summary used for correction matching"),
  reason: z.string().optional().describe("User-provided rationale for undo or override"),
});

export type FeedbackEvent = z.infer<typeof FeedbackEventSchema>;

export const PreferenceRecordSchema = z.object({
  id: z.number().int().positive().describe("Primary key id in preferences table"),
  signature: z.string().min(1).describe("Normalized ext+mime+correctedDir deduplication key"),
  fileExt: z.string().describe("Matched lowercase file extension"),
  mime: z.string().min(1).describe("Matched MIME type"),
  correctedDir: z.string().min(1).describe("Destination directory promoted by positive feedback"),
  category: z.string().min(1).optional().describe("Destination category label"),
  sampleCount: z.number().int().min(1).describe("Accumulated positive correction sample count"),
  firstSeenAt: z.number().int().min(0).describe("First positive sample timestamp in epoch ms"),
  lastSeenAt: z.number().int().min(0).describe("Most recent positive sample timestamp in epoch ms"),
  proposedAt: z.number().int().min(0).optional().describe("Epoch ms when drafted into rules.proposed.yaml"),
  lastEvaluatedCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Sample count last evaluated by pattern analyzer"),
});

export type PreferenceRecord = z.infer<typeof PreferenceRecordSchema>;
