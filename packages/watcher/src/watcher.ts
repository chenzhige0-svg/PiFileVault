import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";

import type { FileEvent, SourcePolicy } from "@pifv/shared";
import { FileEventSchema, isInsideRoot } from "@pifv/shared";
import { watch } from "chokidar";

import type { SourceAdapter } from "./adapters/index.js";
import { waitForStable } from "./stability.js";

export interface WatcherSource {
  source: SourcePolicy;
  adapter: SourceAdapter;
}

export interface StartWatcherOptions {
  sources: WatcherSource[];
  stabilityMs: number;
  pollIntervalMs: number;
  /** Inactivity timeout for waitForStable; resets while size/mtime change. */
  stabilityTimeoutMs?: number;
  /** Global bound on files processed at the same time. Defaults to 1. */
  concurrency?: number;
  /**
   * Stability waits are cheap stat polls and must not occupy a processing
   * slot. Defaults to max(4, concurrency * 2), capped at 16.
   */
  stabilityConcurrency?: number;
  /**
   * Emit existing files when the watcher starts. Defaults to true so restarting
   * `pifv watch` catches up on files dropped while it was offline.
   */
  emitInitial?: boolean;
  onEvent: (event: FileEvent) => Promise<void> | void;
  onError?: (error: Error, context: string) => void;
  checkLocked?: (filePath: string) => Promise<boolean | null>;
}

export interface WatcherHandle {
  close: () => Promise<void>;
  watchedRoots: string[];
}

interface InFlightFile {
  dirty: boolean;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function pathKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

export async function startWatcher(options: StartWatcherOptions): Promise<WatcherHandle> {
  const watchers: Array<{ close: () => Promise<void> }> = [];
  const inFlight = new Map<string, InFlightFile>();
  const processQueue: Array<() => Promise<void>> = [];
  const stabilityQueue: Array<() => Promise<void>> = [];
  const idleWaiters: Array<() => void> = [];
  const abort = new AbortController();
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const stabilityConcurrency = Math.max(
    1,
    Math.min(16, options.stabilityConcurrency ?? Math.max(4, concurrency * 2)),
  );
  const emitInitial = options.emitInitial ?? true;
  let processActive = 0;
  let stabilityActive = 0;
  let closing = false;

  const notifyIdle = (): void => {
    if (processActive !== 0 || processQueue.length !== 0 || stabilityActive !== 0 || stabilityQueue.length !== 0) {
      return;
    }
    for (const resolve of idleWaiters.splice(0)) resolve();
  };

  const pumpProcess = (): void => {
    while (processActive < concurrency && processQueue.length > 0) {
      const task = processQueue.shift();
      if (!task) break;
      processActive += 1;
      void task()
        .catch((error) => options.onError?.(asError(error), "watcher-queue"))
        .finally(() => {
          processActive -= 1;
          pumpProcess();
        });
    }
    notifyIdle();
  };

  const pumpStability = (): void => {
    while (stabilityActive < stabilityConcurrency && stabilityQueue.length > 0) {
      const task = stabilityQueue.shift();
      if (!task) break;
      stabilityActive += 1;
      void task()
        .catch((error) => options.onError?.(asError(error), "watcher-stability"))
        .finally(() => {
          stabilityActive -= 1;
          pumpStability();
        });
    }
    notifyIdle();
  };

  const enqueueProcess = (task: () => Promise<void>): void => {
    processQueue.push(task);
    pumpProcess();
  };

  const enqueueStability = (task: () => Promise<void>): void => {
    stabilityQueue.push(task);
    pumpStability();
  };

  const waitForIdle = (): Promise<void> => {
    if (processActive === 0 && processQueue.length === 0 && stabilityActive === 0 && stabilityQueue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  for (const { source, adapter } of options.sources) {
    if (!source.enabled) continue;

    const root = path.resolve(source.root);
    try {
      const info = await stat(root);
      if (!info.isDirectory()) {
        throw new Error(`Watcher source is not a directory: ${root}`);
      }
    } catch (error) {
      throw new Error(`Cannot watch ${source.id}: ${asError(error).message}`);
    }

    const watcher = watch(root, {
      ignoreInitial: !emitInitial,
      persistent: true,
      followSymlinks: false,
      depth: source.maxDepth,
      awaitWriteFinish: false,
    });

    const handleFile = (filePath: string): void => {
      if (closing) return;
      const resolved = path.resolve(filePath);
      if (!isInsideRoot(root, resolved)) return;
      // chokidar's depth option should already enforce this. Keep an explicit
      // guard so a future option change cannot make an L1 move source tear
      // apart an extracted project folder one file at a time.
      const relative = path.relative(root, resolved);
      const depth = relative.split(path.sep).filter(Boolean).length - 1;
      if (depth > source.maxDepth) return;
      if (adapter.shouldIgnore(resolved)) return;
      const key = pathKey(resolved);

      const existing = inFlight.get(key);
      if (existing) {
        // A change while the file is being waited on or processed means the
        // first pass may have read stale bytes. Run it once more afterwards.
        existing.dirty = true;
        return;
      }
      const track: InFlightFile = { dirty: false };
      inFlight.set(key, track);

      enqueueStability(async () => {
        let stable;
        try {
          stable = await waitForStable(resolved, {
            stabilityMs: options.stabilityMs,
            pollIntervalMs: options.pollIntervalMs,
            ...(options.stabilityTimeoutMs !== undefined ? { timeoutMs: options.stabilityTimeoutMs } : {}),
            ...(options.checkLocked ? { checkLocked: options.checkLocked } : {}),
            signal: abort.signal,
          });
        } catch (error) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          if (!closing) options.onError?.(asError(error), `${source.id}:${resolved}`);
          return;
        }

        if (closing) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        enqueueProcess(async () => {
          try {
            const event: FileEvent = FileEventSchema.parse({
              id: `evt_${randomUUID()}`,
              path: resolved,
              sourceId: source.id,
              adapterId: adapter.id,
              size: stable.size,
              mtimeMs: stable.mtimeMs,
              detectedAt: Date.now(),
              stable: true,
            });
            await options.onEvent(event);
          } catch (error) {
            options.onError?.(asError(error), `${source.id}:${resolved}`);
          } finally {
            if (closing) {
              if (inFlight.get(key) === track) inFlight.delete(key);
            } else if (track.dirty) {
              track.dirty = false;
              // Defer the recheck so chokidar's change storm can settle.
              setTimeout(() => {
                if (inFlight.get(key) !== track) return;
                inFlight.delete(key);
                handleFile(resolved);
              }, 250).unref();
            } else {
              inFlight.delete(key);
            }
          }
        });
      });
    };

    watcher.on("add", handleFile);
    watcher.on("change", handleFile);
    watcher.on("error", (error) => {
      options.onError?.(asError(error), `watcher:${source.id}`);
    });

    watchers.push({
      close: async () => {
        await watcher.close();
      },
    });
  }

  return {
    watchedRoots: options.sources.filter((entry) => entry.source.enabled).map((entry) => entry.source.root),
    close: async () => {
      closing = true;
      abort.abort();
      await Promise.all(watchers.map((entry) => entry.close()));
      // Do not hold Ctrl+C hostage to a long backlog. Queued-but-not-started
      // files are rediscovered by `ignoreInitial: false` on the next start;
      // already-running work is allowed to finish before the runtime closes.
      processQueue.length = 0;
      stabilityQueue.length = 0;
      await waitForIdle();
    },
  };
}
