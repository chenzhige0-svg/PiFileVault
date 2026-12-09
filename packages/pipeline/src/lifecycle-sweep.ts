import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { isJunkFileName, isTemporaryFileName, type LoadedConfig, type SourcePolicy } from "@pifv/shared";
import type { Ledger } from "@pifv/fs-guard";
import { createAdapter, describeEntry, type SourceAdapter } from "@pifv/watcher";

import type { FilePipeline, PipelineResult } from "./pipeline.js";

export interface LifecycleSweepOptions {
  dryRun?: boolean;
  sourceIds?: string[];
  maxFiles?: number;
  now?: number;
  signal?: AbortSignal;
}

export interface LifecycleSweepOutcome {
  sourceId: string;
  path: string;
  status: "archived" | "observed" | "skipped" | "failed";
  reason?: string;
  ageDays?: number;
  result?: PipelineResult;
}

export interface LifecycleSweepReport {
  startedAt: number;
  dryRun: boolean;
  considered: number;
  archived: number;
  observed: number;
  skipped: number;
  failed: number;
  truncated: boolean;
  outcomes: LifecycleSweepOutcome[];
}

const DEFAULT_MAX_FILES = 2_000;

/**
 * Low-frequency patrol for `lifecycle-archive` sources. Files turning cold do
 * not emit filesystem events, so watch/server must re-scan the source root on a
 * timer. Only cold candidates reach the pipeline; hot files are counted and
 * left untouched, and unchanged fingerprints are not processed twice.
 */
export class LifecycleSweepService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private readonly pipeline: FilePipeline;

  constructor(deps: { config: LoadedConfig; ledger: Ledger; pipeline: FilePipeline }) {
    this.config = deps.config;
    this.ledger = deps.ledger;
    this.pipeline = deps.pipeline;
  }

  lifecycleSources(): SourcePolicy[] {
    return this.config.sources.sources.filter(
      (source) => source.enabled && source.kind === "l2" && source.strategy === "lifecycle-archive",
    );
  }

  async sweep(options: LifecycleSweepOptions = {}): Promise<LifecycleSweepReport> {
    const startedAt = options.now ?? Date.now();
    const dryRun = options.dryRun ?? this.config.agent.dryRun;
    const maxFiles = Math.max(1, Math.min(options.maxFiles ?? DEFAULT_MAX_FILES, 100_000));
    const selected = this.lifecycleSources().filter(
      (source) => !options.sourceIds?.length || options.sourceIds.includes(source.id),
    );
    const outcomes: LifecycleSweepOutcome[] = [];
    let considered = 0;
    let truncated = false;

    for (const source of selected) {
      if (options.signal?.aborted) break;
      const adapter = createAdapter(source);
      const queue: Array<{ directory: string; depth: number }> = [
        { directory: path.resolve(source.root), depth: 0 },
      ];
      let current: { directory: string; depth: number } | undefined;
      while ((current = queue.shift()) !== undefined) {
        if (options.signal?.aborted) break;
        let entries;
        try {
          entries = await readdir(current.directory, { withFileTypes: true });
        } catch {
          continue;
        }
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
          if (options.signal?.aborted) break;
          const fullPath = path.join(current.directory, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (current.depth < source.maxDepth && !adapter.shouldIgnoreDirectory(fullPath)) {
              queue.push({ directory: fullPath, depth: current.depth + 1 });
            }
            continue;
          }
          if (!entry.isFile()) continue;
          if (considered >= maxFiles) {
            truncated = true;
            break;
          }
          considered += 1;
          const outcome = await this.consider(source, adapter, fullPath, startedAt, dryRun, options);
          if (outcome) outcomes.push(outcome);
        }
        if (truncated) break;
      }
      if (truncated) break;
    }

    return {
      startedAt,
      dryRun,
      considered,
      archived: outcomes.filter((entry) => entry.status === "archived").length,
      observed: outcomes.filter((entry) => entry.status === "observed").length,
      skipped: outcomes.filter((entry) => entry.status === "skipped").length,
      failed: outcomes.filter((entry) => entry.status === "failed").length,
      truncated,
      outcomes,
    };
  }

  private async consider(
    source: SourcePolicy,
    adapter: SourceAdapter,
    filePath: string,
    now: number,
    dryRun: boolean,
    options: LifecycleSweepOptions,
  ): Promise<LifecycleSweepOutcome | undefined> {
    const name = path.basename(filePath);
    if (name.startsWith(".") || isJunkFileName(name)) return undefined;
    if (
      isTemporaryFileName(name, [...this.config.agent.watcher.ignoreExtensions, ...source.ignoreExtensions])
    ) {
      return undefined;
    }
    if (adapter.shouldIgnore(filePath)) {
      return {
        sourceId: source.id,
        path: filePath,
        status: "skipped",
        reason: "adapter filtered this entry",
      };
    }

    let info;
    try {
      info = await stat(filePath);
      if (!info.isFile()) return undefined;
    } catch (error) {
      return {
        sourceId: source.id,
        path: filePath,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const fingerprint = this.ledger.getSourceFingerprint(source.id, filePath);
    if (
      fingerprint &&
      fingerprint.status !== "missing" &&
      fingerprint.mtimeMs === info.mtimeMs &&
      fingerprint.size === info.size
    ) {
      return {
        sourceId: source.id,
        path: filePath,
        status: "skipped",
        reason: "source fingerprint already ingested",
      };
    }

    const lifecycle = adapter.evaluateLifecycle(filePath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
    });
    if (lifecycle.state !== "cold") {
      return {
        sourceId: source.id,
        path: filePath,
        status: "skipped",
        reason: lifecycle.reason ?? `lifecycle state is ${lifecycle.state}`,
        ageDays: lifecycle.ageDays,
      };
    }

    try {
      const sourceContext = await describeEntry(adapter, filePath, {
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
      const result = await this.pipeline.process(filePath, {
        sourceId: source.id,
        adapterId: adapter.id,
        sourceContext,
        dryRun,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (result.status === "skipped") {
        return {
          sourceId: source.id,
          path: filePath,
          status: "skipped",
          reason: result.reason,
          ageDays: lifecycle.ageDays,
          result,
        };
      }
      return {
        sourceId: source.id,
        path: filePath,
        status: result.plan.strategy === "index-only" ? "observed" : "archived",
        ageDays: lifecycle.ageDays,
        result,
      };
    } catch (error) {
      return {
        sourceId: source.id,
        path: filePath,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
        ageDays: lifecycle.ageDays,
      };
    }
  }
}
