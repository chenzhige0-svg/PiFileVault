import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileExecutor, Ledger } from "../src/index.js";

describe("project contract vault batches", () => {
  let root: string;
  let workspace: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pifv-project-batch-"));
    workspace = path.join(root, "Workspace");
    await mkdir(workspace);
    ledger = await Ledger.open(":memory:", "node-sqlite");
    executor = new FileExecutor({ ledger, allowedRoots: [root] });
  });

  afterEach(async () => {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });

  it("creates parent-first directories plus multiple artifacts in one transaction", async () => {
    const target = path.join(workspace, "Media", "批量视频下载");
    const plan = await executor.previewVaultBatch({
      kind: "artifact",
      directories: [path.join(target, "成品"), target, path.join(target, "脚本")],
      artifacts: [
        { targetPath: path.join(target, "契约.json"), content: '{"v":1}\n', reason: "contract" },
        { targetPath: path.join(target, "README.md"), content: "# 批量视频下载\n", reason: "readme" },
        {
          targetPath: path.join(workspace, ".pifv-libraries", "lib_000000000000", "rules", "v1.json"),
          content: '{"version":1}\n',
          reason: "rules snapshot",
        },
      ],
      meta: {
        sourceId: "library:lib_000000000000",
        notes: "pifv-library:lib_000000000000:create",
        contractVersion: 1,
        contractSha256: "a".repeat(64),
      },
    });
    const types = plan.record.operations.map((operation) => operation.type);
    expect(types.slice(0, 4)).toEqual(["mkdir", "mkdir", "mkdir", "mkdir"]);
    expect(plan.record.notes).toContain("contractVersion=1");
    expect(plan.record.notes).toContain(`contractSha256=${"a".repeat(64)}`);

    const applied = await executor.executeVaultBatch(plan);
    expect(applied.status).toBe("applied");
    expect(await readFile(path.join(target, "README.md"), "utf8")).toBe("# 批量视频下载\n");
    expect((await stat(path.join(target, "脚本"))).isDirectory()).toBe(true);

    await executor.undo(applied.txId);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects out-of-workspace and reserved library directories", async () => {
    await expect(
      executor.previewVaultBatch({
        kind: "artifact",
        directories: [path.join(root, "outside-dir")],
        artifacts: [{ targetPath: path.join(workspace, "a.json"), content: "{}\n", reason: "artifact" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });

    await expect(
      executor.previewVaultBatch({
        kind: "artifact",
        directories: [path.join(workspace, ".pifv-libraries", "lib_000000000000")],
        artifacts: [{ targetPath: path.join(workspace, "a.json"), content: "{}\n", reason: "artifact" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_PATH" });
  });

  it("keeps a non-empty directory in place during undo instead of deleting user data", async () => {
    const target = path.join(workspace, "Media", "keep");
    const plan = await executor.previewVaultBatch({
      kind: "artifact",
      directories: [target],
      artifacts: [{ targetPath: path.join(target, "契约.json"), content: "{}\n", reason: "contract" }],
    });
    const applied = await executor.executeVaultBatch(plan);
    await writeFile(path.join(target, "user-note.txt"), "keep me", "utf8");

    await executor.undo(applied.txId);
    expect(await readFile(path.join(target, "user-note.txt"), "utf8")).toBe("keep me");
    await expect(stat(path.join(target, "契约.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls every artifact back when the journal write fails midway", async () => {
    const target = path.join(workspace, "Media", "rollback");
    const plan = await executor.previewVaultBatch({
      kind: "artifact",
      directories: [target],
      artifacts: [
        { targetPath: path.join(target, "契约.json"), content: "{}\n", reason: "contract" },
        { targetPath: path.join(target, "README.md"), content: "# x\n", reason: "readme" },
      ],
    });
    const writeOperation = ledger.updateOperation.bind(ledger);
    const spy = vi.spyOn(ledger, "updateOperation").mockImplementation((txId, seq, update) => {
      if (seq === 2 && update.status === "done") throw new Error("journal write interrupted");
      writeOperation(txId, seq, update);
    });
    try {
      await expect(executor.executeVaultBatch(plan)).rejects.toThrow("journal write interrupted");
    } finally {
      spy.mockRestore();
    }
    await expect(stat(path.join(target, "契约.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(target, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(ledger.requireTransaction(plan.record.txId).status).toBe("failed");
  });
});
