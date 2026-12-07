import { open, stat } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_TEMP_EXTENSIONS, isJunkFileName, isTemporaryFileName } from "@pifv/shared";

export { DEFAULT_TEMP_EXTENSIONS, isJunkFileName, isTemporaryFileName };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error("File stability wait aborted");
}

type ReadProbe = "readable" | "locked" | "unreadable";

/**
 * On Windows a read handle says nothing about sharing violations. Opening with
 * `r+` probes the writer without changing bytes; EBUSY/EPERM means another
 * process still holds the file. EACCES is treated as readable because it is
 * also what read-only files return.
 */
async function probeFile(filePath: string): Promise<ReadProbe> {
  try {
    const handle = await open(filePath, "r");
    await handle.close();
  } catch {
    return "unreadable";
  }

  if (process.platform === "win32") {
    try {
      const handle = await open(filePath, "r+");
      await handle.close();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EPERM") return "locked";
    }
  }
  return "readable";
}

/**
 * A browser that has just renamed `movie.mp4.crdownload` to `movie.mp4` can
 * briefly leave the final path visible while the temp file still exists. Wait
 * for the sibling to disappear so the pipeline never reads a half-renamed file.
 */
async function hasTempSibling(filePath: string): Promise<boolean> {
  const directory = path.dirname(filePath);
  const base = path.basename(filePath);
  for (const extension of DEFAULT_TEMP_EXTENSIONS) {
    try {
      const info = await stat(path.join(directory, `${base}${extension}`));
      if (info.isFile()) return true;
    } catch {
      // the normal case
    }
  }
  return false;
}

export interface StabilityOptions {
  stabilityMs: number;
  pollIntervalMs: number;
  /**
   * Inactivity timeout: the countdown resets whenever size or mtime changes.
   * A multi-gigabyte download that keeps growing may run indefinitely; a file
   * whose writer died (or that stays locked) fails after this quiet period.
   */
  timeoutMs?: number;
  /** Optional Windows sharing-lock probe. Return true to keep waiting. */
  checkLocked?: (filePath: string) => Promise<boolean | null>;
  /** Cancels a long stability wait during watcher shutdown. */
  signal?: AbortSignal;
}

export interface StableFile {
  path: string;
  size: number;
  mtimeMs: number;
  waitedMs: number;
}

/**
 * Waits until size + mtime have not changed for `stabilityMs`, the file handle
 * is readable, no exclusive Windows lock is held, and no `.crdownload`/`.part`
 * sibling remains. A download that is still growing never reaches the pipeline;
 * the timeout only fires after a period of no observed progress.
 */
export async function waitForStable(filePath: string, options: StabilityOptions): Promise<StableFile> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? Math.max(30_000, options.stabilityMs * 4);
  let lastSignature = "";
  let stableSince = startedAt;
  let lastProgressAt = startedAt;
  let observations = 0;

  for (;;) {
    if (options.signal?.aborted) throw abortError(options.signal);
    const now = Date.now();
    if (now - lastProgressAt > timeoutMs) {
      throw new Error(`File made no progress for ${timeoutMs}ms: ${filePath}`);
    }

    let info;
    try {
      info = await stat(filePath);
    } catch (error) {
      throw new Error(`File disappeared while waiting for stability: ${filePath} (${String(error)})`);
    }
    if (!info.isFile()) {
      throw new Error(`Only regular files are supported: ${filePath}`);
    }

    const signature = `${info.size}:${info.mtimeMs}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      stableSince = now;
      lastProgressAt = now;
    }
    observations += 1;

    const stableLongEnough = observations >= 2 && now - stableSince >= options.stabilityMs;
    if (stableLongEnough) {
      const probe = await probeFile(filePath);
      const locked =
        probe === "locked"
          ? true
          : probe === "unreadable"
            ? true
            : options.checkLocked
              ? await options.checkLocked(filePath)
              : null;
      const tempSibling = await hasTempSibling(filePath);
      if (probe === "readable" && locked !== true && !tempSibling) {
        return { path: filePath, size: info.size, mtimeMs: info.mtimeMs, waitedMs: Date.now() - startedAt };
      }
      // The file is readable but busy, still being renamed, or reported locked
      // by the helper; restart the quiet window.
      stableSince = Date.now();
    }

    await sleep(options.pollIntervalMs, options.signal);
  }
}
