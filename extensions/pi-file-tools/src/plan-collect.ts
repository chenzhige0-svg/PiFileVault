import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { matchSourceAdapter, type PipelineRuntime } from "@pifv/pipeline";
import type { SourcePolicy } from "@pifv/shared";

import type { PlannedFile, SkippedFile } from "./plan-store.js";

const SKIP_DIRS = new Set([".git", "node_modules", "_Trash", "_Review", "_Incoming"]);

export interface CollectDirectoryOptions {
  recursive: boolean;
  extension?: string;
  nameRegex?: RegExp;
  limit: number;
}

/**
 * Directory collection for L3 plans. When the directory sits inside a source,
 * the same adapter filters and maxDepth budget as watcher/scan apply, so a
 * plan_batch preview cannot surface files the source explicitly excludes.
 */
export async function collectDirectoryFiles(
  sources: readonly SourcePolicy[],
  rootDir: string,
  options: CollectDirectoryOptions,
): Promise<string[]> {
  const match = matchSourceAdapter(sources, rootDir);
  if (match && match.depth > match.source.maxDepth) return [];
  const maxDepth = options.recursive ? (match?.remainingDepth ?? Number.POSITIVE_INFINITY) : 0;
  const queue: Array<{ directory: string; depth: number }> = [{ directory: rootDir, depth: 0 }];
  const collected: string[] = [];

  let current: { directory: string; depth: number } | undefined;
  while (collected.length < options.limit && (current = queue.shift()) !== undefined) {
    const entries = await readdir(current.directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (collected.length >= options.limit) break;
      const fullPath = path.join(current.directory, entry.name);
      if (entry.isDirectory()) {
        if (current.depth >= maxDepth) continue;
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        if (match?.adapter.shouldIgnoreDirectory(fullPath)) continue;
        queue.push({ directory: fullPath, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (match?.adapter.shouldIgnore(fullPath)) continue;
      if (options.extension && path.extname(entry.name).toLowerCase() !== options.extension) continue;
      if (options.nameRegex && !options.nameRegex.test(entry.name)) continue;
      collected.push(fullPath);
    }
  }

  return collected;
}

export async function collectPlan(
  runtime: PipelineRuntime,
  paths: string[],
): Promise<{ files: PlannedFile[]; skipped: SkippedFile[] }> {
  const files: PlannedFile[] = [];
  const skipped: SkippedFile[] = [];

  for (const sourcePath of paths) {
    const result = await runtime.pipeline.process(sourcePath, { dryRun: true });
    if (result.status === "skipped") {
      skipped.push({ sourcePath, reason: result.reason });
      continue;
    }
    if (!result.targetPath) {
      skipped.push({ sourcePath, reason: "index-only plan has no destination; nothing to apply" });
      continue;
    }
    const sourceInfo = await stat(sourcePath);
    files.push({
      sourcePath,
      profile: result.profile,
      plan: result.plan,
      policy: result.policy,
      targetPath: result.targetPath,
      sourceSize: sourceInfo.size,
      sourceMtimeMs: sourceInfo.mtimeMs,
    });
  }

  return { files, skipped };
}
