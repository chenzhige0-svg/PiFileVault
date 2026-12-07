/**
 * Code-level guardrails for the L3 pi session.
 *
 * `pi --approve` trusts the model with the native `bash`, `powershell`, `write`
 * and `edit` tools. Those tools bypass fs-guard, so this module blocks the
 * operations that would corrupt the vault, the ledger or the active
 * configuration while leaving normal repository work and read-only inspection
 * available.
 *
 * The policy is deliberately conservative:
 * - writes inside the data sandbox or to the ledger / active config are refused;
 * - writes outside the repository are refused;
 * - mutating shell commands aimed at those paths are refused;
 * - `PIFV_GUARD_STRICT=1` narrows repository edits to an explicit allowlist.
 *
 * This is defence in depth, not a sandbox. A determined script can still do
 * damage, which is why the model-facing tools also route through fs-guard.
 */
import { realpathSync } from "node:fs";
import path from "node:path";

import type { LoadedConfig } from "@pifv/shared";

export interface GuardPolicy {
  repoRoot: string;
  sandboxRoot: string;
  ledgerPath: string;
  configDir: string;
  protectedFiles: string[];
  editAllowlist: string[];
  strict: boolean;
}

export interface GuardDecision {
  block: boolean;
  reason?: string;
}

export interface GuardPathsInput {
  repoRoot: string;
  sandboxRoot: string;
  ledgerPath: string;
  configDir: string;
  strict?: boolean;
  extraEditRoots?: string[];
}

const ALLOW: GuardDecision = { block: false };

function block(reason: string): GuardDecision {
  return { block: true, reason };
}

/** Extra roots for `PIFV_GUARD_STRICT` mode; `path.delimiter` separated. */
function envExtraEditRoots(): string[] {
  const raw = process.env.PIFV_GUARD_EXTRA_EDIT_ROOTS;
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function createGuardPolicy(config: LoadedConfig): GuardPolicy {
  return createGuardPolicyFromPaths({
    repoRoot: config.repoRoot,
    sandboxRoot: config.agent.sandbox.root,
    ledgerPath: config.paths.database,
    configDir: config.configDir,
  });
}

export function createGuardPolicyFromPaths(input: GuardPathsInput): GuardPolicy {
  const repoRoot = realish(input.repoRoot);
  const sandboxRoot = realish(input.sandboxRoot);
  const ledgerPath = realish(input.ledgerPath);
  const configDir = realish(input.configDir);
  const extraEditRoots = [
    ...(input.extraEditRoots ?? []),
    ...envExtraEditRoots(),
  ].map((entry) => (path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(repoRoot, entry)));

  return {
    repoRoot,
    sandboxRoot,
    ledgerPath,
    configDir,
    protectedFiles: [
      path.join(configDir, "agent.yaml"),
      path.join(configDir, "sources.yaml"),
      path.join(configDir, "rules.yaml"),
      ledgerPath,
      `${ledgerPath}-wal`,
      `${ledgerPath}-shm`,
      `${ledgerPath}-journal`,
      path.join(repoRoot, ".env"),
    ],
    editAllowlist: [
      path.join(repoRoot, "extensions", "skills"),
      path.join(repoRoot, "extensions", "user-workflows"),
      path.join(configDir, "rules.proposed.yaml"),
      path.join(configDir, "taxonomy.md"),
      ...extraEditRoots,
    ],
    strict: input.strict ?? process.env.PIFV_GUARD_STRICT === "1",
  };
}

function canonical(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(canonical(root), canonical(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}

/**
 * Resolves symlinks/junctions in the existing part of a path while preserving
 * the non-existing tail. This stops a write from escaping the repository
 * through a junction that only exists on disk.
 */
function realish(value: string): string {
  let current = path.resolve(value);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(value);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function resolveForWrite(raw: string, cwd: string): string {
  return realish(path.isAbsolute(raw) ? raw : path.resolve(cwd, raw));
}

function isEnvFile(target: string): boolean {
  const name = path.basename(target).toLowerCase();
  return name === ".env" || name.startsWith(".env.");
}

function isSensitiveWrite(target: string, policy: GuardPolicy): GuardDecision | undefined {
  if (isInside(policy.sandboxRoot, target)) {
    return block(
      `PiFileVault data sandbox is read-only to native tools: ${target}. Use plan_batch/apply_plan, which run fs-guard.`,
    );
  }
  if (policy.protectedFiles.some((entry) => samePath(entry, target))) {
    return block(`Protected PiFileVault file cannot be edited by a native tool: ${target}`);
  }
  if (isEnvFile(target)) {
    return block(`Environment/secret file cannot be edited by a native tool: ${target}`);
  }
  if (
    isInside(path.join(policy.repoRoot, ".git"), target) ||
    isInside(path.join(policy.repoRoot, "node_modules"), target)
  ) {
    return block(`Version-control and dependency internals are off limits: ${target}`);
  }
  return undefined;
}

function checkWrite(raw: string, cwd: string, policy: GuardPolicy): GuardDecision {
  const target = resolveForWrite(raw, cwd);
  const sensitive = isSensitiveWrite(target, policy);
  if (sensitive) return sensitive;

  if (!isInside(policy.repoRoot, target)) {
    return block(
      `Native writes outside the repository are refused: ${target}. Move the file through plan_batch/apply_plan instead.`,
    );
  }
  if (policy.strict && !policy.editAllowlist.some((entry) => isInside(entry, target))) {
    return block(
      `Strict mode only allows edits under ${policy.editAllowlist.join(", ")}; refused: ${target}`,
    );
  }
  return ALLOW;
}

const MUTATION_PATTERN =
  /(^|[\s;&|()])(?:rm|rmdir|del|erase|rd|mv|move|ren|rename|cp|copy|xcopy|robocopy|mkdir|md|new-item|ni|remove-item|ri|mi|copy-item|cpi|move-item|rename-item|rni|set-content|sc|add-content|ac|clear-content|clc|out-file|tee|truncate|dd|ln|chmod|chown)(?=$|[\s;&|()])/i;

const REDIRECT_PATTERN = /(^|[^0-9&])>{1,2}/;

/**
 * Interpreters and archive tools can write without a classic mutation verb
 * (`node -e "fs.rmSync(...)"`, `tar -xf ... -C <vault>`). Treat them as
 * mutating whenever the command also names a protected path.
 */
const INTERPRETER_PATTERN =
  /\b(?:node|deno|bun|python|python3|py|powershell|pwsh|cmd|wscript|cscript|mshta)\b/i;
const ARCHIVE_WRITE_PATTERN = /\b(?:tar|unzip|7z|expand-archive|compress-archive)\b/i;
const DOTNET_IO_PATTERN = /\[system\.io\./i;

const SYSTEM_PATH_PATTERN =
  /(?:[a-z]:\\windows(?:\\|\b)|[a-z]:\\program files(?: \(x86\))?(?:\\|\b)|[a-z]:\\programdata(?:\\|\b)|%systemroot%|\$env:systemroot|%programfiles%)/i;

const DRIVE_ROOT_DELETE_PATTERN =
  /(?:^|[\s;&|()])(?:rm|rmdir|del|erase|rd|remove-item|ri)(?=$|[\s;&|()])[^\n]*\b[a-z]:\\(?=$|[\s"';&|])/i;

function pathVariants(absolute: string): string[] {
  return [absolute.replace(/\\/g, "/"), absolute.replace(/\//g, "\\")];
}

function mentionsPath(command: string, absolute: string): boolean {
  const haystack = command.toLowerCase();
  return pathVariants(absolute).some((variant) => haystack.includes(variant.toLowerCase()));
}

function checkCommand(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  if (!command.trim()) return ALLOW;

  const mutating =
    MUTATION_PATTERN.test(command) ||
    REDIRECT_PATTERN.test(command) ||
    INTERPRETER_PATTERN.test(command) ||
    ARCHIVE_WRITE_PATTERN.test(command) ||
    DOTNET_IO_PATTERN.test(command);
  if (!mutating) return ALLOW;

  const protectedPaths = [policy.sandboxRoot, policy.ledgerPath, ...policy.protectedFiles];
  if (protectedPaths.some((entry) => mentionsPath(command, entry))) {
    return block(
      `Shell command mutates a protected PiFileVault path: ${command.slice(0, 240)}. Use plan_batch/apply_plan (fs-guard) for file operations.`,
    );
  }

  if (isInside(policy.sandboxRoot, cwd)) {
    return block(
      `Shell mutations are blocked while the working directory is inside the PiFileVault sandbox (${cwd}). Use plan_batch/apply_plan.`,
    );
  }

  if (SYSTEM_PATH_PATTERN.test(command) || DRIVE_ROOT_DELETE_PATTERN.test(command)) {
    return block(`Shell command mutates a system location: ${command.slice(0, 240)}`);
  }

  return ALLOW;
}

export function evaluateToolCall(
  toolName: string,
  input: Record<string, unknown>,
  context: { cwd: string },
  policy: GuardPolicy,
): GuardDecision {
  if (toolName === "write" || toolName === "edit") {
    const raw = input.path ?? input.file_path ?? input.filePath;
    if (typeof raw !== "string" || !raw.trim()) return ALLOW;
    return checkWrite(raw, context.cwd, policy);
  }
  if (toolName === "bash" || toolName === "powershell") {
    return typeof input.command === "string" ? checkCommand(input.command, context.cwd, policy) : ALLOW;
  }
  return ALLOW;
}

export function evaluateUserBash(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  return checkCommand(command, cwd, policy);
}

export function isMutatingTool(toolName: string): boolean {
  return toolName === "write" || toolName === "edit" || toolName === "bash" || toolName === "powershell";
}
