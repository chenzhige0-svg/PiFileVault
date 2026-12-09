/**
 * Code-level guardrails for the L3 pi session.
 *
 * `pi --approve` trusts the model with the native `bash`, `powershell`, `write`
 * and `edit` tools. Those tools bypass fs-guard, so this module enforces two
 * explicit security tiers:
 * - Default safe mode (`strict = true`, default unless `PIFV_GUARD_STRICT=0`):
 *   native `write`/`edit` are limited to `editAllowlist` (`extensions/skills/`,
 *   `extensions/user-workflows/`, `config/rules.proposed.yaml`,
 *   `config/taxonomy.md`), source/repo core writes are blocked, and shell
 *   commands require explicit interactive confirmation unless they match a
 *   narrow read-only / safe-CLI allowlist.
 * - Dev mode (`pifv copilot --dev` / `PIFV_GUARD_STRICT=0`): unlocks
 *   repository source edits while still protecting the vault sandbox, active
 *   configs, ledger database, `.env*`, external source roots, and system paths.
 */
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { LoadedConfig } from "@pifv/shared";

export interface GuardPolicy {
  repoRoot: string;
  sandboxRoot: string;
  ledgerPath: string;
  configDir: string;
  sourceRoots: string[];
  userProtectedRoots: string[];
  protectedFiles: string[];
  editAllowlist: string[];
  strict: boolean;
}

export interface GuardDecision {
  block: boolean;
  confirm?: boolean;
  reason?: string;
}

export interface GuardPathsInput {
  repoRoot: string;
  sandboxRoot: string;
  ledgerPath: string;
  configDir: string;
  sourceRoots?: string[];
  userProtectedRoots?: string[];
  strict?: boolean;
  extraEditRoots?: string[];
}

const ALLOW: GuardDecision = { block: false };

function block(reason: string): GuardDecision {
  return { block: true, reason };
}

function confirm(reason: string): GuardDecision {
  return { block: false, confirm: true, reason };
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

/**
 * Default personal folders outside the repository and OS temp directory.
 * Prevents raw shell commands in L3 from deleting/moving user files outside
 * `fs-guard` even before external `sources.yaml` entries are enabled.
 */
function defaultUserProtectedRoots(repoRoot: string, sandboxRoot: string): string[] {
  const home = os.homedir();
  if (!home) return [];
  const tmpRoot = realish(os.tmpdir());
  const candidates = ["Downloads", "Desktop", "Documents", "Pictures", "Videos", "OneDrive"];
  const roots: string[] = [];
  for (const folder of candidates) {
    const resolved = realish(path.join(home, folder));
    if (isInside(repoRoot, resolved) || isInside(resolved, repoRoot)) continue;
    if (isInside(tmpRoot, resolved) || isInside(resolved, tmpRoot)) continue;
    if (samePath(resolved, sandboxRoot)) continue;
    roots.push(resolved);
  }
  return roots;
}

/**
 * Builds the guard policy from the loaded PiFileVault project configuration.
 * Defaults to strict safe mode unless `PIFV_GUARD_STRICT=0` (`pifv copilot --dev`).
 */
export function createGuardPolicy(config: LoadedConfig): GuardPolicy {
  return createGuardPolicyFromPaths({
    repoRoot: config.repoRoot,
    sandboxRoot: config.agent.sandbox.root,
    ledgerPath: config.paths.database,
    configDir: config.configDir,
    sourceRoots: config.sources.sources.map((source) => source.root),
    strict: process.env.PIFV_GUARD_STRICT !== "0",
  });
}

export function createGuardPolicyFromPaths(input: GuardPathsInput): GuardPolicy {
  const repoRoot = realish(input.repoRoot);
  const sandboxRoot = realish(input.sandboxRoot);
  const ledgerPath = realish(input.ledgerPath);
  const configDir = realish(input.configDir);
  const resolveRoot = (entry: string) =>
    realish(path.isAbsolute(entry) ? entry : path.resolve(repoRoot, entry));
  const extraEditRoots = [...(input.extraEditRoots ?? []), ...envExtraEditRoots()].map(resolveRoot);
  const sourceRoots = (input.sourceRoots ?? []).map(resolveRoot);
  const userProtectedRoots =
    input.userProtectedRoots !== undefined
      ? input.userProtectedRoots.map(resolveRoot)
      : defaultUserProtectedRoots(repoRoot, sandboxRoot);

  return {
    repoRoot,
    sandboxRoot,
    ledgerPath,
    configDir,
    sourceRoots,
    userProtectedRoots,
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
    strict: input.strict ?? process.env.PIFV_GUARD_STRICT !== "0",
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
  if (policy.sourceRoots.some((root) => isInside(root, target))) {
    return block(
      `Configured PiFileVault source root is protected from native edits: ${target}. Use plan_batch/apply_plan (fs-guard).`,
    );
  }
  if (policy.userProtectedRoots.some((root) => isInside(root, target))) {
    return block(
      `User personal directory is protected from native edits: ${target}. Use plan_batch/apply_plan (fs-guard).`,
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

const INTERPRETER_WRITE_API_PATTERN =
  /\b(?:rmSync|rm|unlinkSync|unlink|writeFileSync|writeFile|renameSync|rename|mkdirSync|rmdirSync|copyFileSync|cpSync|rmtree|WriteAllText|WriteAllBytes|AppendAllText)\b/i;

const OBFUSCATED_EXEC_PATTERN =
  /(?:\s-(?:enc|ec|encodedcommand)\s+[a-z0-9+/=]{8,}|frombase64string|\biex\b|invoke-expression|\bdownloadstring\b|(?:curl|wget|iwr|invoke-webrequest)\b[^\n|]*\|\s*(?:sh|bash|pwsh|powershell|iex)\b)/i;

const PROTECTED_ENV_REF_PATTERN = /\bPIFV_(?:SANDBOX_ROOT|DB_PATH|CONFIG_DIR|REPO_ROOT)\b/i;

const SAFE_READ_VERBS = new Set([
  "get-childitem",
  "gci",
  "get-content",
  "gc",
  "get-item",
  "gi",
  "get-location",
  "gl",
  "select-string",
  "sls",
  "test-path",
  "measure-object",
  "where-object",
  "select-object",
  "sort-object",
  "format-table",
  "format-list",
  "out-string",
  "head",
  "tail",
  "dir",
  "ls",
  "pwd",
  "cat",
  "which",
  "where",
  "rg",
  "grep",
  "wc",
  "file",
  "stat",
  "tree",
  "findstr",
  "echo",
  "write-output",
]);

function pathVariants(absolute: string): string[] {
  return [absolute.replace(/\\/g, "/"), absolute.replace(/\//g, "\\")];
}

function mentionsPath(command: string, absolute: string): boolean {
  const haystack = command.toLowerCase();
  return pathVariants(absolute).some((variant) => haystack.includes(variant.toLowerCase()));
}

function buildEnvExpansionMap(policy: GuardPolicy): Map<string, string> {
  const vars = new Map<string, string>([
    ["PIFV_SANDBOX_ROOT", policy.sandboxRoot],
    ["PIFV_DB_PATH", policy.ledgerPath],
    ["PIFV_CONFIG_DIR", policy.configDir],
    ["PIFV_REPO_ROOT", policy.repoRoot],
  ]);
  for (const key of [
    "USERPROFILE",
    "HOME",
    "ONEDRIVE",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "WINDIR",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMDATA",
  ]) {
    const value = process.env[key];
    if (value) vars.set(key, value);
  }
  return vars;
}

function expandEnvVars(command: string, policy: GuardPolicy): string {
  const vars = buildEnvExpansionMap(policy);
  let out = command;
  out = out.replace(/\$env:([a-z0-9_]+)/gi, (full, name: string) => vars.get(name.toUpperCase()) ?? full);
  out = out.replace(/\$\{([a-z0-9_()]+)\}/gi, (full, name: string) => vars.get(name.toUpperCase()) ?? full);
  out = out.replace(/\$([a-z_][a-z0-9_]*)/gi, (full, name: string) => vars.get(name.toUpperCase()) ?? full);
  out = out.replace(/%([a-z0-9_()]+)%/gi, (full, name: string) => vars.get(name.toUpperCase()) ?? full);
  return out;
}

function collectCandidatePathTokens(expanded: string, policy: GuardPolicy): string[] {
  const protectedBasenames = new Set(
    policy.protectedFiles.map((entry) => path.basename(entry).toLowerCase()),
  );
  const candidates = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^["'`]+|["'`),;]+$/g, "")
      .replace(/^\d*>{1,2}/, "");
    if (!cleaned || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return;
    if (
      cleaned.includes("/") ||
      cleaned.includes("\\") ||
      cleaned.startsWith(".") ||
      cleaned.startsWith("~") ||
      /^[a-z]:/i.test(cleaned) ||
      protectedBasenames.has(path.basename(cleaned).toLowerCase())
    ) {
      candidates.add(cleaned);
    }
  };

  for (const match of expanded.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const inner = match[1] ?? match[2] ?? "";
    add(inner);
    for (const part of inner.split(/[\s,();&|]+/)) add(part);
  }
  for (const token of expanded.split(/[\s,();&|]+/)) add(token);
  return [...candidates];
}

function resolveCommandToken(token: string, cwd: string): string {
  const home = os.homedir();
  if (home && (token === "~" || token.startsWith("~/") || token.startsWith("~\\"))) {
    return realish(path.join(home, token.slice(2)));
  }
  return realish(path.isAbsolute(token) ? token : path.resolve(cwd, token));
}

function resolvedTargetBlockReason(resolved: string, policy: GuardPolicy): string | undefined {
  if (isInside(policy.sandboxRoot, resolved)) {
    return `Shell command targets the protected PiFileVault sandbox (${resolved}). Use plan_batch/apply_plan (fs-guard).`;
  }
  if (policy.sourceRoots.some((root) => isInside(root, resolved))) {
    return `Shell command targets a configured PiFileVault source root (${resolved}). Use plan_batch/apply_plan (fs-guard).`;
  }
  if (policy.userProtectedRoots.some((root) => isInside(root, resolved))) {
    return `Shell command targets a protected personal folder (${resolved}). Use plan_batch/apply_plan (fs-guard).`;
  }
  if (policy.protectedFiles.some((entry) => samePath(entry, resolved)) || isEnvFile(resolved)) {
    return `Shell command targets a protected PiFileVault file (${resolved}).`;
  }
  if (
    isInside(path.join(policy.repoRoot, ".git"), resolved) ||
    isInside(path.join(policy.repoRoot, "node_modules"), resolved)
  ) {
    return `Shell command targets version-control or dependency internals (${resolved}).`;
  }
  return undefined;
}

function isProtectedContextCwd(cwd: string, policy: GuardPolicy): boolean {
  return (
    isInside(policy.sandboxRoot, cwd) ||
    policy.sourceRoots.some((root) => isInside(root, cwd)) ||
    policy.userProtectedRoots.some((root) => isInside(root, cwd))
  );
}

function splitCompoundSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i);
    const next = command[i + 1];
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (ch === "|" && next === "|") i += 1;
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&" && next === "&") {
      i += 1;
      segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote) return undefined;
  segments.push(current.trim());
  return segments.filter(Boolean);
}

function isAllowlistedSegment(segment: string): boolean {
  const normalized = segment.trim().replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();
  const tokens = normalized.split(" ");
  const verb = tokens[0]?.toLowerCase() ?? "";

  if (SAFE_READ_VERBS.has(verb)) {
    if (verb === "rg" && /\s--pre(?:=|\s|$)/i.test(lower)) return false;
    return true;
  }

  if (verb === "git") {
    const sub = tokens[1]?.toLowerCase() ?? "";
    if (["status", "diff", "log", "show", "rev-parse", "ls-files", "describe"].includes(sub)) return true;
    if (sub === "branch" && !/\s-(?:d|m|f|delete|move|copy)\b/i.test(lower)) return true;
    return false;
  }

  if (verb === "pnpm" || verb === "pifv") {
    if (/\s--dry-run(?:\s|$)/i.test(lower)) return true;
    if (verb === "pnpm" && ["test", "typecheck", "lint", "build"].includes(tokens[1]?.toLowerCase() ?? "")) {
      return true;
    }
    const offset = verb === "pnpm" && tokens[1]?.toLowerCase() === "cli" ? 2 : verb === "pifv" ? 1 : -1;
    if (offset < 0) return false;
    const sub = tokens[offset]?.toLowerCase() ?? "";
    const sub2 = tokens[offset + 1]?.toLowerCase() ?? "";
    if (sub === "status" || sub === "sniff") return true;
    if (sub === "review" && sub2 === "list") return true;
    if (sub === "rules" && ["list", "analyze", "test", "replay"].includes(sub2)) return true;
    if (sub === "skills" && ["list", "validate"].includes(sub2)) return true;
    return false;
  }

  return false;
}

function isSafeAllowlistedCommand(command: string): boolean {
  if (
    MUTATION_PATTERN.test(command) ||
    REDIRECT_PATTERN.test(command) ||
    INTERPRETER_PATTERN.test(command) ||
    ARCHIVE_WRITE_PATTERN.test(command) ||
    DOTNET_IO_PATTERN.test(command) ||
    /`|\$\(/.test(command)
  ) {
    return false;
  }
  const segments = splitCompoundSegments(command);
  if (!segments || segments.length === 0) return false;
  return segments.every(isAllowlistedSegment);
}

function checkCommand(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  if (!command.trim()) return ALLOW;

  if (OBFUSCATED_EXEC_PATTERN.test(command)) {
    return block(`Encoded or dynamic shell execution is blocked by pifv-guard: ${command.slice(0, 240)}`);
  }

  const expanded = expandEnvVars(command, policy);
  const resolvedCwd = realish(cwd);

  const mutating =
    MUTATION_PATTERN.test(command) ||
    MUTATION_PATTERN.test(expanded) ||
    REDIRECT_PATTERN.test(command) ||
    INTERPRETER_PATTERN.test(command) ||
    ARCHIVE_WRITE_PATTERN.test(command) ||
    DOTNET_IO_PATTERN.test(command);

  const strictRepoMutation =
    policy.strict &&
    (MUTATION_PATTERN.test(command) ||
      MUTATION_PATTERN.test(expanded) ||
      REDIRECT_PATTERN.test(command) ||
      DOTNET_IO_PATTERN.test(command) ||
      INTERPRETER_WRITE_API_PATTERN.test(command));

  if (mutating) {
    const protectedPaths = [
      policy.sandboxRoot,
      policy.ledgerPath,
      ...policy.sourceRoots,
      ...policy.userProtectedRoots,
      ...policy.protectedFiles,
    ];
    if (
      PROTECTED_ENV_REF_PATTERN.test(command) ||
      protectedPaths.some((entry) => mentionsPath(expanded, entry))
    ) {
      return block(
        `Shell command mutates a protected PiFileVault path: ${command.slice(0, 240)}. Use plan_batch/apply_plan (fs-guard) for file operations.`,
      );
    }

    for (const token of collectCandidatePathTokens(expanded, policy)) {
      const resolved = resolveCommandToken(token, resolvedCwd);
      const reason = resolvedTargetBlockReason(resolved, policy);
      if (reason) return block(reason);

      if (
        strictRepoMutation &&
        isInside(policy.repoRoot, resolved) &&
        !policy.editAllowlist.some((allowed) => isInside(allowed, resolved))
      ) {
        return block(
          `Safe mode blocks shell mutations outside ${policy.editAllowlist.join(", ")}; use pifv copilot --dev or plan_batch/apply_plan (${resolved}).`,
        );
      }
    }

    if (isProtectedContextCwd(resolvedCwd, policy)) {
      return block(
        `Shell mutations are blocked while working directory is inside a protected PiFileVault path (${resolvedCwd}). Use plan_batch/apply_plan.`,
      );
    }

    if (
      SYSTEM_PATH_PATTERN.test(command) ||
      SYSTEM_PATH_PATTERN.test(expanded) ||
      DRIVE_ROOT_DELETE_PATTERN.test(command) ||
      DRIVE_ROOT_DELETE_PATTERN.test(expanded)
    ) {
      return block(`Shell command mutates a system location: ${command.slice(0, 240)}`);
    }
  }

  if (policy.strict && !isSafeAllowlistedCommand(command)) {
    return confirm(
      `Safe mode requires confirmation before executing non-allowlisted shell command: ${command.slice(0, 240)}`,
    );
  }

  return ALLOW;
}

function stringProp(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object" || !(key in value)) return undefined;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" ? candidate : undefined;
}

export function evaluateToolCall(
  toolName: string,
  input: unknown,
  context: { cwd: string },
  policy: GuardPolicy,
): GuardDecision {
  if (toolName === "write" || toolName === "edit") {
    const raw = stringProp(input, "path") ?? stringProp(input, "file_path") ?? stringProp(input, "filePath");
    if (!raw?.trim()) return ALLOW;
    return checkWrite(raw, context.cwd, policy);
  }
  if (toolName === "bash" || toolName === "powershell") {
    const command = stringProp(input, "command");
    return command !== undefined ? checkCommand(command, context.cwd, policy) : ALLOW;
  }
  return ALLOW;
}

export function evaluateUserBash(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  return checkCommand(command, cwd, policy);
}

export function isMutatingTool(toolName: string): boolean {
  return toolName === "write" || toolName === "edit" || toolName === "bash" || toolName === "powershell";
}
