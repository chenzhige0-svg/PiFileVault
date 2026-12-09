import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { writeFileAtomicSync } from "./atomic-write.js";
import { ignoreExpectedError } from "./async.js";

const DEFAULT_TTL_MS = 120_000;
const DEFAULT_HEARTBEAT_MS = 5_000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
const RETRY_MS = 25;

interface LockRecord {
  token: string;
  pid: number;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface ProcessLockOptions {
  /** Human-readable owner, used in status/log messages. */
  owner?: string;
  ttlMs?: number;
  heartbeatMs?: number;
  acquireTimeoutMs?: number;
}

export interface ProcessLockHandle {
  release(): void;
}

export class ProcessLockTimeoutError extends Error {
  readonly lockFile: string;

  constructor(lockFile: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for cross-process lock ${lockFile}`);
    this.name = "ProcessLockTimeoutError";
    this.lockFile = lockFile;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(lockFile: string): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockFile, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Partial<LockRecord>;
    if (
      typeof record.token !== "string" ||
      typeof record.pid !== "number" ||
      typeof record.expiresAt !== "number"
    ) {
      return undefined;
    }
    return {
      token: record.token,
      pid: record.pid,
      owner: typeof record.owner === "string" ? record.owner : "unknown",
      acquiredAt: typeof record.acquiredAt === "number" ? record.acquiredAt : 0,
      expiresAt: record.expiresAt,
    };
  } catch {
    return undefined;
  }
}

function removeIfStale(lockFile: string): boolean {
  let record: LockRecord | undefined;
  try {
    record = readLock(lockFile);
  } catch {
    return false;
  }
  if (!record) {
    // The owner creates the file with O_EXCL and then writes JSON; do not
    // steal a lock during that tiny window.
    try {
      if (Date.now() - statSync(lockFile).mtimeMs <= 5_000) return false;
      unlinkSync(lockFile);
      return true;
    } catch {
      return false;
    }
  }
  const stale = record.expiresAt <= Date.now() || !isProcessAlive(record.pid);
  if (!stale) return false;
  try {
    unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  }
}

async function wait(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Cross-process lease used by the TUI L3 session and the background watcher.
 * A stale lock (dead pid or expired TTL) is reclaimed; a live owner blocks.
 */
export async function acquireProcessLock(
  lockFile: string,
  options: ProcessLockOptions = {},
): Promise<ProcessLockHandle> {
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_TTL_MS);
  const heartbeatMs = Math.max(100, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  const acquireTimeoutMs = Math.max(0, options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS);
  const owner = options.owner ?? "pifv";
  const token = randomBytes(8).toString("hex");
  mkdirSync(path.dirname(lockFile), { recursive: true });

  const deadline = Date.now() + acquireTimeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      const now = Date.now();
      const record: LockRecord = {
        token,
        pid: process.pid,
        owner,
        acquiredAt: now,
        expiresAt: now + ttlMs,
      };
      writeFileSync(fd, JSON.stringify(record), "utf8");
      closeSync(fd);

      const heartbeat = setInterval(() => {
        try {
          const current = readLock(lockFile);
          if (current?.token !== token) return;
          const next = Date.now();
          writeFileAtomicSync(
            lockFile,
            JSON.stringify({ ...record, expiresAt: next + ttlMs } satisfies LockRecord),
          );
        } catch (heartbeatError) {
          // A vanished lock is released by the next release() call.
          ignoreExpectedError(heartbeatError);
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          try {
            if (readLock(lockFile)?.token !== token) return;
            unlinkSync(lockFile);
          } catch (releaseError) {
            // Another process may have reclaimed an expired lock.
            ignoreExpectedError(releaseError);
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!removeIfStale(lockFile)) {
        if (Date.now() >= deadline) throw new ProcessLockTimeoutError(lockFile, acquireTimeoutMs);
        await wait(RETRY_MS);
      }
    }
  }
}

export async function withProcessLock<T>(
  lockFile: string,
  operation: () => Promise<T>,
  options: ProcessLockOptions = {},
): Promise<T> {
  const handle = await acquireProcessLock(lockFile, options);
  try {
    return await operation();
  } finally {
    handle.release();
  }
}

/** Stable lock location next to the SQLite ledger, shared by every process. */
export function pipelineLockPath(databasePath: string): string {
  return path.join(path.dirname(databasePath), "runtime", "pipeline.lock");
}
