import path from "node:path";

import {
  AgentConfigSchema,
  SourcePolicySchema,
  type LoadedConfig,
  type RouterMode,
  type SourcePolicy,
} from "@pifv/shared";

import type { L2BatchProfile } from "./l2-batch-profiles.js";

export interface L2EvalProfileDefinition {
  profile: L2BatchProfile;
  sourceId: string;
  adapter: string;
  software: string;
  role: "asset" | "cache" | "mixed";
  strategy: "copy" | "index-only" | "lifecycle-archive";
  maxDepth: number;
  /** Cache audit/stage dry-run is meaningful for mixed or cache sources. */
  cacheAudit: boolean;
}

export const L2_EVAL_PROFILE_DEFINITIONS: Record<L2BatchProfile, L2EvalProfileDefinition> = {
  wechat: {
    profile: "wechat",
    sourceId: "l2-eval-wechat",
    adapter: "wechat",
    software: "WeChat",
    role: "mixed",
    strategy: "copy",
    maxDepth: 6,
    cacheAudit: true,
  },
  wps: {
    profile: "wps",
    sourceId: "l2-eval-wps",
    adapter: "wps",
    software: "WPS Office",
    role: "mixed",
    strategy: "copy",
    maxDepth: 6,
    cacheAudit: true,
  },
  readest: {
    profile: "readest",
    sourceId: "l2-eval-readest",
    adapter: "readest",
    software: "Readest",
    role: "asset",
    strategy: "index-only",
    maxDepth: 6,
    cacheAudit: false,
  },
  screenshots: {
    profile: "screenshots",
    sourceId: "l2-eval-screenshots",
    adapter: "app-export",
    software: "Windows Screenshots",
    role: "asset",
    strategy: "copy",
    maxDepth: 4,
    cacheAudit: false,
  },
  "media-downloader": {
    profile: "media-downloader",
    sourceId: "l2-eval-media-downloads",
    adapter: "media-downloader",
    software: "Media Downloader",
    role: "asset",
    strategy: "lifecycle-archive",
    maxDepth: 5,
    cacheAudit: false,
  },
  "cache-store": {
    profile: "cache-store",
    sourceId: "l2-eval-browser-cache",
    adapter: "cache-store",
    software: "Cache Store",
    role: "cache",
    strategy: "index-only",
    maxDepth: 8,
    cacheAudit: true,
  },
  "cloud-drive": {
    profile: "cloud-drive",
    sourceId: "l2-eval-onedrive",
    adapter: "cloud-drive",
    software: "OneDrive",
    role: "asset",
    strategy: "lifecycle-archive",
    maxDepth: 6,
    cacheAudit: false,
  },
};

export interface BuildL2EvalConfigInput {
  baseConfig?: LoadedConfig;
  runRoot: string;
  sandboxRoot: string;
  databasePath: string;
  profiles: Array<{ profile: L2BatchProfile; root: string }>;
  routerMode: RouterMode;
  concurrency: number;
  /** Mock runs disable Python extraction; pi runs keep the base setting. */
  extractionEnabled?: boolean;
}

export function l2EvalSource(profile: L2BatchProfile, root: string): SourcePolicy {
  const definition = L2_EVAL_PROFILE_DEFINITIONS[profile];
  return SourcePolicySchema.parse({
    id: definition.sourceId,
    kind: "l2",
    enabled: true,
    adapter: definition.adapter,
    software: definition.software,
    role: definition.role,
    strategy: definition.strategy,
    root,
    maxDepth: definition.maxDepth,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
  });
}

function baseAgent(input: BuildL2EvalConfigInput): LoadedConfig["agent"] {
  const concurrency = Math.max(1, Math.min(8, input.concurrency));
  if (input.baseConfig) {
    return {
      ...input.baseConfig.agent,
      sandbox: {
        ...input.baseConfig.agent.sandbox,
        root: input.sandboxRoot,
        allowedRoots: [input.sandboxRoot],
      },
      database: { ...input.baseConfig.agent.database, path: input.databasePath },
      watcher: { ...input.baseConfig.agent.watcher, concurrency },
      router: { ...input.baseConfig.agent.router, mode: input.routerMode },
      extraction: {
        ...input.baseConfig.agent.extraction,
        enabled:
          input.extractionEnabled ?? (input.routerMode === "pi" && input.baseConfig.agent.extraction.enabled),
      },
    };
  }
  return AgentConfigSchema.parse({
    sandbox: { root: input.sandboxRoot, allowedRoots: [input.sandboxRoot] },
    database: { path: input.databasePath },
    watcher: { concurrency, ignoreExtensions: [".part", ".tmp", ".crdownload"] },
    extraction: { enabled: input.extractionEnabled ?? false },
    router: { mode: input.routerMode },
  });
}

/** Builds a hermetic runtime config whose only sources are the eval directories. */
export function buildL2EvalConfig(input: BuildL2EvalConfigInput): LoadedConfig {
  const agent = baseAgent(input);
  const base = input.baseConfig;
  return {
    repoRoot: base?.repoRoot ?? input.runRoot,
    configDir: base?.configDir ?? path.join(input.runRoot, "config"),
    agent,
    sources: { sources: input.profiles.map((entry) => l2EvalSource(entry.profile, entry.root)) },
    rules: base?.rules ?? { rules: [] },
    taxonomy:
      base?.taxonomy ??
      "Archive user assets under Workspace; cache stays in place; protected files are never read or moved.",
    paths: {
      agent: path.join(input.runRoot, "config", "agent.yaml"),
      sources: path.join(input.runRoot, "config", "sources.yaml"),
      rules: path.join(input.runRoot, "config", "rules.yaml"),
      taxonomy: path.join(input.runRoot, "config", "taxonomy.md"),
      database: input.databasePath,
      extractorProject: base?.paths.extractorProject ?? path.join(input.runRoot, "missing-extractor-project"),
    },
  };
}
