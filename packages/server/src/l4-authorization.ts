import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import {
  daemonControlDir,
  isInsideRoot,
  isSafeRelativePath,
  toPosixPath,
  writeFileAtomic,
  type LoadedConfig,
} from "@pifv/shared";
import { z } from "zod";

import { ServerError } from "./errors.js";

const PersistedAuthorizationSchema = z
  .object({
    version: z.literal(1),
    workspaceSubdirs: z.array(z.string().min(1).max(4096)).max(32),
    updatedAt: z.number().int().min(0),
  })
  .strict();

export interface PersistedAuthorization {
  workspaceSubdirs: string[];
  updatedAt: number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeSubdir(value: string): string {
  return toPosixPath(value)
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function hasExcludedSegment(value: string): boolean {
  return value
    .split("/")
    .some((segment) => segment.length === 0 || segment.startsWith(".") || segment.startsWith("_"));
}

/**
 * Accepts only existing real directories under Workspace, never the Workspace
 * root itself, links, junctions, hidden folders or internal `_...` folders.
 */
export async function validateAuthorization(
  config: LoadedConfig,
  input: readonly string[],
): Promise<string[]> {
  if (input.length === 0) return [];
  const workspaceRoot = path.resolve(config.agent.sandbox.root, config.agent.sandbox.workspaceDir);
  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = await realpath(workspaceRoot);
  } catch (error) {
    throw new ServerError(403, "L4_NOT_AUTHORIZED", `Workspace is not available: ${describeError(error)}`);
  }

  const accepted: string[] = [];
  for (const raw of input) {
    const normalized = normalizeSubdir(raw);
    if (!normalized || !isSafeRelativePath(normalized) || hasExcludedSegment(normalized)) {
      throw new ServerError(400, "L4_NOT_AUTHORIZED", `Invalid Workspace subdirectory: ${raw}`);
    }
    const absolute = path.resolve(workspaceRoot, normalized);
    if (absolute === workspaceRoot || !isInsideRoot(workspaceRoot, absolute)) {
      throw new ServerError(400, "L4_NOT_AUTHORIZED", `Subdirectory escapes the Workspace: ${raw}`);
    }
    let info;
    try {
      info = await lstat(absolute);
    } catch (error) {
      throw new ServerError(
        400,
        "L4_NOT_AUTHORIZED",
        `Workspace subdirectory is not available: ${raw} (${describeError(error)})`,
      );
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ServerError(
        400,
        "L4_NOT_AUTHORIZED",
        `Workspace subdirectory is not a real directory: ${raw}`,
      );
    }
    let real: string;
    try {
      real = await realpath(absolute);
    } catch (error) {
      throw new ServerError(400, "L4_NOT_AUTHORIZED", `Cannot resolve ${raw}: ${describeError(error)}`);
    }
    if (!isInsideRoot(realWorkspaceRoot, real)) {
      throw new ServerError(400, "L4_NOT_AUTHORIZED", `Workspace subdirectory resolves outside: ${raw}`);
    }
    accepted.push(normalized);
  }

  const unique = [...new Set(accepted)].sort((left, right) => left.localeCompare(right));
  return unique.filter(
    (candidate) =>
      !unique.some(
        (other) =>
          other !== candidate &&
          isInsideRoot(path.resolve(workspaceRoot, other), path.resolve(workspaceRoot, candidate)),
      ),
  );
}

export function authorizationStatePath(databasePath: string): string {
  return path.join(daemonControlDir(databasePath), "l4-authorization.json");
}

export async function readPersistedAuthorization(
  databasePath: string,
): Promise<PersistedAuthorization | undefined> {
  let raw: string;
  try {
    raw = await readFile(authorizationStatePath(databasePath), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = PersistedAuthorizationSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return { workspaceSubdirs: parsed.data.workspaceSubdirs, updatedAt: parsed.data.updatedAt };
  } catch {
    return undefined;
  }
}

export async function persistAuthorization(
  databasePath: string,
  workspaceSubdirs: readonly string[],
  updatedAt: number,
): Promise<void> {
  await writeFileAtomic(
    authorizationStatePath(databasePath),
    JSON.stringify({ version: 1, workspaceSubdirs, updatedAt }),
  );
}
