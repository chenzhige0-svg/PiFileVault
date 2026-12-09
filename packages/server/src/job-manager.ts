import { randomBytes } from "node:crypto";
import path from "node:path";

import { isInsideRoot, type SourcePolicy } from "@pifv/shared";
import type { JobRecord, ScanDirectoryReport, StartScanRequestSchema } from "@pifv/api-contract";
import { scanDirectory, type PipelineRuntime, type ScanHooks } from "@pifv/pipeline";
import {
  createAdapter,
  describeEntry,
  waitForDirStable,
  waitForStable,
  type SourceAdapter,
} from "@pifv/watcher";
import type { z } from "zod";

import { ServerError } from "./errors.js";
import type { EventBus } from "./event-bus.js";

type StartScanRequest = z.infer<typeof StartScanRequestSchema>;

export interface JobManagerOptions {
  getRuntime: () => PipelineRuntime;
  events: EventBus;
  /** Shared cross-process lease with the TUI L3 session. */
  withMutationLock?: <T>(operation: () => Promise<T>) => Promise<T>;
}

function emptyCounts(): JobRecord["counts"] {
  return { applied: 0, planned: 0, skipped: 0, failed: 0 };
}

function newJobId(): string {
  return `job_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function buildScanHooks(runtime: PipelineRuntime, adapterCache: Map<string, SourceAdapter>): ScanHooks {
  const adapterFor = (source: SourcePolicy) => {
    let adapter = adapterCache.get(source.id);
    if (!adapter) {
      adapter = createAdapter(source);
      adapterCache.set(source.id, adapter);
    }
    return adapter;
  };

  return {
    shouldIgnore: (filePath, source) => adapterFor(source).shouldIgnore(filePath),
    shouldIgnoreDirectory: (dirPath, source) => adapterFor(source).shouldIgnoreDirectory(dirPath),
    waitForEntryStable: async (entry, _source, options) => {
      if (entry.entryType === "directory") {
        const stable = await waitForDirStable(entry.path, {
          stabilityMs: runtime.config.agent.watcher.stabilityMs,
          pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
          timeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return { path: stable.path, size: stable.size, mtimeMs: stable.mtimeMs };
      }
      const stable = await waitForStable(entry.path, {
        stabilityMs: runtime.config.agent.watcher.stabilityMs,
        pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
        timeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return { path: stable.path, size: stable.size, mtimeMs: stable.mtimeMs };
    },
    describeEntry: (entry, source, stable) =>
      describeEntry(adapterFor(source), entry.path, {
        mtimeMs: stable.mtimeMs,
        size: stable.size,
      }),
  };
}

/**
 * Background scan jobs. Each job owns one AbortController and publishes
 * `job.updated` after discovery and after every processed entry; the final
 * report is stored on the job so `GET /jobs/:id` is a single lookup.
 */
export class JobManager {
  private readonly getRuntime: () => PipelineRuntime;
  private readonly events: EventBus;
  private readonly withMutationLock?: <T>(operation: () => Promise<T>) => Promise<T>;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(options: JobManagerOptions) {
    this.getRuntime = options.getRuntime;
    this.events = options.events;
    this.withMutationLock = options.withMutationLock;
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].sort((left, right) => right.createdAt - left.createdAt);
  }

  get(jobId: string): JobRecord {
    const job = this.jobs.get(jobId);
    if (!job) throw new ServerError(404, "JOB_NOT_FOUND", `Unknown job ${jobId}`);
    return job;
  }

  start(request: StartScanRequest): JobRecord {
    const runtime = this.getRuntime();
    const enabled = runtime.config.sources.sources.filter((source) => source.enabled);
    let dir: string;
    let sourceId: string | undefined = request.sourceId;

    if (request.sourceId && !request.dir) {
      const source = enabled.find((entry) => entry.id === request.sourceId);
      if (!source) {
        throw new ServerError(404, "SOURCE_NOT_FOUND", `Enabled source not found: ${request.sourceId}`);
      }
      dir = path.resolve(source.root);
    } else if (request.dir) {
      dir = path.resolve(request.dir);
      const matching = enabled
        .filter((entry) => isInsideRoot(entry.root, dir))
        .sort((left, right) => path.resolve(right.root).length - path.resolve(left.root).length);
      if (request.sourceId) {
        if (!matching.some((entry) => entry.id === request.sourceId)) {
          throw new ServerError(
            400,
            "BAD_REQUEST",
            `Directory ${dir} is not inside enabled source ${request.sourceId}`,
          );
        }
      } else {
        const best = matching[0];
        if (!best) {
          throw new ServerError(400, "BAD_REQUEST", `Directory ${dir} is not inside an enabled source root`);
        }
        sourceId = best.id;
      }
    } else {
      throw new ServerError(400, "BAD_REQUEST", "Either dir or sourceId is required");
    }

    const job: JobRecord = {
      id: newJobId(),
      kind: "scan",
      status: "queued",
      createdAt: Date.now(),
      dir,
      ...(sourceId ? { sourceId } : {}),
      dryRun: request.dryRun ?? runtime.config.agent.dryRun,
      total: 0,
      processed: 0,
      completed: 0,
      counts: emptyCounts(),
    };
    this.jobs.set(job.id, job);
    this.emit(job);
    void this.run(job, request);
    return job;
  }

  cancel(jobId: string): JobRecord {
    const job = this.get(jobId);
    const controller = this.controllers.get(jobId);
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      throw new ServerError(409, "JOB_NOT_CANCELLABLE", `Job ${jobId} is already ${job.status}`);
    }
    if (controller) controller.abort(new Error("Scan cancelled by user"));
    return job;
  }

  private async run(job: JobRecord, request: StartScanRequest): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const runtime = this.getRuntime();
    job.status = "running";
    job.startedAt = Date.now();
    this.emit(job);

    const adapterCache = new Map<string, SourceAdapter>();
    try {
      const scan = () =>
        scanDirectory(runtime, {
          dir: job.dir,
          ...(request.sourceId ? { sourceId: request.sourceId } : {}),
          dryRun: job.dryRun,
          ...(request.concurrency !== undefined ? { concurrency: request.concurrency } : {}),
          ...(request.maxFiles !== undefined ? { maxFiles: request.maxFiles } : {}),
          signal: controller.signal,
          hooks: buildScanHooks(runtime, adapterCache),
          onDiscovered: (summary) => {
            job.total = summary.total;
            this.emit(job);
          },
          onProgress: (event) => {
            job.completed = event.completed;
            job.processed = event.completed;
            job.currentFile = event.outcome.file;
            switch (event.outcome.status) {
              case "applied":
                job.counts.applied += 1;
                break;
              case "planned":
                job.counts.planned += 1;
                break;
              case "skipped":
              case "ignored":
                job.counts.skipped += 1;
                break;
              case "failed":
                job.counts.failed += 1;
                break;
            }
            this.emit(job);
          },
        });
      const report: ScanDirectoryReport = this.withMutationLock
        ? await this.withMutationLock(scan)
        : await scan();
      job.report = report;
      job.total = report.total;
      job.processed = report.processed;
      job.completed = report.processed;
      job.counts = report.counts;
      job.status = report.aborted ? "cancelled" : "completed";
    } catch (error) {
      job.status = controller.signal.aborted ? "cancelled" : "failed";
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      job.finishedAt = Date.now();
      job.currentFile = undefined;
      this.controllers.delete(job.id);
      this.emit(job);
    }
  }

  private emit(job: JobRecord): void {
    this.events.publish({
      type: "job.updated",
      payload: {
        jobId: job.id,
        kind: "scan",
        status: job.status,
        completed: job.completed,
        total: job.total,
        ...(job.currentFile ? { currentFile: job.currentFile } : {}),
        ...(job.error ? { error: job.error } : {}),
      },
    });
  }
}
