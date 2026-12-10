import {
  clearDaemonState,
  daemonStatePath,
  readDaemonState,
  type ConfigOverrides,
  type DaemonState,
  type LoadedConfig,
  type RouterMode,
} from "@pifv/shared";
import type { Command } from "commander";

import {
  DAEMON_TASK_NAME,
  describeError,
  installDaemonTask,
  isRepoDaemonProcess,
  readDaemonTaskStatus,
  removeDaemonTask,
  type TaskStatus,
} from "./daemon-task.js";
import { runServe } from "./serve.js";

export interface DaemonGlobalOptions {
  root?: string;
  db?: string;
  router?: string;
  json?: boolean;
}

export interface DaemonCommandDeps {
  configFor: (command: Command) => Promise<LoadedConfig>;
  globals: (command: Command) => DaemonGlobalOptions;
  routerMode: (value: string | undefined, config: LoadedConfig) => RouterMode;
  collectOption: (value: string, previous: string[]) => string[];
}

interface HttpResult {
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

interface WatcherSummary {
  ok: boolean;
  status?: number;
  running?: boolean;
  watchedRoots?: unknown;
  failedSources?: unknown;
  error?: string;
}

export interface DaemonStatusReport {
  task: TaskStatus & { name: string };
  statePath: string;
  daemon: {
    present: boolean;
    pid?: number;
    url?: string;
    pidAlive: boolean;
  };
  health: HttpResult;
  watcher: WatcherSummary;
}

interface RunFlags {
  host?: string;
  port: string;
  token?: string;
  auth: boolean;
  allowNonLoopback: boolean;
  corsOrigin: string[];
  dryRun: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function overridesFor(options: DaemonGlobalOptions): ConfigOverrides {
  return {
    ...(options.root ? { sandboxRoot: options.root } : {}),
    ...(options.db ? { databasePath: options.db } : {}),
  };
}

async function fetchJson(state: DaemonState, pathname: string): Promise<HttpResult> {
  try {
    const response = await fetch(new URL(pathname, state.url), {
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
      };
    }
    let data: unknown;
    if (text) data = JSON.parse(text);
    return { ok: true, status: response.status, data };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

function unwrapEnvelope(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  return isRecord(value.data) ? value.data : value;
}

async function summarizeWatcher(state: DaemonState): Promise<WatcherSummary> {
  const result = await fetchJson(state, "/api/v1/watcher");
  if (!result.ok) {
    return {
      ok: false,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  }
  const payload = unwrapEnvelope(result.data);
  if (!payload) return { ok: true, ...(result.status !== undefined ? { status: result.status } : {}) };
  return {
    ok: true,
    ...(result.status !== undefined ? { status: result.status } : {}),
    running: payload.running === true,
    ...(payload.watchedRoots !== undefined ? { watchedRoots: payload.watchedRoots } : {}),
    ...(payload.failedSources !== undefined ? { failedSources: payload.failedSources } : {}),
  };
}

async function waitForHealth(config: LoadedConfig, timeoutMs = 20_000): Promise<DaemonState | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readDaemonState(config.paths.database);
    if (state && isProcessAlive(state.pid)) {
      const health = await fetchJson(state, "/api/v1/health");
      if (health.ok) return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

export async function daemonStatus(config: LoadedConfig): Promise<DaemonStatusReport> {
  const task = await readDaemonTaskStatus();
  const state = await readDaemonState(config.paths.database);
  const daemon = {
    present: state !== undefined,
    ...(state ? { pid: state.pid, url: state.url } : {}),
    pidAlive: state ? isProcessAlive(state.pid) : false,
  };
  if (!state) {
    return {
      task: { name: DAEMON_TASK_NAME, ...task },
      statePath: daemonStatePath(config.paths.database),
      daemon,
      health: { ok: false, error: "daemon.json not found" },
      watcher: { ok: false, error: "daemon.json not found" },
    };
  }
  return {
    task: { name: DAEMON_TASK_NAME, ...task },
    statePath: daemonStatePath(config.paths.database),
    daemon,
    health: await fetchJson(state, "/api/v1/health"),
    watcher: await summarizeWatcher(state),
  };
}

function printStatus(report: DaemonStatusReport): void {
  const task = report.task;
  const taskState = task.error
    ? `unknown (${task.error})`
    : task.registered
      ? `yes state=${task.state ?? "unknown"} lastTaskResult=${task.lastTaskResult ?? "n/a"}`
      : "no";
  console.log(`Task:    ${task.name} registered=${taskState}`);
  if (report.daemon.present) {
    console.log(
      `Daemon:  pid=${report.daemon.pid ?? "?"} alive=${report.daemon.pidAlive ? "yes" : "no"} url=${report.daemon.url ?? "?"}`,
    );
  } else {
    console.log("Daemon:  daemon.json not found");
  }
  console.log(`State:   ${report.statePath}`);
  console.log(`Health:  ${report.health.ok ? "ok" : `failed (${report.health.error ?? "unknown error"})`}`);
  const watcher = report.watcher;
  console.log(
    `Watcher: ${watcher.ok ? `running=${watcher.running === true}` : `failed (${watcher.error ?? "unreachable"})`}`,
  );
  if (watcher.watchedRoots !== undefined) console.log(`Roots:   ${JSON.stringify(watcher.watchedRoots)}`);
  if (watcher.failedSources !== undefined) {
    console.log(`Failed:  ${JSON.stringify(watcher.failedSources)}`);
  }
}

export function registerDaemonCommands(program: Command, deps: DaemonCommandDeps): void {
  const daemon = program
    .command("daemon")
    .description("run PiFileVault as a per-user Windows scheduled task (starts at login)");

  daemon
    .command("install")
    .description("register and start the per-user logon task (idempotent, no administrator rights)")
    .action(async (_local, command: Command) => {
      if (process.platform !== "win32") {
        throw new Error("pifv daemon install currently supports Windows only.");
      }
      const config = await deps.configFor(command);
      const { runScript, warnings } = await installDaemonTask(config);
      const running = await waitForHealth(config);
      console.log(`Task registered: ${DAEMON_TASK_NAME}`);
      console.log(`Run script:      ${runScript}`);
      console.log(`Working dir:     ${config.repoRoot}`);
      console.log(`Log:             ${config.repoRoot}\\data\\logs\\daemon.log`);
      if (running) {
        console.log(`Daemon:          running (pid ${running.pid}) at ${running.url}`);
      } else {
        console.log("Daemon:          task started, but /api/v1/health is not reachable yet");
        console.log("                 check data/logs/daemon.log");
      }
      for (const warning of warnings) console.log(`! ${warning}`);
    });

  daemon
    .command("uninstall")
    .description("stop and remove the scheduled task; only stops a verified repo daemon process")
    .action(async (_local, command: Command) => {
      if (process.platform !== "win32") {
        throw new Error("pifv daemon uninstall currently supports Windows only.");
      }
      const config = await deps.configFor(command);
      const removed = await removeDaemonTask();
      const state = await readDaemonState(config.paths.database);
      let stopped = false;
      if (state && isProcessAlive(state.pid)) {
        if (await isRepoDaemonProcess(state.pid, config.repoRoot)) {
          process.kill(state.pid);
          stopped = true;
          await clearDaemonState(config.paths.database, state.pid);
        } else {
          console.log(
            `! PID ${state.pid} is alive but does not look like this repository's serve/daemon run`,
          );
        }
      }
      console.log(`Task:    ${removed === "removed" ? "removed" : "was not registered"}`);
      console.log(`Daemon:  ${stopped ? "stopped" : state ? "not running" : "no daemon.json"}`);
    });

  daemon
    .command("status")
    .description("show scheduled-task state, daemon.json, /health and /watcher")
    .action(async (_local, command: Command) => {
      const config = await deps.configFor(command);
      const report = await daemonStatus(config);
      const options = deps.globals(command);
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      printStatus(report);
    });

  daemon
    .command("run")
    .description("run the daemon in the foreground (same startup path as serve --watch)")
    .option("--host <addr>", "bind address (default loopback)")
    .option("--port <n>", "HTTP port", "4317")
    .option(
      "--token <secret>",
      "bearer token (defaults to PIFV_API_TOKEN, then data/runtime/api-token, then a generated token)",
    )
    .option("--no-auth", "disable bearer auth for local debugging only")
    .option("--allow-non-loopback", "allow binding and Host headers outside loopback", false)
    .option(
      "--cors-origin <origin>",
      "allowed browser Origin (repeatable; Vite 5173/4173 are built in)",
      deps.collectOption,
      [],
    )
    .option("--dry-run", "run watcher/scans without writing", false)
    .action(async (local: RunFlags, command: Command) => {
      const config = await deps.configFor(command);
      const options = deps.globals(command);
      const existing = await readDaemonState(config.paths.database);
      if (existing && isProcessAlive(existing.pid)) {
        const health = await fetchJson(existing, "/api/v1/health");
        if (health.ok) {
          console.log(`PiFileVault daemon already running (pid ${existing.pid}) at ${existing.url}`);
          return;
        }
      }
      const router = options.router ? deps.routerMode(options.router, config) : undefined;
      await runServe({
        config,
        ...(router ? { routerMode: router } : {}),
        overrides: overridesFor(options),
        ...(local.host ? { host: local.host } : {}),
        port: local.port,
        ...(local.token ? { token: local.token } : {}),
        noAuth: !local.auth,
        allowNonLoopback: local.allowNonLoopback,
        corsOrigins: local.corsOrigin,
        watch: true,
        dryRun: local.dryRun,
        printToken: false,
      });
    });
}
