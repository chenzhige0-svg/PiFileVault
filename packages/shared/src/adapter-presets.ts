import type { SourceRole, SourceStrategy } from "./schemas.js";

/**
 * Per-adapter defaults for the sources that encode a real software layout.
 *
 * The YAML schema cannot infer intent from a missing field, so the adapter id
 * is the only signal available at parse time. These defaults are deliberately
 * conservative: a source may always override them explicitly, except where a
 * `forcedStrategy` is listed (knowledge vaults are index-only by design, cache
 * stores are audit-only).
 */
export interface AdapterPreset {
  defaultStrategy: SourceStrategy;
  forcedStrategy?: SourceStrategy;
  defaultRole?: SourceRole;
  defaultMaxDepth?: number;
}

const PRESETS: Record<string, AdapterPreset> = {
  "generic-download": {
    defaultStrategy: "copy",
  },
  wechat: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    // 3.x: <root>/<account>/FileStorage/File/YYYY-MM/file
    // 4.x: <root>/<account>/msg/file/YYYY-MM/file
    defaultMaxDepth: 5,
  },
  "wechat-stub": {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 5,
  },
  "cloud-drive": {
    defaultStrategy: "lifecycle-archive",
    defaultRole: "asset",
    defaultMaxDepth: 6,
  },
  "knowledge-vault": {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    defaultMaxDepth: 6,
  },
  "app-export": {
    defaultStrategy: "copy",
    defaultRole: "asset",
    defaultMaxDepth: 4,
  },
  "cache-store": {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "cache",
    defaultMaxDepth: 8,
  },
  declarative: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 3,
  },
  "third-party": {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 3,
  },
  "generic-third-party": {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 3,
  },
};

export function adapterPreset(adapter: string): AdapterPreset | undefined {
  return PRESETS[adapter.trim().toLowerCase()];
}

/** A stable list used by `pifv status` and config diagnostics. */
export function listAdapterPresets(): Array<{ adapter: string; preset: AdapterPreset }> {
  return Object.entries(PRESETS).map(([adapter, preset]) => ({ adapter, preset }));
}
