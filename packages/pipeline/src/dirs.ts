import { readdir } from "node:fs/promises";
import path from "node:path";

import { toPosixPath, type DirectorySnapshot } from "@pifv/shared";

const SKIP_DIRECTORIES = new Set([
  "_Review",
  "_Trash",
  "_Inbox_Test",
  "node_modules",
  ".git",
  "System Volume Information",
]);

const SKIP_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);

export interface ListExistingDirsOptions {
  /** Directory under the sandbox root that holds archived files. */
  workspaceDir?: string;
  /** Maximum depth, counting the workspace itself as depth 1. */
  maxDepth?: number;
  /** Number of representative filenames to show per directory. */
  maxSamples?: number;
}

/**
 * Returns the semantic router's view of the archive: only `<root>/<Workspace>`,
 * never `_Review` / `_Trash` / `_Inbox_Test`. Each directory carries a direct
 * file count and 2-3 sample names so the model can tell what already lives
 * there. The filesystem is the source of truth here; the SQLite index may be
 * stale after a manual move or an aborted transaction.
 */
export async function listExistingDirs(
  root: string,
  options: ListExistingDirsOptions = {},
): Promise<DirectorySnapshot[]> {
  const workspaceDir = options.workspaceDir ?? "Workspace";
  const maxDepth = Math.max(1, options.maxDepth ?? 3);
  const maxSamples = Math.max(0, options.maxSamples ?? 3);
  const workspaceRoot = path.join(root, workspaceDir);
  const results: DirectorySnapshot[] = [];
  const queue: Array<{ directory: string; relative: string; depth: number }> = [
    { directory: workspaceRoot, relative: toPosixPath(workspaceDir), depth: 1 },
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;

    let entries;
    try {
      entries = await readdir(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }

    const files = entries
      .filter(
        (entry) => entry.isFile() && !entry.name.startsWith(".") && !SKIP_FILES.has(entry.name.toLowerCase()),
      )
      .map((entry) => entry.name);

    results.push({
      path: current.relative,
      fileCount: files.length,
      sampleFiles: pickSamples(files, maxSamples),
    });

    if (current.depth >= maxDepth) continue;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) continue;
      const absolute = path.join(current.directory, entry.name);
      queue.push({
        directory: absolute,
        relative: toPosixPath(path.relative(root, absolute)),
        depth: current.depth + 1,
      });
    }
  }

  return results.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Prefer one file per extension, then fill with the remaining names. This
 * gives the model more signal than three consecutive `IMG_*.jpg` files.
 */
function pickSamples(files: string[], limit: number): string[] {
  if (limit <= 0) return [];
  const sorted = [...files].sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }),
  );
  const samples: string[] = [];
  const seenExtensions = new Set<string>();

  for (const name of sorted) {
    const extension = path.extname(name).toLowerCase();
    if (extension && !seenExtensions.has(extension)) {
      samples.push(name);
      seenExtensions.add(extension);
      if (samples.length >= limit) return samples;
    }
  }

  for (const name of sorted) {
    if (samples.includes(name)) continue;
    samples.push(name);
    if (samples.length >= limit) break;
  }

  return samples;
}
