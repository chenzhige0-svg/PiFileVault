import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { isInsideRoot } from "@pifv/shared";

import { FsGuardError } from "./errors.js";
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
