import { randomBytes } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "./atomic-write.js";
import { daemonControlDir } from "./daemon-control.js";

export type ApiTokenSource = "explicit" | "env" | "file" | "generated";

export interface ResolvedApiToken {
  token: string;
  source: ApiTokenSource;
  path: string;
}

export interface ResolveApiTokenOptions {
  databasePath: string;
  /** CLI --token; wins over the environment and the persisted file. */
  token?: string;
  /** Defaults to PIFV_API_TOKEN. */
  envToken?: string;
  generate?: () => string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Persisted bearer token beside the ledger, not inside the sandbox. */
export function apiTokenPath(databasePath: string): string {
  return path.join(daemonControlDir(databasePath), "api-token");
}

async function readTokenFile(file: string): Promise<string | undefined> {
  try {
    return nonEmpty(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

async function enforceTokenMode(file: string): Promise<void> {
  try {
    await chmod(file, 0o600);
  } catch (error) {
    // Windows ignores POSIX mode bits; a failure there must not block startup.
    if (process.platform !== "win32") throw error;
  }
}

/**
 * Writes the first token with an exclusive create so two racing starts cannot
 * end up with different credentials. An existing file always wins.
 */
async function persistOrReadToken(file: string, candidate: string): Promise<string> {
  try {
    await writeFileAtomic(file, `${candidate}\n`, undefined, { exclusive: true, mode: 0o600 });
    return candidate;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    const existing = await readTokenFile(file);
    if (existing) return existing;
    // An empty leftover file is unusable; replace it with the candidate.
    await writeFileAtomic(file, `${candidate}\n`, undefined, { mode: 0o600 });
    return candidate;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Resolves the API bearer token in priority order:
 * CLI token > PIFV_API_TOKEN > data/runtime/api-token > generated once.
 *
 * The file is created with mode 0600 so a restart keeps the same credential
 * instead of forcing every browser tab to paste a new one.
 */
export async function resolveApiToken(options: ResolveApiTokenOptions): Promise<ResolvedApiToken> {
  const file = apiTokenPath(options.databasePath);
  const explicit = nonEmpty(options.token);
  if (explicit) return { token: explicit, source: "explicit", path: file };

  const fromEnv = nonEmpty(options.envToken ?? process.env.PIFV_API_TOKEN);
  if (fromEnv) return { token: fromEnv, source: "env", path: file };

  const stored = await readTokenFile(file);
  if (stored) {
    await enforceTokenMode(file);
    return { token: stored, source: "file", path: file };
  }

  const generated = (options.generate ?? (() => randomBytes(32).toString("hex")))();
  const token = await persistOrReadToken(file, generated);
  await enforceTokenMode(file);
  return { token, source: "generated", path: file };
}
