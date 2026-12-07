import path from "node:path";

import type { LoadedConfig, RouterMode } from "@pifv/shared";
import { FileExecutor, Ledger } from "@pifv/fs-guard";
import { MockRouter, PiRuntimeHost, type SemanticRouter } from "@pifv/pi-bridge";

import { ContextAssembler } from "./context.js";
import { ExtractorClient } from "./extractor.js";
import { LearningService } from "./learning.js";
import { FilePipeline, type ConfigReloadEvent } from "./pipeline.js";
import { RuleEvolutionService } from "./evolution.js";
import { ReviewService } from "./review.js";

export interface PipelineRuntime {
  config: LoadedConfig;
  ledger: Ledger;
  executor: FileExecutor;
  extractor: ExtractorClient;
  router: SemanticRouter;
  learning: LearningService;
  evolution: RuleEvolutionService;
  context: ContextAssembler;
  review: ReviewService;
  pipeline: FilePipeline;
  close: () => Promise<void>;
}

export interface RuntimeOptions {
  routerMode?: RouterMode;
  onReload?: (event: ConfigReloadEvent) => void;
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

/** Wires ledger, executor, extractor, router and pipeline exactly once. */
export async function createRuntime(config: LoadedConfig, options: RuntimeOptions = {}): Promise<PipelineRuntime> {
  const mode = options.routerMode ?? config.agent.router.mode;
  const ledger = await Ledger.open(config.paths.database, config.agent.database.driver);

  const sourceRoots = config.sources.sources.filter((source) => source.enabled).map((source) => source.root);
  const executor = new FileExecutor({
    ledger,
    allowedRoots: config.agent.sandbox.allowedRoots,
    allowedSourceRoots: uniquePaths([...config.agent.sandbox.allowedRoots, ...sourceRoots]),
    sandboxRoot: config.agent.sandbox.root,
    trashDirName: config.agent.sandbox.trashDir,
  });

  const extractor = new ExtractorClient(config.agent.extraction);
  const router: SemanticRouter =
    mode === "pi"
      ? new PiRuntimeHost(config.agent.router.pi, {
          cwd: config.repoRoot,
          roots: uniquePaths([
            config.agent.sandbox.root,
            ...config.agent.sandbox.allowedRoots,
            ...sourceRoots,
          ]),
        })
      : new MockRouter();
  const learning = new LearningService(config, ledger);
  const evolution = new RuleEvolutionService(config, ledger);
  const context = new ContextAssembler(config, ledger, (profile) => learning.recall(profile));
  const review = new ReviewService({ config, ledger, executor, learning });

  const pipeline = new FilePipeline({
    config,
    ledger,
    executor,
    extractor,
    router,
    learning,
    context,
    ...(options.onReload ? { onReload: options.onReload } : {}),
  });

  return {
    config,
    ledger,
    executor,
    extractor,
    router,
    learning,
    evolution,
    context,
    review,
    pipeline,
    close: async () => {
      await router.close?.();
      ledger.close();
    },
  };
}
