import { z } from "zod";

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
    lifecycleSweep: z
      .object({
        enabled: z.boolean().default(true).describe("Run the timed lifecycle-archive cold sweep"),
        intervalMinutes: z
          .number()
          .int()
          .min(5)
          .default(1_440)
          .describe("Low-frequency cold sweep interval in minutes (default: daily)"),
        maxFiles: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .default(2_000)
          .describe("Per-run cap on cold files considered for archival"),
      })
      .optional()
      .describe("Timed re-scan of lifecycle-archive sources; omitted uses the defaults"),
    cachePatrol: z
      .object({
        enabled: z.boolean().default(true).describe("Run the periodic cache audit/status patrol"),
        intervalMinutes: z.number().int().min(5).default(360).describe("Cache patrol interval in minutes"),
        warnDays: z
          .number()
          .min(0)
          .max(30)
          .default(3)
          .describe("Warn when a cache observation releases within this many days"),
      })
      .optional()
      .describe("Periodic cache bloat/observation patrol; omitted uses the defaults"),
  })
  .prefault({});

export type WatcherConfig = z.infer<typeof WatcherConfigSchema>;

export const DEFAULT_LIFECYCLE_SWEEP = {
  enabled: true,
  intervalMinutes: 1_440,
  maxFiles: 2_000,
} as const;

export const DEFAULT_CACHE_PATROL = {
  enabled: true,
  intervalMinutes: 360,
  warnDays: 3,
} as const;
