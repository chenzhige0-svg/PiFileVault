import { z } from "zod";

/** File handling strategy. L2 adapters should never default to `move`. */
export const SourceStrategySchema = z.enum(["move", "copy", "hardlink", "index-only"]);
export type SourceStrategy = z.infer<typeof SourceStrategySchema>;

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
  })
  .strict();

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type WatcherConfig = z.infer<typeof WatcherConfigSchema>;
export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;
export type ExtractionConfig = z.infer<typeof ExtractionConfigSchema>;
export type PiRouterConfig = z.infer<typeof PiRouterConfigSchema>;
export type LearningConfig = z.infer<typeof LearningConfigSchema>;
export type DirectoryGovernanceConfig = z.infer<typeof DirectoryGovernanceSchema>;

const SourcePolicyShape = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["l1", "l2"]),
    adapter: z.string().min(1),
    root: z.string().min(1),
    strategy: SourceStrategySchema.default("copy"),
    enabled: z.boolean().default(true),
    /**
     * L1 defaults to 0 (top-level files only). Until directory-level
     * transactions exist, recursively moving files out of an extracted folder
     * would dismantle it. L2 sources keep the historical depth of 3.
     */
    maxDepth: z.number().int().min(0).max(32).optional(),
    ignoreExtensions: z.array(z.string().min(1)).default([]),
    ignoreNamePatterns: z.array(z.string()).default([]),
  })
  .strict();

export const SourcePolicySchema = SourcePolicyShape.transform((source) => ({
  ...source,
  maxDepth: source.maxDepth ?? (source.kind === "l1" ? 0 : 3),
}));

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
          match.sourceIds?.length,
      ),
    { message: "A rule match needs at least one matcher" },
  );

export const RuleActionSchema = z
  .object({
    category: z.string().min(1),
    targetDir: z.string().min(1),
    strategy: SourceStrategySchema.optional(),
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
  size: z.number().int().min(0),
  mtimeMs: z.number().min(0),
  detectedAt: z.number().int().min(0),
  stable: z.boolean().default(true),
});

export type FileEvent = z.infer<typeof FileEventSchema>;

export const FileProfileSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  ext: z.string(),
  mime: z.string().min(1),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  textPreview: z.string().default(""),
  metadata: z.record(z.string(), z.unknown()).default({}),
  warnings: z.array(z.string()).default([]),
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
  strategy: SourceStrategySchema,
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
});

export type ActionPlan = z.infer<typeof ActionPlanSchema>;

export const OperationTypeSchema = z.enum(["move", "copy", "hardlink", "soft-delete", "index"]);
export type OperationType = z.infer<typeof OperationTypeSchema>;

export const OperationStatusSchema = z.enum(["pending", "done", "failed", "undone"]);
export type OperationStatus = z.infer<typeof OperationStatusSchema>;

export const OperationRecordSchema = z.object({
  seq: z.number().int().min(0),
  type: OperationTypeSchema,
  strategy: SourceStrategySchema,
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
  review: z.boolean().optional(),
  resolvedAt: z.number().int().min(0).optional(),
  resolution: z.enum(["approved", "moved", "undone"]).optional(),
  resolutionTxId: z.string().min(1).optional(),
  operations: z.array(OperationRecordSchema),
  undoneAt: z.number().int().min(0).optional(),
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
});

export type PreferenceRecord = z.infer<typeof PreferenceRecordSchema>;
