import { CACHE_SUBTYPES, type CacheSubtype } from "@pifv/shared";

import type {
  CacheAuditSummary,
  CacheEntryAudit,
  CacheSoftwareSummary,
  CacheSourceAudit,
  CacheSubtypeSummary,
} from "./cache-governance.js";

export function emptySubtypeSummary(subtype: CacheSubtype, thresholdBytes: number): CacheSubtypeSummary {
  return {
    subtype,
    files: 0,
    bytes: 0,
    hotFiles: 0,
    warmFiles: 0,
    coldFiles: 0,
    hotBytes: 0,
    warmBytes: 0,
    coldBytes: 0,
    releasableFiles: 0,
    releasableBytes: 0,
    keepFiles: 0,
    protectedFiles: 0,
    lockedFiles: 0,
    temporaryFiles: 0,
    overThreshold: false,
    thresholdBytes,
    overByBytes: 0,
  };
}

export function summarizeEntries(
  entries: CacheEntryAudit[],
  thresholdBytes: number,
): {
  subtypes: CacheSubtypeSummary[];
  files: number;
  bytes: number;
  overThreshold: boolean;
  overByBytes: number;
} {
  const counters = new Map<CacheSubtype, CacheSubtypeSummary>();
  for (const subtype of CACHE_SUBTYPES) {
    counters.set(subtype, emptySubtypeSummary(subtype, thresholdBytes));
  }
  for (const entry of entries) {
    const summary = counters.get(entry.subtype);
    if (!summary) continue;
    summary.files += 1;
    summary.bytes += entry.sizeBytes;
    if (entry.temperature === "hot") {
      summary.hotFiles += 1;
      summary.hotBytes += entry.sizeBytes;
    } else if (entry.temperature === "warm") {
      summary.warmFiles += 1;
      summary.warmBytes += entry.sizeBytes;
    } else {
      summary.coldFiles += 1;
      summary.coldBytes += entry.sizeBytes;
    }
    if (entry.disposition === "release") {
      summary.releasableFiles += 1;
      summary.releasableBytes += entry.sizeBytes;
    } else if (entry.disposition === "keep") summary.keepFiles += 1;
    else if (entry.disposition === "protected") summary.protectedFiles += 1;
    else if (entry.disposition === "locked") summary.lockedFiles += 1;
    else if (entry.disposition === "temporary") summary.temporaryFiles += 1;
  }
  const subtypes = [...counters.values()];
  for (const summary of subtypes) {
    summary.overThreshold = summary.bytes >= summary.thresholdBytes && summary.bytes > 0;
    summary.overByBytes = Math.max(0, summary.bytes - summary.thresholdBytes);
  }
  const files = entries.length;
  const bytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return {
    subtypes,
    files,
    bytes,
    overThreshold: bytes >= thresholdBytes && bytes > 0,
    overByBytes: Math.max(0, bytes - thresholdBytes),
  };
}

export function summarizeSoftware(
  sources: CacheSourceAudit[],
  thresholdBytes: number,
): CacheSoftwareSummary[] {
  const groups = new Map<string, CacheSourceAudit[]>();
  for (const source of sources) {
    const group = groups.get(source.software) ?? [];
    group.push(source);
    groups.set(source.software, group);
  }
  const result: CacheSoftwareSummary[] = [];
  for (const [software, group] of groups) {
    const entries = group.flatMap((source) => source.entries);
    const rollup = summarizeEntries(entries, thresholdBytes);
    result.push({
      software,
      sourceIds: group.map((source) => source.sourceId),
      thresholdBytes,
      files: rollup.files,
      bytes: rollup.bytes,
      releasableFiles: rollup.subtypes.reduce((sum, subtype) => sum + subtype.releasableFiles, 0),
      releasableBytes: rollup.subtypes.reduce((sum, subtype) => sum + subtype.releasableBytes, 0),
      overThreshold: rollup.overThreshold,
      overByBytes: rollup.overByBytes,
      subtypes: rollup.subtypes,
    });
  }
  return result.sort((left, right) => right.bytes - left.bytes);
}

export function mergeSubtypeSummary(target: CacheSubtypeSummary, source: CacheSubtypeSummary): void {
  target.files += source.files;
  target.bytes += source.bytes;
  target.hotFiles += source.hotFiles;
  target.warmFiles += source.warmFiles;
  target.coldFiles += source.coldFiles;
  target.hotBytes += source.hotBytes;
  target.warmBytes += source.warmBytes;
  target.coldBytes += source.coldBytes;
  target.releasableFiles += source.releasableFiles;
  target.releasableBytes += source.releasableBytes;
  target.keepFiles += source.keepFiles;
  target.protectedFiles += source.protectedFiles;
  target.lockedFiles += source.lockedFiles;
  target.temporaryFiles += source.temporaryFiles;
}

export function summarizeReport(
  sources: CacheSourceAudit[],
  subtypes: CacheSubtypeSummary[],
  candidates: CacheEntryAudit[],
  softwareCount: number,
): CacheAuditSummary {
  const entries = sources.flatMap((source) => source.entries);
  return {
    sources: sources.length,
    l2Sources: sources.length,
    software: softwareCount,
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    releasableFiles: candidates.length,
    releasableBytes: candidates.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    keptFiles: entries.filter((entry) => entry.disposition === "keep").length,
    protectedFiles: entries.filter((entry) => entry.disposition === "protected").length,
    lockedFiles: entries.filter((entry) => entry.disposition === "locked").length,
    temporaryFiles: entries.filter((entry) => entry.disposition === "temporary").length,
    bloatedSources: sources.filter((source) => source.overThreshold).length,
    bloatedSubtypes: subtypes.filter((subtype) => subtype.overThreshold).length,
    subtypes,
  };
}
