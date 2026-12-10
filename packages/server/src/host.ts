import path from "node:path";

import {
  clearDaemonState,
  l3SkillRoots,
  loadProjectConfig,
  pipelineLockPath,
  withProcessLock,
  writeDaemonState,
  type ConfigOverrides,
  type DaemonReloadReason,
  type LoadedConfig,
  type RouterMode,
} from "@pifv/shared";
import { PlanStore, createRuntime, type PipelineRuntime, type RuntimeOptions } from "@pifv/pipeline";
import { createL3ToolDefinitions, type L3Mutation, type L3ToolDeps } from "@pifv/pi-file-tools";
import type { createPiSdkSessionFactory } from "@pifv/pi-bridge";
import type { CopilotDriver } from "@pifv/api-contract";

import { AuthService } from "./auth.js";
import { CopilotManager } from "./copilot-manager.js";
import { DaemonSync } from "./daemon-sync.js";
import { EventBus } from "./event-bus.js";
import { buildHostL3Deps } from "./host-l3-deps.js";
import { attachProjectOwnership } from "./host-ownership.js";
import { JobManager } from "./job-manager.js";
import { L4Manager } from "./l4-manager.js";
import { applyStoredPlan } from "./plans.js";
import { ProjectLibraryService } from "./project-library-service.js";
import { ProjectLibraryStore } from "./project-library-store.js";
import { createProjectLibraryToolBridge } from "./project-library-tool-bridge.js";
import { WatcherController } from "./watcher-controller.js";

export interface ServerHostOptions {
  config: LoadedConfig;
  /**
   * Explicit router override (CLI --router / ConfigOverrides.routerMode). When
   * omitted, every reload follows the latest agent.router.mode instead.
   */
  routerMode?: RouterMode;
  token?: string;
  noAuth?: boolean;
  copilotDriver?: CopilotDriver;
  overrides?: ConfigOverrides;
  /** Test seam; defaults to re-reading agent.yaml/sources.yaml/rules.yaml. */
  reloadConfig?: () => Promise<LoadedConfig>;
  /** Test seam; defaults to @pifv/pipeline createRuntime. */
  runtimeFactory?: (config: LoadedConfig, options: RuntimeOptions) => Promise<PipelineRuntime>;
  retryIntervalMs?: number;
  /** Test seam; production uses the pi TypeScript SDK. */
  piSessionFactory?: typeof createPiSdkSessionFactory;
  projectLibrary?: {
    previewTtlMs?: number;
    maxBatchFiles?: number;
  };
  l4?: {
    reconcileIntervalMs?: number;
    credentialTtlMs?: number;
    maxFiles?: number;
    maxHashBytes?: number;
  };
}

export interface RuntimeReloadReason {
  rules?: boolean;
  taxonomy?: boolean;
  sources?: boolean;
  agent?: boolean;
}

/**
 * Owns every mutable server-scoped object. Route handlers take this host rather
 * than closing over a runtime so a config reload can atomically swap the
 * pipeline while in-flight requests keep their captured references.
 */
export class ServerHost {
  readonly events: EventBus;
  readonly auth: AuthService;
  readonly planStore: PlanStore;
  readonly watcher: WatcherController;
  readonly jobs: JobManager;
  readonly copilot: CopilotManager;
  readonly l4: L4Manager;
  readonly libraries: ProjectLibraryService;

  config: LoadedConfig;
  runtime: PipelineRuntime;

  private readonly routerModeOverride?: RouterMode;
  private readonly overrides: ConfigOverrides;
  private readonly reloadConfig: () => Promise<LoadedConfig>;
  private readonly runtimeFactory: (
    config: LoadedConfig,
    options: RuntimeOptions,
  ) => Promise<PipelineRuntime>;
  private readonly secondaryRuntimes = new Map<RouterMode, Promise<PipelineRuntime>>();
  private readonly daemonSync: DaemonSync;
  private readonly libraryStore: ProjectLibraryStore;
  private reloadChain: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    options: ServerHostOptions,
    runtime: PipelineRuntime,
    events: EventBus,
    auth: AuthService,
  ) {
    this.config = options.config;
    this.runtime = runtime;
    this.events = events;
    this.auth = auth;
    this.routerModeOverride = options.routerMode ?? options.overrides?.routerMode;
    this.overrides = options.overrides ?? {};
    this.runtimeFactory = options.runtimeFactory ?? createRuntime;
    this.reloadConfig =
      options.reloadConfig ??
      (() =>
        loadProjectConfig({
          configDir: this.config.configDir,
          cwd: this.config.repoRoot,
          overrides: this.overrides,
        }));

    this.planStore = new PlanStore();
    this.planStore.configurePersistence(path.join(path.dirname(this.config.paths.database), "plans.json"));

    this.watcher = new WatcherController({
      getRuntime: () => this.runtime,
      events: this.events,
      withMutationLock: (operation) => this.runExclusive(operation),
      ...(options.retryIntervalMs !== undefined ? { retryIntervalMs: options.retryIntervalMs } : {}),
    });
    this.jobs = new JobManager({
      getRuntime: () => this.runtime,
      events: this.events,
      withMutationLock: (operation) => this.runExclusive(operation),
    });
    this.l4 = new L4Manager({
      getConfig: () => this.config,
      getLedger: () => this.runtime.ledger,
      databasePath: () => this.config.paths.database,
      events: this.events,
      ...(options.l4 ?? {}),
    });
    const workspaceRoot = path.join(this.config.agent.sandbox.root, this.config.agent.sandbox.workspaceDir);
    this.libraryStore = new ProjectLibraryStore({
      workspaceRoot,
      executor: () => this.runtime.executor,
      ledger: () => this.runtime.ledger,
    });
    this.libraries = new ProjectLibraryService({
      getRuntime: () => this.runtime,
      store: this.libraryStore,
      events: this.events,
      getSessionContext: (sessionId) => {
        try {
          return this.copilot.get(sessionId).context;
        } catch {
          return undefined;
        }
      },
      withMutationLock: (operation) => this.runExclusive(operation),
      ...(options.projectLibrary ? { ...options.projectLibrary } : {}),
    });
    this.attachProjectOwnership(this.runtime);
    const l3Tools = createL3ToolDefinitions(this.l3Deps());
    this.copilot = new CopilotManager({
      getRuntime: () => this.runtime,
      events: this.events,
      ...(options.copilotDriver ? { defaultDriver: options.copilotDriver } : {}),
      getDefaultDriver: () => this.runtime.router.id,
      ...(options.piSessionFactory ? { piSessionFactory: options.piSessionFactory } : {}),
      dataDir: path.join(path.dirname(this.config.paths.database), "copilot"),
      applyPlan: (planId, sourcePaths) =>
        this.runExclusive(() => applyStoredPlan(this.runtime, this.planStore, planId, sourcePaths)),
      l3Tools,
      skillRoots: l3SkillRoots(this.config.repoRoot),
    });
    this.daemonSync = new DaemonSync({
      databasePath: this.config.paths.database,
      onReload: (reasons, origin) => this.applyDaemonReload(reasons, origin),
    });
  }

  private l3Deps(): L3ToolDeps {
    return buildHostL3Deps({
      config: this.config,
      runtime: this.runtime,
      runtimeFor: (mode) => this.runtimeFor(mode),
      planStore: this.planStore,
      runExclusive: (operation) => this.runExclusive(operation),
      afterMutation: (mutation) => this.afterL3Mutation(mutation),
      l4: this.l4.toolBridge(),
      guardWorkspaceTargets: (paths) => this.libraries.assertManagedTargets(paths),
      assertUndoAllowed: async (input) => {
        const transaction = input.txId
          ? this.runtime.ledger.getTransaction(input.txId)
          : input.last
            ? this.runtime.ledger.getLastAppliedTransaction()
            : undefined;
        if (transaction) await this.libraries.assertUndoAllowed(transaction);
      },
      library: createProjectLibraryToolBridge(this.libraries, this.libraryStore),
    });
  }

  /** Serializes fs mutations with the TUI session through a shared lock file. */
  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return withProcessLock(pipelineLockPath(this.config.paths.database), operation, {
      owner: `pifv-server:${process.pid}`,
    });
  }

  /**
   * Returns the primary runtime for its configured mode, and lazily creates an
   * isolated runtime for an explicit plan_batch router override.
   */
  runtimeFor(mode: RouterMode): Promise<PipelineRuntime> {
    if (this.runtime.router.id === mode) return Promise.resolve(this.runtime);
    const existing = this.secondaryRuntimes.get(mode);
    if (existing) return existing;
    const created = this.runtimeFactory(this.config, {
      routerMode: mode,
      onReload: (event) => this.publishReload(event),
    })
      .then((runtime) => this.attachProjectOwnership(runtime))
      .catch((error) => {
        if (this.secondaryRuntimes.get(mode) === pending) this.secondaryRuntimes.delete(mode);
        throw error;
      });
    const pending = created;
    this.secondaryRuntimes.set(mode, pending);
    return pending;
  }

  private attachProjectOwnership(runtime: PipelineRuntime): PipelineRuntime {
    return attachProjectOwnership({
      runtime,
      store: this.libraryStore,
      service: this.libraries,
      getConfig: () => this.config,
    });
  }

  private publishReload(event: {
    rulesChanged: boolean;
    taxonomyChanged: boolean;
    sourcesChanged?: boolean;
    agentChanged?: boolean;
    error?: string;
  }): void {
    this.events.publish({
      type: "config.reloaded",
      payload: {
        rulesChanged: event.rulesChanged,
        taxonomyChanged: event.taxonomyChanged,
        ...(event.sourcesChanged ? { sourcesChanged: true } : {}),
        ...(event.agentChanged ? { agentChanged: true } : {}),
        ...(event.error ? { error: event.error } : {}),
      },
    });
  }

  private async afterL3Mutation(mutation: L3Mutation): Promise<void> {
    if (mutation.kind === "rules-promoted" || mutation.kind === "rules-updated") {
      await this.reload({ rules: true });
      return;
    }
    if (mutation.kind === "source-promoted") {
      await this.reload({ sources: true });
      return;
    }
    if (mutation.kind === "skill-scaffolded" || mutation.kind === "skill-updated") {
      await this.copilot.reloadSkills().catch(() => undefined);
    }
  }

  private async applyDaemonReload(reasons: readonly DaemonReloadReason[], _origin: string): Promise<void> {
    const wantsSkills = reasons.includes("skills");
    const reason = {
      ...(reasons.includes("rules") ? { rules: true } : {}),
      ...(reasons.includes("taxonomy") ? { taxonomy: true } : {}),
      ...(reasons.includes("sources") ? { sources: true } : {}),
      ...(reasons.includes("agent") ? { agent: true } : {}),
    };
    if (Object.keys(reason).length > 0) await this.reload(reason);
    if (wantsSkills) await this.copilot.reloadSkills().catch(() => undefined);
  }

  /** Record this server's loopback endpoint so TUI sessions can POST reloads. */
  async attachDaemon(endpoint: { hostname: string; port: number }): Promise<void> {
    const urlHost = endpoint.hostname.includes(":") ? `[${endpoint.hostname}]` : endpoint.hostname;
    const url = `http://${urlHost}:${endpoint.port}`;
    const now = Date.now();
    await writeDaemonState(this.config.paths.database, {
      pid: process.pid,
      url,
      hostname: endpoint.hostname,
      port: endpoint.port,
      token: this.auth.token,
      startedAt: now,
      updatedAt: now,
    });
  }

  static async create(options: ServerHostOptions): Promise<ServerHost> {
    const events = new EventBus();
    const auth = await AuthService.create({
      ...(options.token ? { token: options.token } : {}),
      required: !options.noAuth,
      databasePath: options.config.paths.database,
    });
    const runtimeFactory = options.runtimeFactory ?? createRuntime;
    const runtime = await runtimeFactory(options.config, {
      routerMode: options.routerMode ?? options.overrides?.routerMode ?? options.config.agent.router.mode,
      onReload: (event) => {
        events.publish({
          type: "config.reloaded",
          payload: {
            rulesChanged: event.rulesChanged,
            taxonomyChanged: event.taxonomyChanged,
            ...(event.sourcesChanged ? { sourcesChanged: true } : {}),
            ...(event.agentChanged ? { agentChanged: true } : {}),
            ...(event.error ? { error: event.error } : {}),
          },
        });
      },
    });
    const host = new ServerHost(options, runtime, events, auth);
    await host.l4.init();
    await host.copilot.init();
    await host.daemonSync.start();
    return host;
  }

  /**
   * Serializes config reloads. Rules/taxonomy-only changes reuse the existing
   * runtime (the pipeline re-reads them), while source/agent changes replace
   * the runtime and restart the watcher if it was running.
   */
  reload(reason: RuntimeReloadReason = {}): Promise<void> {
    const task = this.reloadChain.then(() => this.doReload(reason));
    this.reloadChain = task.catch(() => undefined);
    return task;
  }

  private async doReload(reason: RuntimeReloadReason): Promise<void> {
    if (this.closed) throw new Error("Server host is closed");
    const needsRuntime =
      reason.sources === true || reason.agent === true || reason.rules === true || reason.taxonomy === true;
    if (!needsRuntime) return;

    if (reason.sources && !reason.agent) {
      const next = await this.reloadConfig();
      this.config = next;
      this.runtime.pipeline.updateSourcePolicies(next.sources);
      for (const pending of this.secondaryRuntimes.values()) {
        const secondary = await pending.catch(() => undefined);
        secondary?.pipeline.updateSourcePolicies(next.sources);
      }
      if (reason.rules || reason.taxonomy) await this.runtime.pipeline.reloadConfig(true);
      await this.watcher.updateSources();
      this.publishReload({
        sourcesChanged: true,
        rulesChanged: reason.rules === true,
        taxonomyChanged: reason.taxonomy === true,
      });
      return;
    }

    if (reason.sources !== true && reason.agent !== true) {
      await this.runtime.pipeline.reloadConfig(true);
      this.events.publish({
        type: "config.reloaded",
        payload: {
          rulesChanged: reason.rules === true,
          taxonomyChanged: reason.taxonomy === true,
        },
      });
      return;
    }

    const nextConfig = await this.reloadConfig();
    // Build the replacement before touching the live runtime. A bad config or
    // failed runtime construction must leave the old runtime and watcher usable.
    const nextRuntime = await this.runtimeFactory(nextConfig, {
      routerMode: this.routerModeOverride ?? nextConfig.agent.router.mode,
      onReload: (event) => this.publishReload(event),
    });
    this.attachProjectOwnership(nextRuntime);
    const wasRunning = this.watcher.running;
    const dryRun = this.watcher.status().dryRun;
    if (wasRunning) {
      try {
        await this.watcher.stop();
      } catch (error) {
        await nextRuntime.close().catch(() => undefined);
        throw error;
      }
    }

    const previous = this.runtime;
    const previousSecondaries = [...this.secondaryRuntimes.values()];
    this.secondaryRuntimes.clear();
    this.config = nextConfig;
    this.runtime = nextRuntime;
    this.planStore.configurePersistence(path.join(path.dirname(nextConfig.paths.database), "plans.json"));
    await this.l4.reconfigure().catch(() => undefined);
    await previous.close().catch(() => undefined);
    for (const secondary of previousSecondaries) {
      await (await secondary.catch(() => undefined))?.close().catch(() => undefined);
    }

    if (wasRunning) {
      await this.watcher.start({ dryRun });
    }
    this.events.publish({
      type: "config.reloaded",
      payload: {
        rulesChanged: reason.rules === true,
        taxonomyChanged: reason.taxonomy === true,
        ...(reason.sources ? { sourcesChanged: true } : {}),
        ...(reason.agent ? { agentChanged: true } : {}),
      },
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.daemonSync.stop();
    await clearDaemonState(this.config.paths.database, process.pid).catch(() => undefined);
    await this.reloadChain.catch(() => undefined);
    await this.watcher.stop().catch(() => undefined);
    await this.copilot.close().catch(() => undefined);
    this.libraries.close();
    await this.l4.close().catch(() => undefined);
    await this.runtime.close().catch(() => undefined);
    for (const secondary of this.secondaryRuntimes.values()) {
      await (await secondary.catch(() => undefined))?.close().catch(() => undefined);
    }
    this.secondaryRuntimes.clear();
  }
}

export async function createServerHost(options: ServerHostOptions): Promise<ServerHost> {
  return ServerHost.create(options);
}
