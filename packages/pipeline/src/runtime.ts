import path from "node:path";

import { PythonSidecarPool, type LoadedConfig, type RouterMode } from "@pifv/shared";
import { FileExecutor, Ledger, initSandbox } from "@pifv/fs-guard";
import { MockRouter, PiRuntimeHost, type SemanticRouter } from "@pifv/pi-bridge";

import { CacheGovernanceService } from "./cache-governance.js";
import { CachePatrolService } from "./cache-patrol.js";
import { ContextAssembler } from "./context.js";
import { ExtractorClient } from "./extractor.js";
import { LearningService } from "./learning.js";
import { LifecycleSweepService } from "./lifecycle-sweep.js";
import { FilePipeline, type ConfigReloadEvent } from "./pipeline.js";
import { RuleEvolutionService } from "./evolution.js";
import { VaultReconciler } from "./reconcile.js";
import { RejudgeService } from "./rejudge.js";
import { ReviewService } from "./review.js";
import { WorkflowRunner } from "./workflow-runner.js";

export interface PipelineRuntime {
  config: LoadedConfig;
  ledger: Ledger;
  executor: FileExecutor;
  extractor: ExtractorClient;
  sidecarPool: PythonSidecarPool;
  router: SemanticRouter;
  learning: LearningService;
  evolution: RuleEvolutionService;
  context: ContextAssembler;
  review: ReviewService;
  rejudge: RejudgeService;
  reconciler: VaultReconciler;
  cache: CacheGovernanceService;
  cachePatrol: CachePatrolService;
  lifecycleSweep: LifecycleSweepService;
  pipeline: FilePipeline;
  workflows: WorkflowRunner;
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

/** Wires ledger, executor, unified sidecar pool, router and pipeline once. */
export async function createRuntime(
  config: LoadedConfig,
  options: RuntimeOptions = {},
): Promise<PipelineRuntime> {
  const mode = options.routerMode ?? config.agent.router.mode;
  // Make every runtime start from the same usable skeleton. This is idempotent
  // and covers callers that never ran `pifv init-sandbox`, which previously
  // left Workspace empty and made the first Tier-2 route look like a new
  // top-level domain.
  await initSandbox(config.agent.sandbox.root, {
    reviewDir: config.agent.sandbox.reviewDir,
    trashDir: config.agent.sandbox.trashDir,
    workspaceDir: config.agent.sandbox.workspaceDir,
  });
  const ledger = await Ledger.open(config.paths.database, config.agent.database.driver);

  // Enabled sources are the processing boundary. Configured-but-disabled L2
  // roots stay in the undo boundary so an explicitly selected fixture/cache
  // observation can always be restored to its original path; the pipeline
  // still refuses to route files out of a disabled source.
  const sourceRoots = config.sources.sources
    .filter((source) => source.enabled || source.kind === "l2")
    .map((source) => source.root);
  const executor = new FileExecutor({
    ledger,
    allowedRoots: config.agent.sandbox.allowedRoots,
    allowedSourceRoots: uniquePaths([...config.agent.sandbox.allowedRoots, ...sourceRoots]),
    sandboxRoot: config.agent.sandbox.root,
    trashDirName: config.agent.sandbox.trashDir,
    workspaceDir: config.agent.sandbox.workspaceDir,
    vaultProtectedRoots: [
      config.configDir,
      config.paths.database,
      path.join(config.agent.sandbox.root, config.agent.sandbox.reviewDir),
    ],
  });

  const poolConcurrency = config.agent.extraction.concurrency ?? config.agent.router.pi.concurrency ?? 2;
  const sidecarPool = new PythonSidecarPool(config.agent.extraction, {
    maxWorkers: poolConcurrency,
  });
  const extractor = new ExtractorClient(config.agent.extraction, sidecarPool);

  const workspaceRoot = path.join(config.agent.sandbox.root, config.agent.sandbox.workspaceDir);
  const router: SemanticRouter =
    mode === "pi"
      ? new PiRuntimeHost(config.agent.router.pi, {
          cwd: config.repoRoot,
          roots: uniquePaths([workspaceRoot]),
          sidecarPool,
          configDir: config.configDir,
          searchLedger: (query) => ledger.searchArchivedRecords(query),
        })
      : new MockRouter();
  const learning = new LearningService(config, ledger);
  const evolution = new RuleEvolutionService(config, ledger);
  const context = new ContextAssembler(config, ledger, (profile, sourcePolicy) =>
    learning.recall(profile, sourcePolicy?.id),
  );
  const review = new ReviewService({ config, ledger, executor, learning });
  const reconciler = new VaultReconciler({ config, ledger, learning, executor });
  const cache = new CacheGovernanceService({ config, ledger });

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
  const rejudge = new RejudgeService({ config, ledger, review, pipeline });
  const cachePatrol = new CachePatrolService({ config, cache, ledger });
  const lifecycleSweep = new LifecycleSweepService({ config, ledger, pipeline });

  return {
    config,
    ledger,
    executor,
    extractor,
    sidecarPool,
    router,
    learning,
    evolution,
    context,
    review,
    rejudge,
    reconciler,
    cache,
    cachePatrol,
    lifecycleSweep,
    pipeline,
    workflows: new WorkflowRunner(config, ledger, extractor),
    close: async () => {
      await router.close?.();
      await extractor.close();
      await sidecarPool.close();
      ledger.close();
    },
  };
}
