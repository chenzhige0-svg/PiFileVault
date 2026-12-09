import { Type, type Static } from "typebox";

import { formatCacheAudit, formatCacheStatus, formatSize, parseCacheSubtypeFilter } from "./l3-format.js";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";

const AuditCachesSchema = Type.Object({
  sources: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description:
        "L2 source ids to audit. Omit for every enabled L2 source; an explicit id may be disabled.",
    }),
  ),
  subtypes: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Limit manifest candidates to these cache subtypes, e.g. thumbnails or media-cache",
    }),
  ),
  includeEntries: Type.Optional(
    Type.Boolean({ description: "Include top per-file candidates, not just aggregates (default false)" }),
  ),
  maxManifestEntries: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  bloatThresholdBytes: Type.Optional(Type.Integer({ minimum: 1 })),
});
type AuditCachesArgs = Static<typeof AuditCachesSchema>;

const StageCacheCleanupSchema = Type.Object({
  sources: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "L2 source ids to stage. Omit for every enabled L2 source.",
    }),
  ),
  subtypes: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Limit staging to these cache subtypes",
    }),
  ),
  maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
});
type StageCacheCleanupArgs = Static<typeof StageCacheCleanupSchema>;

const CacheStatusSchema = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 200,
      description: "Maximum observations returned (newest first, default 20)",
    }),
  ),
});
type CacheStatusArgs = Static<typeof CacheStatusSchema>;

const ReleaseObservationSchema = Type.Object({
  txId: Type.String({
    minLength: 1,
    maxLength: 120,
    description: "Observation transaction id returned by cache_status",
  }),
});
type ReleaseObservationArgs = Static<typeof ReleaseObservationSchema>;

export function catalogTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    {
      name: "audit_caches",
      label: "Audit L2 caches",
      description:
        "Read-only audit of enabled L2 caches. Aggregates by software and cache subtype (thumbnails, avatars, media cache, update leftovers, logs, databases) with size, file count, hot/warm/cold split and bloat thresholds. Returns a reversible cleanup manifest; nothing is moved.",
      parameters: AuditCachesSchema,
      async execute(_toolCallId, params: AuditCachesArgs) {
        const parsed = parseCacheSubtypeFilter(params.subtypes);
        if (!parsed.ok) return deps.text(parsed.message);
        try {
          const runtime = await deps.runtimeFor("mock");
          const report = await runtime.cache.audit({
            ...(params.sources?.length ? { sourceIds: params.sources } : {}),
            ...(parsed.values ? { subtypes: parsed.values } : {}),
            ...(params.includeEntries !== undefined ? { includeEntries: params.includeEntries } : {}),
            ...(params.maxManifestEntries !== undefined
              ? { maxManifestEntries: params.maxManifestEntries }
              : {}),
            ...(params.bloatThresholdBytes !== undefined
              ? { bloatThresholdBytes: params.bloatThresholdBytes }
              : {}),
          });
          return deps.text(formatCacheAudit(report, params.includeEntries ?? false));
        } catch (error) {
          return deps.text(`Cache audit failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "stage_cache_cleanup",
      label: "Stage an observed L2 cache cleanup",
      description:
        "Move cold, safe L2 cache candidates into _Trash/cache-observation/<txId>/ after an interactive confirmation. Nothing is permanently deleted: `undo_tx` restores the exact files during the observation window, and release is a separate explicit CLI step.",
      parameters: StageCacheCleanupSchema,
      async execute(_toolCallId, params: StageCacheCleanupArgs, _signal, _onUpdate, ctx) {
        const parsed = parseCacheSubtypeFilter(params.subtypes);
        if (!parsed.ok) return deps.text(parsed.message);
        if (!ctx.hasUI) {
          return deps.text(
            "No interactive confirmation is available. Nothing was staged; run pi interactively or use `pifv cache stage --dry-run` first.",
          );
        }
        try {
          const runStage = async () => {
            const runtime = await deps.runtimeFor("mock");
            const preview = await runtime.cache.audit({
              ...(params.sources?.length ? { sourceIds: params.sources } : {}),
              ...(parsed.values ? { subtypes: parsed.values } : {}),
              maxManifestEntries: 50,
            });
            if (preview.manifest.totals.candidates === 0) {
              return deps.text(
                `${formatCacheAudit(preview, false)}\n\nNo safe cold candidates; nothing was staged.`,
              );
            }
            const summary = [
              `Candidates: ${preview.manifest.totals.candidates} file(s), ${formatSize(preview.manifest.totals.candidateBytes)}`,
              `Max staged this run: ${params.maxFiles ?? "policy default"} file(s)${
                params.maxBytes ? `, ${formatSize(params.maxBytes)}` : ""
              }`,
              preview.warnings.length ? `Warnings: ${preview.warnings.join("; ")}` : "",
              `Observation window: ${preview.policy.observationDays} day(s).`,
              "Files move into _Trash/cache-observation/<txId>/; undo restores them.",
              "Stage now?",
            ]
              .filter(Boolean)
              .join("\n");
            const confirmed = await ctx.ui.confirm("Stage L2 cache cleanup?", summary);
            if (!confirmed) return deps.text("Cancelled. No cache files were moved.");

            const result = await runtime.cache.stage({
              ...(params.sources?.length ? { sourceIds: params.sources } : {}),
              ...(parsed.values ? { subtypes: parsed.values } : {}),
              ...(params.maxFiles !== undefined ? { maxFiles: params.maxFiles } : {}),
              ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
            });
            await deps.afterMutation?.({
              kind: "cache-staged",
              ...(result.txId ? { txId: result.txId } : {}),
            });
            const lines = [`Staged ${result.totals.files} file(s), ${formatSize(result.totals.bytes)}.`];
            if (result.txId) lines.push(`transaction: ${result.txId}`);
            if (result.observationDir) lines.push(`observation: ${result.observationDir}`);
            if (result.releaseAfter) {
              lines.push(`release after: ${new Date(result.releaseAfter).toISOString()}`);
            }
            if (result.txId) {
              lines.push(`undo with: undo_tx txId=${result.txId} or pifv undo ${result.txId}`);
            }
            if (result.skipped.length) {
              lines.push(`skipped: ${result.skipped.length} (changed, locked or unreadable)`);
            }
            if (result.failures.length) lines.push(`failed: ${result.failures.length}`);
            if (!result.txId) lines.push("No files were staged.");
            return deps.text(lines.join("\n"));
          };
          return deps.withMutationLock ? await deps.withMutationLock(runStage) : await runStage();
        } catch (error) {
          return deps.text(`Cache staging failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "cache_status",
      label: "Inspect cache observation windows",
      description:
        "List staged L2 cache observations with their release deadlines, remaining days, due batches and staging-directory health. Read-only; when a batch is due it prints the exact controlled release command.",
      parameters: CacheStatusSchema,
      async execute(_toolCallId, params: CacheStatusArgs) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const report = await runtime.cache.status({ limit: params.limit ?? 20 });
          return deps.text(formatCacheStatus(report));
        } catch (error) {
          return deps.text(`Cache status failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "release_cache_observation",
      label: "Release an expired cache observation",
      description:
        "Permanently delete one due cache observation from _Trash/cache-observation after an interactive confirmation. Refuses before the observation window expires; use undo_tx to restore instead.",
      parameters: ReleaseObservationSchema,
      async execute(_toolCallId, params: ReleaseObservationArgs, _signal, _onUpdate, ctx) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const report = await runtime.cache.status({ limit: 200 });
          const target = report.observations.find((observation) => observation.record.txId === params.txId);
          if (!target) {
            return deps.text(`Unknown cache observation ${params.txId}. Call cache_status for current ids.`);
          }
          if (target.record.status !== "observing") {
            return deps.text(
              `Observation ${params.txId} is ${target.record.status}; only observing batches can be released.`,
            );
          }
          if (!target.due) {
            return deps.text(
              `Observation ${params.txId} is not due until ${new Date(target.record.releaseAfter).toISOString()} (${target.remainingDays.toFixed(1)} day(s) left). Use undo_tx ${params.txId} to restore it now; no release was performed.`,
            );
          }
          if (!ctx.hasUI) {
            return deps.text(
              "No interactive confirmation is available. Nothing was released; run pi interactively or use `pifv cache release <txId> --confirm` yourself.",
            );
          }
          const confirmed = await ctx.ui.confirm(
            "Permanently release cache observation?",
            [
              `Observation: ${params.txId}`,
              `Files: ${target.record.fileCount}, ${formatSize(target.record.totalBytes)}`,
              `Release deadline: ${new Date(target.record.releaseAfter).toISOString()}`,
              "This deletes only the staged copy in _Trash/cache-observation; it cannot be undone.",
            ].join("\n"),
          );
          if (!confirmed) return deps.text("Cancelled. The observation was not released.");
          const release = async () => runtime.cache.release(params.txId, { confirm: true });
          const result = deps.withMutationLock ? await deps.withMutationLock(release) : await release();
          await deps.afterMutation?.({ kind: "cache-released", txId: params.txId });
          return deps.text(
            [
              `Released ${result.record.txId}`,
              `files: ${result.releasedFiles}, bytes: ${formatSize(result.releasedBytes)}`,
              `removed: ${result.observationDir}`,
              "ledger: status=released",
            ].join("\n"),
          );
        } catch (error) {
          return deps.text(`Cache release failed: ${deps.errorText(error)}`);
        }
      },
    },
  ];
}
