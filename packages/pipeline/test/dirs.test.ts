import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { listExistingDirs } from "../src/dirs.js";

describe("workspace directory map", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("scans only Workspace and attaches counts and representative samples", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-dirs-"));
    const workspace = path.join(tempDir, "Workspace");
    const pdfDir = path.join(workspace, "Documents", "PDF");
    const textDir = path.join(workspace, "Documents", "Text");
    await mkdir(pdfDir, { recursive: true });
    await mkdir(textDir, { recursive: true });
    await mkdir(path.join(workspace, "Empty"), { recursive: true });
    await mkdir(path.join(tempDir, "_Review"), { recursive: true });
    await mkdir(path.join(tempDir, "_Trash"), { recursive: true });

    await writeFile(path.join(pdfDir, "invoice.pdf"), "invoice");
    await writeFile(path.join(pdfDir, "manual.pdf"), "manual");
    await writeFile(path.join(pdfDir, "notes.txt"), "notes");
    await writeFile(path.join(pdfDir, ".hidden"), "hidden");
    await writeFile(path.join(textDir, "todo.md"), "todo");
    await writeFile(path.join(tempDir, "_Review", "quarantine.pdf"), "quarantine");

    const dirs = await listExistingDirs(tempDir, {
      workspaceDir: "Workspace",
      maxDepth: 3,
      maxSamples: 2,
    });
    const paths = dirs.map((directory) => directory.path).sort();

    expect(paths).toEqual(
      [
        "Workspace",
        "Workspace/Documents",
        "Workspace/Documents/PDF",
        "Workspace/Documents/Text",
        "Workspace/Empty",
      ].sort(),
    );
    expect(paths).not.toContain("_Review");
    expect(paths).not.toContain("_Trash");

    const pdf = dirs.find((directory) => directory.path === "Workspace/Documents/PDF");
    expect(pdf).toMatchObject({
      fileCount: 3,
      sampleFiles: ["invoice.pdf", "notes.txt"],
    });
    expect(dirs.find((directory) => directory.path === "Workspace/Documents/Text")?.sampleFiles).toEqual([
      "todo.md",
    ]);
    expect(dirs.find((directory) => directory.path === "Workspace/Empty")).toMatchObject({
      fileCount: 0,
      sampleFiles: [],
    });
  });

  it("respects maxDepth instead of walking the whole tree", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-dirs-"));
    const workspace = path.join(tempDir, "Workspace");
    await mkdir(path.join(workspace, "Documents", "PDF", "Archive"), { recursive: true });
    await writeFile(path.join(workspace, "Documents", "PDF", "Archive", "old.pdf"), "old");

    const dirs = await listExistingDirs(tempDir, {
      workspaceDir: "Workspace",
      maxDepth: 2,
    });

    expect(dirs.map((directory) => directory.path)).toEqual(["Workspace", "Workspace/Documents"]);
  });
});
