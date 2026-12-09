import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ignoreExpectedError } from "@pifv/shared";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_HELPER = path.resolve(MODULE_DIR, "../../../scripts/win-fs-helper.ps1");

function resolveHelperPath(): string {
  const override = process.env.PIFV_WIN_HELPER?.trim();
  if (!override) return BUILTIN_HELPER;
  return path.isAbsolute(override) ? path.resolve(override) : path.resolve(MODULE_DIR, override);
}

export interface WindowsHelperResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

function powershell(): string {
  return process.env.PIFV_POWERSHELL ?? "powershell.exe";
}

interface PendingRequest {
  resolve: (result: WindowsHelperResult) => void;
  timer: NodeJS.Timeout;
}

class PersistentHelperWorker {
  private child: ChildProcess | undefined;
  private startPromise: Promise<boolean> | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private idleTimer: NodeJS.Timeout | undefined;
  private closed = false;
  readonly unsupportedServerHelpers = new Set<string>();
  private activeHelperPath: string | undefined;

  constructor(private readonly idleTimeoutMs = 20_000) {}

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.child) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.close();
      } else {
        this.resetIdleTimer();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private rejectAll(errorMessage: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: errorMessage });
      this.pending.delete(id);
    }
  }

  private async ensureStarted(helperPath: string): Promise<boolean> {
    if (this.unsupportedServerHelpers.has(helperPath)) return false;
    if (this.activeHelperPath && this.activeHelperPath !== helperPath) {
      this.close();
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return true;
    }
    if (this.startPromise) return this.startPromise;

    this.closed = false;
    this.activeHelperPath = helperPath;
    this.startPromise = new Promise<boolean>((resolve) => {
      const child = spawn(
        powershell(),
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperPath, "Server"],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      child.unref();
      (child.stdin as { unref?: () => void } | null)?.unref?.();
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();

      let ready = false;
      this.child = child;
      this.buffer = "";

      const finishStart = (ok: boolean): void => {
        clearTimeout(readyTimer);
        this.startPromise = undefined;
        resolve(ok);
      };

      const readyTimer = setTimeout(() => {
        if (!ready) {
          this.unsupportedServerHelpers.add(helperPath);
          this.close();
          finishStart(false);
        }
      }, 15_000);
      // Keep the event loop alive while a request depends on this handshake.
      // The idle timer may be unref'd; a start/request timer must not be.

      const handleLine = (rawLine: string): void => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!ready) {
          if (parsed.command === "Server" && parsed.ready === true) {
            ready = true;
            this.resetIdleTimer();
            finishStart(true);
            return;
          }
          // Non-server custom helper scripts exit or emit non-ready JSON.
          this.unsupportedServerHelpers.add(helperPath);
          this.close();
          finishStart(false);
          return;
        }

        const id = typeof parsed.id === "number" ? parsed.id : undefined;
        if (id === undefined) return;
        const waiter = this.pending.get(id);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        this.pending.delete(id);
        this.resetIdleTimer();
        waiter.resolve(
          parsed.ok === false
            ? { ok: false, error: typeof parsed.error === "string" ? parsed.error : "Helper command failed" }
            : { ok: true, data: parsed },
        );
      };

      child.stdout.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        for (;;) {
          const newlineIndex = this.buffer.indexOf("\n");
          if (newlineIndex < 0) break;
          const line = this.buffer.slice(0, newlineIndex);
          this.buffer = this.buffer.slice(newlineIndex + 1);
          handleLine(line);
        }
      });

      child.on("error", (error) => {
        if (!ready) {
          this.close();
          finishStart(false);
        } else {
          this.rejectAll(error.message);
          this.close();
        }
      });

      child.on("close", (code) => {
        if (!ready) {
          if (!this.closed) this.unsupportedServerHelpers.add(helperPath);
          this.child = undefined;
          this.startPromise = undefined;
          finishStart(false);
          return;
        }
        this.child = undefined;
        this.rejectAll(`Windows helper exited with code ${code ?? "null"}`);
      });
    });

    return this.startPromise;
  }

  async request(
    helperPath: string,
    command: string,
    filePath: string,
  ): Promise<WindowsHelperResult | undefined> {
    const started = await this.ensureStarted(helperPath);
    if (!started || !this.child?.stdin || this.child.stdin.destroyed) {
      return undefined;
    }

    const id = this.nextId++;
    this.resetIdleTimer();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.close();
        resolve({ ok: false, error: "Windows helper timed out" });
      }, 15_000);

      this.pending.set(id, { resolve, timer });
      const stdin = this.child?.stdin;
      if (!stdin) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: "Windows helper stdin unavailable" });
        return;
      }
      try {
        stdin.write(`${JSON.stringify({ id, command, path: filePath })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.close();
        resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.rejectAll("Windows helper closed");
    const child = this.child;
    this.child = undefined;
    this.startPromise = undefined;
    if (child && child.exitCode === null) {
      try {
        child.stdin?.end();
      } catch (stdinError) {
        ignoreExpectedError(stdinError);
      }
      try {
        child.kill();
      } catch (killError) {
        ignoreExpectedError(killError);
      }
    }
  }
}

const persistentWorker = new PersistentHelperWorker();

/** Terminates the persistent Windows PowerShell helper worker if running. */
export function closeWindowsHelper(): void {
  persistentWorker.close();
}

async function invokeHelper(command: string, filePath: string): Promise<WindowsHelperResult> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Windows helper is only available on win32" };
  }
  const helperPath = resolveHelperPath();
  if (!existsSync(helperPath)) {
    return { ok: false, error: `Helper script not found: ${helperPath}` };
  }
  if (!path.isAbsolute(filePath)) {
    return { ok: false, error: "Helper path must be absolute" };
  }

  if (command === "Test-FileLock") {
    const pooled = await persistentWorker.request(helperPath, command, filePath);
    if (pooled !== undefined) return pooled;
  }

  return new Promise((resolve) => {
    const child = spawn(
      powershell(),
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helperPath,
        command,
        "-Path",
        filePath,
      ],
      { windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "Windows helper timed out" });
    }, 15_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve({ ok: false, error: stderr.trim() || `Helper exited with code ${code}` });
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
        resolve({ ok: true, data: parsed });
      } catch {
        resolve({ ok: false, error: `Invalid helper JSON: ${stdout.trim()}` });
      }
    });
  });
}

/** Best-effort Windows sharing-violation check. Returns null when unknown. */
export async function testFileLocked(filePath: string): Promise<boolean | null> {
  if (process.platform !== "win32") return null;
  if (!process.env.PIFV_WIN_HELPER) {
    const fast = await probeFileLocked(filePath);
    if (fast === true) return true;
  }
  const result = await invokeHelper("Test-FileLock", filePath);
  if (!result.ok || typeof result.data?.locked !== "boolean") return null;
  return result.data.locked;
}

/**
 * Cheap cross-platform lock probe for cache audits. A read-only open checks
 * readability; on Windows a writer open (`r+`) reveals sharing violations
 * without spawning PowerShell for every candidate file. Returns null when the
 * state is unreadable or unknown, and callers treat that as "do not stage".
 */
export async function probeFileLocked(filePath: string): Promise<boolean | null> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }

  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EBUSY") return true;
    return null;
  }
  await handle.close();

  if (process.platform !== "win32") return false;
  const writable = (info.mode & 0o200) !== 0;
  try {
    const writer = await open(filePath, "r+");
    await writer.close();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EBUSY") return true;
    if (code === "EPERM") return writable ? true : false;
    if (code === "EACCES" || code === "EROFS") return false;
    return null;
  }
  return false;
}

/**
 * Explicitly moves a file to the Windows Recycle Bin. The agent's own deletion
 * path uses the sandbox `_Trash` directory; this helper exists for user-invoked
 * maintenance scripts, never for automatic pipeline cleanup.
 */
export async function moveToSystemRecycleBin(filePath: string): Promise<boolean> {
  const result = await invokeHelper("Move-ToRecycleBin", filePath);
  return result.ok;
}
