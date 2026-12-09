import type { SourceContext } from "@pifv/shared";

import type { EntryStat, SourceAdapter } from "./base.js";

/**
 * Composes the adapter's three probes into the one context shape carried by
 * FileEvent/FileProfile. Kept separate from `shouldIgnore` so scan/watch can
 * describe a file without changing its decision.
 */
export async function describeEntry(
  adapter: SourceAdapter,
  filePath: string,
  stat: EntryStat,
): Promise<SourceContext> {
  const classification = adapter.classifyEntry(filePath);
  const context = await adapter.extractContext(filePath);
  const hookCompanions = adapter.companionFiles ? await adapter.companionFiles(filePath).catch(() => []) : [];
  const companionFiles = [...new Set([...(context.companionFiles ?? []), ...hookCompanions])].slice(0, 8);
  // Lifecycle is an L2 cache concept; L1 inbox files use their policy directly.
  const lifecycle = adapter.kind === "l2" ? adapter.evaluateLifecycle(filePath, stat) : undefined;
  const hints = [...(context.hints ?? []), ...(lifecycle ? [`lifecycle:${lifecycle.state}`] : [])];
  return {
    ...context,
    ...(companionFiles.length > 0 ? { companionFiles } : {}),
    entryClass: classification.kind,
    classificationReason: classification.reason,
    ...(lifecycle ? { lifecycle } : {}),
    hints: [...new Set(hints)].slice(0, 20),
  };
}
