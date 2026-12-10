import type { FileEvent } from "@pifv/shared";
import { DEFAULT_CACHE_PATROL, DEFAULT_LIFECYCLE_SWEEP } from "@pifv/shared";
import type { PipelineRuntime } from "@pifv/pipeline";
import { startSandboxMonitor, startWorkflowWorker, type SandboxMonitorHandle } from "@pifv/pipeline";
import {
  createAdapter,
  SourceMountError,
  startWatcher,
  type WatcherHandle,
  type WatcherSource,
  type WatcherSourceFailure,
} from "@pifv/watcher";
import type { WatcherStatus } from "@pifv/api-contract";

import { ServerError } from "./errors.js";
import type { EventBus } from "./event-bus.js";

export interface WatcherControllerOptions {
  getRuntime: () => PipelineRuntime;
  events: EventBus;
  retryIntervalMs?: number;
  /** Shared cross-process lease with the TUI L3 session. */
  withMutationLock?: <T>(operation: () => Promise<T>) => Promise<T>;
}

function watchedSources(runtime: PipelineRuntime): WatcherSource[] {
  return runtime.config.sources.sources
    .filter((source) => source.enabled)
    .map((source) => ({ source, adapter: createAdapter(source) }));
}

/**
 * Owns the three long-running loops exposed by the web API: source watching,
 * sandbox reconciliation, and the retry queue drain. The controller never
 * reaches around `PipelineRuntime`; all mutations still flow through the
 * pipeline and fs-guard.
 */
export class WatcherController {
  private readonly getRuntime: () => PipelineRuntime;
  private readonly events: EventBus;
  private readonly retryIntervalMs: number;
  private readonly withMutationLock?: <T>(operation: () => Promise<T>) => Promise<T>;
  private watcher?: WatcherHandle;
  private monitor?: SandboxMonitorHandle;
  private retryTimer?: NodeJS.Timeout;
  private stopWorkflows?: () => Promise<void>;
  private lifecycleTimer?: NodeJS.Timeout;
  private cachePatrolTimer?: NodeJS.Timeout;
  private lifecycleRunning = false;
  private cachePatrolRunning = false;
  private startedAt?: number;
  private processedCount = 0;
  private failedCount = 0;
  private detectedCount = 0;
  private lastEventAt?: number;
  private lastError?: string;
  private mountFailures: WatcherSourceFailure[] = [];
  private dryRun = false;
  private draining = false;

  constructor(options: WatcherControllerOptions) {
    this.getRuntime = options.getRuntime;
    this.events = options.events;
    this.retryIntervalMs = Math.max(1_000, options.retryIntervalMs ?? 5_000);
    this.withMutationLock = options.withMutationLock;
  }

  get running(): boolean {
    return this.watcher !== undefined;
  }

  status(): WatcherStatus {
    const runtime = this.getRuntime();
    const watcherConfig = runtime.config.agent.watcher;
    const failedSources = (this.watcher?.failedSources ?? this.mountFailures).map((failure) => ({
      ...failure,
    }));
    return {
      running: this.running,
      ...(this.startedAt !== undefined ? { startedAt: this.startedAt } : {}),
      watchedRoots: this.watcher?.watchedRoots ?? [],
      dryRun: this.dryRun,
      processedCount: this.processedCount,
      failedCount: this.failedCount,
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      // Only report watched source ids while the watcher owns live adapters, so
      // a stopped watcher cannot claim a source is still being listened to.
      sourceIds: this.watcher?.activeSourceIds ?? [],
      failedSources,
      detectedCount: this.detectedCount,
      stabilityMs: watcherConfig.stabilityMs,
      concurrency: watcherConfig.concurrency,
    };
  }

  async start(options: { dryRun?: boolean } = {}): Promise<WatcherStatus> {
    if (this.watcher) {
      throw new ServerError(409, "WATCHER_ALREADY_RUNNING", "Watcher is already running");
    }
    const runtime = this.getRuntime();
    const dryRun = options.dryRun ?? runtime.config.agent.dryRun;
    const sources = watchedSources(runtime);
    if (sources.length === 0) {
      throw new ServerError(409, "NO_ENABLED_SOURCES", "No enabled sources to watch");
    }

    this.processedCount = 0;
    this.failedCount = 0;
    this.detectedCount = 0;
    this.lastError = undefined;
    this.mountFailures = [];
    this.startedAt = Date.now();
    this.dryRun = dryRun;

    try {
      this.watcher = await startWatcher({
        sources,
        stabilityMs: runtime.config.agent.watcher.stabilityMs,
        pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
        stabilityTimeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
        concurrency: runtime.config.agent.watcher.concurrency,
        onEvent: (event) => this.handleEvent(event, dryRun),
        onError: (error, context) => this.reportError(error, context),
      });
      this.monitor = await startSandboxMonitor({
        config: runtime.config,
        reconciler: runtime.reconciler,
        dryRun,
        onReconcile: (report) => {
          this.events.publish({
            type: "sandbox.reconciled",
            payload: {
              dryRun: report.dryRun,
              changesCount: report.changes.length,
              promotedCount: report.promoted.length,
            },
          });
        },
        onError: (error) => this.reportError(error, "sandbox-monitor"),
      });
    } catch (error) {
      if (error instanceof SourceMountError)
        this.mountFailures = error.failures.map((failure) => ({ ...failure }));
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.stop().catch(() => undefined);
      throw error;
    }

    this.retryTimer = setInterval(() => {
      void this.drainRetries();
    }, this.retryIntervalMs);
    this.retryTimer.unref();
    if (!dryRun) {
      this.stopWorkflows = startWorkflowWorker(runtime.workflows, (message) => {
        if (!message.includes(" completed: ")) this.reportError(new Error(message), "workflow-worker");
      });
    }

    const sweepConfig = runtime.config.agent.watcher.lifecycleSweep ?? DEFAULT_LIFECYCLE_SWEEP;
    if (sweepConfig.enabled && runtime.lifecycleSweep.lifecycleSources().length > 0) {
      const intervalMs = Math.max(5 * 60_000, sweepConfig.intervalMinutes * 60_000);
      this.lifecycleTimer = setInterval(() => {
        void this.drainLifecycleSweep(sweepConfig.maxFiles);
      }, intervalMs);
      this.lifecycleTimer.unref();
    }

    const patrolConfig = runtime.config.agent.watcher.cachePatrol ?? DEFAULT_CACHE_PATROL;
    if (patrolConfig.enabled) {
      const intervalMs = Math.max(5 * 60_000, patrolConfig.intervalMinutes * 60_000);
      this.cachePatrolTimer = setInterval(() => {
        void this.drainCachePatrol(patrolConfig.warnDays);
      }, intervalMs);
      this.cachePatrolTimer.unref();
    }

    this.events.publish({
      type: "watcher.started",
      payload: {
        watchedRoots: this.watcher.watchedRoots,
        dryRun,
      },
    });
    return this.status();
  }

  async stop(): Promise<WatcherStatus> {
    const wasRunning = this.running;
    const stopWorkflows = this.stopWorkflows;
    this.stopWorkflows = undefined;
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.lifecycleTimer) {
      clearInterval(this.lifecycleTimer);
      this.lifecycleTimer = undefined;
    }
    if (this.cachePatrolTimer) {
      clearInterval(this.cachePatrolTimer);
      this.cachePatrolTimer = undefined;
    }
    const watcher = this.watcher;
    const monitor = this.monitor;
    this.watcher = undefined;
    this.monitor = undefined;
    await stopWorkflows?.();
    await watcher?.close().catch(() => undefined);
    await monitor?.close().catch(() => undefined);
    this.startedAt = undefined;

    if (wasRunning) {
      this.events.publish({
        type: "watcher.stopped",
        payload: { reason: "user requested stop" },
      });
    }
    return this.status();
  }

  async updateSources(): Promise<{ added: string[]; removed: string[] }> {
    if (!this.watcher) return { added: [], removed: [] };
    const runtime = this.getRuntime();
    return this.watcher.updateSources(watchedSources(runtime));
  }

  private async handleEvent(event: FileEvent, dryRun: boolean): Promise<void> {
    this.detectedCount += 1;
    const runtime = this.getRuntime();
    this.lastEventAt = Date.now();
    try {
      const processFile = () =>
        runtime.pipeline.process(event.path, {
          sourceId: event.sourceId,
          adapterId: event.adapterId,
          entryType: event.entryType,
          ...(event.sourceContext ? { sourceContext: event.sourceContext } : {}),
          dryRun,
        });
      const result = this.withMutationLock ? await this.withMutationLock(processFile) : await processFile();
      this.processedCount += 1;

      if (result.status === "skipped") {
        this.events.publish({
          type: "file.processed",
          payload: {
            sourceId: event.sourceId,
            sourcePath: event.path,
            targetPath: null,
            status: "skipped",
            tier: 0,
            reason: result.reason,
          },
        });
        return;
      }

      this.events.publish({
        type: "file.processed",
        payload: {
          sourceId: event.sourceId,
          sourcePath: event.path,
          targetPath: result.targetPath,
          status: result.status,
          tier: result.tier,
          txId: result.record.txId,
          ...(result.record.review ? { review: true } : {}),
          ...(result.plan.reasons.length > 0 ? { reason: result.plan.reasons[0] } : {}),
        },
      });
      if (result.record.review) {
        this.events.publish({
          type: "review.created",
          payload: {
            txId: result.record.txId,
            fileName: result.record.originalName ?? event.path.split(/[\\/]/).at(-1) ?? event.path,
            ...(result.record.suggestedDir ? { suggestedDir: result.record.suggestedDir } : {}),
          },
        });
      }
    } catch (error) {
      this.failedCount += 1;
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      this.events.publish({
        type: "file.failed",
        payload: {
          sourceId: event.sourceId,
          sourcePath: event.path,
          error: message,
        },
      });
    }
  }

  private async drainRetries(): Promise<void> {
    if (this.draining || !this.watcher) return;
    this.draining = true;
    try {
      const runtime = this.getRuntime();
      const retry = () => runtime.pipeline.retryDueTasks({ dryRun: this.dryRun });
      const outcomes = this.withMutationLock ? await this.withMutationLock(retry) : await retry();
      for (const outcome of outcomes) {
        this.events.publish({
          type: "retry.completed",
          payload: {
            path: outcome.path,
            sourceId: outcome.sourceId,
            status: outcome.status,
            ...(outcome.result && outcome.result.status !== "skipped"
              ? { txId: outcome.result.record.txId }
              : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          },
        });
      }
    } catch (error) {
      this.reportError(error, "retry-drain");
    } finally {
      this.draining = false;
    }
  }

  private async drainLifecycleSweep(maxFiles: number): Promise<void> {
    if (this.lifecycleRunning || !this.watcher) return;
    this.lifecycleRunning = true;
    try {
      const runtime = this.getRuntime();
      const sweep = () =>
        runtime.lifecycleSweep.sweep({
          dryRun: this.dryRun,
          maxFiles,
        });
      const report = this.withMutationLock ? await this.withMutationLock(sweep) : await sweep();
      if (report.archived > 0 || report.observed > 0 || report.failed > 0 || report.truncated) {
        this.events.publish({
          type: "lifecycle.swept",
          payload: {
            dryRun: report.dryRun,
            archived: report.archived,
            observed: report.observed,
            skipped: report.skipped,
            failed: report.failed,
            truncated: report.truncated,
          },
        });
      }
      for (const outcome of report.outcomes) {
        if (outcome.status !== "failed") continue;
        this.reportError(new Error(outcome.reason ?? "lifecycle sweep failed"), `lifecycle:${outcome.path}`);
      }
    } catch (error) {
      this.reportError(error, "lifecycle-sweep");
    } finally {
      this.lifecycleRunning = false;
    }
  }

  private async drainCachePatrol(warnDays: number): Promise<void> {
    if (this.cachePatrolRunning || !this.watcher) return;
    this.cachePatrolRunning = true;
    try {
      const runtime = this.getRuntime();
      const patrol = () => runtime.cachePatrol.patrol({ warnDays });
      const report = this.withMutationLock ? await this.withMutationLock(patrol) : await patrol();
      if (report.alerts.length === 0) return;
      this.events.publish({
        type: "cache.alert",
        payload: {
          generatedAt: report.generatedAt,
          checkedSources: report.checkedSources,
          alerts: report.alerts.map((alert) => ({
            kind: alert.kind,
            message: alert.message,
            ...(alert.sourceId ? { sourceId: alert.sourceId } : {}),
            ...(alert.txId ? { txId: alert.txId } : {}),
            ...(alert.files !== undefined ? { files: alert.files } : {}),
            ...(alert.bytes !== undefined ? { bytes: alert.bytes } : {}),
            ...(alert.overByBytes !== undefined ? { overByBytes: alert.overByBytes } : {}),
            ...(alert.releaseAfter !== undefined ? { releaseAfter: alert.releaseAfter } : {}),
          })),
        },
      });
    } catch (error) {
      this.reportError(error, "cache-patrol");
    } finally {
      this.cachePatrolRunning = false;
    }
  }

  private reportError(error: unknown, context: string): void {
    const message = error instanceof Error ? error.message : String(error);
    this.lastError = message;
    this.events.publish({
      type: "watcher.error",
      payload: { message, context },
    });
  }
}
