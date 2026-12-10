import { stat } from "node:fs/promises";
import path from "node:path";

import { ignoreExpectedError } from "@pifv/shared";
import { watch } from "chokidar";

export interface VaultActivityWatcherOptions {
  roots: string[];
  debounceMs?: number;
  onActivity: (paths: string[]) => Promise<void> | void;
  onError?: (error: Error) => void;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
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
