import { constants, type Stats } from "node:fs";
import { copyFile, link, mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { errorCode, FsGuardError } from "./errors.js";
import { sha256File } from "./hash.js";
import { pathExists, uniqueDestinationPath } from "./paths.js";

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retry<T>(operation: () => Promise<T>, attempts = 4, delayMs = 150): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const code = errorCode(error);
      if (!code || !RETRYABLE.has(code) || attempt === attempts - 1) throw error;
      await sleep(delayMs * (attempt + 1));
    }
  }
  throw lastError;
}

export interface VerifiedWriteResult {
  dstPath: string;
  hash: string;
}

export interface MoveOptions {
  /** false is used by undo: an existing original path is a hard error. */
  allowCollisionSuffix?: boolean;
}

async function assertHash(filePath: string, expected: string, label: string): Promise<void> {
  const actual = await sha256File(filePath);
  if (actual !== expected) {
    throw new FsGuardError("HASH_MISMATCH", `${label} hash mismatch: expected ${expected}, got ${actual}`, {
      filePath,
      expected,
      actual,
    });
  }
}

/**
 * Same-volume move uses link + unlink so destination creation is atomic and can
 * never overwrite an existing file. Cross-volume moves copy with COPYFILE_EXCL,
 * verify SHA-256, and only then remove the source.
 */
export async function moveFileVerified(
  sourcePath: string,
  desiredPath: string,
  expectedHash: string,
  options: MoveOptions = {},
): Promise<VerifiedWriteResult> {
  const allowSuffix = options.allowCollisionSuffix ?? true;
  let destination = allowSuffix ? await uniqueDestinationPath(desiredPath) : path.resolve(desiredPath);

  for (let attempt = 0; attempt < 64; attempt += 1) {
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      await retry(() => link(sourcePath, destination));
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") {
        if (!allowSuffix) {
          throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${destination}`);
        }
        destination = await uniqueDestinationPath(desiredPath);
        continue;
      }
      if (code === "EXDEV") {
        return moveAcrossDevices(sourcePath, destination, expectedHash, allowSuffix);
      }
      if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EMLINK") {
        return moveByRename(sourcePath, destination, expectedHash, desiredPath, allowSuffix);
      }
      throw new FsGuardError("OP_FAILED", `Could not create destination ${destination}: ${String(error)}`);
    }

    try {
      await retry(() => unlink(sourcePath));
    } catch (error) {
      // Never leave a duplicate behind if the source could not be removed.
      await unlink(destination).catch(() => undefined);
      throw new FsGuardError(
        "FILE_LOCKED",
        `Copied to ${destination} but could not remove the source ${sourcePath}: ${String(error)}`,
      );
    }

    await assertHash(destination, expectedHash, "Moved file");
    return { dstPath: destination, hash: expectedHash };
  }

  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination for ${desiredPath}`);
}

async function moveByRename(
  sourcePath: string,
  destination: string,
  expectedHash: string,
  desiredPath: string,
  allowSuffix: boolean,
): Promise<VerifiedWriteResult> {
  let target = destination;
  for (let attempt = 0; attempt < 64; attempt += 1) {
    if (await pathExists(target)) {
      if (!allowSuffix) throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${target}`);
      target = await uniqueDestinationPath(desiredPath);
      continue;
    }
    try {
      await retry(() => rename(sourcePath, target));
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
        if (await pathExists(target)) {
          if (!allowSuffix) throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${target}`);
          target = await uniqueDestinationPath(desiredPath);
          continue;
        }
      }
      if (code === "EXDEV") {
        return moveAcrossDevices(sourcePath, target, expectedHash, allowSuffix);
      }
      throw new FsGuardError("OP_FAILED", `Rename failed for ${sourcePath}: ${String(error)}`);
    }
    await assertHash(target, expectedHash, "Moved file");
    return { dstPath: target, hash: expectedHash };
  }
  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination for ${desiredPath}`);
}

async function moveAcrossDevices(
  sourcePath: string,
  destination: string,
  expectedHash: string,
  allowSuffix: boolean,
): Promise<VerifiedWriteResult> {
  const copied = await copyFileVerified(sourcePath, destination, expectedHash, allowSuffix);
  try {
    await retry(() => unlink(sourcePath));
  } catch (error) {
    await unlink(copied.dstPath).catch(() => undefined);
    throw new FsGuardError(
      "FILE_LOCKED",
      `Cross-volume copy succeeded but the source is still locked: ${sourcePath}: ${String(error)}`,
    );
  }
  return copied;
}

export async function copyFileVerified(
  sourcePath: string,
  desiredPath: string,
  expectedHash: string,
  allowCollisionSuffix = true,
): Promise<VerifiedWriteResult> {
  let destination = allowCollisionSuffix ? await uniqueDestinationPath(desiredPath) : path.resolve(desiredPath);

  for (let attempt = 0; attempt < 64; attempt += 1) {
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      await retry(() => copyFile(sourcePath, destination, constants.COPYFILE_EXCL));
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        if (!allowCollisionSuffix) {
          throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${destination}`);
        }
        destination = await uniqueDestinationPath(desiredPath);
        continue;
      }
      throw new FsGuardError("OP_FAILED", `Copy failed for ${sourcePath}: ${String(error)}`);
    }

    const actual = await sha256File(destination);
    if (actual !== expectedHash) {
      await unlink(destination).catch(() => undefined);
      throw new FsGuardError("HASH_MISMATCH", `Copy verification failed for ${destination}`, {
        expected: expectedHash,
        actual,
      });
    }
    return { dstPath: destination, hash: actual };
  }

  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination for ${desiredPath}`);
}

export async function hardlinkFileVerified(
  sourcePath: string,
  desiredPath: string,
  expectedHash: string,
): Promise<VerifiedWriteResult> {
  let destination = await uniqueDestinationPath(desiredPath);
  for (let attempt = 0; attempt < 64; attempt += 1) {
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      await retry(() => link(sourcePath, destination));
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        destination = await uniqueDestinationPath(desiredPath);
        continue;
      }
      throw new FsGuardError(
        "OP_FAILED",
        `Hardlink failed (source and sandbox may be on different volumes): ${String(error)}`,
      );
    }
    await assertHash(destination, expectedHash, "Hardlinked file");
    return { dstPath: destination, hash: expectedHash };
  }
  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination for ${desiredPath}`);
}

export async function ensureFile(filePath: string): Promise<Stats> {
  let info;
  try {
    info = await stat(filePath);
  } catch (cause) {
    throw new FsGuardError("SOURCE_NOT_FOUND", `Source file does not exist: ${filePath}`, { cause: String(cause) });
  }
  if (!info.isFile()) {
    throw new FsGuardError("NOT_A_FILE", `Only regular files are supported in Phase 0: ${filePath}`);
  }
  return info;
}
