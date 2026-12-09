import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { FsGuardError } from "./errors.js";
import { sha256File } from "./hash.js";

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

export interface DirectoryTreeEntry {
  kind: "dir" | "file";
  relativePath: string;
  absolutePath: string;
  size: number;
  sha256?: string;
}

export async function scanDirectoryTree(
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
