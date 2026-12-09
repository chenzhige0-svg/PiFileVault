import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ignoreExpectedError, type LoadedConfig } from "@pifv/shared";

export interface CopilotOptions {
  config: LoadedConfig;
  /** One-shot pi print mode prompt; omitted means an interactive session. */
  print?: string;
  approve: boolean;
  /** Unlock full repository edits (`PIFV_GUARD_STRICT=0`); defaults to safe mode. */
  dev?: boolean;
  /** Additional pi arguments, forwarded verbatim. */
  piArgs?: string[];
  /** Extra `--skill` paths on top of extensions/skills. */
  extraSkills?: string[];
}

export interface CopilotLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  display: string;
}

/**
 * Prefer the pi CLI pinned by this workspace over whatever `pi` happens to be
 * on PATH. A configured non-`pi` command is spawned as-is so users can point at
 * a different native build.
 */
function resolvePiEntry(command: string): { command: string; prefix: string[] } {
  if (/\.(?:mjs|cjs|js)$/i.test(command)) {
    const entry = path.resolve(command);
    if (!existsSync(entry)) throw new Error(`Configured pi entry does not exist: ${entry}`);
    return { command: process.execPath, prefix: [entry] };
  }
  if (command !== "pi") return { command, prefix: [] };

  try {
    const main = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const cli = path.join(path.dirname(main), "cli.js");
    if (existsSync(cli)) return { command: process.execPath, prefix: [cli] };
  } catch (resolveError) {
    // fall through to PATH
    ignoreExpectedError(resolveError);
  }
  return { command: "pi", prefix: [] };
}

function quoteWindowsArgument(argument: string): string {
  if (argument === "") return '""';
  if (!/[ \t"&|<>^()%!]/.test(argument)) return argument;
  return `"${argument.replace(/"/g, '\\"')}"`;
}

export function buildCopilotLaunch(options: CopilotOptions): CopilotLaunch {
  const { config } = options;
  const extension = path.join(config.repoRoot, "extensions", "pi-file-tools", "index.ts");
  if (!existsSync(extension)) {
    throw new Error(`PiFileVault extension not found: ${extension}. Run pnpm build first.`);
  }
  const pipelineEntry = path.join(config.repoRoot, "packages", "pipeline", "dist", "index.js");
  if (!existsSync(pipelineEntry)) {
    throw new Error(
      `PiFileVault packages are not built: ${pipelineEntry} is missing. Run pnpm build before pifv copilot.`,
    );
  }

  // Pass the skills root directory (not a frozen list of SKILL.md files) so
  // pi's `/reload` re-scans newly scaffolded skills under both --approve and --no-approve.
  const skillsDir = path.join(config.repoRoot, "extensions", "skills");
  const skills = [...(existsSync(skillsDir) ? [skillsDir] : []), ...(options.extraSkills ?? [])];
  const pi = config.agent.router.pi;
  const args = [
    options.approve ? "--approve" : "--no-approve",
    // Explicit -e still loads under --no-extensions. Disabling discovery
    // avoids loading .pi/extensions/pifv.ts twice in the managed session.
    "--no-extensions",
    "-e",
    extension,
    ...skills.flatMap((skill) => ["--skill", skill]),
    ...(pi.provider ? ["--provider", pi.provider] : []),
    ...(pi.model ? ["--model", pi.model] : []),
    ...pi.args,
    ...(options.piArgs ?? []),
    ...(options.print ? ["--print", options.print] : []),
  ];

  const entry = resolvePiEntry(pi.command);
  const finalArgs = [...entry.prefix, ...args];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIFV_CONFIG_DIR: config.configDir,
    PIFV_REPO_ROOT: config.repoRoot,
    PIFV_SANDBOX_ROOT: config.agent.sandbox.root,
    PIFV_DB_PATH: config.paths.database,
    PIFV_ROUTER: config.agent.router.mode,
    PIFV_COPILOT: "1",
    PIFV_GUARD_STRICT: options.dev ? "0" : "1",
    PIFV_COPILOT_DEV: options.dev ? "1" : "0",
  };

  return {
    command: entry.command,
    args: finalArgs,
    cwd: config.repoRoot,
    env,
    display: [entry.command, ...finalArgs]
      .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
      .join(" "),
  };
}

export function runCopilot(launch: CopilotLaunch): Promise<number> {
  return new Promise((resolve, reject) => {
    const isWindowsShim = process.platform === "win32" && !/\.(?:exe|com)$/i.test(launch.command);
    const child = isWindowsShim
      ? spawn(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", [launch.command, ...launch.args].map(quoteWindowsArgument).join(" ")],
          { cwd: launch.cwd, env: launch.env, stdio: "inherit", windowsHide: false },
        )
      : spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: launch.env,
          stdio: "inherit",
          windowsHide: false,
        });

    child.once("error", (error) => {
      reject(new Error(`Failed to launch pi (${launch.command}): ${error.message}`));
    });
    child.once("exit", (code, signal) => {
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
