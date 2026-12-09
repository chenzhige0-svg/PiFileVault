import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";

import type { FileEvent, SourcePolicy } from "@pifv/shared";
import {
  FileEventSchema,
  findMatchingWebpageFileForCompanionDir,
  findWebpageCompanionDir,
  ignoreExpectedError,
  isInsideRoot,
} from "@pifv/shared";
import { watch } from "chokidar";

import { describeEntry, type SourceAdapter } from "./adapters/index.js";
import { waitForDirStable, waitForStable } from "./stability.js";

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
  /** Hot-reloads watched source roots without stopping the running watcher. */
  updateSources: (sources: WatcherSource[]) => Promise<{ added: string[]; removed: string[] }>;
}

interface InFlightFile {
  dirty: boolean;
}

function sourceWatchSignature(source: SourcePolicy): string {
  return JSON.stringify({
    root: path.resolve(source.root),
    kind: source.kind,
    strategy: source.strategy,
    maxDepth: source.maxDepth,
    ignoreExtensions: source.ignoreExtensions,
    ignoreNamePatterns: source.ignoreNamePatterns,
  });
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function pathKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

export async function startWatcher(options: StartWatcherOptions): Promise<WatcherHandle> {
  interface MountedWatcher {
    sourceId: string;
    root: string;
    signature: string;
    close: () => Promise<void>;
  }
  const activeWatchers = new Map<string, MountedWatcher>();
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
    if (
      processActive !== 0 ||
      processQueue.length !== 0 ||
      stabilityActive !== 0 ||
      stabilityQueue.length !== 0
    ) {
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
    if (
      processActive === 0 &&
      processQueue.length === 0 &&
      stabilityActive === 0 &&
      stabilityQueue.length === 0
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  const mountSource = async (
    { source, adapter }: WatcherSource,
    initialScan: boolean,
  ): Promise<MountedWatcher> => {
    const root = path.resolve(source.root);
    try {
      const info = await stat(root);
      if (!info.isDirectory()) {
        throw new Error(`Watcher source is not a directory: ${root}`);
      }
    } catch (error) {
      throw new Error(`Cannot watch ${source.id}: ${asError(error).message}`);
    }

    const watchDirectories = source.kind === "l1" && source.strategy === "move";
    let sourceClosed = false;
    const watcher = watch(root, {
      ignoreInitial: !initialScan,
      persistent: true,
      followSymlinks: false,
      depth: source.maxDepth,
      awaitWriteFinish: false,
      /**
       * Prune whole cache/protected subtrees before chokidar descends. File
       * decisions still go through classifyEntry in handleFile; this is only a
       * watcher-cost optimization, so missing stats keeps the directory.
       */
      ignored: (candidate: string, stats?: { isDirectory: () => boolean }) => {
        if (!stats?.isDirectory()) return false;
        const absolute = path.resolve(candidate);
        if (!isInsideRoot(root, absolute)) return false;
        return adapter.shouldIgnoreDirectory(absolute);
      },
    });

    const handleFile = (filePath: string): void => {
      if (closing || sourceClosed) return;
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
        // chokidar does not follow symlinks while walking, but a symlinked
        // file inside the root can still be emitted. Never read through it.
        try {
          const info = await lstat(resolved);
          if (info.isSymbolicLink() || !info.isFile()) {
            if (inFlight.get(key) === track) inFlight.delete(key);
            return;
          }
        } catch {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        let stable;
        let companionPaths: string[] | undefined;
        try {
          stable = await waitForStable(resolved, {
            stabilityMs: options.stabilityMs,
            pollIntervalMs: options.pollIntervalMs,
            ...(options.stabilityTimeoutMs !== undefined ? { timeoutMs: options.stabilityTimeoutMs } : {}),
            ...(options.checkLocked ? { checkLocked: options.checkLocked } : {}),
            signal: abort.signal,
          });
          if (watchDirectories) {
            const companionDir = await findWebpageCompanionDir(resolved);
            if (companionDir) {
              await waitForDirStable(companionDir, {
                stabilityMs: options.stabilityMs,
                pollIntervalMs: options.pollIntervalMs,
                ...(options.stabilityTimeoutMs !== undefined
                  ? { timeoutMs: options.stabilityTimeoutMs }
                  : {}),
                ...(options.checkLocked ? { checkLocked: options.checkLocked } : {}),
                signal: abort.signal,
              });
              companionPaths = [companionDir];
            }
          }
        } catch (error) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          if (!closing && !sourceClosed) options.onError?.(asError(error), `${source.id}:${resolved}`);
          return;
        }

        if (closing || sourceClosed) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        enqueueProcess(async () => {
          try {
            const sourceContext = await describeEntry(adapter, resolved, {
              mtimeMs: stable.mtimeMs,
              size: stable.size,
            });
            const event: FileEvent = FileEventSchema.parse({
              id: `evt_${randomUUID()}`,
              path: resolved,
              sourceId: source.id,
              adapterId: adapter.id,
              entryType: "file",
              ...(companionPaths ? { companionPaths } : {}),
              size: stable.size,
              mtimeMs: stable.mtimeMs,
              detectedAt: Date.now(),
              stable: true,
              sourceContext,
            });
            await options.onEvent(event);
          } catch (error) {
            options.onError?.(asError(error), `${source.id}:${resolved}`);
          } finally {
            if (closing || sourceClosed) {
              if (inFlight.get(key) === track) inFlight.delete(key);
            } else if (track.dirty) {
              track.dirty = false;
              // Defer the recheck so chokidar's change storm can settle, and skip
              // if the file was already moved/deleted before the timer fired.
              setTimeout(() => {
                if (closing || sourceClosed || inFlight.get(key) !== track) {
                  if (inFlight.get(key) === track) inFlight.delete(key);
                  return;
                }
                inFlight.delete(key);
                void lstat(resolved)
                  .then((current) => {
                    if (!closing && !sourceClosed && !current.isSymbolicLink() && current.isFile()) {
                      handleFile(resolved);
                    }
                  })
                  .catch((statError: unknown) => {
                    // File no longer exists at the watched path.
                    ignoreExpectedError(statError);
                  });
              }, 250).unref();
            } else {
              inFlight.delete(key);
            }
          }
        });
      });
    };

    const handleDir = (dirPath: string): void => {
      if (closing || sourceClosed || !watchDirectories) return;
      const resolved = path.resolve(dirPath);
      if (resolved === root || !isInsideRoot(root, resolved)) return;
      const relative = path.relative(root, resolved);
      if (!relative) return;
      const depth = relative.split(path.sep).filter(Boolean).length - 1;
      if (depth > source.maxDepth) return;
      const dirName = path.basename(resolved);
      if (dirName.startsWith(".")) return;
      if (adapter.shouldIgnoreDirectory(resolved)) return;

      const key = pathKey(resolved);
      const existing = inFlight.get(key);
      if (existing) {
        existing.dirty = true;
        return;
      }
      const track: InFlightFile = { dirty: false };
      inFlight.set(key, track);

      enqueueStability(async () => {
        try {
          const info = await lstat(resolved);
          if (info.isSymbolicLink() || !info.isDirectory()) {
            if (inFlight.get(key) === track) inFlight.delete(key);
            return;
          }
          // Skip immediately if an owning `.html` sibling already exists.
          if (await findMatchingWebpageFileForCompanionDir(resolved)) {
            if (inFlight.get(key) === track) inFlight.delete(key);
            return;
          }
        } catch {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        let stableDir;
        try {
          stableDir = await waitForDirStable(resolved, {
            stabilityMs: options.stabilityMs,
            pollIntervalMs: options.pollIntervalMs,
            ...(options.stabilityTimeoutMs !== undefined ? { timeoutMs: options.stabilityTimeoutMs } : {}),
            ...(options.checkLocked ? { checkLocked: options.checkLocked } : {}),
            signal: abort.signal,
          });
        } catch (error) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          if (!closing && !sourceClosed) options.onError?.(asError(error), `${source.id}:${resolved}`);
          return;
        }

        if (closing || sourceClosed) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        // Re-check after waiting: the owning `.html` file may have finished
        // downloading right next to `<name>_files/`.
        if (await findMatchingWebpageFileForCompanionDir(resolved)) {
          if (inFlight.get(key) === track) inFlight.delete(key);
          return;
        }

        enqueueProcess(async () => {
          try {
            const sourceContext = await describeEntry(adapter, resolved, {
              mtimeMs: stableDir.mtimeMs,
              size: stableDir.size,
            });
            const event: FileEvent = FileEventSchema.parse({
              id: `evt_${randomUUID()}`,
              path: resolved,
              sourceId: source.id,
              adapterId: adapter.id,
              entryType: "directory",
              size: stableDir.size,
              mtimeMs: stableDir.mtimeMs,
              detectedAt: Date.now(),
              stable: true,
              sourceContext,
            });
            await options.onEvent(event);
          } catch (error) {
            options.onError?.(asError(error), `${source.id}:${resolved}`);
          } finally {
            if (closing || sourceClosed) {
              if (inFlight.get(key) === track) inFlight.delete(key);
            } else if (track.dirty) {
              track.dirty = false;
              setTimeout(() => {
                if (closing || sourceClosed || inFlight.get(key) !== track) {
                  if (inFlight.get(key) === track) inFlight.delete(key);
                  return;
                }
                inFlight.delete(key);
                void lstat(resolved)
                  .then((current) => {
                    if (!closing && !sourceClosed && !current.isSymbolicLink() && current.isDirectory()) {
                      handleDir(resolved);
                    }
                  })
                  .catch((statError: unknown) => {
                    // Directory was already moved/deleted.
                    ignoreExpectedError(statError);
                  });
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
    watcher.on("unlink", (filePath) => {
      const track = inFlight.get(pathKey(path.resolve(filePath)));
      if (track) track.dirty = false;
    });
    if (watchDirectories) {
      watcher.on("addDir", handleDir);
      watcher.on("unlinkDir", (dirPath) => {
        const track = inFlight.get(pathKey(path.resolve(dirPath)));
        if (track) track.dirty = false;
      });
    }
    watcher.on("error", (error) => {
      options.onError?.(asError(error), `watcher:${source.id}`);
    });

    return {
      sourceId: source.id,
      root,
      signature: sourceWatchSignature(source),
      close: async () => {
        sourceClosed = true;
        await watcher.close();
      },
    };
  };

  for (const entry of options.sources) {
    if (!entry.source.enabled) continue;
    const mounted = await mountSource(entry, emitInitial);
    activeWatchers.set(entry.source.id, mounted);
  }

  const handle: WatcherHandle = {
    watchedRoots: [...activeWatchers.values()].map((entry) => entry.root),
    updateSources: async (nextSources) => {
      const nextById = new Map<string, WatcherSource>();
      for (const entry of nextSources) {
        if (entry.source.enabled) nextById.set(entry.source.id, entry);
      }
      const added: string[] = [];
      const removed: string[] = [];

      for (const [sourceId, existing] of activeWatchers.entries()) {
        const nextEntry = nextById.get(sourceId);
        if (!nextEntry || sourceWatchSignature(nextEntry.source) !== existing.signature) {
          await existing.close();
          activeWatchers.delete(sourceId);
          removed.push(existing.root);
        }
      }

      for (const [sourceId, entry] of nextById.entries()) {
        if (activeWatchers.has(sourceId)) continue;
        try {
          const mounted = await mountSource(entry, true);
          activeWatchers.set(sourceId, mounted);
          added.push(mounted.root);
        } catch (error) {
          options.onError?.(asError(error), `reload-watcher:${sourceId}`);
        }
      }

      handle.watchedRoots = [...activeWatchers.values()].map((entry) => entry.root);
      return { added, removed };
    },
    close: async () => {
      closing = true;
      abort.abort();
      await Promise.all([...activeWatchers.values()].map((entry) => entry.close()));
      activeWatchers.clear();
      handle.watchedRoots = [];
      // Do not hold Ctrl+C hostage to a long backlog. Queued-but-not-started
      // files are rediscovered by `ignoreInitial: false` on the next start;
      // already-running work is allowed to finish before the runtime closes.
      processQueue.length = 0;
      stabilityQueue.length = 0;
      await waitForIdle();
    },
  };

  return handle;
}

export interface VaultActivityWatcherOptions {
  roots: string[];
  debounceMs?: number;
  onActivity: (paths: string[]) => Promise<void> | void;
  onError?: (error: Error) => void;
}

/**
 * Lightweight debounced watcher for Workspace / `_Review` (and config directory)
 * changes, enabling Explorer drag-and-drop reconciliation and idle hot-reload.
 */
export async function startActivityWatcher(
  options: VaultActivityWatcherOptions,
): Promise<{ close: () => Promise<void> }> {
  const existingRoots: string[] = [];
  for (const candidate of options.roots) {
    try {
      const info = await stat(path.resolve(candidate));
      if (info.isDirectory()) existingRoots.push(path.resolve(candidate));
    } catch (statError) {
      // Directory may not exist yet at startup
      ignoreExpectedError(statError);
    }
  }
  if (existingRoots.length === 0) {
    return { close: () => Promise.resolve() };
  }

  const debounceMs = Math.max(100, options.debounceMs ?? 600);
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let flushRunning = false;

  const flush = async (): Promise<void> => {
    if (closed || flushRunning || pending.size === 0) return;
    const batch = [...pending];
    pending.clear();
    flushRunning = true;
    try {
      await options.onActivity(batch);
    } catch (error) {
      options.onError?.(asError(error));
    } finally {
      flushRunning = false;
      if (!closed && pending.size > 0) {
        timer = setTimeout(() => {
          void flush();
        }, debounceMs);
        timer.unref();
      }
    }
  };

  const schedule = (rawPath: string): void => {
    if (closed) return;
    pending.add(path.resolve(rawPath));
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void flush();
    }, debounceMs);
    timer.unref();
  };

  const watcher = watch(existingRoots, {
    ignoreInitial: true,
    persistent: true,
    followSymlinks: false,
    awaitWriteFinish: false,
  });
  watcher.on("add", schedule);
  watcher.on("change", schedule);
  watcher.on("unlink", schedule);
  watcher.on("error", (error) => {
    options.onError?.(asError(error));
  });

  return {
    close: async () => {
      closed = true;
      if (timer) clearTimeout(timer);
      await watcher.close();
    },
  };
}
