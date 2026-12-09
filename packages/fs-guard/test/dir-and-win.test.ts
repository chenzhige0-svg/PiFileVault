import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FileExecutor,
  Ledger,
  closeWindowsHelper,
  initSandbox,
  probeFileLocked,
  testFileLocked,
} from "../src/index.js";

describe("fs-guard directory bundles, duplicate trashing, and Windows lock helper", () => {
  let tempDir: string;
  let root: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-dirwin-"));
    root = path.join(tempDir, "sandbox");
    await initSandbox(root);
    ledger = await Ledger.open(path.join(tempDir, "ledger.db"), "auto");
    executor = new FileExecutor({
      ledger,
      allowedRoots: [root],
      allowedSourceRoots: [root],
      sandboxRoot: root,
    });
  });

  afterEach(async () => {
    closeWindowsHelper();
    ledger.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("executes and undoes an atomic directory move transaction", async () => {
    const folder = path.join(root, "_Inbox_Test", "ExtractedApp");
    await mkdir(path.join(folder, "sub"), { recursive: true });
    await writeFile(path.join(folder, "README.md"), "# Extracted", "utf8");
    await writeFile(path.join(folder, "sub", "data.bin"), "payload", "utf8");

    const dst = path.join(root, "Workspace", "Software", "ExtractedApp");
    const res = await executor.execute({
      sourcePath: folder,
      targetPath: dst,
      strategy: "move",
      entryType: "directory",
      originalName: "ExtractedApp",
    });

    expect(res.targetPath).toBe(dst);
    expect(await readFile(path.join(dst, "sub", "data.bin"), "utf8")).toBe("payload");
    await expect(stat(folder)).rejects.toThrow();

    const undone = await executor.undo(res.record.txId, { reason: "wrong folder" });
    expect(undone.restored).toEqual([folder]);
    expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("# Extracted");
    await expect(stat(dst)).rejects.toThrow();
  });

  it("moves and undoes webpage HTML alongside its _files companion directory", async () => {
    const html = path.join(root, "_Inbox_Test", "Specs.html");
    const comp = path.join(root, "_Inbox_Test", "Specs_files");
    await mkdir(comp, { recursive: true });
    await writeFile(html, "<html><link href='Specs_files/app.css'/></html>", "utf8");
    await writeFile(path.join(comp, "app.css"), "h1{color:red}", "utf8");

    const dstHtml = path.join(root, "Workspace", "Documents", "Specs.html");
    const res = await executor.execute({
      sourcePath: html,
      targetPath: dstHtml,
      strategy: "move",
      entryType: "file",
      companionPaths: [comp],
      originalName: "Specs.html",
    });

    const dstComp = path.join(root, "Workspace", "Documents", "Specs_files");
    expect(res.targetPath).toBe(dstHtml);
    expect(await readFile(path.join(dstComp, "app.css"), "utf8")).toBe("h1{color:red}");
    await expect(stat(html)).rejects.toThrow();
    await expect(stat(comp)).rejects.toThrow();

    const undone = await executor.undo(res.record.txId);
    expect(undone.restored).toContain(comp);
    expect(undone.restored).toContain(html);
    expect(await readFile(path.join(comp, "app.css"), "utf8")).toBe("h1{color:red}");
  });

  it("soft-deletes duplicate files into _Trash and supports undo restoration", async () => {
    const dup = path.join(root, "_Inbox_Test", "duplicate.pdf");
    const existing = path.join(root, "Workspace", "Documents", "original.pdf");
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(dup, "same bytes", "utf8");
    await writeFile(existing, "same bytes", "utf8");

    const res = await executor.trashDuplicate({
      sourcePath: dup,
      existingPath: existing,
      sha256: "a".repeat(64),
      sourceId: "l1-test",
    });
    expect(res.targetPath).toContain(path.join(root, "_Trash"));
    expect(res.targetPath).toBeTruthy();
    if (res.targetPath) {
      expect(await readFile(res.targetPath, "utf8")).toBe("same bytes");
    }
    await expect(stat(dup)).rejects.toThrow();

    const undone = await executor.undo(res.record.txId);
    expect(undone.restored).toEqual([dup]);
    expect(await readFile(dup, "utf8")).toBe("same bytes");
  });

  it("treats read-only files as unlocked and reuses persistent Windows helper cleanly", async () => {
    const file = path.join(root, "_Inbox_Test", "readonly-check.txt");
    await writeFile(file, "immutable", "utf8");
    await chmod(file, 0o444);
    try {
      expect(await probeFileLocked(file)).toBe(false);
      if (process.platform === "win32") {
        expect(await testFileLocked(file)).toBe(false);
        expect(await testFileLocked(file)).toBe(false);
      }
    } finally {
      await chmod(file, 0o644);
    }
  }, 25_000);
});
