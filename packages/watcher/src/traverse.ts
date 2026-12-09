import { readdir } from "node:fs/promises";
import path from "node:path";

import type { SourceAdapter } from "./adapters/base.js";

export interface SourceFileEntry {
  /** Absolute path. */
  path: string;
  /** Path relative to the traversal root, POSIX separators. */
  relativePath: string;
  /** 0 for direct children of the root, 1 for one nested directory, ... */
  depth: number;
}

export interface CollectSourceFilesOptions {
  /** Directory to walk. It does not have to be the source root. */
  root: string;
  /**
   * Maximum nested directory depth below `root`. Files directly in the root
   * are depth 0. Negative values are treated as 0.
   */
  maxDepth: number;
  /** Adapter filters; when omitted every non-symlink regular file is listed. */
  adapter?: Pick<SourceAdapter, "shouldIgnore" | "shouldIgnoreDirectory">;
  /** Hard cap on returned files so one huge cache cannot hang a scan. */
  maxEntries?: number;
  /** Hard cap on directory visits, independent of the number of files found. */
  maxDirectories?: number;
  /** Also list direct non-ignored child directories at depth 0 (without descending when maxDepth is 0). */
  includeTopLevelDirectories?: boolean;
  signal?: AbortSignal;
}

export interface CollectSourceFilesResult {
  root: string;
  files: SourceFileEntry[];
  directories: SourceFileEntry[];
  truncated: boolean;
  skippedSymlinks: number;
  /** Unreadable directories. Traversal continues with the rest of the tree. */
  errors: Array<{ path: string; message: string }>;
}

const DEFAULT_MAX_ENTRIES = 50_000;

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/**
 * Bounded breadth-first traversal for L2 trees.
 *
 * Safety rules: symlinks and junctions are never followed or returned, hidden
 * directories are skipped, maxDepth is enforced, unreadable branches do not
 * abort the walk, and the total number of files is capped.
 */
export async function collectSourceFiles(
  options: CollectSourceFilesOptions,
): Promise<CollectSourceFilesResult> {
  const root = path.resolve(options.root);
  const maxDepth = Math.max(0, options.maxDepth);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const files: SourceFileEntry[] = [];
  const directories: SourceFileEntry[] = [];
  const errors: Array<{ path: string; message: string }> = [];
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
  const visited = new Set<string>([pathKey(root)]);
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
      errors.push({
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
        if (options.adapter?.shouldIgnoreDirectory(absolute)) continue;
        if (current.depth === 0 && options.includeTopLevelDirectories) {
          directories.push({
            path: absolute,
            relativePath: path.relative(root, absolute).replace(/\\/g, "/"),
            depth: 0,
          });
        }
        if (current.depth >= maxDepth) continue;
        const key = pathKey(absolute);
        if (visited.has(key)) continue;
        if (options.maxDirectories !== undefined && visited.size >= options.maxDirectories) {
          truncated = true;
          continue;
        }
        visited.add(key);
        queue.push({ directory: absolute, depth: current.depth + 1 });
        continue;
      }

      if (!entry.isFile()) continue;
      if (options.adapter?.shouldIgnore(absolute)) continue;
      if (files.length >= maxEntries) {
        truncated = true;
        break;
      }
      files.push({
        path: absolute,
        relativePath: path.relative(root, absolute).replace(/\\/g, "/"),
        depth: current.depth,
      });
    }

    if (truncated && files.length >= maxEntries) break;
  }

  return { root, files, directories, truncated, skippedSymlinks, errors };
}
