import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveGuardMode, WORKFLOW_FILE, type GuardMode, type LoadedConfig } from "@pifv/shared";

export interface GuardPolicy {
  repoRoot: string;
  sandboxRoot: string;
  ledgerPath: string;
  configDir: string;
  sourceRoots: string[];
  userProtectedRoots: string[];
  protectedFiles: string[];
  editAllowlist: string[];
  mode: GuardMode;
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
  mode?: GuardMode;
  extraEditRoots?: string[];
}

export const ALLOW: GuardDecision = { block: false };

export function block(reason: string): GuardDecision {
  return { block: true, reason };
}

export function confirm(reason: string): GuardDecision {
  return { block: false, confirm: true, reason };
}

/** Extra roots for safe mode; `path.delimiter` separated. */
export function envExtraEditRoots(): string[] {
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
export function defaultUserProtectedRoots(repoRoot: string, sandboxRoot: string): string[] {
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
 * The mode is resolved once per process from `PIFV_GUARD_MODE`, with the
 * legacy `PIFV_GUARD_STRICT=0` flag mapping only to `dev`.
 */
export function createGuardPolicy(config: LoadedConfig): GuardPolicy {
  return createGuardPolicyFromPaths({
    repoRoot: config.repoRoot,
    sandboxRoot: config.agent.sandbox.root,
    ledgerPath: config.paths.database,
    configDir: config.configDir,
    sourceRoots: config.sources.sources.map((source) => source.root),
    mode: resolveGuardMode(),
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
    mode: input.mode ?? resolveGuardMode(),
  };
}

export function canonical(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(canonical(root), canonical(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}

/**
 * Resolves symlinks/junctions in the existing part of a path while preserving
 * the non-existing tail. This stops a write from escaping the repository
 * through a junction that only exists on disk.
 */
export function realish(value: string): string {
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

export function resolveForWrite(raw: string, cwd: string): string {
  return realish(path.isAbsolute(raw) ? raw : path.resolve(cwd, raw));
}

export function isEnvFile(target: string): boolean {
  const name = path.basename(target).toLowerCase();
  return name === ".env" || name.startsWith(".env.");
}

export function isExecutableWorkflow(target: string, repoRoot: string): boolean {
  return (
    path.basename(target).toLowerCase() === WORKFLOW_FILE &&
    isInside(path.join(repoRoot, "extensions", "user-workflows"), target)
  );
}
