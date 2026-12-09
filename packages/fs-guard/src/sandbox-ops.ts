import { constants } from "node:fs";
import { copyFile, lstat, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { isInsideRoot, isSafeRelativePath } from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import { sha256File } from "./hash.js";
import { assertInsideRoots, assertNoSymlinkEscape, pathExists } from "./paths.js";

export interface TrashObservationManifestInput {
  sandboxRoot: string;
  trashRoot: string;
  observationDir: string;
  manifestJson: string;
}

/** Validates and writes a cache-observation manifest inside `_Trash`. */
export async function writeTrashObservationManifest(input: TrashObservationManifestInput): Promise<string> {
  const sandboxRoot = path.resolve(input.sandboxRoot);
  const trashRoot = assertInsideRoots(input.trashRoot, [sandboxRoot], "trashRoot");
  const observationDir = assertInsideRoots(input.observationDir, [trashRoot], "observationDir");
  if (path.resolve(observationDir) === path.resolve(trashRoot)) {
    throw new FsGuardError("INVALID_PATH", "observationDir cannot equal trashRoot");
  }
  await assertNoSymlinkEscape(observationDir, sandboxRoot);
  await mkdir(observationDir, { recursive: true });
  const manifestPath = path.join(observationDir, "manifest.json");
  await writeFile(manifestPath, input.manifestJson, "utf8");
  return manifestPath;
}

export interface RemoveTrashObservationDirInput {
  sandboxRoot: string;
  trashRoot: string;
  observationDir: string;
}

/** Validates and removes one observation staging directory inside `_Trash`. */
export async function removeTrashObservationDir(input: RemoveTrashObservationDirInput): Promise<void> {
  const sandboxRoot = path.resolve(input.sandboxRoot);
  const trashRoot = assertInsideRoots(input.trashRoot, [sandboxRoot], "trashRoot");
  const observationDir = assertInsideRoots(input.observationDir, [trashRoot], "observationDir");
  if (
    path.resolve(observationDir) === path.resolve(trashRoot) ||
    !isInsideRoot(sandboxRoot, observationDir)
  ) {
    throw new FsGuardError("INVALID_PATH", `Refusing to remove protected root path: ${observationDir}`);
  }
  if (await pathExists(observationDir)) {
    await assertNoSymlinkEscape(observationDir, sandboxRoot);
  }
  await rm(observationDir, { recursive: true, force: true });
}

export interface SandboxFixtureFileSpec {
  relativePath: string;
  content: string;
  mtimeMs: number;
}

export interface WriteSandboxFixtureTreeInput {
  sandboxRoot: string;
  fixturesRoot: string;
  root: string;
  force?: boolean;
  files: ReadonlyArray<SandboxFixtureFileSpec>;
}

/** Materializes deterministic fixture files inside `<sandbox>/_Fixtures` for L2/smoke tests. */
export async function writeSandboxFixtureTree(input: WriteSandboxFixtureTreeInput): Promise<string[]> {
  const sandboxRoot = path.resolve(input.sandboxRoot);
  const fixturesRoot = assertInsideRoots(input.fixturesRoot, [sandboxRoot], "fixturesRoot");
  const root = assertInsideRoots(input.root, [fixturesRoot], "fixtureRoot");
  if (path.resolve(root) === path.resolve(sandboxRoot) || path.resolve(root) === path.resolve(fixturesRoot)) {
    throw new FsGuardError("INVALID_PATH", `Refusing to overwrite protected root: ${root}`);
  }
  await assertNoSymlinkEscape(root, sandboxRoot);
  if (input.force) {
    await rm(root, { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true });

  const written: string[] = [];
  for (const file of input.files) {
    const filePath = assertInsideRoots(
      path.join(root, file.relativePath.replace(/\\/g, "/")),
      [root],
      "fixtureFile",
    );
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, file.content, "utf8");
    const mtime = new Date(file.mtimeMs);
    await utimes(filePath, mtime, mtime);
    written.push(filePath);
  }
  return written;
}

export interface CopyReadOnlyFileInput {
  sandboxRoot: string;
  /** Mirror root inside the sandbox, e.g. `<run>/mirror/wechat`. */
  destinationRoot: string;
  /** Existing user file. It is opened read-only and never changed. */
  sourcePath: string;
  /** Local dirs are not glob-safe, so the caller passes a validated relative path. */
  relativePath: string;
}

export interface CopyReadOnlyFileResult {
  destination: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

/**
 * One-way sampling copy: reads a regular user file, writes it below the
 * sandbox mirror root, preserves mtime and returns the destination hash. The
 * source is never renamed, deleted or written. Symlinks are rejected so a
 * junction cannot smuggle another tree into the mirror.
 */
export async function copyReadOnlyFile(input: CopyReadOnlyFileInput): Promise<CopyReadOnlyFileResult> {
  const sandboxRoot = path.resolve(input.sandboxRoot);
  const destinationRoot = assertInsideRoots(input.destinationRoot, [sandboxRoot], "destinationRoot");
  const relative = input.relativePath.replace(/\\/g, "/");
  if (!isSafeRelativePath(relative)) {
    throw new FsGuardError("INVALID_PATH", `Unsafe mirror relative path: ${input.relativePath}`);
  }
  const source = path.resolve(input.sourcePath);
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new FsGuardError("INVALID_PATH", `Sampling source is not a regular file: ${source}`);
  }
  const destination = assertInsideRoots(
    path.join(destinationRoot, relative),
    [destinationRoot],
    "mirrorFile",
  );
  await assertNoSymlinkEscape(destinationRoot, sandboxRoot);
  await mkdir(path.dirname(destination), { recursive: true });
  await assertNoSymlinkEscape(path.dirname(destination), sandboxRoot);
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const mtime = new Date(info.mtimeMs);
  await utimes(destination, mtime, mtime);
  return {
    destination,
    size: info.size,
    mtimeMs: info.mtimeMs,
    sha256: await sha256File(destination),
  };
}
