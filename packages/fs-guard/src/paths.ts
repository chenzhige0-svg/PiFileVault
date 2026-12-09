import { existsSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_WORKSPACE_SKELETON, isInsideRoot, isSafeRelativePath } from "@pifv/shared";

import { errorCode, FsGuardError } from "./errors.js";

function normalized(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function hasTraversal(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

function validateRawPath(value: string, label: string): void {
  if (!value || value.includes("\0")) {
    throw new FsGuardError("INVALID_PATH", `${label} is empty or contains a NUL byte`);
  }
  if (hasTraversal(value)) {
    throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `${label} contains a parent-directory traversal`, {
      value,
    });
  }
}

export function assertInsideRoots(value: string, roots: string[], label = "path"): string {
  validateRawPath(value, label);
  const resolved = path.resolve(value);
  const candidates = roots.filter((root) => isInsideRoot(root, resolved));
  if (candidates.length === 0) {
    throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `${label} is outside every allowed root: ${resolved}`, {
      value: resolved,
      roots,
    });
  }
  return resolved;
}

/** Longest matching root wins, which keeps trash placement deterministic. */
export function findContainingRoot(value: string, roots: string[]): string | undefined {
  const resolved = path.resolve(value);
  return [...roots]
    .filter((root) => isInsideRoot(root, resolved))
    .sort((a, b) => normalized(b).length - normalized(a).length)[0];
}

/**
 * Blocks symlink / junction escapes: the nearest existing ancestor must resolve
 * inside the real root. Called for every destination before a write.
 */
export async function assertNoSymlinkEscape(target: string, root: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  let cursor = path.resolve(target);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    throw new FsGuardError(
      "INVALID_PATH",
      `Sandbox root does not exist yet: ${resolvedRoot}. Run "pifv init-sandbox" first.`,
      { root: resolvedRoot },
    );
  }
  const realCursor = await realpath(cursor);
  if (!isInsideRoot(realRoot, realCursor)) {
    throw new FsGuardError(
      "PATH_OUTSIDE_SANDBOX",
      `Symlink escape detected: ${target} resolves outside ${resolvedRoot}`,
      { target, resolved: realCursor, root: realRoot },
    );
  }
}

/** Reject aliases inside a configured root, including links to other allowed files. */
export async function resolveDirectPath(value: string, roots: string[]): Promise<string> {
  if (process.platform === "win32" && (/^[\\/]{2}[?.][\\/]/.test(value) || value.slice(2).includes(":"))) {
    throw new FsGuardError("INVALID_PATH", `Device paths and alternate streams are not supported: ${value}`);
  }
  const resolved = assertInsideRoots(value, roots);
  const root = findContainingRoot(resolved, roots);
  if (!root) throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Path has no allowed root: ${resolved}`);
  await assertNoSymlinkEscape(resolved, root);
  for (let cursor = resolved; ; cursor = path.dirname(cursor)) {
    const info = await lstat(cursor).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (info?.isSymbolicLink()) throw new FsGuardError("INVALID_PATH", `Symbolic link: ${cursor}`);
    if (cursor === path.resolve(root) || path.dirname(cursor) === cursor) break;
  }
  return resolved;
}

export async function pathExists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch {
    return false;
  }
}

function appendSuffix(desiredPath: string, attempt: number): string {
  const directory = path.dirname(desiredPath);
  const extension = path.extname(desiredPath);
  const base = path.basename(desiredPath, extension);
  return path.join(directory, `${base} (${attempt})${extension}`);
}

/**
 * Collision policy: never overwrite. `report (1).pdf`, `report (2).pdf`, ...
 * The caller still creates files with O_EXCL semantics to close the race.
 */
export async function uniqueDestinationPath(desiredPath: string): Promise<string> {
  let candidate = path.resolve(desiredPath);
  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    if (!(await pathExists(candidate))) return candidate;
    candidate = appendSuffix(path.resolve(desiredPath), attempt);
  }
  throw new FsGuardError("DEST_EXISTS", `Could not find a free destination name for ${desiredPath}`);
}

/**
 * Collision policy for directories: keep dot-separated names (e.g. `app-v1.0`)
 * intact instead of inserting ` (1)` before the last dot.
 */
export async function uniqueDirectoryDestinationPath(desiredPath: string): Promise<string> {
  const base = path.resolve(desiredPath);
  let candidate = base;
  for (let attempt = 1; attempt <= 10_000; attempt += 1) {
    if (!(await pathExists(candidate))) return candidate;
    candidate = `${base} (${attempt})`;
  }
  throw new FsGuardError("DEST_EXISTS", `Could not find a free destination directory for ${desiredPath}`);
}

export interface SandboxInitResult {
  root: string;
  inbox: string;
  review: string;
  trash: string;
  workspace: string;
  created: string[];
}

export interface SandboxInitOptions {
  inboxDir?: string;
  reviewDir?: string;
  trashDir?: string;
  workspaceDir?: string;
  /**
   * Workspace-relative directories created on a cold start. Defaults to the
   * canonical taxonomy skeleton (Documents/PDF, Media/Images, ...). Pass an
   * empty array to create only the Workspace root.
   */
  workspaceDirs?: readonly string[];
}

/**
 * Creates the only directories the agent is allowed to use. Rejects drive
 * roots, the user profile and standard personal folders outright. The
 * canonical Workspace skeleton is created as well, so a fresh sandbox is
 * immediately usable instead of only containing an empty Workspace.
 */
export async function initSandbox(
  root: string,
  options: SandboxInitOptions = {},
): Promise<SandboxInitResult> {
  if (!path.isAbsolute(root)) {
    throw new FsGuardError("INVALID_PATH", `Sandbox root must be absolute: ${root}`);
  }
  const resolved = path.resolve(root);
  assertSafeSandboxRoot(resolved);

  const dirs = {
    inbox: path.join(resolved, options.inboxDir ?? "_Inbox_Test"),
    review: path.join(resolved, options.reviewDir ?? "_Review"),
    trash: path.join(resolved, options.trashDir ?? "_Trash"),
    workspace: path.join(resolved, options.workspaceDir ?? "Workspace"),
  };

  const workspaceDirs = options.workspaceDirs ?? DEFAULT_WORKSPACE_SKELETON;
  for (const relative of workspaceDirs) {
    if (!isSafeRelativePath(relative)) {
      throw new FsGuardError(
        "INVALID_PATH",
        `Workspace directory must be a safe relative path: ${relative}`,
        {
          value: relative,
        },
      );
    }
  }
  const workspaceChildren = workspaceDirs.map((relative) =>
    path.join(dirs.workspace, ...relative.replace(/\\/g, "/").split("/")),
  );

  const created: string[] = [];
  for (const directory of [resolved, ...Object.values(dirs), ...workspaceChildren]) {
    if (!existsSync(directory)) {
      await mkdir(directory, { recursive: true });
      created.push(directory);
    }
  }
  return { root: resolved, ...dirs, created };
}

export function assertSafeSandboxRoot(root: string): void {
  const resolved = path.resolve(root);
  const driveRoot = path.parse(resolved).root;
  if (normalized(resolved) === normalized(driveRoot)) {
    throw new FsGuardError("UNSAFE_SANDBOX_ROOT", `Refusing to use a drive root as the sandbox: ${resolved}`);
  }

  const home = os.homedir();
  if (normalized(resolved) === normalized(home) || isInsideRoot(resolved, home)) {
    throw new FsGuardError(
      "UNSAFE_SANDBOX_ROOT",
      `Refusing to use the user profile (or its parent) as the sandbox: ${resolved}`,
    );
  }

  const sensitive = [
    path.join(home, "Downloads"),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Pictures"),
  ];
  for (const folder of sensitive) {
    if (isInsideRoot(folder, resolved)) {
      throw new FsGuardError(
        "UNSAFE_SANDBOX_ROOT",
        `Refusing to use a personal folder as the sandbox: ${resolved}`,
      );
    }
  }

  if (process.platform === "win32") {
    const protectedRoots = [
      process.env.SystemRoot ?? "C:\\Windows",
      process.env.ProgramFiles ?? "C:\\Program Files",
      process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      process.env.ProgramData ?? "C:\\ProgramData",
    ];
    for (const folder of protectedRoots) {
      if (isInsideRoot(folder, resolved)) {
        throw new FsGuardError(
          "UNSAFE_SANDBOX_ROOT",
          `Refusing to use a system folder as the sandbox: ${resolved}`,
        );
      }
    }
  }
}
