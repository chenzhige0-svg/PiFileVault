import { z } from "zod";
import {
  ActionPlanSchema,
  AgentConfigSchema,
  CacheGovernanceSchema,
  ConcreteSourceStrategySchema,
  DEFAULT_DIRECTORY_TOP_LEVELS,
  FeedbackEventSchema,
  FeedbackKindSchema,
  FileProfileSchema,
  PreferenceRecordSchema,
  PROTECTED_CONFIG_FIELDS,
  RouterModeSchema,
  RuleActionSchema,
  RuleConfigSchema,
  RuleMatchSchema,
  SourceContextSchema,
  SourceLifecyclePolicySchema,
  SourcePolicyShape,
  SourceRoleSchema,
  SourceStrategySchema,
  TransactionRecordSchema,
  TransactionStatusSchema,
} from "@pifv/shared";

import { CopilotApprovalRequestSchema, CopilotSessionStatusSchema } from "./events.js";
import { PaginationQuerySchema } from "./envelope.js";

// ---------------------------------------------------------------------------
// Core domain DTO schemas (all JSON-Schema-safe without .transform())
// ---------------------------------------------------------------------------

export const SourcePolicyOutputSchema = SourcePolicyShape.extend({
  strategy: SourceStrategySchema,
  role: SourceRoleSchema,
  hardlinkFallback: z.enum(["fail", "copy"]),
  maxDepth: z.number().int().min(0).max(32),
});

export type SourcePolicyDto = z.infer<typeof SourcePolicyOutputSchema>;

export const SourceRootStatusSchema = z.enum(["ok", "missing", "not-directory", "error"]);

export const SourceSummarySchema = SourcePolicyOutputSchema.extend({
  rootStatus: SourceRootStatusSchema,
  rootError: z.string().optional(),
});

export type SourceSummary = z.infer<typeof SourceSummarySchema>;

export const FileIndexRowSchema = z.object({
  id: z.number().int().positive(),
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(0),
  mime: z.string().min(1),
  ext: z.string(),
  category: z.string().optional(),
  tags: z.array(z.string()),
  summary: z.string().optional(),
  originalName: z.string().optional(),
  firstSeenAt: z.number().int().min(0),
  lastSeenAt: z.number().int().min(0),
  lastTxId: z.string().optional(),
  sourceId: z.string().optional(),
  sourcePath: z.string().optional(),
  sourceContext: SourceContextSchema.optional(),
});

export type FileIndexRowDto = z.infer<typeof FileIndexRowSchema>;

export const TaskQueueStatusSchema = z.enum(["pending", "done", "failed"]);

export const TaskQueueEntrySchema = z.object({
  id: z.number().int().positive(),
  path: z.string().min(1),
  sourceId: z.string(),
  status: TaskQueueStatusSchema,
  attempts: z.number().int().min(0),
  lastError: z.string().optional(),
  nextRetryAt: z.number().int().min(0).optional(),
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
});

export type TaskQueueEntryDto = z.infer<typeof TaskQueueEntrySchema>;

export const QueueStatsSchema = z.object({
  pending: z.number().int().min(0),
  done: z.number().int().min(0),
  failed: z.number().int().min(0),
});

export const LedgerStatsSchema = z.object({
  files: z.number().int().min(0),
  transactions: z.number().int().min(0),
  appliedTransactions: z.number().int().min(0),
  undoneTransactions: z.number().int().min(0),
  operations: z.number().int().min(0),
  feedback: z.number().int().min(0),
  preferences: z.number().int().min(0),
});

export const ObservabilityStatsSchema = z.object({
  tierCounts: z.object({
    tier0: z.number().int().min(0),
    tier1: z.number().int().min(0),
    tier1_5: z.number().int().min(0),
    tier2: z.number().int().min(0),
  }),
  tier1InterceptionRate: z.number().min(0).max(1),
  totalTokens: z.object({
    input: z.number().int().min(0),
    output: z.number().int().min(0),
    cacheRead: z.number().int().min(0),
  }),
  totalCostUsd: z.number().min(0),
  totalToolCalls: z.number().int().min(0),
  avgLatencyMs: z.number().min(0),
  topCostBuckets: z.array(
    z.object({
      fileExt: z.string(),
      targetDir: z.string(),
      count: z.number().int().min(0),
      totalTokens: z.number().int().min(0),
      costUsd: z.number().min(0),
      toolCalls: z.number().int().min(0),
      avgLatencyMs: z.number().min(0),
    }),
  ),
});

// ---------------------------------------------------------------------------
// System, Health, Auth, Watcher & Sandbox
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  version: z.string().min(1),
  time: z.number().int().min(0),
  authRequired: z.boolean(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const StreamTicketScopeSchema = z.enum(["events", "file-preview"]);

export const StreamTicketRequestSchema = z.object({
  scope: StreamTicketScopeSchema,
  fileId: z.coerce.number().int().positive().optional(),
});

export const StreamTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  scope: StreamTicketScopeSchema,
  fileId: z.number().int().positive().optional(),
  expiresAt: z.number().int().min(0),
  expiresInSeconds: z.number().int().positive(),
});

export const WatcherStatusSchema = z.object({
  running: z.boolean(),
  startedAt: z.number().int().min(0).optional(),
  watchedRoots: z.array(z.string()),
  dryRun: z.boolean(),
  processedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  lastEventAt: z.number().int().min(0).optional(),
  lastError: z.string().optional(),
});

export const WatcherStartRequestSchema = z
  .object({
    dryRun: z.boolean().optional(),
  })
  .default({});

export const StatusResponseSchema = z.object({
  repoRoot: z.string(),
  configDir: z.string(),
  sandboxRoot: z.string(),
  allowedRoots: z.array(z.string()),
  workspaceDir: z.string(),
  reviewDir: z.string(),
  trashDir: z.string(),
  dryRun: z.boolean(),
  confidenceThreshold: z.number(),
  directoryGovernance: AgentConfigSchema.shape.directoryGovernance,
  router: RouterModeSchema,
  learning: AgentConfigSchema.shape.learning,
  database: z.string(),
  driver: z.enum(["better-sqlite3", "node-sqlite"]),
  stats: LedgerStatsSchema,
  observability: ObservabilityStatsSchema,
  queue: QueueStatsSchema,
  watcher: WatcherStatusSchema,
  sources: z.array(SourceSummarySchema),
  pendingReviewsCount: z.number().int().min(0),
  recentTransactions: z.array(TransactionRecordSchema),
  recentFiles: z.array(FileIndexRowSchema),
});

export const SandboxInitResponseSchema = z.object({
  root: z.string(),
  created: z.array(z.string()),
  allowedRoots: z.array(z.string()),
});

export const PromotedRuleSchema = z.object({
  signature: z.string(),
  ruleId: z.string(),
  file: z.string(),
  targetDir: z.string(),
  sampleCount: z.number().int().min(1),
  sampleFileNames: z.array(z.string()),
});

export const ReconcileChangeSchema = z.object({
  kind: z.enum(["review_moved", "workspace_moved", "review_trashed", "index_pruned"]),
  from: z.string(),
  to: z.string().optional(),
  txId: z.string().optional(),
});

export const ReconcileReportSchema = z.object({
  dryRun: z.boolean(),
  changes: z.array(ReconcileChangeSchema),
  promoted: z.array(PromotedRuleSchema),
});

export const SandboxSyncRequestSchema = z
  .object({
    dryRun: z.boolean().optional(),
    promote: z.boolean().optional(),
    sourcePaths: z.array(z.string().min(1)).optional(),
  })
  .default({});

// ---------------------------------------------------------------------------
// Process, Scans, Jobs, Plans
// ---------------------------------------------------------------------------

export const ProcessFileRequestSchema = z.object({
  path: z.string().min(1),
  sourceId: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
  routerMode: RouterModeSchema.optional(),
});

export const PipelineResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("skipped"),
    tier: z.literal(0),
    reason: z.string(),
    policy: SourcePolicyOutputSchema,
    profile: FileProfileSchema.optional(),
  }),
  z.object({
    status: z.enum(["planned", "applied"]),
    tier: z.union([z.literal(0), z.literal(1), z.literal(1.5), z.literal(2)]),
    policy: SourcePolicyOutputSchema,
    profile: FileProfileSchema,
    plan: ActionPlanSchema,
    targetPath: z.string().nullable(),
    record: TransactionRecordSchema,
  }),
]);

export const StartScanRequestSchema = z
  .object({
    dir: z.string().min(1).optional(),
    sourceId: z.string().min(1).optional(),
    dryRun: z.boolean().optional(),
    concurrency: z.number().int().min(1).max(8).optional(),
    maxFiles: z.number().int().min(1).max(1_000_000).optional(),
  })
  .refine((value) => Boolean(value.dir || value.sourceId), {
    message: "Either dir or sourceId is required",
  });

export const ScanOutcomeSchema = z.object({
  file: z.string(),
  status: z.enum(["applied", "planned", "skipped", "failed", "ignored"]),
  reason: z.string().optional(),
  result: PipelineResultSchema.optional(),
  error: z.string().optional(),
});

export const ScanCountsSchema = z.object({
  applied: z.number().int().min(0),
  planned: z.number().int().min(0),
  skipped: z.number().int().min(0),
  failed: z.number().int().min(0),
});

export const ScanDirectoryReportSchema = z.object({
  dir: z.string(),
  sourceId: z.string(),
  total: z.number().int().min(0),
  processed: z.number().int().min(0),
  aborted: z.boolean(),
  truncated: z.boolean(),
  skippedSymlinks: z.number().int().min(0),
  traversalErrors: z.array(
    z.object({
      path: z.string(),
      message: z.string(),
    }),
  ),
  counts: ScanCountsSchema,
  results: z.array(ScanOutcomeSchema),
});

export const JobStatusSchema = z.enum(["queued", "running", "completed", "failed", "cancelled"]);

export const JobRecordSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("scan"),
  status: JobStatusSchema,
  createdAt: z.number().int().min(0),
  startedAt: z.number().int().min(0).optional(),
  finishedAt: z.number().int().min(0).optional(),
  dir: z.string(),
  sourceId: z.string().optional(),
  dryRun: z.boolean(),
  total: z.number().int().min(0),
  processed: z.number().int().min(0),
  completed: z.number().int().min(0),
  currentFile: z.string().optional(),
  counts: ScanCountsSchema,
  report: ScanDirectoryReportSchema.optional(),
  error: z.string().optional(),
});

export const PlannedFileSchema = z.object({
  sourcePath: z.string().min(1),
  profile: FileProfileSchema,
  plan: ActionPlanSchema,
  policy: SourcePolicyOutputSchema,
  targetPath: z.string().min(1),
  sourceSize: z.number().int().min(0),
  sourceMtimeMs: z.number().min(0),
  appliedTxId: z.string().min(1).optional(),
  failure: z.string().optional(),
});

export const SkippedFileSchema = z.object({
  sourcePath: z.string().min(1),
  reason: z.string(),
});

export const StoredPlanSchema = z.object({
  id: z.string().min(1),
  createdAt: z.number().int().min(0),
  routerMode: RouterModeSchema,
  files: z.array(PlannedFileSchema),
  skipped: z.array(SkippedFileSchema),
  applied: z.boolean(),
});

export const CreatePlanRequestSchema = z
  .object({
    paths: z.array(z.string().min(1)).min(1).max(200).optional(),
    dir: z.string().min(1).optional(),
    sourceId: z.string().min(1).optional(),
    routerMode: RouterModeSchema.optional(),
  })
  .refine((value) => Boolean(value.paths?.length || value.dir), {
    message: "Either paths or dir is required",
  });

export const PatchPlanItemRequestSchema = z.object({
  sourcePath: z.string().min(1),
  targetDir: z.string().min(1),
  targetName: z.string().min(1).optional(),
  reason: z.string().min(1).max(500),
});

export const PatchPlanItemResponseSchema = z.object({
  plan: StoredPlanSchema,
  entry: PlannedFileSchema,
  previousDir: z.string(),
  previousPath: z.string(),
  feedback: FeedbackEventSchema,
});

export const ApplyPlanRequestSchema = z
  .object({
    sourcePaths: z.array(z.string().min(1)).optional(),
  })
  .default({});

export const ApplyPlanResponseSchema = z.object({
  plan: StoredPlanSchema,
  applied: z.array(
    z.object({
      sourcePath: z.string(),
      txId: z.string(),
      targetPath: z.string(),
    }),
  ),
  failed: z.array(
    z.object({
      sourcePath: z.string(),
      error: z.string(),
    }),
  ),
  skipped: z.array(
    z.object({
      sourcePath: z.string(),
      reason: z.string(),
    }),
  ),
});

export const DeletePlanResponseSchema = z.object({
  id: z.string().min(1),
  deleted: z.boolean(),
});

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

export const ReviewItemSchema = z.object({
  txId: z.string().min(1),
  createdAt: z.number().int().min(0),
  currentPath: z.string().min(1),
  exists: z.boolean(),
  originalName: z.string().min(1),
  suggestedName: z.string().optional(),
  mime: z.string().min(1),
  category: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  suggestedDir: z.string().optional(),
  suggestedPath: z.string().optional(),
  notes: z.string().optional(),
  tags: z.array(z.string()),
});

export const ReviewResolveRequestSchema = z
  .object({
    targetName: z.string().min(1).optional(),
    restoreName: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .default({});

export const ReviewMoveRequestSchema = z.object({
  toDir: z.string().min(1),
  targetName: z.string().min(1).optional(),
  restoreName: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

export const ReviewBatchRequestSchema = z.object({
  suggestedDir: z.string().min(1),
  toDir: z.string().min(1).optional(),
  targetName: z.string().min(1).optional(),
  restoreName: z.boolean().optional(),
  reason: z.string().max(500).optional(),
});

export const ReviewResolutionSchema = z.object({
  originalTxId: z.string().min(1),
  resolution: z.enum(["approved", "moved"]),
  txId: z.string().min(1).optional(),
  targetPath: z.string().min(1),
  feedback: FeedbackEventSchema,
  promoted: z.array(PromotedRuleSchema),
  promotionError: z.string().optional(),
});

export const BatchReviewApprovalResultSchema = z.object({
  suggestedDir: z.string().min(1),
  matched: z.number().int().min(0),
  resolved: z.array(ReviewResolutionSchema),
  failures: z.array(
    z.object({
      txId: z.string(),
      error: z.string(),
    }),
  ),
});

// ---------------------------------------------------------------------------
// Vault & Files
// ---------------------------------------------------------------------------

export const VaultTreeQuerySchema = z.object({
  maxDepth: z.coerce.number().int().min(1).max(8).default(4),
  includeFiles: z
    .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
    .optional()
    .transform((value) => value === true || value === "true" || value === "1"),
});

export const VaultTreeQueryInputSchema = z.object({
  maxDepth: z.coerce.number().int().min(1).max(8).default(4),
  includeFiles: z.union([z.boolean(), z.enum(["true", "false", "1", "0"])]).optional(),
});

export interface VaultTreeNode {
  name: string;
  path: string;
  kind: "directory" | "file";
  fileCount?: number;
  size?: number;
  children?: VaultTreeNode[];
}

export const VaultTreeNodeSchema: z.ZodType<VaultTreeNode> = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["directory", "file"]),
  fileCount: z.number().int().min(0).optional(),
  size: z.number().int().min(0).optional(),
  get children() {
    return z.array(VaultTreeNodeSchema).optional();
  },
});

export const VaultTreeResponseSchema = z.object({
  sandboxRoot: z.string(),
  workspaceDir: z.string(),
  reviewDir: z.string(),
  trashDir: z.string(),
  nodes: z.array(VaultTreeNodeSchema),
});

export const FilesQuerySchema = PaginationQuerySchema.extend({
  query: z.string().optional(),
  extension: z.string().optional(),
  category: z.string().optional(),
  dirPrefix: z.string().optional(),
  sourceId: z.string().optional(),
});

export const FilePreviewQuerySchema = z.object({
  raw: z.enum(["0", "1", "true", "false"]).optional(),
  maxBytes: z.coerce.number().int().min(1).max(2_000_000).default(200_000),
  ticket: z.string().min(1).optional(),
});

export const FilePreviewResponseSchema = z.object({
  file: FileIndexRowSchema,
  previewType: z.enum(["text", "binary", "unsupported"]),
  mime: z.string().min(1),
  size: z.number().int().min(0),
  truncated: z.boolean(),
  text: z.string().optional(),
  rawUrl: z.string().min(1),
});

export const MoveFileRequestSchema = z.object({
  toDir: z.string().min(1),
  targetName: z.string().min(1).optional(),
  reason: z.string().max(500).optional(),
});

export const MoveFileResponseSchema = z.object({
  file: FileIndexRowSchema,
  record: TransactionRecordSchema,
  targetPath: z.string().nullable(),
  feedback: FeedbackEventSchema.optional(),
  promoted: z.array(PromotedRuleSchema),
});

// ---------------------------------------------------------------------------
// Transactions & Queue
// ---------------------------------------------------------------------------

export const TransactionsQuerySchema = PaginationQuerySchema.extend({
  status: TransactionStatusSchema.optional(),
  review: z.enum(["true", "false", "1", "0"]).optional(),
  sourceId: z.string().optional(),
  router: z.enum(["rule", "mock", "pi", "fallback"]).optional(),
  query: z.string().optional(),
});

export const UndoRequestSchema = z
  .object({
    reason: z.string().max(500).optional(),
  })
  .default({});

export const UndoResultSchema = z.object({
  record: TransactionRecordSchema,
  restored: z.array(z.string()),
  trashed: z.array(z.string()),
  feedback: z.array(FeedbackEventSchema),
});

export const QueueFailedQuerySchema = PaginationQuerySchema.extend({
  status: TaskQueueStatusSchema.optional(),
});

export const QueueRetryRequestSchema = z
  .object({
    taskIds: z.array(z.coerce.number().int().positive()).optional(),
    dryRun: z.boolean().optional(),
  })
  .default({});

export const QueueRetryResponseSchema = z.object({
  requeued: z.number().int().min(0),
  processed: z.number().int().min(0),
  outcomes: z.array(
    z.object({
      path: z.string(),
      sourceId: z.string(),
      status: z.enum(["retried", "removed", "failed"]),
      txId: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
});

export const QueueTaskDeleteResponseSchema = z.object({
  id: z.number().int().positive(),
  deleted: z.boolean(),
});

// ---------------------------------------------------------------------------
// Rules, Evolution & Learning
// ---------------------------------------------------------------------------

export const RulesListResponseSchema = z.object({
  activeFile: z.string(),
  proposedFile: z.string(),
  active: z.array(RuleConfigSchema),
  proposed: z.array(RuleConfigSchema),
});

export const CreateProposedRuleRequestSchema = RuleConfigSchema;

export const DeleteProposedRuleResponseSchema = z.object({
  ruleId: z.string().min(1),
  removed: z.boolean(),
  remaining: z.array(RuleConfigSchema),
});

export const UpdateActiveRuleRequestSchema = z
  .object({
    description: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
    priority: z.number().int().min(-1_000).max(1_000).nullable().optional(),
    match: RuleMatchSchema.optional(),
    action: RuleActionSchema.optional(),
    sourceIds: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const UpdateActiveRuleResponseSchema = z.object({
  file: z.string(),
  rule: RuleConfigSchema,
  rules: z.array(RuleConfigSchema),
});

export const AnalyzeRulesRequestSchema = z
  .object({
    minSamples: z.number().int().min(1).max(100).optional(),
    sampleLimit: z.number().int().min(10).max(10_000).optional(),
    preferenceLimit: z.number().int().min(10).max(1_000).optional(),
    writeCandidates: z.boolean().optional(),
    includeBroad: z.boolean().optional(),
  })
  .default({});

export const PatternCandidateSchema = z.object({
  key: z.string(),
  source: z.enum(["correction", "tier2"]),
  ruleId: z.string(),
  description: z.string(),
  targetDir: z.string(),
  category: z.string(),
  sampleCount: z.number().int().min(1),
  sampleFileNames: z.array(z.string()),
  fileExt: z.string(),
  mime: z.string(),
  namePattern: z.string().optional(),
  sourceIds: z.array(z.string()).optional(),
  strategy: SourceStrategySchema.optional(),
  broad: z.boolean(),
  reasons: z.array(z.string()),
  alreadyProposed: z.boolean(),
  totalTokens: z.number().optional(),
  costUsd: z.number().optional(),
  avgToolCalls: z.number().optional(),
});

export const PatternAnalysisSchema = z.object({
  examined: z.object({
    corrections: z.number().int().min(0),
    tier2Decisions: z.number().int().min(0),
  }),
  corrections: z.array(PatternCandidateSchema),
  tier2: z.array(PatternCandidateSchema),
  candidates: z.array(PatternCandidateSchema),
});

export const WriteCandidatesResultSchema = z.object({
  written: z.array(
    z.object({
      candidate: PatternCandidateSchema,
      ruleId: z.string(),
      file: z.string(),
    }),
  ),
  skipped: z.array(
    z.object({
      ruleId: z.string(),
      reason: z.string(),
    }),
  ),
});

export const AnalyzeRulesResponseSchema = z.object({
  analysis: PatternAnalysisSchema,
  candidatesResult: WriteCandidatesResultSchema.optional(),
});

export const TestRulesRequestSchema = z
  .object({
    sampleLimit: z.number().int().min(10).max(10_000).optional(),
  })
  .default({});

export const ReplayConflictSchema = z.object({
  sampleName: z.string(),
  expectedDir: z.string(),
  activeRuleId: z.string(),
  activeTargetDir: z.string(),
  proposedRuleId: z.string(),
  proposedTargetDir: z.string(),
  kind: z.enum(["shadowed", "undo-regression"]).optional(),
});

export const ProposalReplaySchema = z.object({
  ruleId: z.string(),
  targetDir: z.string(),
  matchedSamples: z.number().int().min(0),
  newHits: z.number().int().min(0),
  redundant: z.number().int().min(0),
  shadowed: z.number().int().min(0),
  undoConflicts: z.number().int().min(0).optional(),
  expectedMatches: z.number().int().min(0),
  expectedMismatches: z.number().int().min(0),
  conflicts: z.array(ReplayConflictSchema),
});

export const RuleReplayReportSchema = z.object({
  samples: z.number().int().min(0),
  active: z.object({
    matched: z.number().int().min(0),
    expectedMismatches: z.number().int().min(0),
    byRule: z.record(z.string(), z.number().int().min(0)),
  }),
  combined: z.object({
    matched: z.number().int().min(0),
    newHits: z.number().int().min(0),
    byRule: z.record(z.string(), z.number().int().min(0)),
  }),
  proposals: z.array(ProposalReplaySchema),
  totalConflicts: z.number().int().min(0),
  warnings: z.array(z.string()),
});

export const PromoteRulesRequestSchema = z
  .object({
    ids: z.array(z.string().min(1)).optional(),
    allowConflicts: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    sampleLimit: z.number().int().min(10).max(10_000).optional(),
    position: z.enum(["append", "prepend"]).optional(),
    beforeRuleId: z.string().min(1).optional(),
  })
  .default({});

export const MergeProposedRulesResultSchema = z.object({
  file: z.string(),
  proposedFile: z.string(),
  promoted: z.array(RuleConfigSchema),
  alreadyActive: z.array(z.string()),
  remaining: z.array(RuleConfigSchema),
  dryRun: z.boolean(),
});

export const PromoteRulesResponseSchema = z.object({
  replay: RuleReplayReportSchema,
  merge: MergeProposedRulesResultSchema,
});

export const FeedbackQuerySchema = PaginationQuerySchema.extend({
  kind: FeedbackKindSchema.optional(),
});

// ---------------------------------------------------------------------------
// Config, Sources & Taxonomy
// ---------------------------------------------------------------------------

export const ConfigResponseSchema = z.object({
  configDir: z.string(),
  agent: AgentConfigSchema,
  protectedFields: z.array(z.string()),
});

export const SafeDirectoryGovernancePatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxDepth: z.number().int().min(1).max(8).optional(),
    newDirConfidenceThreshold: z.number().min(0).max(1).optional(),
    requireConfirmationForNewDirs: z.boolean().optional(),
    topLevelAllowlist: z.array(z.string().min(1)).optional(),
    synonymGroups: z
      .array(z.array(z.string().min(1).max(80)).min(2).max(20))
      .max(100)
      .optional(),
  })
  .strict();

export const SafeWatcherPatchSchema = z
  .object({
    stabilityMs: z.number().int().min(100).max(60_000).optional(),
    pollIntervalMs: z.number().int().min(100).max(10_000).optional(),
    stabilityTimeoutMs: z.number().int().min(1_000).optional(),
    concurrency: z.number().int().min(1).max(8).optional(),
    ignoreExtensions: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const SafeLearningPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    feedbackRecallLimit: z.number().int().min(1).max(20).optional(),
    promotionThreshold: z.number().int().min(1).max(20).optional(),
  })
  .strict();

/**
 * Intentionally includes protected top-level objects so the server rejects
 * mutations to read-only security boundaries with `403 FORBIDDEN_CONFIG_FIELD`
 * rather than generic schema validation failures.
 */
export const ConfigPatchRequestSchema = z
  .object({
    dryRun: z.boolean().optional(),
    confidenceThreshold: z.number().min(0).max(1).optional(),
    directoryGovernance: SafeDirectoryGovernancePatchSchema.optional(),
    watcher: SafeWatcherPatchSchema.optional(),
    learning: SafeLearningPatchSchema.optional(),
    router: z
      .object({
        mode: RouterModeSchema.optional(),
        pi: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .optional(),
    sandbox: z.record(z.string(), z.unknown()).optional(),
    database: z.record(z.string(), z.unknown()).optional(),
    extraction: z.record(z.string(), z.unknown()).optional(),
    cacheGovernance: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const SourcesListResponseSchema = z.object({
  file: z.string(),
  sources: z.array(SourceSummarySchema),
});

export const CreateSourceRequestSchema = SourcePolicyShape;

export const UpdateSourceRequestSchema = z
  .object({
    kind: z.enum(["l1", "l2"]).optional(),
    adapter: z.string().min(1).optional(),
    root: z.string().min(1).optional(),
    strategy: SourceStrategySchema.optional(),
    enabled: z.boolean().optional(),
    bloatThresholdBytes: z.number().int().min(0).optional(),
    role: SourceRoleSchema.optional(),
    lifecycle: SourceLifecyclePolicySchema.optional(),
    cacheGovernance: CacheGovernanceSchema.optional(),
    hardlinkFallback: z.enum(["fail", "copy"]).optional(),
    software: z.string().min(1).max(120).optional(),
    maxDepth: z.number().int().min(0).max(32).optional(),
    ignoreExtensions: z.array(z.string().min(1)).optional(),
    ignoreNamePatterns: z.array(z.string()).optional(),
    includeExtensions: z.array(z.string().min(1)).optional(),
    includeNamePatterns: z.array(z.string().min(1)).optional(),
    ignoreDirNames: z.array(z.string().min(1)).optional(),
    ignorePathPatterns: z.array(z.string().min(1)).optional(),
    minSizeBytes: z.number().int().min(0).optional(),
    maxSizeBytes: z.number().int().min(0).optional(),
  })
  .strict();

export const SourceMutationResponseSchema = z.object({
  file: z.string(),
  source: SourcePolicyOutputSchema,
  sources: z.array(SourcePolicyOutputSchema),
});

export const TaxonomyResponseSchema = z.object({
  file: z.string(),
  content: z.string(),
});

export const UpdateTaxonomyRequestSchema = z.object({
  content: z.string().min(1),
});

// ---------------------------------------------------------------------------
// Skills & Copilot
// ---------------------------------------------------------------------------

export const DiscoveredSkillSchema = z.object({
  id: z.string().min(1),
  dir: z.string().min(1),
  skillFile: z.string().min(1),
});

export const SkillsListResponseSchema = z.object({
  root: z.string(),
  skills: z.array(DiscoveredSkillSchema),
});

export const ValidateSkillRequestSchema = z.object({
  dir: z.string().min(1),
});

export const SkillIssueSchema = z.object({
  severity: z.enum(["error", "warning"]),
  code: z.string().min(1),
  message: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});

export const SkillValidationResultSchema = z.object({
  skillDir: z.string(),
  skillFile: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  filesChecked: z.number().int().min(0),
  issues: z.array(SkillIssueSchema),
  valid: z.boolean(),
});

export const ScaffoldSkillRequestSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  title: z.string().min(1).optional(),
});

export const ScaffoldSkillResultSchema = z.object({
  skillDir: z.string(),
  skillFile: z.string(),
  created: z.array(z.string()),
});

export const CopilotDriverSchema = z.enum(["mock", "pi"]);

export const CopilotToolInvocationSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  outputSummary: z.string().optional(),
  isError: z.boolean().optional(),
});

export const CopilotMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  createdAt: z.number().int().min(0),
  toolCalls: z.array(CopilotToolInvocationSchema).optional(),
});

export const CopilotSessionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  driver: CopilotDriverSchema,
  status: CopilotSessionStatusSchema,
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  messages: z.array(CopilotMessageSchema),
  pendingApprovals: z.array(CopilotApprovalRequestSchema),
  lastError: z.string().optional(),
});

export const CreateCopilotSessionRequestSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    driver: CopilotDriverSchema.optional(),
  })
  .default({});

export const CopilotMessageRequestSchema = z.object({
  content: z.string().min(1),
  stream: z.boolean().optional(),
});

export const CopilotMessageResponseSchema = z.object({
  session: CopilotSessionSchema,
  reply: CopilotMessageSchema.optional(),
  pendingApproval: CopilotApprovalRequestSchema.optional(),
});

export const ResolveCopilotApprovalRequestSchema = z.object({
  approved: z.boolean(),
  reason: z.string().max(500).optional(),
});

export const CopilotDeleteSessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  deleted: z.boolean(),
});

// ---------------------------------------------------------------------------
// Convenience inferred types for server implementations and SDK consumers
// ---------------------------------------------------------------------------

export type WatcherStatus = z.infer<typeof WatcherStatusSchema>;
export type JobRecord = z.infer<typeof JobRecordSchema>;
export type ScanDirectoryReport = z.infer<typeof ScanDirectoryReportSchema>;
export type ScanOutcome = z.infer<typeof ScanOutcomeSchema>;
export type StartScanRequest = z.infer<typeof StartScanRequestSchema>;
export type CreatePlanRequest = z.infer<typeof CreatePlanRequestSchema>;
export type PlannedFile = z.infer<typeof PlannedFileSchema>;
export type SkippedFile = z.infer<typeof SkippedFileSchema>;
export type StoredPlan = z.infer<typeof StoredPlanSchema>;
export type ApplyPlanResponse = z.infer<typeof ApplyPlanResponseSchema>;
export type CopilotDriver = z.infer<typeof CopilotDriverSchema>;
export type CopilotMessage = z.infer<typeof CopilotMessageSchema>;
export type CopilotMessageResponse = z.infer<typeof CopilotMessageResponseSchema>;
export type CopilotSession = z.infer<typeof CopilotSessionSchema>;
export type CopilotDeleteSessionResponse = z.infer<typeof CopilotDeleteSessionResponseSchema>;
export type CreateCopilotSessionRequest = z.infer<typeof CreateCopilotSessionRequestSchema>;
export type CopilotMessageRequest = z.infer<typeof CopilotMessageRequestSchema>;
export type ResolveCopilotApprovalRequest = z.infer<typeof ResolveCopilotApprovalRequestSchema>;
export type SkillValidationResult = z.infer<typeof SkillValidationResultSchema>;
export type SkillsListResponse = z.infer<typeof SkillsListResponseSchema>;
export type SourcesListResponse = z.infer<typeof SourcesListResponseSchema>;
export type ConfigResponse = z.infer<typeof ConfigResponseSchema>;
export type TaxonomyResponse = z.infer<typeof TaxonomyResponseSchema>;

// Re-export shared constants/schemas useful to downstream consumers
export {
  ActionPlanSchema,
  AgentConfigSchema,
  ConcreteSourceStrategySchema,
  DEFAULT_DIRECTORY_TOP_LEVELS,
  FeedbackEventSchema,
  FeedbackKindSchema,
  FileProfileSchema,
  PreferenceRecordSchema,
  PROTECTED_CONFIG_FIELDS,
  RouterModeSchema,
  RuleConfigSchema,
  TransactionRecordSchema,
  TransactionStatusSchema,
};
