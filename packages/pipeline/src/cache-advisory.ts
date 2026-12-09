import type { LoadedConfig } from "@pifv/shared";
import type { Ledger } from "@pifv/fs-guard";

const DAY_MS = 86_400_000;

export interface PifvCacheAdvisory {
  generatedAt: number;
  observingFiles: number;
  observingBytes: number;
  bloat: Array<{
    sourceId: string;
    software?: string;
    bytes: number;
    thresholdBytes: number;
    overByBytes: number;
  }>;
  dueBatches: Array<{ txId: string; releaseAfter: number; files: number; bytes: number }>;
  soonBatches: Array<{ txId: string; releaseAfter: number; files: number; bytes: number }>;
  warnings: string[];
}

export function renderCacheAdvisory(cache: PifvCacheAdvisory | undefined): string[] {
  if (!cache) return [];
  const lines: string[] = [];
  for (const alert of cache.bloat.slice(0, 6)) {
    lines.push(
      `- [bloat] ${alert.software ?? alert.sourceId}: ${formatBytes(alert.bytes)} / threshold ${formatBytes(alert.thresholdBytes)} (over ${formatBytes(alert.overByBytes)})`,
    );
  }
  for (const batch of cache.dueBatches.slice(0, 6)) {
    lines.push(
      `- [release due] ${batch.txId}: ${batch.files} file(s), ${formatBytes(batch.bytes)}; observation window expired`,
    );
  }
  for (const batch of cache.soonBatches.slice(0, 6)) {
    lines.push(
      `- [release soon] ${batch.txId}: ${batch.files} file(s), ${formatBytes(batch.bytes)}; due ${new Date(batch.releaseAfter).toISOString().slice(0, 10)}`,
    );
  }
  if (lines.length === 0) {
    lines.push(
      `- no bloat or due releases; ${cache.observingFiles} observation batch(es), ${formatBytes(cache.observingBytes)} staged`,
    );
  }
  return lines;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}
/**
 * Cheap cache advisory from the ledger only: no filesystem audit in the hot
 * prompt path. The periodic patrol persists bloat rows; observation batches
 * come from `cache_observations`, so the L3 agent can always answer "what can
 * be cleaned, and when is it safe?".
 */
export function buildCacheAdvisory(config: LoadedConfig, ledger: Ledger, now: number): PifvCacheAdvisory {
  const warnDays = config.agent.watcher.cachePatrol?.warnDays ?? 3;
  const warnMs = warnDays * DAY_MS;
  const observations = ledger.listCacheObservations(100);
  const summary = ledger.cacheObservationSummary(now);
  const toBatch = (record: (typeof observations)[number]) => ({
    txId: record.txId,
    releaseAfter: record.releaseAfter,
    files: record.fileCount,
    bytes: record.totalBytes,
  });
  const observing = observations.filter((record) => record.status === "observing");
  const patrol = ledger.listCachePatrol();
  return {
    generatedAt: now,
    observingFiles: summary.observing,
    observingBytes: summary.observingBytes,
    bloat: patrol
      .filter((row) => row.overThreshold)
      .map((row) => ({
        sourceId: row.sourceId,
        ...(row.software ? { software: row.software } : {}),
        bytes: row.bytes,
        thresholdBytes: row.thresholdBytes,
        overByBytes: Math.max(0, row.bytes - row.thresholdBytes),
      })),
    dueBatches: observing.filter((record) => now >= record.releaseAfter).map(toBatch),
    soonBatches: observing
      .filter((record) => record.releaseAfter > now && record.releaseAfter - now <= warnMs)
      .map(toBatch),
    warnings: patrol
      .filter((row) => row.alert)
      .map((row) => row.alert ?? "")
      .filter(Boolean),
  };
}
