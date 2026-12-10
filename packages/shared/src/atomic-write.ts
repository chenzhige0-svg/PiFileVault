import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ignoreExpectedError } from "./async.js";

/**
 * Writes a UTF-8 file via temp file + optional verification + atomic rename.
 * Registered exception to `pifv/no-raw-fs-mutation` for configuration, skill,
 * OpenAPI export, and plan cache persistence.
 */
export async function writeFileAtomic(
  file: string,
  content: string,
  verify?: (readBack: string) => void,
  options: { exclusive?: boolean; mode?: number } = {},
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, content, {
      encoding: "utf8",
      flag: "wx",
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    });
    const readBack = await readFile(temporary, "utf8");
    if (readBack !== content) {
      throw new Error(`Atomic write verification failed: content mismatch after write (${file})`);
    }
    verify?.(readBack);
    if (options.exclusive) {
      await link(temporary, file);
      await rm(temporary).catch(ignoreExpectedError);
    } else {
      await rename(temporary, file);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(ignoreExpectedError);
    throw error;
  }
}

/** Synchronous atomic UTF-8 file write via temp file + rename. */
export function writeFileAtomicSync(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      ignoreExpectedError(cleanupError);
    }
    throw error;
  }
}

/** Writes a UTF-8 file directly after ensuring its parent directory exists. */
export async function writeTextFile(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

/**
 * Moves an application-state file (Copilot session JSON, transcript) after
 * ensuring the target directory exists. User and sandbox files still go
 * through @pifv/fs-guard.
 */
export async function moveFileAtomic(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  await rename(from, to);
}
