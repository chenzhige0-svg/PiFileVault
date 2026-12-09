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
    // 4.x: <root>/<account>/msg/file/YYYY-MM/<project>/<sub>/file
    defaultMaxDepth: 6,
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
  dingtalk: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    // <account>/File/YYYY-MM and DingTalk Files/<org>/<chat>.
    defaultMaxDepth: 6,
  },
  feishu: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    // <tenant>/<chat> plus attachments/YYYY-MM buckets.
    defaultMaxDepth: 6,
  },
  lark: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 6,
  },
  qq: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    // <qq>/FileRecv/YYYY-MM and nt_qq/nt_data/File/<group>.
    defaultMaxDepth: 7,
  },
  reader: {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    // storage/<key>/attachment and feeds/<feed>/<article>.md.
    defaultMaxDepth: 8,
  },
  rss: {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    defaultMaxDepth: 8,
  },
  readwise: {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    defaultMaxDepth: 8,
  },
  "zotero-reader": {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    defaultMaxDepth: 8,
  },
  "knowledge-vault": {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    defaultMaxDepth: 6,
  },
  wps: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    // office6/backup/<date>, WPS Cloud Files/<team> and KingsoftData trees.
    defaultMaxDepth: 6,
  },
  kingsoft: {
    defaultStrategy: "copy",
    defaultRole: "mixed",
    defaultMaxDepth: 6,
  },
  readest: {
    defaultStrategy: "index-only",
    forcedStrategy: "index-only",
    defaultRole: "asset",
    // Readest/Books/<32-hex-book-key>/<book>.
    defaultMaxDepth: 6,
  },
  "media-downloader": {
    defaultStrategy: "lifecycle-archive",
    defaultRole: "asset",
    // <platform>/<channel>/<title>.mp4 plus sidecars.
    defaultMaxDepth: 5,
  },
  "yt-dlp": {
    defaultStrategy: "lifecycle-archive",
    defaultRole: "asset",
    defaultMaxDepth: 5,
  },
  stacher: {
    defaultStrategy: "lifecycle-archive",
    defaultRole: "asset",
    defaultMaxDepth: 5,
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
