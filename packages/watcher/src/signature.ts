import path from "node:path";

import type { SourcePolicy } from "@pifv/shared";

/**
 * Identity of everything a mounted watcher and its adapter depend on. Changing
 * any field must close and remount the source instead of reusing stale filters.
 */
export function sourceWatchSignature(source: SourcePolicy): string {
  return JSON.stringify({
    root: path.resolve(source.root),
    kind: source.kind,
    adapter: source.adapter,
    initialScan: source.initialScan,
    customAdapter: source.customAdapter,
    role: source.role,
    strategy: source.strategy,
    software: source.software,
    lifecycle: source.lifecycle,
    maxDepth: source.maxDepth,
    ignoreExtensions: source.ignoreExtensions,
    ignoreNamePatterns: source.ignoreNamePatterns,
    includeExtensions: source.includeExtensions,
    includeNamePatterns: source.includeNamePatterns,
    ignoreDirNames: source.ignoreDirNames,
    ignorePathPatterns: source.ignorePathPatterns,
  });
}
