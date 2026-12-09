import { z } from "zod";

/**
 * Per-source cache policy overrides. Field names and units intentionally match
 * `agent.cacheGovernance`; the loader fills omitted fields from the agent
 * defaults so there is exactly one vocabulary and no MB/byte round-tripping.
 */
export const SourceCacheGovernanceSchema = z
  .object({
    coldAfterDays: z
      .number()
      .int()
      .min(1)
      .max(3650)
      .optional()
      .describe("Age in days after which an untouched cache file is classified as cold"),
    observationDays: z
      .number()
      .int()
      .min(0)
      .max(365)
      .optional()
      .describe("Observation window in days before staged cache entries can be released"),
    bloatThresholdBytes: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Per-source byte threshold override for cache bloat reporting"),
  })
  .strict();

export type SourceCacheGovernance = z.infer<typeof SourceCacheGovernanceSchema>;

export const DEFAULT_SOURCE_CACHE_GOVERNANCE = {
  coldAfterDays: 30,
  observationDays: 7,
  bloatThresholdBytes: 512 * 1024 * 1024,
} satisfies Required<SourceCacheGovernance>;

export interface AgentCacheDefaults {
  coldAfterDays: number;
  observationDays: number;
  bloatThresholdBytes: number;
}

/**
 * Merges a source's partial override with the agent values verbatim. Bytes are
 * copied as integers so no MB/byte round-trip can drift the threshold.
 */
export function withAgentCacheDefaults<T extends { cacheGovernance?: SourceCacheGovernance }>(
  source: T,
  agent: AgentCacheDefaults,
): T & { cacheGovernance: SourceCacheGovernance } {
  return {
    ...source,
    cacheGovernance: {
      coldAfterDays: agent.coldAfterDays,
      observationDays: agent.observationDays,
      bloatThresholdBytes: agent.bloatThresholdBytes,
      ...source.cacheGovernance,
    },
  };
}
