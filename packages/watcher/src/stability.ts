import { lstat, open, readdir, stat } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_TEMP_EXTENSIONS,
  ignoreExpectedError,
  isJunkFileName,
  isTemporaryFileName,
} from "@pifv/shared";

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
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error("File stability wait aborted");
}

type ReadProbe = "readable" | "locked" | "unreadable";

/**
 * On Windows a read handle says nothing about sharing violations. Opening with
 * `r+` probes the writer without changing bytes; EBUSY means another process
 * holds an incompatible handle, whereas EPERM can come from either a read-only
 * file attribute (`!(mode & 0o200)`) or an exclusive lock on a writable file.
 */
async function probeFile(filePath: string): Promise<ReadProbe> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return "unreadable";
  }

  try {
    const handle = await open(filePath, "r");
    await handle.close();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EBUSY") return "locked";
    return "unreadable";
  }

  if (process.platform === "win32") {
    const writable = (info.mode & 0o200) !== 0;
    try {
      const handle = await open(filePath, "r+");
      await handle.close();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EBUSY") return "locked";
      if (code === "EPERM" && writable) return "locked";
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
    } catch (statError) {
      // the normal case
      ignoreExpectedError(statError);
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

export interface StableDirectory {
  path: string;
  size: number;
  mtimeMs: number;
  fileCount: number;
  waitedMs: number;
}

interface DirSnapshot {
  signature: string;
  totalBytes: number;
  maxMtimeMs: number;
  fileCount: number;
  hasTempFile: boolean;
  sampleFiles: string[];
}

async function snapshotDirectory(dirPath: string, maxFiles = 5_000): Promise<DirSnapshot> {
  const queue = [path.resolve(dirPath)];
  let totalBytes = 0;
  let maxMtimeMs = 0;
  let fileCount = 0;
  let entryCount = 0;
  let hasTempFile = false;
  const recentFiles: Array<{ path: string; mtimeMs: number }> = [];
  const dirInfo = await lstat(dirPath);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Only regular directories are supported: ${dirPath}`);
  }
  maxMtimeMs = dirInfo.mtimeMs;

  let current: string | undefined;
  while (entryCount < maxFiles && (current = queue.shift()) !== undefined) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let info;
      try {
        info = await lstat(full);
      } catch {
        hasTempFile = true;
        continue;
      }
      if (info.isSymbolicLink()) continue;
      entryCount += 1;
      if (info.mtimeMs > maxMtimeMs) maxMtimeMs = info.mtimeMs;
      if (info.isDirectory()) {
        queue.push(full);
      } else if (info.isFile()) {
        fileCount += 1;
        totalBytes += info.size;
        if (isTemporaryFileName(entry.name)) {
          hasTempFile = true;
        } else if (!isJunkFileName(entry.name)) {
          recentFiles.push({ path: full, mtimeMs: info.mtimeMs });
        }
      }
      if (entryCount >= maxFiles) break;
    }
  }

  recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    signature: `${entryCount}:${fileCount}:${totalBytes}:${maxMtimeMs}`,
    totalBytes,
    maxMtimeMs,
    fileCount,
    hasTempFile,
    sampleFiles: recentFiles.slice(0, 5).map((item) => item.path),
  };
}

/**
 * Waits until an entire directory tree (e.g. a saved webpage's `_files/`
 * folder or an extracted/copied folder in L1) stops changing and has no open
 * writers or active temp files inside.
 */
export async function waitForDirStable(dirPath: string, options: StabilityOptions): Promise<StableDirectory> {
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
      throw new Error(`Directory made no progress for ${timeoutMs}ms: ${dirPath}`);
    }

    let snap: DirSnapshot;
    try {
      snap = await snapshotDirectory(dirPath);
    } catch (error) {
      throw new Error(`Directory disappeared while waiting for stability: ${dirPath} (${String(error)})`);
    }

    if (snap.signature !== lastSignature) {
      lastSignature = snap.signature;
      stableSince = now;
      lastProgressAt = now;
    }
    observations += 1;

    const stableLongEnough = observations >= 2 && now - stableSince >= options.stabilityMs;
    if (stableLongEnough && !snap.hasTempFile) {
      let busy = false;
      for (const sample of snap.sampleFiles) {
        const probe = await probeFile(sample);
        if (probe !== "readable") {
          busy = true;
          break;
        }
        if (options.checkLocked && (await options.checkLocked(sample)) === true) {
          busy = true;
          break;
        }
      }
      if (!busy) {
        return {
          path: dirPath,
          size: snap.totalBytes,
          mtimeMs: snap.maxMtimeMs,
          fileCount: snap.fileCount,
          waitedMs: Date.now() - startedAt,
        };
      }
      stableSince = Date.now();
    }

    await sleep(options.pollIntervalMs, options.signal);
  }
}
