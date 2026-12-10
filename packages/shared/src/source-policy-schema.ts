import { z } from "zod";

import { CustomAdapterSchema, customAdapterId } from "./adapter-contract.js";
import { adapterPreset } from "./adapter-presets.js";
import { SourceCacheGovernanceSchema } from "./cache-policy.js";

/** File handling strategy; L2 adapters should never default to `move`. */
export const SourceStrategySchema = z.enum([
  "move",
  "copy",
  "hardlink",
  "index-only",
  "lifecycle-archive",
  "zip",
]);
export type SourceStrategy = z.infer<typeof SourceStrategySchema>;

/** Concrete filesystem strategies (`lifecycle-archive` resolves before execution). */
export const ConcreteSourceStrategySchema = z.enum(["move", "copy", "hardlink", "index-only", "zip"]);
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
      .enum(["copy", "hardlink", "zip"])
      .default("copy")
      .describe("Concrete transfer strategy used once a file meets minAgeDays"),
    archiveGrouping: z
      .enum(["none", "month", "project"])
      .optional()
      .describe("Optional cold-archive subfolder layout: month (YYYY-MM) or project (source/channel clue)"),
  })
  .strict();
export type SourceLifecyclePolicy = z.infer<typeof SourceLifecyclePolicySchema>;

export const DEFAULT_SOURCE_LIFECYCLE: SourceLifecyclePolicy = {
  minAgeDays: 30,
  archiveStrategy: "copy",
  archiveGrouping: "none",
};

export const SourcePolicyShape = z
  .object({
    id: z.string().min(1).describe("Unique configured source identifier"),
    customAdapter: CustomAdapterSchema.optional().describe("Approved read-only adapter definition"),
    kind: z.enum(["l1", "l2"]).describe("l1 (active inbox move) or l2 (software directory/cache)"),
    adapter: z.string().min(1).describe("Watcher adapter identifier (e.g. generic-download, wechat)"),
    root: z.string().min(1).describe("Watched directory root path"),
    strategy: SourceStrategySchema.optional().describe("Handling strategy; defaults to adapter preset"),
    enabled: z.boolean().default(true).describe("Whether watch/scan/default audit include this source"),
    initialScan: z
      .enum(["catch-up", "new-only"])
      .default("catch-up")
      .describe("catch-up emits existing entries on mount; new-only starts from post-mount changes"),
    role: SourceRoleSchema.optional().describe("asset, cache, or mixed classification role"),
    lifecycle: SourceLifecyclePolicySchema.optional().describe("Archival age settings for lifecycle-archive"),
    cacheGovernance: SourceCacheGovernanceSchema.optional().describe("Per-source override; agent units"),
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

export const SourcePolicySchema = SourcePolicyShape.superRefine((source, ctx) => {
  if (!source.customAdapter && !source.adapter.startsWith("user:")) return;
  if (
    !source.customAdapter ||
    source.adapter !== customAdapterId(source.customAdapter.id) ||
    source.kind !== "l2" ||
    (source.strategy !== "index-only" && source.strategy !== "copy")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["adapter"],
      message: "A user adapter requires a matching manifest and an L2 copy or index-only policy",
    });
  }
}).transform((source) => {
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
    // Loader fills agent defaults; standalone parsing keeps this omitted.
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
