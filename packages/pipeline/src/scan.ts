import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import {
  findMatchingWebpageFileForCompanionDir,
  isInsideRoot,
  mapConcurrent,
  type SourceContext,
  type SourcePolicy,
} from "@pifv/shared";

import type { PipelineResult } from "./pipeline.js";
import type { PipelineRuntime } from "./runtime.js";

export interface ScanEntryInfo {
  path: string;
  entryType: "file" | "directory";
}

export interface ScanStableEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface ScanHooks {
  shouldIgnore?: (filePath: string, source: SourcePolicy) => boolean;
  shouldIgnoreDirectory?: (dirPath: string, source: SourcePolicy) => boolean;
  waitForEntryStable?: (
    entry: ScanEntryInfo,
    source: SourcePolicy,
    options: { signal?: AbortSignal },
  ) => Promise<ScanStableEntry>;
  describeEntry?: (
    entry: ScanEntryInfo,
    source: SourcePolicy,
    stable: ScanStableEntry,
  ) => Promise<SourceContext | undefined>;
}

export interface ScanOutcome {
  file: string;
  status: "applied" | "planned" | "skipped" | "failed" | "ignored";
  reason?: string;
  result?: PipelineResult;
  error?: string;
  /** Wall-clock processing time for this entry, measured by scanDirectory. */
  durationMs?: number;
}

export interface ScanDiscoverySummary {
  dir: string;
  source: SourcePolicy;
  total: number;
  filesCount: number;
  directoriesCount: number;
  remainingDepth: number;
  concurrency: number;
  maxFiles: number;
  truncated: boolean;
  skippedSymlinks: number;
  errors: Array<{ path: string; message: string }>;
}

export interface ScanProgressEvent {
  completed: number;
  total: number;
  outcome: ScanOutcome;
}

export interface ScanDirectoryOptions {
  dir?: string;
  sourceId?: string;
  dryRun?: boolean;
  concurrency?: number;
  maxFiles?: number;
  signal?: AbortSignal;
  hooks?: ScanHooks;
  onDiscovered?: (summary: ScanDiscoverySummary) => void | Promise<void>;
  onProgress?: (event: ScanProgressEvent) => void | Promise<void>;
}

export interface ScanDirectoryReport {
  dir: string;
  sourceId: string;
  total: number;
  processed: number;
  aborted: boolean;
  truncated: boolean;
  skippedSymlinks: number;
  traversalErrors: Array<{ path: string; message: string }>;
  counts: {
    applied: number;
    planned: number;
    skipped: number;
    failed: number;
  };
  results: ScanOutcome[];
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function normalizeScanConcurrency(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value)) return Math.max(1, Math.min(8, fallback));
  return Math.max(1, Math.min(8, value));
}

function resolveScanTargetAndSource(
  runtime: Pick<PipelineRuntime, "config">,
  options: Pick<ScanDirectoryOptions, "dir" | "sourceId">,
): { targetDir: string; source: SourcePolicy } {
  const enabledSources = runtime.config.sources.sources.filter((entry) => entry.enabled);
  if (options.sourceId && !options.dir) {
    const matched = enabledSources.find((entry) => entry.id === options.sourceId);
    if (!matched) {
      throw new Error(`Enabled source not found: ${options.sourceId}`);
    }
    return { targetDir: path.resolve(matched.root), source: matched };
  }

  if (!options.dir) {
    throw new Error("Either dir or sourceId is required to scan");
  }

  const targetDir = path.resolve(options.dir);
  const matchingSources = enabledSources
    .filter((entry) => isInsideRoot(entry.root, targetDir))
    .sort((left, right) => path.resolve(right.root).length - path.resolve(left.root).length);

  if (options.sourceId) {
    const selected = matchingSources.find((entry) => entry.id === options.sourceId);
    if (!selected) {
      throw new Error(`Directory ${targetDir} is not inside enabled source ${options.sourceId}`);
    }
    return { targetDir, source: selected };
  }

  const best = matchingSources[0];
  if (!best) {
    throw new Error(`scan only accepts a directory inside an enabled source root: ${targetDir}`);
  }
  return { targetDir, source: best };
}

/**
 * Bounded breadth-first scan + pipeline execution over an enabled source tree.
 * Keeps `pipeline` independent from `@pifv/watcher` via optional stability/ignore hooks.
 */
export async function scanDirectory(
  runtime: Pick<PipelineRuntime, "config" | "pipeline">,
  options: ScanDirectoryOptions,
): Promise<ScanDirectoryReport> {
  const { targetDir, source } = resolveScanTargetAndSource(runtime, options);

  let info;
  try {
    info = await stat(targetDir);
  } catch (error) {
    throw new Error(`Cannot scan ${targetDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Not a directory: ${targetDir}`);
  }

  const relative = path.relative(path.resolve(source.root), targetDir);
  const scanDepth = relative ? relative.split(path.sep).filter(Boolean).length : 0;
  if (scanDepth > source.maxDepth) {
    throw new Error(
      `scan directory is ${scanDepth} level(s) below ${source.id}, but its maxDepth is ${source.maxDepth}; point the source root at that folder or raise maxDepth on a copy-only source`,
    );
  }

  const remainingDepth = Math.max(0, source.maxDepth - scanDepth);
  const maxFiles = Math.max(
    1,
    Math.min(Number.isFinite(options.maxFiles) ? (options.maxFiles as number) : 50_000, 1_000_000),
  );
  const includeTopLevelDirectories =
    source.kind === "l1" && source.strategy === "move" && remainingDepth === 0;

  const collectedFiles: string[] = [];
  const candidateDirectories: string[] = [];
  const traversalErrors: Array<{ path: string; message: string }> = [];
  const queue: Array<{ directory: string; depth: number }> = [{ directory: targetDir, depth: 0 }];
  const visited = new Set<string>([pathKey(targetDir)]);
  let skippedSymlinks = 0;
  let truncated = false;

  while (queue.length > 0) {
    if (options.signal?.aborted) break;
    const current = queue.shift();
    if (!current) break;

    let entries;
    try {
      entries = await readdir(current.directory, { withFileTypes: true });
    } catch (error) {
      traversalErrors.push({
        path: current.directory,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    entries.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }),
    );

    for (const entry of entries) {
      if (options.signal?.aborted) break;
      const absolute = path.join(current.directory, entry.name);

      if (entry.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (options.hooks?.shouldIgnoreDirectory?.(absolute, source)) continue;
        if (current.depth === 0 && includeTopLevelDirectories) {
          candidateDirectories.push(absolute);
        }
        if (current.depth >= remainingDepth) continue;
        const key = pathKey(absolute);
        if (visited.has(key)) continue;
        visited.add(key);
        queue.push({ directory: absolute, depth: current.depth + 1 });
        continue;
      }

      if (!entry.isFile()) continue;
      if (options.hooks?.shouldIgnore?.(absolute, source)) continue;
      if (collectedFiles.length >= maxFiles) {
        truncated = true;
        break;
      }
      collectedFiles.push(absolute);
    }

    if (truncated) break;
  }

  const standaloneDirs: string[] = [];
  for (const dirPath of candidateDirectories) {
    if (options.signal?.aborted) break;
    if (await findMatchingWebpageFileForCompanionDir(dirPath)) continue;
    standaloneDirs.push(dirPath);
  }

  const items: ScanEntryInfo[] = [
    ...collectedFiles.map((filePath) => ({ path: filePath, entryType: "file" as const })),
    ...standaloneDirs.map((dirPath) => ({ path: dirPath, entryType: "directory" as const })),
  ].sort((left, right) => left.path.localeCompare(right.path));

  const concurrency = normalizeScanConcurrency(options.concurrency, runtime.config.agent.watcher.concurrency);
  const dryRun = options.dryRun ?? runtime.config.agent.dryRun;

  if (options.onDiscovered) {
    await options.onDiscovered({
      dir: targetDir,
      source,
      total: items.length,
      filesCount: collectedFiles.length,
      directoriesCount: standaloneDirs.length,
      remainingDepth,
      concurrency,
      maxFiles,
      truncated,
      skippedSymlinks,
      errors: traversalErrors,
    });
  }

  let completed = 0;
  const maybeOutcomes = await mapConcurrent(
    items,
    concurrency,
    async (item): Promise<ScanOutcome | undefined> => {
      if (options.signal?.aborted) return undefined;

      const file = item.path;
      const startedAt = Date.now();
      let outcome: ScanOutcome;

      if (item.entryType === "file" && options.hooks?.shouldIgnore?.(file, source)) {
        outcome = { file, status: "ignored", reason: "adapter filter", durationMs: Date.now() - startedAt };
      } else {
        try {
          const stable = options.hooks?.waitForEntryStable
            ? await options.hooks.waitForEntryStable(
                item,
                source,
                options.signal ? { signal: options.signal } : {},
              )
            : await stat(file).then((stats) => ({
                path: file,
                size: stats.size,
                mtimeMs: stats.mtimeMs,
              }));

          if (options.signal?.aborted) return undefined;

          const sourceContext = options.hooks?.describeEntry
            ? await options.hooks.describeEntry(item, source, stable)
            : undefined;

          const result = await runtime.pipeline.process(stable.path, {
            sourceId: source.id,
            adapterId: source.adapter,
            entryType: item.entryType,
            ...(sourceContext ? { sourceContext } : {}),
            dryRun,
            ...(options.signal ? { signal: options.signal } : {}),
          });

          outcome = {
            file,
            status:
              result.status === "skipped" ? "skipped" : result.status === "planned" ? "planned" : "applied",
            ...(result.status === "skipped" ? { reason: result.reason } : {}),
            result,
            durationMs: Date.now() - startedAt,
          };
        } catch (error) {
          if (options.signal?.aborted) return undefined;
          outcome = {
            file,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
            durationMs: Date.now() - startedAt,
          };
        }
      }

      completed += 1;
      if (options.onProgress) {
        await options.onProgress({
          completed,
          total: items.length,
          outcome,
        });
      }
      return outcome;
    },
  );

  const results = maybeOutcomes.filter((entry): entry is ScanOutcome => entry !== undefined);
  const counts = {
    applied: results.filter((entry) => entry.status === "applied").length,
    planned: results.filter((entry) => entry.status === "planned").length,
    skipped: results.filter((entry) => entry.status === "skipped" || entry.status === "ignored").length,
    failed: results.filter((entry) => entry.status === "failed").length,
  };

  return {
    dir: targetDir,
    sourceId: source.id,
    total: items.length,
    processed: results.length,
    aborted: Boolean(options.signal?.aborted),
    truncated,
    skippedSymlinks,
    traversalErrors,
    counts,
    results,
  };
}
