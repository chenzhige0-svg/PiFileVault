import path from "node:path";

import type { LoadedConfig } from "@pifv/shared";
import type { Ledger } from "@pifv/fs-guard";

import type { CacheGovernanceService, CacheStatusReport } from "./cache-governance.js";

const DAY_MS = 86_400_000;

export type CachePatrolAlertKind = "bloat" | "release-due" | "release-soon";

export interface CachePatrolAlert {
  kind: CachePatrolAlertKind;
  message: string;
  sourceId?: string;
  txId?: string;
  files?: number;
  bytes?: number;
  overByBytes?: number;
  releaseAfter?: number;
}

export interface CachePatrolReport {
  generatedAt: number;
  checkedSources: number;
  auditWarnings: string[];
  alerts: CachePatrolAlert[];
  status: CacheStatusReport;
}

export interface CachePatrolOptions {
  now?: number;
  warnDays?: number;
  bloatThresholdBytes?: number;
  signal?: AbortSignal;
}

/**
 * Read-only cache patrol: audits enabled cache/mixed L2 sources, checks due
 * observation batches, and persists a compact per-source bloat snapshot so the
 * L3 system prompt can surface "what can be cleaned" without a full rescan.
 */
export class CachePatrolService {
  private readonly config: LoadedConfig;
  private readonly cache: CacheGovernanceService;
  private readonly ledger: Ledger;

  constructor(deps: { config: LoadedConfig; cache: CacheGovernanceService; ledger: Ledger }) {
    this.config = deps.config;
    this.cache = deps.cache;
    this.ledger = deps.ledger;
  }

  async patrol(options: CachePatrolOptions = {}): Promise<CachePatrolReport> {
    const now = options.now ?? Date.now();
    const warnDays = Math.max(0, options.warnDays ?? this.config.agent.watcher.cachePatrol?.warnDays ?? 3);
    const audit = await this.cache.audit({
      ...(options.now !== undefined ? { now } : {}),
      ...(options.bloatThresholdBytes !== undefined
        ? { bloatThresholdBytes: options.bloatThresholdBytes }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const status = await this.cache.status({ now });
    const alerts: CachePatrolAlert[] = [];

    for (const source of audit.sources) {
      if (source.status !== "ok") continue;
      const over = source.overThreshold && source.bytes > source.thresholdBytes;
      const sourceCandidates = over
        ? audit.manifest.candidates.filter((entry) => entry.sourceId === source.sourceId)
        : [];
      const sampleNames = sourceCandidates
        .slice(0, 3)
        .map((entry) => path.basename(entry.path))
        .join(", ");
      this.ledger.recordCachePatrol({
        sourceId: source.sourceId,
        software: source.software,
        checkedAt: audit.generatedAt,
        files: source.files,
        bytes: source.bytes,
        thresholdBytes: source.thresholdBytes,
        overThreshold: over,
        ...(over
          ? {
              alert: `${source.software}: ${formatBytes(source.bytes)} exceeds ${formatBytes(source.thresholdBytes)}; ${sourceCandidates.length} releasable file(s)${sampleNames ? `, e.g. ${sampleNames}` : ""}`,
            }
          : {}),
      });
      if (over) {
        alerts.push({
          kind: "bloat",
          sourceId: source.sourceId,
          bytes: source.bytes,
          overByBytes: source.overByBytes,
          message: `${source.software} cache is ${formatBytes(source.overByBytes)} over its ${formatBytes(source.thresholdBytes)} threshold; ${sourceCandidates.length} releasable file(s)${sampleNames ? `, e.g. ${sampleNames}` : ""}`,
        });
      }
    }

    for (const observation of status.observations) {
      const record = observation.record;
      if (record.status !== "observing") continue;
      if (observation.due) {
        alerts.push({
          kind: "release-due",
          txId: record.txId,
          files: record.fileCount,
          bytes: record.totalBytes,
          releaseAfter: record.releaseAfter,
          message: `Observation ${record.txId} is due for release (${record.fileCount} file(s), ${formatBytes(record.totalBytes)})`,
        });
        continue;
      }
      if (observation.remainingDays <= warnDays) {
        alerts.push({
          kind: "release-soon",
          txId: record.txId,
          files: record.fileCount,
          bytes: record.totalBytes,
          releaseAfter: record.releaseAfter,
          message: `Observation ${record.txId} releases in ${Math.max(0, Math.ceil(observation.remainingMs / DAY_MS))} day(s)`,
        });
      }
    }

    return {
      generatedAt: now,
      checkedSources: audit.sources.filter((source) => source.status === "ok").length,
      auditWarnings: audit.warnings,
      alerts,
      status,
    };
  }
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

export const CACHE_PATROL_DAY_MS = DAY_MS;
