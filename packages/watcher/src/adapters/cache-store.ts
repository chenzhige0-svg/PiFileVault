import path from "node:path";

import { type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

const SOFTWARE_ROOTS: Array<{ pattern: RegExp; software: string }> = [
  { pattern: /(?:^|[\\/])google[\\/]chrome(?:[\\/]|$)/i, software: "Chrome" },
  { pattern: /(?:^|[\\/])chromium(?:[\\/]|$)/i, software: "Chromium" },
  { pattern: /(?:^|[\\/])microsoft[\\/]edge(?:[\\/]|$)/i, software: "Edge" },
  { pattern: /(?:^|[\\/])firefox(?:[\\/]|$)/i, software: "Firefox" },
  { pattern: /(?:^|[\\/])electron(?:[\\/]|$)/i, software: "Electron" },
  { pattern: /(?:^|[\\/])code(?:[\\/]cache|$)/i, software: "VS Code" },
  { pattern: /(?:^|[\\/])discord(?:[\\/]|$)/i, software: "Discord" },
  { pattern: /(?:^|[\\/])slack(?:[\\/]|$)/i, software: "Slack" },
  { pattern: /(?:^|[\\/])teams(?:[\\/]|$)/i, software: "Teams" },
  { pattern: /(?:^|[\\/])spotify(?:[\\/]|$)/i, software: "Spotify" },
  { pattern: /(?:^|[\\/])(?:quark|夸克)(?:[\\/]|$)/i, software: "Quark" },
  {
    pattern: /(?:^|[\\/])(?:com\.bilingify\.readest|readest)(?:[\\/]|$)/i,
    software: "Readest",
  },
];

const GENERIC_CACHE_ROOTS = new Set([
  "cache",
  "caches",
  "cache-store",
  "code cache",
  "gpucache",
  "temp",
  "tmp",
]);

function inferCacheSoftware(policy: SourcePolicy): string | undefined {
  if (policy.software) return policy.software;
  const root = path.resolve(policy.root);
  for (const entry of SOFTWARE_ROOTS) {
    if (entry.pattern.test(root)) return entry.software;
  }
  const name = path.basename(root).trim();
  if (
    !name ||
    name === "." ||
    name === path.parse(root).root ||
    GENERIC_CACHE_ROOTS.has(name.toLowerCase())
  ) {
    return undefined;
  }
  return name.length > 120 ? `${name.slice(0, 117)}...` : name;
}

/**
 * Pure consumption caches (browser/Electron/render/update caches). The normal
 * pipeline does not archive or index these files as assets; `pifv cache audit`
 * and `pifv cache stage` own the volume report and reversible cleanup.
 *
 * Role is forced to `cache`, so `shouldIgnore` skips every non-protected entry
 * unless the operator explicitly runs the cache governor.
 */
export class CacheStoreAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      {
        ...policy,
        kind: "l2",
        role: "cache",
        strategy: "index-only",
      },
      {
        ignoreExtensions: [
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
          ".sqlite-shm",
          ".sqlite-wal",
          ".sqlite3",
          ".ini",
          ".lock",
          ".tmp",
          ".part",
          ".crdownload",
          ".mmkv",
          ".kvdb",
          ".cookies",
          ".pem",
        ],
        ignoreNamePatterns: ["^~\\$", "^\\.", "^desktop\\.ini$", "^thumbs\\.db$", "cookies?"],
        ignoreDirNames: ["system volume information", "$recycle.bin"],
        cacheDirNames: ["ebwebview", "cover-thumbnails", "page-thumbnails", "offlinelog", "cache"],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const software = inferCacheSoftware(this.policy) ?? context.software;
    return {
      ...context,
      ...(software ? { software } : {}),
      hints: [...new Set([...(context.hints ?? []), "cache-store", "audit-only"])].slice(0, 20),
    };
  }
}
