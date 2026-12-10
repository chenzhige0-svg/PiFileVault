import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { daemonControlDir, writeTextFile, type LoadedConfig } from "@pifv/shared";

const TASK_NAME = "PiFileVault Daemon";
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const execFileAsync = promisify(execFile);

export interface TaskStatus {
  registered: boolean;
  state?: string;
  lastTaskResult?: number;
  error?: string;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function powershellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export async function runPowerShell(script: string): Promise<{ stdout: string; stderr: string }> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return execFileAsync(
    powershellExecutable(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { windowsHide: true, timeout: 30_000, maxBuffer: 1_000_000 },
  );
}

async function readTaskStatus(): Promise<TaskStatus> {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$task = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)}`,
    "if (-not $task) { Write-Output '{\"registered\":false}'; exit 0 }",
    `$info = Get-ScheduledTaskInfo -TaskName ${psQuote(TASK_NAME)}`,
    "$record = [ordered]@{ registered = $true; state = [string]$task.State; lastTaskResult = $info.LastTaskResult }",
    "$record | ConvertTo-Json -Compress",
  ].join("\r\n");
  try {
    const { stdout } = await runPowerShell(script);
    const parsed: unknown = JSON.parse(stdout.trim() || "{}");
    if (!isRecord(parsed)) return { registered: false, error: "unexpected task status" };
    return {
      registered: parsed.registered === true,
      ...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
      ...(typeof parsed.lastTaskResult === "number" ? { lastTaskResult: parsed.lastTaskResult } : {}),
    };
  } catch (error) {
    return { registered: false, error: describeError(error) };
  }
}

async function readCommandLine(pid: number): Promise<string | undefined> {
  const script = `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`;
  try {
    const { stdout } = await runPowerShell(script);
    const line = stdout.trim();
    return line.length > 0 ? line : undefined;
  } catch {
    return undefined;
  }
}

export async function isRepoDaemonProcess(pid: number, repoRoot: string): Promise<boolean> {
  const commandLine = await readCommandLine(pid);
  if (!commandLine) return false;
  const normalized = commandLine.replaceAll("\\", "/").toLowerCase();
  const absoluteCli = path
    .join(repoRoot, "packages", "cli", "dist", "index.js")
    .replaceAll("\\", "/")
    .toLowerCase();
  const hasCli = normalized.includes(absoluteCli) || normalized.includes("packages/cli/dist/index.js");
  const hasEntry = /(?:^|\s)(?:serve|daemon\s+run)(?:\s|$)/.test(normalized);
  return hasCli && hasEntry;
}

function buildRunScript(repoRoot: string, nodePath: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
    `$repo = ${psQuote(repoRoot)}`,
    `$node = ${psQuote(nodePath)}`,
    "$logDir = Join-Path $repo 'data\\logs'",
    "$log = Join-Path $logDir 'daemon.log'",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "if (Test-Path -LiteralPath $log) {",
    `  if ((Get-Item -LiteralPath $log).Length -gt ${LOG_MAX_BYTES}) {`,
    '    Move-Item -LiteralPath $log -Destination "$log.1" -Force',
    "  }",
    "}",
    "Set-Location -LiteralPath $repo",
    "& $node (Join-Path $repo 'packages\\cli\\dist\\index.js') daemon run *>> $log",
    "exit $LASTEXITCODE",
  ].join("\r\n");
}

function buildInstallScript(repoRoot: string, runScript: string): string {
  const argument = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${runScript}"`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$taskName = ${psQuote(TASK_NAME)}`,
    `$action = New-ScheduledTaskAction -Execute ${psQuote(powershellExecutable())} -Argument ${psQuote(argument)} -WorkingDirectory ${psQuote(repoRoot)}`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
    "$trigger.Delay = 'PT30S'",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)",
    `Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description ${psQuote("PiFileVault per-user daemon; starts at logon")} -Force | Out-Null`,
    `$task = Get-ScheduledTask -TaskName $taskName`,
    "if ($task.State -ne 'Running') { Start-ScheduledTask -TaskName $taskName }",
  ].join("\r\n");
}

function buildRemoveScript(): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$task = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)}`,
    "if ($task) {",
    "  if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }",
    `  Unregister-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -Confirm:$false`,
    "  Write-Output 'removed'",
    "} else { Write-Output 'absent' }",
  ].join("\r\n");
}

async function preflight(config: LoadedConfig): Promise<string[]> {
  const warnings: string[] = [];
  const dist = path.join(config.repoRoot, "packages", "cli", "dist", "index.js");
  if (!existsSync(dist)) {
    throw new Error(`Built CLI not found at ${dist}. Run \`pnpm build\` before installing the daemon.`);
  }
  if (!existsSync(config.repoRoot)) {
    throw new Error(`Repository root does not exist: ${config.repoRoot}`);
  }
  if (!existsSync(process.execPath)) {
    throw new Error(`Node executable is not absolute or missing: ${process.execPath}`);
  }
  try {
    await execFileAsync("uv", ["--version"], { windowsHide: true, timeout: 5_000 });
  } catch {
    warnings.push("uv is not available on PATH; the Python extractor sidecar will be disabled.");
  }
  for (const source of config.sources.sources) {
    if (!source.enabled) continue;
    try {
      const info = await stat(source.root);
      if (!info.isDirectory())
        warnings.push(`enabled source ${source.id} is not a directory: ${source.root}`);
    } catch (error) {
      warnings.push(`enabled source ${source.id} root is missing: ${source.root} (${describeError(error)})`);
    }
  }
  return warnings;
}

export function daemonRunScriptPath(databasePath: string): string {
  return path.join(daemonControlDir(databasePath), "daemon-run.ps1");
}

export async function installDaemonTask(
  config: LoadedConfig,
): Promise<{ runScript: string; warnings: string[] }> {
  const warnings = await preflight(config);
  const runScript = daemonRunScriptPath(config.paths.database);
  await writeTextFile(runScript, `\uFEFF${buildRunScript(config.repoRoot, process.execPath)}`);
  await runPowerShell(buildInstallScript(config.repoRoot, runScript));
  return { runScript, warnings };
}

export async function removeDaemonTask(): Promise<"removed" | "absent"> {
  const result = await runPowerShell(buildRemoveScript());
  return result.stdout.includes("removed") ? "removed" : "absent";
}

export async function readDaemonTaskStatus(): Promise<TaskStatus> {
  return readTaskStatus();
}

export const DAEMON_TASK_NAME = TASK_NAME;
