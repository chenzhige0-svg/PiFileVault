import os from "node:os";
import path from "node:path";

import {
  ALLOW,
  block,
  confirm,
  isEnvFile,
  isExecutableWorkflow,
  isInside,
  realish,
  samePath,
  type GuardDecision,
  type GuardPolicy,
} from "./guard-policy.js";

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
  if (
    policy.protectedFiles.some((entry) => samePath(entry, resolved)) ||
    isEnvFile(resolved) ||
    isExecutableWorkflow(resolved, policy.repoRoot)
  ) {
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

export function checkCommand(command: string, cwd: string, policy: GuardPolicy): GuardDecision {
  if (policy.mode === "unrestricted") return ALLOW;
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

  const safeRepoMutation =
    policy.mode === "safe" &&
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
        safeRepoMutation &&
        isInside(policy.repoRoot, resolved) &&
        !policy.editAllowlist.some((allowed) => isInside(allowed, resolved))
      ) {
        return block(
          `Safe mode blocks shell mutations outside ${policy.editAllowlist.join(", ")}; use pifv copilot --mode dev or plan_batch/apply_plan (${resolved}).`,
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

  if (policy.mode === "safe" && !isSafeAllowlistedCommand(command)) {
    return confirm(
      `Safe mode requires confirmation before executing non-allowlisted shell command: ${command.slice(0, 240)}`,
    );
  }

  return ALLOW;
}
