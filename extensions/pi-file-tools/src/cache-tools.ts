import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CacheStatusReport, PipelineRuntime } from "@pifv/pipeline";
import type { RouterMode } from "@pifv/shared";
import { Type, type Static } from "typebox";

export interface CacheToolDeps {
  runtimeFor: (mode: RouterMode) => Promise<PipelineRuntime>;
  text: (value: string) => {
    content: Array<{ type: "text"; text: string }>;
    details: Record<string, unknown>;
  };
  errorText: (error: unknown) => string;
}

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

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 || value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatStatus(report: CacheStatusReport): string {
  const { summary } = report;
  const lines = [
    `Cache observations at ${new Date(report.now).toISOString()}`,
    `Observing ${summary.observing} batch(es), ${formatBytes(summary.observingBytes)}; due ${summary.due} batch(es), ${formatBytes(summary.dueBytes)}`,
    `History: released=${summary.released} restored=${summary.restored} failed=${summary.failed}`,
  ];
  if (report.observations.length === 0) {
    lines.push("No observations yet. Run stage_cache_cleanup after audit_caches.");
    return lines.join("\n");
  }
  for (const observation of report.observations) {
    const record = observation.record;
    const state =
      record.status === "observing"
        ? observation.due
          ? "DUE FOR RELEASE"
          : `${observation.remainingDays.toFixed(1)} day(s) left`
        : record.status.toUpperCase();
    lines.push(
      `${record.txId}  ${state}`,
      `  ${record.fileCount} file(s), ${formatBytes(record.totalBytes)}; created=${new Date(record.createdAt).toISOString()} releaseAfter=${new Date(record.releaseAfter).toISOString()}`,
      `  sources=${record.sourceIds.join(",") || "(none)"}${observation.observationDirExists ? "" : "  STAGING DIRECTORY MISSING"}`,
    );
    if (record.status === "observing" && observation.due) {
      lines.push(
        `  release: release_cache_observation txId=${record.txId} (interactive confirmation) or pifv cache release ${record.txId} --confirm`,
      );
    } else if (record.status === "observing") {
      lines.push(`  restore/abort: pifv undo ${record.txId}`);
    }
    if (record.notes) lines.push(`  notes: ${record.notes}`);
  }
  if (summary.due > 0) {
    lines.push(
      "",
      "Release is permanent: it deletes only the staged observation copy. Verify the host software still works before confirming.",
    );
  }
  return lines.join("\n");
}

/**
 * Read-only observation dashboard plus the one controlled permanent-release
 * path. Release requires an expired window and an interactive confirmation.
 */
export function registerCacheTools(pi: ExtensionAPI, deps: CacheToolDeps): void {
  pi.registerTool({
    name: "cache_status",
    label: "Inspect cache observation windows",
    description:
      "List staged L2 cache observations with their release deadlines, remaining days, due batches and staging-directory health. Read-only; when a batch is due it prints the exact controlled release command.",
    parameters: CacheStatusSchema,
    async execute(_toolCallId, params: CacheStatusArgs) {
      try {
        const runtime = await deps.runtimeFor("mock");
        const report = await runtime.cache.status({ limit: params.limit ?? 20 });
        return deps.text(formatStatus(report));
      } catch (error) {
        return deps.text(`Cache status failed: ${deps.errorText(error)}`);
      }
    },
  });

  pi.registerTool({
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
            `Files: ${target.record.fileCount}, ${formatBytes(target.record.totalBytes)}`,
            `Release deadline: ${new Date(target.record.releaseAfter).toISOString()}`,
            "This deletes only the staged copy in _Trash/cache-observation; it cannot be undone.",
          ].join("\n"),
        );
        if (!confirmed) return deps.text("Cancelled. The observation was not released.");
        const result = await runtime.cache.release(params.txId, { confirm: true });
        return deps.text(
          [
            `Released ${result.record.txId}`,
            `files: ${result.releasedFiles}, bytes: ${formatBytes(result.releasedBytes)}`,
            `removed: ${result.observationDir}`,
            "ledger: status=released",
          ].join("\n"),
        );
      } catch (error) {
        return deps.text(`Cache release failed: ${deps.errorText(error)}`);
      }
    },
  });
}
