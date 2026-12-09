import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileExecutor, Ledger, sha256File } from "../src/index.js";

describe("vault batch transactions", () => {
  let root: string;
  let workspace: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pifv-batch-"));
    workspace = path.join(root, "Workspace");
    await mkdir(workspace);
    ledger = await Ledger.open(":memory:", "node-sqlite");
    executor = new FileExecutor({ ledger, allowedRoots: [root] });
  });

  afterEach(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });

  it("merges, copies, and soft-deletes under one tx and restores all original index rows", async () => {
    const old = path.join(workspace, "Old");
    await mkdir(old);
    const source = path.join(old, "report.md");
    const duplicate = path.join(old, "old.md");
    const library = path.join(workspace, "reference.md");
    await writeFile(source, "report");
    await writeFile(duplicate, "old");
    await writeFile(library, "reference");
    const sha256 = await sha256File(source);
    ledger.recordFile({
      path: source,
      sha256,
      size: 6,
      mime: "text/markdown",
      ext: ".md",
      project: "Reports",
    });
    const original = ledger.findByPath(source);
    const report = path.join(workspace, "Merged", "report.md");
    const copy = path.join(workspace, "Merged", "reference.md");
    const preview = await executor.previewVaultBatch({
      kind: "files",
      actions: [
        { action: "move", sourcePath: source, targetPath: report, reason: "merge" },
        { action: "copy", sourcePath: library, targetPath: copy, reason: "reference" },
        { action: "soft-delete", sourcePath: duplicate, reason: "older version" },
      ],
      cleanupDirs: [old],
    });
    expect(ledger.stats().transactions).toBe(0);
    await expect(stat(path.dirname(report))).rejects.toMatchObject({ code: "ENOENT" });

    const applied = await executor.executeVaultBatch(preview);
    expect(applied.status).toBe("applied");
    expect(applied.operations.map((op) => op.type)).toEqual([
      "mkdir",
      "move",
      "copy",
      "soft-delete",
      "remove-empty-dir",
    ]);
    expect(applied.operations.every((op) => op.status === "done")).toBe(true);
    expect(ledger.stats().transactions).toBe(1);
    expect(ledger.findByPath(source)).toBeUndefined();
    expect(ledger.findByPath(report)?.project).toBe("Reports");
    await expect(stat(old)).rejects.toMatchObject({ code: "ENOENT" });

    const undo = await executor.undo(applied.txId);
    expect(undo.record.status).toBe("undone");
    expect(await readFile(source, "utf8")).toBe("report");
    expect(await readFile(duplicate, "utf8")).toBe("old");
    expect(await readFile(library, "utf8")).toBe("reference");
    expect(undo.trashed).toHaveLength(1);
    expect(await readFile(undo.trashed[0] ?? "", "utf8")).toBe("reference");
    expect(ledger.findByPath(source)).toEqual(original);
    expect(ledger.findByPath(report)).toBeUndefined();
    await expect(stat(path.dirname(report))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls a completed move back when the next journal write fails", async () => {
    const source = path.join(workspace, "old.txt");
    const target = path.join(workspace, "Merged", "new.txt");
    await writeFile(source, "keep");
    const plan = await executor.previewVaultBatch({
      kind: "files",
      actions: [{ action: "move", sourcePath: source, targetPath: target, reason: "merge" }],
      cleanupDirs: [],
    });
    const writeOperation = ledger.updateOperation.bind(ledger);
    const spy = vi.spyOn(ledger, "updateOperation").mockImplementation((txId, seq, update) => {
      if (seq === 1 && update.status === "done") throw new Error("journal write interrupted");
      writeOperation(txId, seq, update);
    });
    try {
      await expect(executor.executeVaultBatch(plan)).rejects.toThrow("journal write interrupted");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(source, "utf8")).toBe("keep");
    await expect(stat(path.dirname(target))).rejects.toMatchObject({ code: "ENOENT" });
    expect(ledger.requireTransaction(plan.record.txId).status).toBe("failed");
    expect(ledger.findByPath(target)).toBeUndefined();
  });

  it("restores a partially undone batch to its applied state if an original path is occupied", async () => {
    const a = path.join(workspace, "a.txt");
    const b = path.join(workspace, "b.txt");
    const aNew = path.join(workspace, "a-new.txt");
    const bNew = path.join(workspace, "b-new.txt");
    await writeFile(a, "a");
    await writeFile(b, "b");
    const plan = await executor.previewVaultBatch({
      kind: "files",
      actions: [
        { action: "rename", sourcePath: a, targetPath: aNew, reason: "rename" },
        { action: "rename", sourcePath: b, targetPath: bNew, reason: "rename" },
      ],
      cleanupDirs: [],
    });
    const { txId } = await executor.executeVaultBatch(plan);
    await writeFile(a, "external");
    await expect(executor.undo(txId)).rejects.toMatchObject({ code: "DEST_EXISTS" });
    expect(await readFile(a, "utf8")).toBe("external");
    expect(await readFile(aNew, "utf8")).toBe("a");
    expect(await readFile(bNew, "utf8")).toBe("b");
    await expect(stat(b)).rejects.toMatchObject({ code: "ENOENT" });
    expect(ledger.requireTransaction(txId).status).toBe("applied");
  });

  it("backs up artifact content and rejects stale approval before overwriting", async () => {
    const targetPath = path.join(workspace, "manifest.csv");
    await writeFile(targetPath, "original");
    const request = { kind: "artifact", artifact: { targetPath, content: "new", reason: "report" } } as const;
    const stale = await executor.previewVaultBatch(request);
    await writeFile(targetPath, "changed");
    await expect(executor.writeArtifact(stale)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    expect(ledger.stats().transactions).toBe(0);

    const staged = await executor.previewVaultBatch(request);
    const { txId, operations } = await executor.writeArtifact(staged);
    const backup = operations[0]?.srcPath ?? "";
    expect(backup).toContain("_Trash");
    expect(await readFile(backup, "utf8")).toBe("changed");
    expect(await readFile(targetPath, "utf8")).toBe("new");
    await executor.undo(txId);
    expect(await readFile(targetPath, "utf8")).toBe("changed");
    expect(ledger.findByPath(targetPath)).toBeUndefined();
  });
});
