import { z } from "zod";

import { RuleActionSchema, RuleConfigSchema, RuleMatchSchema, SourceStrategySchema } from "@pifv/shared";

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
  contentPattern: z.string().optional(),
  archiveEntries: z.array(z.string()).optional(),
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
