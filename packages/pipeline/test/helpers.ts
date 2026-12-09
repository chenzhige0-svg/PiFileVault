import { mkdir } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_CACHE_STAGING_SUBTYPES,
  type LoadedConfig,
  type RulesFile,
  type SourcePolicy,
  type SourceStrategy,
} from "@pifv/shared";
import { FileExecutor, Ledger, initSandbox } from "@pifv/fs-guard";
import { ExtractorClient, FilePipeline, LearningService, ReviewService } from "@pifv/pipeline";
import { MockRouter, type SemanticRouter } from "@pifv/pi-bridge";

export interface TestEnvironment {
  sandboxRoot: string;
  sourceRoot: string;
  config: LoadedConfig;
  ledger: Ledger;
  executor: FileExecutor;
  learning: LearningService;
  review: ReviewService;
  pipeline: FilePipeline;
  close: () => void;
}

export interface TestEnvironmentOptions {
  rules?: RulesFile["rules"];
  router?: SemanticRouter;
  kind?: "l1" | "l2";
  strategy?: SourceStrategy;
  source?: Partial<SourcePolicy>;
  directoryGovernance?: Partial<LoadedConfig["agent"]["directoryGovernance"]>;
}

export async function createTestEnvironment(
  tempDir: string,
  options: TestEnvironmentOptions = {},
): Promise<TestEnvironment> {
  const sandboxRoot = path.join(tempDir, "sandbox");
  const sourceRoot = path.join(sandboxRoot, "_Inbox_Test");
  await mkdir(tempDir, { recursive: true });
  await initSandbox(sandboxRoot);

  // Mirror the shipped taxonomy so normal Tier-2 routes reuse existing
  // directories instead of being treated as new-directory proposals.
  const workspaceDirs = [
    "Documents",
    "Documents/Text",
    "Documents/PDF",
    "Documents/Office",
    "Documents/Manuals",
    "Media",
    "Media/Images",
    "Media/Video",
    "Media/Audio",
    "Media/Subtitles",
    "Archives",
    "Software",
    "Software/Installers",
    "Software/Portable",
    "Design",
    "Design/Fonts",
    "Code",
    "Finance",
    "Career",
    "Personal",
  ];
  for (const relative of workspaceDirs) {
    await mkdir(path.join(sandboxRoot, "Workspace", relative), { recursive: true });
  }

  const source: SourcePolicy = {
    id: "test-source",
    kind: options.kind ?? "l1",
    adapter: options.kind === "l2" ? "wechat-stub" : "generic-download",
    root: sourceRoot,
    strategy: options.strategy ?? "move",
    role: options.kind === "l2" ? "mixed" : "asset",
    cacheGovernance: {
      bloatThresholdBytes: 2 * 1024 * 1024 * 1024,
      coldAfterDays: 30,
      observationDays: 7,
    },
    hardlinkFallback: "fail",
    enabled: true,
    maxDepth: options.kind === "l2" ? 3 : 0,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    ...(options.source ?? {}),
  };

  const config: LoadedConfig = {
    repoRoot: tempDir,
    configDir: path.join(tempDir, "config"),
    agent: {
      sandbox: {
        root: sandboxRoot,
        allowedRoots: [sandboxRoot],
        workspaceDir: "Workspace",
        reviewDir: "_Review",
        trashDir: "_Trash",
      },
      dryRun: false,
      confidenceThreshold: 0.7,
      directoryGovernance: {
        enabled: true,
        maxDepth: 3,
        newDirConfidenceThreshold: 0.9,
        requireConfirmationForNewDirs: true,
        topLevelAllowlist: [
          "Documents",
          "Media",
          "Archives",
          "Software",
          "Design",
          "Code",
          "Finance",
          "Career",
          "Personal",
        ],
        synonymGroups: [],
        ...options.directoryGovernance,
      },
      watcher: {
        stabilityMs: 100,
        pollIntervalMs: 25,
        stabilityTimeoutMs: 5_000,
        concurrency: 2,
        ignoreExtensions: [".crdownload", ".part", ".tmp"],
      },
      database: { path: path.join(tempDir, "ledger.db"), driver: "auto" },
      extraction: {
        enabled: false,
        command: "uv",
        pythonCommand: "python",
        projectDir: path.join(tempDir, "missing-python-project"),
        timeoutMs: 1_000,
        maxPreviewChars: 500,
      },
      router: {
        mode: "mock",
        pi: { command: "pi", args: [], timeoutMs: 5_000 },
      },
      learning: {
        enabled: true,
        feedbackRecallLimit: 5,
        promotionThreshold: 2,
      },
      cacheGovernance: {
        enabled: true,
        coldAfterDays: 30,
        hotWindowDays: 7,
        observationDays: 7,
        bloatThresholdBytes: 512 * 1024 * 1024,
        maxScanFiles: 250_000,
        maxStageFiles: 5_000,
        stagingSubtypes: [...DEFAULT_CACHE_STAGING_SUBTYPES],
        protectedExtensions: [".db", ".db-shm", ".db-wal", ".sqlite", ".ini", ".lock"],
        protectedNamePatterns: [],
        protectedPathPatterns: ["(?:^|[\\\\/])config(?:[\\\\/]|$)"],
        observationDir: "cache-observation",
      },
    },
    sources: { sources: [source] },
    rules: { rules: options.rules ?? [] },
    taxonomy: "Test taxonomy: archive under Workspace, review when unsure.",
    paths: {
      agent: path.join(tempDir, "config", "agent.yaml"),
      sources: path.join(tempDir, "config", "sources.yaml"),
      rules: path.join(tempDir, "config", "rules.yaml"),
      taxonomy: path.join(tempDir, "config", "taxonomy.md"),
      database: path.join(tempDir, "ledger.db"),
      extractorProject: path.join(tempDir, "missing-python-project"),
    },
  };

  const ledger = await Ledger.open(config.paths.database, "auto");
  const executor = new FileExecutor({
    ledger,
    allowedRoots: [sandboxRoot],
    allowedSourceRoots: [sandboxRoot],
    sandboxRoot,
  });
  const extractor = new ExtractorClient(config.agent.extraction);
  const router = options.router ?? new MockRouter();
  const learning = new LearningService(config, ledger);
  const review = new ReviewService({ config, ledger, executor, learning });

  const pipeline = new FilePipeline({ config, ledger, executor, extractor, router, learning });

  return {
    sandboxRoot,
    sourceRoot,
    config,
    ledger,
    executor,
    learning,
    review,
    pipeline,
    close: () => ledger.close(),
  };
}
