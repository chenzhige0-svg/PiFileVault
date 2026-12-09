import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { ignoreExpectedError } from "./async.js";
import type { ExtractionConfig } from "./schemas.js";

export class SidecarPoolError extends Error {
  readonly code: "SPAWN" | "TIMEOUT" | "EXIT" | "PARSE" | "CLOSED" | "REMOTE";

  constructor(code: SidecarPoolError["code"], message: string) {
    super(message);
    this.name = "SidecarPoolError";
    this.code = code;
  }
}

export type SidecarRequest =
  | {
      op: "extract";
      path: string;
      maxPreviewChars?: number;
      sha256?: string;
      light?: boolean;
    }
  | {
      op: "probe_pdf";
      path: string;
      startPage?: number;
      endPage?: number;
      renderPage?: number;
      maxChars?: number;
    }
  | {
      op: "probe_office";
      path: string;
      sheetName?: string;
      slideStart?: number;
      slideEnd?: number;
      startParagraph?: number;
      maxParagraphs?: number;
      maxChars?: number;
    }
  | {
      op: "probe_archive";
      path: string;
      entry?: string;
      entryOffset?: number;
      maxChars?: number;
    }
  | {
      op: "probe_image";
      path: string;
      ocr?: boolean;
      maxChars?: number;
    }
  | {
      op: "probe_media";
      path: string;
      maxChars?: number;
    };

export interface SidecarPoolOptions {
  maxWorkers?: number;
  timeoutMs?: number;
}

export interface SidecarPoolStats {
  maxWorkers: number;
  workers: number;
  busy: number;
  idle: number;
  queued: number;
}

interface PendingCall {
  id: string;
  timer: NodeJS.Timeout;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface PoolWorker {
  child: ChildProcess;
  stdoutBuffer: string;
  stderr: string;
  busy: boolean;
  servedCount: number;
  commandLabel: string;
  pending?: PendingCall;
  closed: boolean;
}

interface QueuedTask {
  request: SidecarRequest;
  timeoutMs: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface ServeResponse {
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: string;
}

const MAX_RESPONSE_BUFFER_BYTES = 24 * 1024 * 1024;
const MAX_STDERR_BYTES = 8_000;

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    killer.on("error", () => undefined);
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    ignoreExpectedError(error);
  }
}

/**
 * Bounded pool of persistent Python `extractor --serve` worker processes.
 *
 * Both Tier-2 extraction and on-demand router probes share this pool so we
 * never keep two separate Python sidecars alive, and concurrent classifications
 * never serialize behind one global process. A stalled or crashed worker is
 * evicted individually without taking down its siblings.
 */
export class PythonSidecarPool {
  private readonly config: ExtractionConfig;
  private readonly maxWorkers: number;
  private readonly defaultTimeoutMs: number;
  private readonly workers = new Set<PoolWorker>();
  private readonly queue: QueuedTask[] = [];
  private closed = false;
  private uvUnavailable = false;
  private nextRequestId = 1;

  constructor(config: ExtractionConfig, options: SidecarPoolOptions = {}) {
    this.config = config;
    const requested = options.maxWorkers ?? config.concurrency ?? 2;
    this.maxWorkers = Math.max(1, Math.min(8, Math.floor(requested)));
    this.defaultTimeoutMs = Math.max(500, options.timeoutMs ?? config.timeoutMs);
  }

  stats(): SidecarPoolStats {
    let busy = 0;
    for (const worker of this.workers) {
      if (worker.busy) busy += 1;
    }
    return {
      maxWorkers: this.maxWorkers,
      workers: this.workers.size,
      busy,
      idle: this.workers.size - busy,
      queued: this.queue.length,
    };
  }

  async request<T = unknown>(payload: SidecarRequest, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) {
      throw new SidecarPoolError("CLOSED", "Python sidecar pool is closed");
    }
    if (!this.config.enabled) {
      throw new SidecarPoolError("SPAWN", "Python extractor is disabled");
    }
    const pyproject = path.join(this.config.projectDir, "pyproject.toml");
    if (!existsSync(pyproject)) {
      throw new SidecarPoolError("SPAWN", `Python project not found at ${pyproject}`);
    }

    const timeoutMs = Math.max(500, options.timeoutMs ?? this.defaultTimeoutMs);
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        request: payload,
        timeoutMs,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.dispatch();
    });
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    const err = new SidecarPoolError("CLOSED", "Python sidecar pool was closed");
    for (const queued of this.queue.splice(0)) {
      queued.reject(err);
    }
    const snapshot = [...this.workers];
    this.workers.clear();
    for (const worker of snapshot) {
      this.destroyWorker(worker, err);
    }
    return Promise.resolve();
  }

  private dispatch(): void {
    while (!this.closed && this.queue.length > 0) {
      let worker = this.findIdleWorker();
      if (!worker) {
        if (this.workers.size >= this.maxWorkers) return;
        try {
          worker = this.spawnWorker();
        } catch (error) {
          const task = this.queue.shift();
          task?.reject(error instanceof Error ? error : new SidecarPoolError("SPAWN", String(error)));
          continue;
        }
      }

      const task = this.queue.shift();
      if (!task) return;
      this.sendToWorker(worker, task);
    }
  }

  private findIdleWorker(): PoolWorker | undefined {
    for (const worker of this.workers) {
      if (
        !worker.busy &&
        !worker.closed &&
        worker.child.exitCode === null &&
        worker.child.signalCode === null
      ) {
        return worker;
      }
    }
    return undefined;
  }

  private spawnWorker(forceDirectPython = false): PoolWorker {
    const cli = path.join(this.config.projectDir, "src", "extractor", "cli.py");
    const useDirect = forceDirectPython || this.uvUnavailable;
    let command: string;
    let args: string[];

    if (!useDirect) {
      command = this.config.command;
      args = ["run", "--project", this.config.projectDir, "extractor", "--serve"];
    } else {
      if (!existsSync(cli)) {
        throw new SidecarPoolError("SPAWN", `Extractor CLI not found at ${cli}`);
      }
      command = this.config.pythonCommand;
      args = [cli, "--serve"];
    }

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      if (!useDirect && existsSync(cli)) {
        this.uvUnavailable = true;
        return this.spawnWorker(true);
      }
      throw new SidecarPoolError("SPAWN", `Could not start ${command}: ${String(error)}`);
    }

    const worker: PoolWorker = {
      child,
      stdoutBuffer: "",
      stderr: "",
      busy: false,
      servedCount: 0,
      commandLabel: command,
      closed: false,
    };
    this.workers.add(worker);

    child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdout(worker, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (worker.stderr.length < MAX_STDERR_BYTES) {
        worker.stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (error) => {
      if (!useDirect && worker.servedCount === 0) {
        this.uvUnavailable = true;
      }
      this.destroyWorker(
        worker,
        new SidecarPoolError("SPAWN", `Could not run ${worker.commandLabel}: ${error.message}`),
      );
      this.dispatch();
    });

    child.on("exit", (code) => {
      if (!useDirect && worker.servedCount === 0 && code !== 0) {
        this.uvUnavailable = true;
      }
      const tail = worker.stderr.trim().split(/\r?\n/).slice(-3).join(" | ");
      this.destroyWorker(
        worker,
        new SidecarPoolError(
          "EXIT",
          `${worker.commandLabel} exited with code ${String(code)}${tail ? `: ${tail}` : ""}`,
        ),
      );
      this.dispatch();
    });

    child.stdin?.on("error", (error) => {
      this.destroyWorker(
        worker,
        new SidecarPoolError("EXIT", `Failed writing to ${worker.commandLabel}: ${error.message}`),
      );
      this.dispatch();
    });

    return worker;
  }

  private sendToWorker(worker: PoolWorker, task: QueuedTask): void {
    const id = `req_${this.nextRequestId++}`;
    worker.busy = true;

    const timer = setTimeout(() => {
      this.destroyWorker(
        worker,
        new SidecarPoolError("TIMEOUT", `${worker.commandLabel} timed out after ${task.timeoutMs}ms`),
      );
      this.dispatch();
    }, task.timeoutMs);
    timer.unref();

    worker.pending = {
      id,
      timer,
      resolve: task.resolve,
      reject: task.reject,
    };

    try {
      const stdin = worker.child.stdin;
      if (!stdin || stdin.destroyed) {
        throw new Error("worker stdin is not writable");
      }
      stdin.write(`${JSON.stringify({ id, ...task.request })}\n`);
    } catch (error) {
      this.destroyWorker(
        worker,
        new SidecarPoolError("EXIT", `Failed to send request to ${worker.commandLabel}: ${String(error)}`),
      );
      this.dispatch();
    }
  }

  private handleStdout(worker: PoolWorker, chunk: Buffer): void {
    if (worker.closed) return;
    if (worker.stdoutBuffer.length + chunk.length > MAX_RESPONSE_BUFFER_BYTES) {
      this.destroyWorker(
        worker,
        new SidecarPoolError("PARSE", `${worker.commandLabel} exceeded response buffer limit`),
      );
      this.dispatch();
      return;
    }
    worker.stdoutBuffer += chunk.toString("utf8");

    for (;;) {
      const newline = worker.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      let line = worker.stdoutBuffer.slice(0, newline);
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;

      let parsed: ServeResponse;
      try {
        parsed = JSON.parse(line) as ServeResponse;
      } catch (error) {
        this.destroyWorker(
          worker,
          new SidecarPoolError("PARSE", `${worker.commandLabel} emitted invalid JSON: ${String(error)}`),
        );
        this.dispatch();
        return;
      }

      const pending = worker.pending;
      if (!pending || (parsed.id && parsed.id !== pending.id)) {
        this.destroyWorker(
          worker,
          new SidecarPoolError("PARSE", `${worker.commandLabel} returned mismatched response id`),
        );
        this.dispatch();
        return;
      }

      clearTimeout(pending.timer);
      worker.pending = undefined;
      worker.busy = false;
      worker.servedCount += 1;

      if (parsed.ok) {
        pending.resolve(parsed.result);
      } else {
        pending.reject(new SidecarPoolError("REMOTE", parsed.error ?? "sidecar request failed"));
      }
      this.dispatch();
    }
  }

  private destroyWorker(worker: PoolWorker, reason: Error): void {
    if (worker.closed) return;
    worker.closed = true;
    this.workers.delete(worker);

    const pending = worker.pending;
    if (pending) {
      worker.pending = undefined;
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    worker.busy = false;

    if (worker.child.exitCode === null && worker.child.signalCode === null) {
      killTree(worker.child.pid);
    }
  }
}
