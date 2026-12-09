import { z } from "zod";

import { CacheObservationRecordSchema, CacheSubtypeSchema } from "@pifv/shared";

// ---------------------------------------------------------------------------
// Cache audit DTOs
// ---------------------------------------------------------------------------

export const CacheTemperatureSchema = z.enum(["hot", "warm", "cold"]);

export const CacheDispositionSchema = z.enum([
  "release",
  "keep",
  "protected",
  "locked",
  "temporary",
  "symlink",
  "unreadable",
]);

export const CacheEntryAuditSchema = z.object({
  path: z.string().min(1),
  relativePath: z.string(),
  sourceId: z.string().min(1),
  software: z.string().min(1),
  subtype: CacheSubtypeSchema,
  sizeBytes: z.number().int().min(0),
  mtimeMs: z.number().min(0),
  ageDays: z.number().min(0),
  temperature: CacheTemperatureSchema,
  disposition: CacheDispositionSchema,
  reason: z.string(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const CacheSubtypeSummarySchema = z.object({
  subtype: CacheSubtypeSchema,
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  hotFiles: z.number().int().min(0),
  warmFiles: z.number().int().min(0),
  coldFiles: z.number().int().min(0),
  hotBytes: z.number().int().min(0),
  warmBytes: z.number().int().min(0),
  coldBytes: z.number().int().min(0),
  releasableFiles: z.number().int().min(0),
  releasableBytes: z.number().int().min(0),
  keepFiles: z.number().int().min(0),
  protectedFiles: z.number().int().min(0),
  lockedFiles: z.number().int().min(0),
  temporaryFiles: z.number().int().min(0),
  overThreshold: z.boolean(),
  thresholdBytes: z.number().int().min(1),
  overByBytes: z.number().int().min(0),
});

export const CacheSourceAuditSchema = z.object({
  sourceId: z.string().min(1),
  software: z.string().min(1),
  adapter: z.string().min(1),
  strategy: z.string().min(1),
  enabled: z.boolean(),
  root: z.string().min(1),
  status: z.enum(["ok", "missing", "not-directory", "error"]),
  error: z.string().optional(),
  maxDepth: z.number().int().min(0),
  thresholdBytes: z.number().int().min(1),
  truncated: z.boolean(),
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  overThreshold: z.boolean(),
  overByBytes: z.number().int().min(0),
  subtypes: z.array(CacheSubtypeSummarySchema),
  entries: z.array(CacheEntryAuditSchema),
});

export const CacheSoftwareSummarySchema = z.object({
  software: z.string().min(1),
  sourceIds: z.array(z.string().min(1)),
  thresholdBytes: z.number().int().min(1),
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  releasableFiles: z.number().int().min(0),
  releasableBytes: z.number().int().min(0),
  overThreshold: z.boolean(),
  overByBytes: z.number().int().min(0),
  subtypes: z.array(CacheSubtypeSummarySchema),
});

export const CacheManifestTotalsSchema = z.object({
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  candidates: z.number().int().min(0),
  candidateBytes: z.number().int().min(0),
  kept: z.number().int().min(0),
  protected: z.number().int().min(0),
  locked: z.number().int().min(0),
  temporary: z.number().int().min(0),
});

export const CleanupManifestSchema = z.object({
  manifestId: z.string().min(1),
  generatedAt: z.number().int().min(0),
  policy: z.record(z.string(), z.unknown()),
  totals: CacheManifestTotalsSchema,
  candidates: z.array(CacheEntryAuditSchema),
  kept: z.array(CacheEntryAuditSchema),
  excluded: z.array(CacheEntryAuditSchema),
  truncated: z.boolean(),
});

export const CachePolicySnapshotSchema = z.object({
  coldAfterDays: z.number().min(0),
  hotWindowDays: z.number().min(0),
  observationDays: z.number().min(0),
  bloatThresholdBytes: z.number().int().min(1),
  stagingSubtypes: z.array(CacheSubtypeSchema),
  maxScanFiles: z.number().int().min(1),
  maxStageFiles: z.number().int().min(1),
});

export const CacheAuditSummarySchema = z.object({
  sources: z.number().int().min(0),
  l2Sources: z.number().int().min(0),
  software: z.number().int().min(0),
  files: z.number().int().min(0),
  bytes: z.number().int().min(0),
  releasableFiles: z.number().int().min(0),
  releasableBytes: z.number().int().min(0),
  keptFiles: z.number().int().min(0),
  protectedFiles: z.number().int().min(0),
  lockedFiles: z.number().int().min(0),
  temporaryFiles: z.number().int().min(0),
  bloatedSources: z.number().int().min(0),
  bloatedSubtypes: z.number().int().min(0),
  subtypes: z.array(CacheSubtypeSummarySchema),
});

export const CacheAuditReportSchema = z.object({
  generatedAt: z.number().int().min(0),
  policy: CachePolicySnapshotSchema,
  sources: z.array(CacheSourceAuditSchema),
  software: z.array(CacheSoftwareSummarySchema),
  summary: CacheAuditSummarySchema,
  manifest: CleanupManifestSchema,
  warnings: z.array(z.string()),
  truncated: z.boolean(),
});

// ---------------------------------------------------------------------------
// Requests and observation DTOs
// ---------------------------------------------------------------------------

export const CacheAuditQuerySchema = z.object({
  sources: z
    .string()
    .optional()
    .describe("Comma-separated L2 source ids; omit for every enabled cache/mixed source"),
  subtypes: z.string().optional().describe("Comma-separated cache subtypes"),
  includeEntries: z.enum(["true", "false", "1", "0"]).optional(),
  maxEntries: z.coerce.number().int().min(0).max(5_000).optional(),
  maxManifestEntries: z.coerce.number().int().min(1).max(500).optional(),
  thresholdBytes: z.coerce.number().int().min(1).optional(),
  maxScanFiles: z.coerce.number().int().min(1).optional(),
});

export const CacheStatusQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const CacheStageRequestSchema = z
  .object({
    sources: z.array(z.string().min(1)).optional(),
    subtypes: z.array(CacheSubtypeSchema).optional(),
    maxFiles: z.number().int().min(1).max(100_000).optional(),
    maxBytes: z.number().int().min(1).optional(),
    thresholdBytes: z.number().int().min(1).optional(),
    /** Defaults to true: HTTP callers must opt in explicitly before files move. */
    dryRun: z.boolean().default(true),
  })
  .strict();

export const CacheStageSkipSchema = z.object({
  path: z.string().min(1),
  reason: z.string(),
});

export const CacheStagedEntrySchema = z.object({
  entry: CacheEntryAuditSchema,
  destination: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const CacheStageResultSchema = z.object({
  dryRun: z.boolean(),
  report: CacheAuditReportSchema,
  selected: z.array(CacheEntryAuditSchema),
  staged: z.array(CacheStagedEntrySchema),
  skipped: z.array(CacheStageSkipSchema),
  failures: z.array(CacheStageSkipSchema),
  totals: z.object({
    files: z.number().int().min(0),
    bytes: z.number().int().min(0),
  }),
  txId: z.string().min(1).optional(),
  observationDir: z.string().min(1).optional(),
  manifestPath: z.string().min(1).optional(),
  releaseAfter: z.number().int().min(0).optional(),
});

export const CacheObservationStatusItemSchema = z.object({
  record: CacheObservationRecordSchema,
  due: z.boolean(),
  remainingMs: z.number().min(0),
  remainingDays: z.number().min(0),
  observationDirExists: z.boolean(),
});

export const CacheObservationSummarySchema = z.object({
  observing: z.number().int().min(0),
  due: z.number().int().min(0),
  released: z.number().int().min(0),
  restored: z.number().int().min(0),
  failed: z.number().int().min(0),
  observingBytes: z.number().int().min(0),
  dueBytes: z.number().int().min(0),
});

export const CacheStatusResponseSchema = z.object({
  now: z.number().int().min(0),
  summary: CacheObservationSummarySchema,
  observations: z.array(CacheObservationStatusItemSchema),
});

export const CacheReleaseRequestSchema = z
  .object({
    txId: z.string().min(1),
    confirm: z.boolean(),
  })
  .strict();

export const CacheReleaseResponseSchema = z.object({
  record: CacheObservationRecordSchema,
  releasedFiles: z.number().int().min(0),
  releasedBytes: z.number().int().min(0),
  observationDir: z.string().min(1),
});

export const CacheQuarantineRequestSchema = z
  .object({
    path: z.string().min(1).describe("File inside an enabled L2 source, already classified as cache"),
    reason: z.string().max(500).optional(),
    dryRun: z.boolean().default(false),
  })
  .strict();

export const CacheQuarantineResponseSchema = z.object({
  record: z.record(z.string(), z.unknown()),
  trashPath: z.string().min(1).nullable(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  releaseAfter: z.number().int().min(0),
  dryRun: z.boolean(),
});

export type CacheAuditReportDto = z.infer<typeof CacheAuditReportSchema>;
export type CacheStatusResponseDto = z.infer<typeof CacheStatusResponseSchema>;
export type CacheStageResultDto = z.infer<typeof CacheStageResultSchema>;
export type CacheReleaseResponseDto = z.infer<typeof CacheReleaseResponseSchema>;
export type CacheQuarantineResponseDto = z.infer<typeof CacheQuarantineResponseSchema>;
