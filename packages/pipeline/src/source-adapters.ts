import path from "node:path";

import { evaluateSourceLifecycle, isInsideRoot, type SourceContext, type SourcePolicy } from "@pifv/shared";
import { createAdapter, describeEntry, type SourceAdapter } from "@pifv/watcher";

export interface SourceAdapterMatch {
  source: SourcePolicy;
  adapter: SourceAdapter;
  /** Directory levels between the matched source root and the target path. */
  depth: number;
  /** Remaining traversal budget when scanning below the target path. */
  remainingDepth: number;
}

export function sourceAdapterFor(policy: SourcePolicy): SourceAdapter | undefined {
  // The synthetic manual policy has no registered adapter; every configured
  // source must resolve one so filtering cannot silently disappear.
  return policy.adapter === "manual" ? undefined : createAdapter(policy);
}

/** The one place that resolves a path (and optional source id) to its adapter. */
export function matchSourceAdapter(
  sources: readonly SourcePolicy[],
  targetPath: string,
  sourceId?: string,
): SourceAdapterMatch | undefined {
  const resolved = path.resolve(targetPath);
  const candidates = sources.filter((source) => source.enabled && isInsideRoot(source.root, resolved));
  const source = sourceId
    ? candidates.find((entry) => entry.id === sourceId)
    : [...candidates].sort(
        (left, right) => path.resolve(right.root).length - path.resolve(left.root).length,
      )[0];
  if (!source) return undefined;
  const adapter = sourceAdapterFor(source);
  if (!adapter) return undefined;
  const relative = path.relative(path.resolve(source.root), resolved);
  const depth = relative ? relative.split(path.sep).filter(Boolean).length : 0;
  return { source, adapter, depth, remainingDepth: Math.max(0, source.maxDepth - depth) };
}

/**
 * Fills the gaps in adapter-provided context. Direct `process` calls and retries
 * have no watcher event, so the policy adapter supplies classification and
 * lifecycle evidence here instead of degrading to a role-only guess.
 */
export async function resolveSourceContext(input: {
  policy: SourcePolicy;
  filePath: string;
  context?: SourceContext;
  adapter?: SourceAdapter;
  mtimeMs?: number;
  size: number;
}): Promise<SourceContext> {
  const { policy, filePath, context, adapter, mtimeMs, size } = input;
  if (context || !adapter) return normalizeSourceContext(policy, filePath, context, mtimeMs);
  const described = await describeEntry(adapter, filePath, {
    mtimeMs: mtimeMs ?? Date.now(),
    size,
  });
  return normalizeSourceContext(policy, filePath, described, mtimeMs);
}

function normalizeSourceContext(
  policy: SourcePolicy,
  filePath: string,
  input: SourceContext | undefined,
  mtimeMs: number | undefined,
): SourceContext {
  const entryClass = input?.entryClass ?? (policy.role === "cache" ? "cache" : "asset");
  const lifecycle =
    input?.lifecycle ??
    (policy.kind === "l2"
      ? evaluateSourceLifecycle(policy, {
          entryClass,
          ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        })
      : undefined);
  const root = path.resolve(policy.root);
  const absolute = path.resolve(filePath);
  const relative = path.relative(root, absolute);
  const relativePath =
    input?.relativePath ??
    (relative.startsWith("..") || path.isAbsolute(relative)
      ? path.basename(absolute)
      : relative.replace(/\\/g, "/"));
  const boundedRelativePath = relativePath.length > 1_000 ? `${relativePath.slice(0, 997)}...` : relativePath;
  const hints = [
    ...(input?.hints ?? []),
    ...(lifecycle && !input?.lifecycle ? [`lifecycle:${lifecycle.state}`] : []),
  ];
  return {
    ...(policy.software ? { software: policy.software } : {}),
    ...input,
    ...(boundedRelativePath ? { relativePath: boundedRelativePath } : {}),
    entryClass,
    ...(lifecycle ? { lifecycle } : {}),
    ...(hints.length > 0 ? { hints: [...new Set(hints)].slice(0, 20) } : {}),
  };
}
