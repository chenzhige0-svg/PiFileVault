import type { LoadedConfig } from "@pifv/shared";
import type { PipelineResult, PipelineRuntime } from "@pifv/pipeline";
import { startWorkflowWorker } from "@pifv/pipeline";

export interface MaintenanceLoopOptions {
  runtime: PipelineRuntime;
  config: LoadedConfig;
  dryRun: boolean;
  signal: AbortSignal;
  log: (message: string) => void;
  error: (message: string) => void;
  onProcessed?: (result: PipelineResult) => void;
}

export interface MaintenanceLoopHandle {
  close: () => Promise<void>;
}

/**
 * Owns `pifv watch`'s low-frequency maintenance loops: retry drain, timed
 * lifecycle cold sweep, and cache patrol. Keeping them out of the CLI command
 * body makes the daemon behavior testable and keeps the entrypoint small.
 */
export function startMaintenanceLoops(options: MaintenanceLoopOptions): MaintenanceLoopHandle {
  const { runtime, config, dryRun, signal, log, error } = options;
  const timers: NodeJS.Timeout[] = [];
  const stopWorkflows = dryRun
    ? undefined
    : startWorkflowWorker(runtime.workflows, (message) => log(`[workflow] ${message}`));
  let retryRunning = false;
  let sweepRunning = false;
  let patrolRunning = false;

  const runRetrySweep = async (): Promise<void> => {
    if (retryRunning || signal.aborted) return;
    retryRunning = true;
    try {
      const retried = await runtime.pipeline.retryDueTasks({ dryRun, signal });
      for (const item of retried) {
        if (item.status === "retried" && item.result) {
          log(`[retry] ${item.path}`);
          options.onProcessed?.(item.result);
        } else if (item.status === "failed" && item.error) {
          error(`[retry] ${item.sourceId}:${item.path}: ${item.error}`);
        }
      }
    } catch (cause) {
      if (!signal.aborted) error(`[retry] ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      retryRunning = false;
    }
  };

  const retryIntervalMs = Math.max(1_000, Math.min(5_000, config.agent.watcher.pollIntervalMs * 4));
  const retryTimer = setInterval(() => {
    void runRetrySweep();
  }, retryIntervalMs);
  retryTimer.unref();
  timers.push(retryTimer);
  const firstRetry = setTimeout(() => {
    void runRetrySweep();
  }, 500);
  firstRetry.unref();
  timers.push(firstRetry);

  const runLifecycleSweep = async (): Promise<void> => {
    if (sweepRunning || signal.aborted) return;
    if (runtime.lifecycleSweep.lifecycleSources().length === 0) return;
    sweepRunning = true;
    try {
      const sweepConfig = config.agent.watcher.lifecycleSweep;
      const report = await runtime.lifecycleSweep.sweep({
        dryRun,
        maxFiles: sweepConfig?.maxFiles ?? 2_000,
        signal,
      });
      log(
        `[lifecycle] considered=${report.considered} archived=${report.archived} observed=${report.observed} skipped=${report.skipped} failed=${report.failed}${report.truncated ? " (truncated)" : ""}`,
      );
      for (const outcome of report.outcomes) {
        if (outcome.status === "failed" && outcome.reason) {
          error(`[lifecycle] ${outcome.sourceId}:${outcome.path}: ${outcome.reason}`);
        }
      }
    } catch (cause) {
      if (!signal.aborted) error(`[lifecycle] ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      sweepRunning = false;
    }
  };
  const sweepConfig = config.agent.watcher.lifecycleSweep;
  if (sweepConfig?.enabled ?? true) {
    const timer = setInterval(
      () => {
        void runLifecycleSweep();
      },
      Math.max(5 * 60_000, (sweepConfig?.intervalMinutes ?? 1_440) * 60_000),
    );
    timer.unref();
    timers.push(timer);
  }

  const runCachePatrol = async (): Promise<void> => {
    if (patrolRunning || signal.aborted) return;
    patrolRunning = true;
    try {
      const patrolConfig = config.agent.watcher.cachePatrol;
      const report = await runtime.cachePatrol.patrol({
        warnDays: patrolConfig?.warnDays ?? 3,
        signal,
      });
      for (const alert of report.alerts) log(`[cache] ${alert.kind}: ${alert.message}`);
    } catch (cause) {
      if (!signal.aborted) error(`[cache] ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      patrolRunning = false;
    }
  };
  const patrolConfig = config.agent.watcher.cachePatrol;
  if (patrolConfig?.enabled ?? true) {
    const timer = setInterval(
      () => {
        void runCachePatrol();
      },
      Math.max(5 * 60_000, (patrolConfig?.intervalMinutes ?? 360) * 60_000),
    );
    timer.unref();
    timers.push(timer);
  }

  return {
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
      await stopWorkflows?.();
    },
  };
}
