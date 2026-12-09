import path from "node:path";

import { loadProjectConfig, type ConfigOverrides, type LoadedConfig, type RouterMode } from "@pifv/shared";
import { PlanStore, createRuntime, type PipelineRuntime } from "@pifv/pipeline";
import type { CopilotDriver } from "@pifv/api-contract";

import { AuthService } from "./auth.js";
import { CopilotManager } from "./copilot-manager.js";
import { EventBus } from "./event-bus.js";
import { JobManager } from "./job-manager.js";
import { applyStoredPlan } from "./plans.js";
import { WatcherController } from "./watcher-controller.js";

export interface ServerHostOptions {
  config: LoadedConfig;
  routerMode?: RouterMode;
  token?: string;
  noAuth?: boolean;
  copilotDriver?: CopilotDriver;
  overrides?: ConfigOverrides;
  /** Test seam; defaults to re-reading agent.yaml/sources.yaml/rules.yaml. */
  reloadConfig?: () => Promise<LoadedConfig>;
  retryIntervalMs?: number;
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

  config: LoadedConfig;
  runtime: PipelineRuntime;

  private readonly routerMode: RouterMode;
  private readonly overrides: ConfigOverrides;
  private readonly reloadConfig: () => Promise<LoadedConfig>;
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
    this.routerMode = options.routerMode ?? options.config.agent.router.mode;
    this.overrides = options.overrides ?? {};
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
      ...(options.retryIntervalMs !== undefined ? { retryIntervalMs: options.retryIntervalMs } : {}),
    });
    this.jobs = new JobManager({
      getRuntime: () => this.runtime,
      events: this.events,
    });
    this.copilot = new CopilotManager({
      getRuntime: () => this.runtime,
      events: this.events,
      ...(options.copilotDriver ? { defaultDriver: options.copilotDriver } : {}),
      applyPlan: (planId, sourcePaths) => applyStoredPlan(this.runtime, this.planStore, planId, sourcePaths),
    });
  }

  static async create(options: ServerHostOptions): Promise<ServerHost> {
    const events = new EventBus();
    const auth = new AuthService({
      ...(options.token ? { token: options.token } : {}),
      required: !options.noAuth,
    });
    const runtime = await createRuntime(options.config, {
      routerMode: options.routerMode ?? options.config.agent.router.mode,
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
    return new ServerHost(options, runtime, events, auth);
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
    const wasRunning = this.watcher.running;
    const dryRun = this.watcher.status().dryRun;
    if (wasRunning) await this.watcher.stop();

    const nextRuntime = await createRuntime(nextConfig, {
      routerMode: this.routerMode,
      onReload: (event) => {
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
      },
    });

    const previous = this.runtime;
    this.config = nextConfig;
    this.runtime = nextRuntime;
    this.planStore.configurePersistence(path.join(path.dirname(nextConfig.paths.database), "plans.json"));
    await previous.close().catch(() => undefined);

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
    await this.reloadChain.catch(() => undefined);
    await this.watcher.stop().catch(() => undefined);
    await this.copilot.close().catch(() => undefined);
    await this.runtime.close().catch(() => undefined);
  }
}

export async function createServerHost(options: ServerHostOptions): Promise<ServerHost> {
  return ServerHost.create(options);
}
