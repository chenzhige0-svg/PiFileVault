import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { errorCode, FsGuardError } from "./errors.js";
import { sha256File } from "./hash.js";
import { pathExists, uniqueDestinationPath, uniqueDirectoryDestinationPath } from "./paths.js";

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
  /** Set when a hardlink request degraded to a verified copy. */
  fallback?: "copy";
}

export interface MoveOptions {
  /** false is used by undo: an existing original path is a hard error. */
  allowCollisionSuffix?: boolean;
}

export interface HardlinkOptions {
  /**
   * `copy` turns an EXDEV (Windows C:/D:) or unsupported-link failure into a
   * verified copy. `fail` (default) keeps the operation honest.
   */
  fallback?: "fail" | "copy";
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
  let destination = allowCollisionSuffix
    ? await uniqueDestinationPath(desiredPath)
    : path.resolve(desiredPath);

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
  options: HardlinkOptions = {},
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
      const code = errorCode(error);
      const linkUnavailable =
        code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EMLINK";
      if (linkUnavailable && options.fallback === "copy") {
        return {
          ...(await copyFileVerified(sourcePath, destination, expectedHash)),
          fallback: "copy",
        };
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
    throw new FsGuardError("SOURCE_NOT_FOUND", `Source file does not exist: ${filePath}`, {
      cause: String(cause),
    });
  }
  if (!info.isFile()) {
    throw new FsGuardError("NOT_A_FILE", `Only regular files are supported in Phase 0: ${filePath}`);
  }
  return info;
}

export async function ensureDirectory(dirPath: string): Promise<Stats> {
  let info;
  try {
    info = await lstat(dirPath);
  } catch (cause) {
    throw new FsGuardError("SOURCE_NOT_FOUND", `Source directory does not exist: ${dirPath}`, {
      cause: String(cause),
    });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new FsGuardError("INVALID_PATH", `Source is not a regular directory: ${dirPath}`);
  }
  return info;
}

export interface DirectoryManifest {
  digest: string;
  totalBytes: number;
  fileCount: number;
}

interface DirectoryTreeEntry {
  kind: "dir" | "file";
  relativePath: string;
  absolutePath: string;
  size: number;
  sha256?: string;
}

async function scanDirectoryTree(
  rootDir: string,
): Promise<{ entries: DirectoryTreeEntry[]; manifest: DirectoryManifest }> {
  const resolved = path.resolve(rootDir);
  await ensureDirectory(resolved);
  const entries: DirectoryTreeEntry[] = [];
  const hash = createHash("sha256");
  let totalBytes = 0;
  let fileCount = 0;

  async function walk(currentDir: string): Promise<void> {
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    for (const entry of dirEntries) {
      const absolutePath = path.join(currentDir, entry.name);
      const relPosix = path.relative(resolved, absolutePath).replace(/\\/g, "/");
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) {
        throw new FsGuardError(
          "PATH_OUTSIDE_SANDBOX",
          `Refusing directory operation containing symlink: ${absolutePath}`,
        );
      }
      if (info.isDirectory()) {
        hash.update(`D ${relPosix}\n`);
        entries.push({ kind: "dir", relativePath: relPosix, absolutePath, size: 0 });
        await walk(absolutePath);
      } else if (info.isFile()) {
        const fileHash = await sha256File(absolutePath);
        hash.update(`F ${relPosix} ${info.size} ${fileHash}\n`);
        totalBytes += info.size;
        fileCount += 1;
        entries.push({
          kind: "file",
          relativePath: relPosix,
          absolutePath,
          size: info.size,
          sha256: fileHash,
        });
      }
    }
  }

  await walk(resolved);
  return {
    entries,
    manifest: { digest: hash.digest("hex"), totalBytes, fileCount },
  };
}

export async function computeDirectoryManifestDigest(dirPath: string): Promise<DirectoryManifest> {
  const { manifest } = await scanDirectoryTree(dirPath);
  return manifest;
}

async function copyDirectoryContents(entries: DirectoryTreeEntry[], destinationRoot: string): Promise<void> {
  for (const entry of entries) {
    const targetPath = path.join(destinationRoot, ...entry.relativePath.split("/"));
    if (entry.kind === "dir") {
      await mkdir(targetPath, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(targetPath), { recursive: true });
    await retry(() => copyFile(entry.absolutePath, targetPath, constants.COPYFILE_EXCL));
    if (entry.sha256) {
      await assertHash(targetPath, entry.sha256, "Copied directory entry");
    }
  }
}

export async function copyDirectoryVerified(
  sourceDir: string,
  desiredDir: string,
  expectedDigest?: string,
  allowCollisionSuffix = true,
): Promise<VerifiedWriteResult> {
  const { entries, manifest } = await scanDirectoryTree(sourceDir);
  if (expectedDigest && manifest.digest !== expectedDigest) {
    throw new FsGuardError(
      "HASH_MISMATCH",
      `Source directory changed before copy: ${sourceDir} (expected ${expectedDigest}, got ${manifest.digest})`,
    );
  }
  let destination = allowCollisionSuffix
    ? await uniqueDirectoryDestinationPath(desiredDir)
    : path.resolve(desiredDir);

  for (let attempt = 0; attempt < 64; attempt += 1) {
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      await mkdir(destination, { recursive: false });
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        if (!allowCollisionSuffix) {
          throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${destination}`);
        }
        destination = await uniqueDirectoryDestinationPath(desiredDir);
        continue;
      }
      throw new FsGuardError("OP_FAILED", `Could not create directory ${destination}: ${String(error)}`);
    }

    try {
      await copyDirectoryContents(entries, destination);
      const actual = await computeDirectoryManifestDigest(destination);
      if (actual.digest !== manifest.digest) {
        throw new FsGuardError("HASH_MISMATCH", `Directory copy verification failed for ${destination}`, {
          expected: manifest.digest,
          actual: actual.digest,
        });
      }
      return { dstPath: destination, hash: actual.digest };
    } catch (error) {
      await rm(destination, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination directory for ${desiredDir}`);
}

export async function moveDirectoryVerified(
  sourceDir: string,
  desiredDir: string,
  expectedDigest?: string,
  options: MoveOptions = {},
): Promise<VerifiedWriteResult> {
  const allowSuffix = options.allowCollisionSuffix ?? true;
  const manifest = await computeDirectoryManifestDigest(sourceDir);
  const expected = expectedDigest ?? manifest.digest;
  if (manifest.digest !== expected) {
    throw new FsGuardError(
      "HASH_MISMATCH",
      `Source directory changed before move: ${sourceDir} (expected ${expected}, got ${manifest.digest})`,
    );
  }

  let destination = allowSuffix ? await uniqueDirectoryDestinationPath(desiredDir) : path.resolve(desiredDir);

  for (let attempt = 0; attempt < 64; attempt += 1) {
    await mkdir(path.dirname(destination), { recursive: true });
    if (await pathExists(destination)) {
      if (!allowSuffix) {
        throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${destination}`);
      }
      destination = await uniqueDirectoryDestinationPath(desiredDir);
      continue;
    }

    try {
      await retry(() => rename(sourceDir, destination));
      const verified = await computeDirectoryManifestDigest(destination);
      if (verified.digest !== expected) {
        throw new FsGuardError("HASH_MISMATCH", `Moved directory verification failed for ${destination}`, {
          expected,
          actual: verified.digest,
        });
      }
      return { dstPath: destination, hash: verified.digest };
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST" || code === "ENOTEMPTY") {
        if (!allowSuffix) {
          throw new FsGuardError("DEST_EXISTS", `Refusing to overwrite ${destination}`);
        }
        destination = await uniqueDirectoryDestinationPath(desiredDir);
        continue;
      }
      if (code === "EXDEV" || code === "EPERM" || code === "EACCES") {
        const copied = await copyDirectoryVerified(sourceDir, destination, expected, allowSuffix);
        try {
          await retry(() => rm(sourceDir, { recursive: true, force: true }));
        } catch (rmError) {
          await rm(copied.dstPath, { recursive: true, force: true }).catch(() => undefined);
          throw new FsGuardError(
            "FILE_LOCKED",
            `Copied directory to ${copied.dstPath} but could not remove source ${sourceDir}: ${String(rmError)}`,
          );
        }
        return copied;
      }
      if (error instanceof FsGuardError) throw error;
      throw new FsGuardError("OP_FAILED", `Directory move failed for ${sourceDir}: ${String(error)}`);
    }
  }

  throw new FsGuardError("DEST_EXISTS", `Could not allocate a destination directory for ${desiredDir}`);
}
