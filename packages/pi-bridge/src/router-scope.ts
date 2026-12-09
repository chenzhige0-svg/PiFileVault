import path from "node:path";

import { isInsideRoot } from "@pifv/shared";

import type { RouterInput } from "./types.js";

export interface RouterScope {
  roots: string[];
  readableFiles: string[];
  listOnlyDirs: string[];
  excludedRoots: string[];
}

function uniquePaths(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const resolved = path.resolve(value);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

/**
 * Narrow read roots per classification: Workspace (existing destination
 * folders) plus the exact file, adapter-vetted directory records, and a
 * depth-1 listing of its parent. Foreign source roots are excluded.
 */
export function buildRouterScope(input: RouterInput, baseRoots: string[]): RouterScope {
  const file = path.resolve(input.profile.path);
  const workspaceDir = input.directoryPolicy?.workspaceDir ?? "Workspace";
  const workspaceRoot = input.sandboxRoot ? path.join(input.sandboxRoot, workspaceDir) : undefined;
  const roots = uniquePaths([...baseRoots, ...(workspaceRoot ? [workspaceRoot] : [])]);
  const excludedRoots = uniquePaths(
    (input.sourceRoots ?? []).filter((sourceRoot) => !isInsideRoot(sourceRoot, file)),
  );
  // Adapter-vetted directory records (project/export manifests, .bib) are
  // read-only evidence. They stay confined to the current source root.
  const sourceRoot = input.sourcePolicy?.root;
  const companions = (input.profile.sourceContext?.companionFiles ?? [])
    .map((candidate) => path.resolve(candidate))
    .filter((candidate) =>
      sourceRoot ? isInsideRoot(sourceRoot, candidate) : path.dirname(candidate) === path.dirname(file),
    )
    .slice(0, 8);
  return {
    roots,
    readableFiles: uniquePaths([file, ...companions]),
    listOnlyDirs: [path.dirname(file)],
    excludedRoots,
  };
}
