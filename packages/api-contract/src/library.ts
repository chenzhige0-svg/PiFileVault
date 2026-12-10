import { z } from "zod";

import {
  ProjectLibraryAcceptSchema,
  ProjectLibraryBindingSchema,
  ProjectLibraryConfirmationSchema,
  ProjectLibraryConflictPolicySchema,
  ProjectLibraryDirectoryNodeSchema,
  ProjectLibraryDirectorySchema,
  ProjectLibraryExampleSchema,
  ProjectLibraryImpactSchema,
  ProjectLibraryKindSchema,
  ProjectLibraryProvenanceSchema,
  ProjectLibraryStatusSchema,
} from "./library-contract.js";
import { TransactionRecordSchema } from "./models.js";

export const ProjectLibraryVerdictSchema = z.enum(["included", "excluded", "needs_confirmation"]);

export const ProjectLibraryRuleEffectSchema = z.enum(["include", "exclude"]);

export const ProjectLibraryRuleSchema = z.object({
  id: z.string().min(1).max(80).describe("Stable rule id; also used as the matched-rule reference"),
  effect: ProjectLibraryRuleEffectSchema.describe("Include or exclude; every exclude rule wins"),
  reason: z.string().min(1).max(500).describe("Human-readable rationale shown in the rule editor"),
  extensions: z
    .array(z.string().min(1).max(24))
    .max(64)
    .optional()
    .describe("Case-insensitive extensions such as .md; leading dot is added by the backend"),
  pathGlobs: z
    .array(z.string().min(1).max(300))
    .max(64)
    .optional()
    .describe("Project-relative POSIX globs such as docs/**; * and ** are supported"),
  names: z.array(z.string().min(1).max(200)).max(64).optional().describe("Basename globs such as *.lock"),
  category: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Category id for include rules; falls back to defaultCategory"),
});

export const ProjectLibraryCategorySchema = z.object({
  id: z.string().min(1).max(80).describe("Category id referenced by rules and defaultCategory"),
  label: z.string().min(1).max(120).describe("Human-readable category name"),
  description: z.string().max(500).optional().describe("Why this category exists"),
  targetDir: z.string().min(1).max(300).describe("Workspace-relative directory below the library target"),
});

export const ProjectLibraryRulesInputSchema = z.object({
  rules: z.array(ProjectLibraryRuleSchema).max(80).describe("Ordered matching rules"),
  categories: z.array(ProjectLibraryCategorySchema).max(40).describe("Allowed material categories"),
  defaultCategory: z.string().min(1).max(80).describe("Category used when an include rule has none"),
  uncertain: z
    .literal("needs_confirmation")
    .optional()
    .describe("Files that match no include rule are never imported silently"),
});

export const ProjectLibraryRulesSchema = ProjectLibraryRulesInputSchema.extend({
  version: z.number().int().positive().describe("Approved rules version for this library only"),
  updatedAt: z.number().int().min(0).describe("Epoch ms when this rules version was approved"),
});

// ---------------------------------------------------------------------------
// Project contract record
// ---------------------------------------------------------------------------

export const ProjectLibraryRecordSchema = z
  .object({
    id: z.string().min(1).describe("Stable library id; idea projects reuse the lib_ prefix"),
    kind: ProjectLibraryKindSchema,
    name: z.string().min(1).max(200).describe("Display name"),
    purpose: z.string().max(1000).optional().describe("What this project is for"),
    status: ProjectLibraryStatusSchema,
    sourceId: z.string().min(1).optional().describe("Configured source that owns the project"),
    sourceRoot: z.string().min(1).optional().describe("Absolute authorized source root"),
    projectPath: z.string().min(1).optional().describe("POSIX project path relative to the source root"),
    targetDir: z.string().min(1).describe("POSIX Workspace-relative library target directory"),
    createdAt: z.number().int().min(0).describe("Library creation epoch ms"),
    updatedAt: z.number().int().min(0).describe("Last approved contract update epoch ms"),
    note: z.string().max(1000).optional().describe("Optional user or model note"),
    directories: z.array(ProjectLibraryDirectorySchema).max(32).default([]).describe("Declared directories"),
    bindings: z
      .array(ProjectLibraryBindingSchema)
      .max(16)
      .default([])
      .describe("The only authorization source for intake ownership"),
    conflictPolicy: ProjectLibraryConflictPolicySchema,
    provenance: ProjectLibraryProvenanceSchema.optional().describe("Approving preview and transaction"),
    rules: ProjectLibraryRulesSchema.describe("Currently approved, library-local rules"),
  })
  .superRefine((record, ctx) => {
    if (record.kind !== "source") return;
    for (const field of ["sourceId", "sourceRoot", "projectPath"] as const) {
      if (!record[field]) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `source libraries require ${field}`,
        });
      }
    }
  });

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export const ProjectLibraryDiscoveryQuerySchema = z.object({
  sourceId: z.string().min(1).max(160).optional().describe("Restrict discovery to one configured source"),
  maxCandidates: z.coerce
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Maximum number of candidates to return (default 8)"),
});

export const ProjectLibraryTargetStateSchema = z.object({
  targetDir: z.string().min(1).describe("Workspace-relative target directory"),
  exists: z.boolean().describe("Whether the target directory already exists"),
  empty: z.boolean().describe("Whether an existing target directory has no entries"),
  entries: z.array(z.string()).describe("Bounded sample of existing entries"),
  conflicts: z.array(z.string()).describe("Reasons the target cannot be used by v1"),
});

export const ProjectLibraryExtensionCountSchema = z.object({
  extension: z.string().describe("Normalized extension or (none)"),
  count: z.number().int().min(0).describe("Matching file count in the scanned sample"),
});

export const ProjectLibraryCandidateSchema = z.object({
  candidateId: z.string().min(1).describe("Stable discovery id derived from source and path"),
  sourceId: z.string().min(1).describe("Configured source id"),
  sourceRoot: z.string().min(1).describe("Authorized source root"),
  projectPath: z.string().min(1).describe("POSIX project path relative to the source root"),
  name: z.string().min(1).max(200).describe("Project display name"),
  proposedTargetDir: z.string().min(1).describe("Suggested Workspace subdirectory"),
  score: z.number().min(0).describe("Deterministic evidence score"),
  confidence: z.number().min(0).max(1).describe("Normalized evidence confidence"),
  fileCount: z.number().int().min(0).describe("Files observed in the bounded scan"),
  directoryCount: z.number().int().min(0).describe("Directories observed in the bounded scan"),
  totalBytes: z.number().int().min(0).describe("Bytes observed in the bounded scan"),
  truncated: z.boolean().describe("True when the bounded scan stopped early"),
  markers: z.array(z.string()).describe("Project marker names such as package.json or .git"),
  extensions: z.array(ProjectLibraryExtensionCountSchema).describe("Top extensions and counts"),
  samplePaths: z.array(z.string()).describe("Representative relative paths"),
  reasons: z.array(z.string()).describe("Human-readable discovery evidence"),
  target: ProjectLibraryTargetStateSchema.describe("Current state of the proposed target"),
});

export const ProjectLibraryDiscoveryResponseSchema = z.object({
  scannedAt: z.number().int().min(0).describe("Discovery timestamp"),
  candidates: z.array(ProjectLibraryCandidateSchema).describe("Ranked candidates across sources"),
  scannedRoots: z
    .array(
      z.object({
        sourceId: z.string().min(1),
        root: z.string().min(1),
        status: z.enum(["scanned", "missing", "not-directory", "error"]),
        error: z.string().optional(),
      }),
    )
    .describe("Per-source scan outcome"),
  truncated: z.boolean().describe("True when any source scan hit its entry budget"),
});

// ---------------------------------------------------------------------------
// Preview requests
// ---------------------------------------------------------------------------

export const ProjectLibraryCreatePreviewRequestSchema = z.object({
  candidateId: z.string().min(1).max(200).optional().describe("Discovery candidate id to verify"),
  sourceId: z.string().min(1).max(160).describe("Configured source id"),
  projectPath: z.string().min(1).max(600).describe("Project path relative to the source root, or ."),
  targetDir: z.string().min(1).max(300).describe("Workspace-relative target directory"),
  rules: ProjectLibraryRulesInputSchema,
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional().describe("Optional Copilot session that owns the preview"),
});

export const ProjectLibraryRulesPreviewRequestSchema = z.object({
  rules: ProjectLibraryRulesInputSchema,
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  derivedFrom: z
    .object({
      sampleCount: z.number().int().min(1).max(10_000),
      sampleFileNames: z.array(z.string().min(1).max(300)).max(50),
      signature: z.string().min(1).max(300),
    })
    .optional()
    .describe("Feedback preference this preview was derived from"),
});

export const ProjectLibraryIdeaPreviewRequestSchema = z.object({
  name: z.string().min(1).max(200).describe("Project display name"),
  purpose: z.string().max(1000).optional().describe("One-line purpose shown in README and contract"),
  targetDir: z.string().min(1).max(300).describe("Workspace-relative project root"),
  directories: z.array(ProjectLibraryDirectorySchema).max(32).optional(),
  rules: ProjectLibraryRulesInputSchema,
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});

export const ProjectLibraryBindingPreviewRequestSchema = z.object({
  sourceId: z.string().min(1).max(160).describe("Source to bind; it must already exist"),
  subdir: z.string().min(1).max(600).default(".").describe("POSIX subdirectory; . means the whole source"),
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});

export const ProjectLibraryIntakePreviewRequestSchema = z.object({
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});

export const ProjectLibraryImportPreviewRequestSchema = z.object({
  includePaths: z
    .array(z.string().min(1).max(1000))
    .max(5000)
    .optional()
    .describe("Explicit project-relative selection; omitted means every rule-included file"),
  excludePaths: z
    .array(z.string().min(1).max(1000))
    .max(5000)
    .optional()
    .describe("Explicit project-relative exclusions"),
  note: z.string().max(1000).optional(),
  sessionId: z.string().min(1).max(200).optional(),
});

export const ProjectLibraryApprovePreviewRequestSchema = z
  .object({
    reason: z.string().max(500).optional(),
    sessionId: z.string().min(1).max(200).optional(),
  })
  .default({});

export const ProjectLibraryRejectPreviewRequestSchema = z
  .object({
    reason: z.string().max(500).optional(),
    sessionId: z.string().min(1).max(200).optional(),
  })
  .default({});

// ---------------------------------------------------------------------------
// Preview read model
// ---------------------------------------------------------------------------

export const ProjectLibraryPreviewKindSchema = z.enum([
  "create",
  "idea",
  "binding",
  "intake",
  "rules",
  "import",
]);

export const ProjectLibraryPreviewStatusSchema = z.enum([
  "pending",
  "approved",
  "applied",
  "failed",
  "rejected",
  "expired",
]);

export const ProjectLibraryPreviewExecutionSchema = z.object({
  state: z.enum(["pending", "running", "applied", "failed"]).describe("Independent execution state"),
  code: z.string().optional().describe("Stable failure code such as SOURCE_CHANGED or DEST_EXISTS"),
  txId: z.string().min(1).optional().describe("fs-guard transaction id, available for undo"),
  error: z.string().optional().describe("Actual failure returned by fs-guard or validation"),
  startedAt: z.number().int().min(0).optional(),
  finishedAt: z.number().int().min(0).optional(),
});

export const ProjectLibraryPreviewItemSchema = z.object({
  path: z.string().min(1).describe("POSIX path relative to the scanning root"),
  name: z.string().min(1).describe("Basename"),
  size: z.number().int().min(0).describe("Source size at preview time"),
  mtimeMs: z.number().min(0).describe("Source mtime at preview time"),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
    .describe("Source hash bound into the immutable preview for included files"),
  verdict: ProjectLibraryVerdictSchema,
  action: z.enum(["copy", "none"]).describe("Executable action bound to this verdict"),
  matchedRules: z.array(z.string()).describe("Rule ids that produced the verdict; first is decisive"),
  category: z.string().optional().describe("Resolved category id"),
  targetDir: z.string().optional().describe("Workspace-relative destination directory"),
  targetPath: z.string().optional().describe("Workspace-relative destination path"),
  reason: z.string().describe("Human-readable verdict explanation"),
  conflict: z.string().optional().describe("Blocking conflict such as an existing target file"),
  pairedWith: z.string().optional().describe("Video path this subtitle is paired with"),
  group: z
    .object({
      libraryId: z.string().min(1),
      contractVersion: z.number().int().positive(),
      sourceId: z.string().min(1),
      bindingSubdir: z.string().min(1),
    })
    .optional()
    .describe("Binding group this item was scanned under"),
});

export const ProjectLibraryPreviewSummarySchema = z.object({
  total: z.number().int().min(0),
  included: z.number().int().min(0),
  excluded: z.number().int().min(0),
  needsConfirmation: z.number().int().min(0),
  bytes: z.number().int().min(0),
  conflicts: z.number().int().min(0),
  excludedByRule: z.record(z.string(), z.number().int().min(0)),
});

export const ProjectLibraryPreviewSchema = z.object({
  previewId: z.string().min(1),
  kind: ProjectLibraryPreviewKindSchema,
  status: ProjectLibraryPreviewStatusSchema,
  approvable: z.boolean().describe("False when conflicts or an empty selection block approval"),
  conflicts: z.array(z.string()).describe("Preview-level blocking reasons"),
  createdAt: z.number().int().min(0),
  expiresAt: z.number().int().min(0),
  libraryId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
  sourceRoot: z.string().min(1).optional(),
  projectPath: z.string().min(1).optional(),
  targetDir: z.string().min(1).optional(),
  targetState: ProjectLibraryTargetStateSchema.optional(),
  ruleVersion: z.number().int().positive().describe("Rules version this preview would use"),
  baseRuleVersion: z.number().int().min(0).optional().describe("Rules version when the preview was made"),
  rules: ProjectLibraryRulesSchema.describe("Exact rules bound to this preview"),
  directoryTree: z.array(ProjectLibraryDirectoryNodeSchema).optional(),
  accepts: z.array(ProjectLibraryAcceptSchema).optional(),
  sources: z.array(ProjectLibraryBindingSchema).optional().describe("Bindings at preview time"),
  confirmations: z.array(ProjectLibraryConfirmationSchema).optional(),
  examples: z
    .array(ProjectLibraryExampleSchema)
    .optional()
    .describe("Deterministic evaluateFile samples shown before approval"),
  conflictCodes: z.array(z.string()).optional().describe("Stable codes backing approvable=false"),
  derivedFrom: z
    .object({
      sampleCount: z.number().int().min(1),
      sampleFileNames: z.array(z.string()),
      signature: z.string().min(1),
    })
    .optional(),
  impact: ProjectLibraryImpactSchema.optional(),
  groups: z
    .array(
      z.object({
        libraryId: z.string().min(1),
        contractVersion: z.number().int().positive(),
        sourceIds: z.array(z.string()),
      }),
    )
    .optional(),
  items: z.array(ProjectLibraryPreviewItemSchema).optional().describe("Import item verdicts"),
  summary: ProjectLibraryPreviewSummarySchema.optional(),
  execution: ProjectLibraryPreviewExecutionSchema,
  decision: z
    .object({
      approved: z.boolean(),
      reason: z.string().optional(),
      resolvedAt: z.number().int().min(0),
    })
    .optional(),
});

export const ProjectLibraryPreviewParamsSchema = z.object({
  previewId: z.string().min(1),
});

export const ProjectLibraryIdParamsSchema = z.object({
  libraryId: z.string().min(1),
});

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export const ProjectLibraryApprovalResponseSchema = z.object({
  preview: ProjectLibraryPreviewSchema,
  library: ProjectLibraryRecordSchema.optional(),
  transaction: TransactionRecordSchema.optional(),
});

export const ProjectLibraryListResponseSchema = z.object({
  items: z.array(ProjectLibraryRecordSchema),
});

export const ProjectLibraryRulesResponseSchema = z.object({
  libraryId: z.string().min(1),
  version: z.number().int().positive(),
  rules: ProjectLibraryRulesSchema,
  rulePath: z.string().min(1).describe("Workspace-relative rule artifact path"),
});

export const ProjectLibraryResultsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Default 20"),
});

export const ProjectLibraryResultsResponseSchema = z.object({
  libraryId: z.string().min(1),
  items: z.array(TransactionRecordSchema).describe("fs-guard transactions for this library"),
  total: z.number().int().min(0),
});

export const ProjectLibraryContractResponseSchema = z.object({
  libraryId: z.string().min(1),
  kind: ProjectLibraryKindSchema,
  status: ProjectLibraryStatusSchema,
  contractVersion: z.number().int().positive(),
  appliedTxId: z.string().min(1).optional(),
  drift: z.object({
    state: z.enum(["ok", "drift"]),
    reasons: z.array(z.string()),
  }),
  bindings: z.array(ProjectLibraryBindingSchema),
  directories: z
    .array(ProjectLibraryDirectoryNodeSchema)
    .describe("Full contract tree including README and 契约.json"),
  contractPath: z.string().min(1).describe("Workspace-relative 契约.json path"),
  readmePath: z.string().min(1).describe("Workspace-relative README.md path"),
  rulePath: z.string().min(1).describe("Workspace-relative rule.json mirror path"),
});

export type ProjectLibraryVerdict = z.infer<typeof ProjectLibraryVerdictSchema>;
export type ProjectLibraryRule = z.infer<typeof ProjectLibraryRuleSchema>;
export type ProjectLibraryCategory = z.infer<typeof ProjectLibraryCategorySchema>;
export type ProjectLibraryRulesInput = z.infer<typeof ProjectLibraryRulesInputSchema>;
export type ProjectLibraryRules = z.infer<typeof ProjectLibraryRulesSchema>;
export type ProjectLibraryRecord = z.infer<typeof ProjectLibraryRecordSchema>;
export type ProjectLibraryCandidate = z.infer<typeof ProjectLibraryCandidateSchema>;
export type ProjectLibraryExtensionCount = z.infer<typeof ProjectLibraryExtensionCountSchema>;
export type ProjectLibraryDiscoveryResponse = z.infer<typeof ProjectLibraryDiscoveryResponseSchema>;
export type ProjectLibraryTargetState = z.infer<typeof ProjectLibraryTargetStateSchema>;
export type ProjectLibraryCreatePreviewRequest = z.infer<typeof ProjectLibraryCreatePreviewRequestSchema>;
export type ProjectLibraryIdeaPreviewRequest = z.infer<typeof ProjectLibraryIdeaPreviewRequestSchema>;
export type ProjectLibraryBindingPreviewRequest = z.infer<typeof ProjectLibraryBindingPreviewRequestSchema>;
export type ProjectLibraryIntakePreviewRequest = z.infer<typeof ProjectLibraryIntakePreviewRequestSchema>;
export type ProjectLibraryRulesPreviewRequest = z.infer<typeof ProjectLibraryRulesPreviewRequestSchema>;
export type ProjectLibraryImportPreviewRequest = z.infer<typeof ProjectLibraryImportPreviewRequestSchema>;
export type ProjectLibraryApprovePreviewRequest = z.infer<typeof ProjectLibraryApprovePreviewRequestSchema>;
export type ProjectLibraryRejectPreviewRequest = z.infer<typeof ProjectLibraryRejectPreviewRequestSchema>;
export type ProjectLibraryPreview = z.infer<typeof ProjectLibraryPreviewSchema>;
export type ProjectLibraryPreviewItem = z.infer<typeof ProjectLibraryPreviewItemSchema>;
export type ProjectLibraryPreviewSummary = z.infer<typeof ProjectLibraryPreviewSummarySchema>;
export type ProjectLibraryApprovalResponse = z.infer<typeof ProjectLibraryApprovalResponseSchema>;
export type ProjectLibraryResultsResponse = z.infer<typeof ProjectLibraryResultsResponseSchema>;
export type ProjectLibraryContractResponse = z.infer<typeof ProjectLibraryContractResponseSchema>;
