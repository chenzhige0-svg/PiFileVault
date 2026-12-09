import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_WORKSPACE_SKELETON } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FsGuardError, FileExecutor, Ledger, assertInsideRoots, initSandbox } from "../src/index.js";

async function expectGuardError(promise: () => unknown, code: string): Promise<void> {
  try {
    await promise();
    throw new Error("expected a FsGuardError");
  } catch (error) {
    expect(error).toBeInstanceOf(FsGuardError);
    expect((error as FsGuardError).code).toBe(code);
  }
}

describe("fs-guard path sandbox", () => {
  let tempDir: string;
  let root: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-guard-"));
    root = path.join(tempDir, "sandbox");
    await initSandbox(root);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts paths inside an allowed root", () => {
    const inside = path.join(root, "Workspace", "a.txt");
    expect(assertInsideRoots(inside, [root])).toBe(inside);
  });

  it("rejects paths outside every allowed root", async () => {
    await expectGuardError(
      () => assertInsideRoots(path.join(tempDir, "outside.txt"), [root]),
      "PATH_OUTSIDE_SANDBOX",
    );
  });

  it("rejects .. traversal before resolution, even when it would stay inside", async () => {
    await expectGuardError(
      () => assertInsideRoots(`${root}${path.sep}..${path.sep}outside.txt`, [root]),
      "PATH_OUTSIDE_SANDBOX",
    );
    await expectGuardError(
      () => assertInsideRoots(`${root}${path.sep}Workspace${path.sep}..${path.sep}escape.txt`, [root]),
      "PATH_OUTSIDE_SANDBOX",
    );
  });

  it("creates the sandbox directories and the canonical Workspace skeleton", async () => {
    for (const name of ["_Inbox_Test", "_Review", "_Trash", "Workspace"]) {
      expect((await stat(path.join(root, name))).isDirectory()).toBe(true);
    }
    for (const relative of DEFAULT_WORKSPACE_SKELETON) {
      expect((await stat(path.join(root, "Workspace", ...relative.split("/")))).isDirectory(), relative).toBe(
        true,
      );
    }
  });

  it("refuses the user Desktop as a sandbox root", async () => {
    await expectGuardError(() => initSandbox(path.join(os.homedir(), "Desktop")), "UNSAFE_SANDBOX_ROOT");
  });
});

describe("fs-guard executor", () => {
  let tempDir: string;
  let root: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-exec-"));
    root = path.join(tempDir, "sandbox");
    await initSandbox(root);
    ledger = await Ledger.open(path.join(tempDir, "ledger.db"), "auto");
    executor = new FileExecutor({ ledger, allowedRoots: [root], allowedSourceRoots: [root] });
  });

  afterEach(async () => {
    ledger.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("produces a plan with no filesystem or ledger side effects in dry-run", async () => {
    const source = path.join(root, "_Inbox_Test", "report.txt");
    const target = path.join(root, "Workspace", "Documents", "Text", "report.txt");
    await writeFile(source, "dry-run content", "utf8");

    const result = await executor.execute({
      sourcePath: source,
      targetPath: target,
      strategy: "move",
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.record.status).toBe("planned");
    expect(result.targetPath).toBe(target);
    expect((await readFile(source, "utf8")).length).toBeGreaterThan(0);
    await expect(stat(target)).rejects.toThrow();
    expect(ledger.stats().transactions).toBe(0);
  });

  it("moves a file and appends a suffix instead of overwriting a collision", async () => {
    const source = path.join(root, "_Inbox_Test", "report.txt");
    const target = path.join(root, "Workspace", "Documents", "Text", "report.txt");

    await writeFile(source, "first", "utf8");
    const first = await executor.execute({ sourcePath: source, targetPath: target, strategy: "move" });
    expect(first.record.status).toBe("applied");
    await expect(stat(source)).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("first");

    await writeFile(source, "second", "utf8");
    const second = await executor.execute({ sourcePath: source, targetPath: target, strategy: "move" });
    expect(second.targetPath).toBe(path.join(root, "Workspace", "Documents", "Text", "report (1).txt"));
    expect(await readFile(target, "utf8")).toBe("first");
    expect(await readFile(second.targetPath as string, "utf8")).toBe("second");
    expect(ledger.stats().transactions).toBe(2);
  });

  it("reuses a supplied source hash and rejects a stale size", async () => {
    const source = path.join(root, "_Inbox_Test", "preset-hash.txt");
    const target = path.join(root, "Workspace", "preset-hash.txt");
    const content = "hash supplied by the pipeline";
    await writeFile(source, content, "utf8");
    const hash = createHash("sha256").update(content).digest("hex");
    const info = await stat(source);

    const applied = await executor.execute({
      sourcePath: source,
      targetPath: target,
      strategy: "move",
      sourceSha256: hash,
      sourceSize: info.size,
      sourceMtimeMs: info.mtimeMs,
    });
    expect(applied.record.status).toBe("applied");
    expect(await readFile(target, "utf8")).toBe(content);

    const second = path.join(root, "_Inbox_Test", "changed-size.txt");
    await writeFile(second, "new content", "utf8");
    await expectGuardError(
      () =>
        executor.execute({
          sourcePath: second,
          targetPath: path.join(root, "Workspace", "changed-size.txt"),
          strategy: "move",
          sourceSha256: hash,
          sourceSize: 1,
        }),
      "SOURCE_CHANGED",
    );
    expect(await readFile(second, "utf8")).toBe("new content");
  });

  it("undo restores the original path and verifies content", async () => {
    const source = path.join(root, "_Inbox_Test", "restore.txt");
    const target = path.join(root, "Workspace", "Documents", "restore.txt");
    await writeFile(source, "restore me", "utf8");

    const result = await executor.execute({ sourcePath: source, targetPath: target, strategy: "move" });
    await expect(stat(source)).rejects.toThrow();

    const undo = await executor.undo(result.record.txId);
    expect(undo.restored).toEqual([source]);
    expect(await readFile(source, "utf8")).toBe("restore me");
    await expect(stat(target)).rejects.toThrow();
    expect(ledger.requireTransaction(result.record.txId).status).toBe("undone");

    await expectGuardError(() => executor.undo(result.record.txId), "TX_ALREADY_UNDONE");
  });

  it("undo of a copy moves the copy into _Trash instead of deleting it", async () => {
    const source = path.join(root, "_Inbox_Test", "copied.txt");
    const target = path.join(root, "Workspace", "copied.txt");
    await writeFile(source, "copy me", "utf8");

    const result = await executor.execute({ sourcePath: source, targetPath: target, strategy: "copy" });
    expect(await readFile(source, "utf8")).toBe("copy me");
    expect(await readFile(target, "utf8")).toBe("copy me");

    const undo = await executor.undo(result.record.txId);
    expect(undo.trashed).toHaveLength(1);
    expect(await readFile(source, "utf8")).toBe("copy me");
    expect(await readFile(undo.trashed[0] as string, "utf8")).toBe("copy me");
    await expect(stat(target)).rejects.toThrow();
    expect(ledger.requireTransaction(result.record.txId).notes).toContain("undo copies trashed");
  });

  it("soft-delete only moves a file into _Trash/<txId>/", async () => {
    const source = path.join(root, "_Inbox_Test", "dispose.txt");
    const target = path.join(root, "Workspace", "dispose.txt");
    await writeFile(source, "to trash", "utf8");
    const result = await executor.execute({ sourcePath: source, targetPath: target, strategy: "move" });

    const trashPath = await executor.softDelete(result.targetPath as string, "manual-1");
    expect(trashPath).toBe(path.join(root, "_Trash", "manual-1", "dispose.txt"));
    expect(await readFile(trashPath, "utf8")).toBe("to trash");
    await expect(stat(result.targetPath as string)).rejects.toThrow();
  });

  it("refuses to write outside the allowed sandbox", async () => {
    const source = path.join(root, "_Inbox_Test", "escape.txt");
    await writeFile(source, "no escape", "utf8");
    await expectGuardError(
      () =>
        executor.execute({
          sourcePath: source,
          targetPath: path.join(tempDir, "outside", "escape.txt"),
          strategy: "copy",
        }),
      "PATH_OUTSIDE_SANDBOX",
    );
  });

  it("keeps the DAO contract on the node:sqlite fallback driver", async () => {
    const fallback = await Ledger.open(":memory:", "node-sqlite");
    try {
      expect(fallback.driver).toBe("node:sqlite");
      fallback.recordFile({
        path: path.join(root, "Workspace", "fallback.txt"),
        sha256: "a".repeat(64),
        size: 3,
        mime: "text/plain",
        ext: ".txt",
      });
      expect(fallback.stats().files).toBe(1);
      expect(fallback.searchFiles({ query: "fallback" })).toHaveLength(1);
    } finally {
      fallback.close();
    }
  });
});

describe("cache quarantine", () => {
  let tempDir: string;
  let root: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-quarantine-"));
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
    ledger.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("moves a confirmed cache file into the observation trash, verifies its hash and restores it on undo", async () => {
    const cacheDir = path.join(root, "_Cache", "thumb");
    await mkdir(cacheDir, { recursive: true });
    const source = path.join(cacheDir, "preview.jpg");
    const content = "confirmed-cache-bytes";
    await writeFile(source, content, "utf8");
    const hash = createHash("sha256").update(content).digest("hex");
    const before = Date.now();

    const result = await executor.quarantineCacheFile({
      sourcePath: source,
      confirmed: true,
      sourceId: "l2-wechat",
      reason: "cold cache observed for three days",
      sourceContext: {
        software: "WeChat",
        entryClass: "cache",
        classificationReason: 'cache directory "thumb"',
      },
      expectedSha256: hash,
      observationDays: 3,
    });

    expect(result.hash).toBe(hash);
    expect(result.record.status).toBe("applied");
    expect(result.record.category).toBe("CacheObservation");
    expect(result.trashPath).toBe(
      path.join(root, "_Trash", "cache-observation", result.record.txId, "preview.jpg"),
    );
    expect(await readFile(result.trashPath as string, "utf8")).toBe(content);
    await expect(stat(source)).rejects.toThrow();
    expect(result.releaseAfter).toBeGreaterThanOrEqual(before + 3 * 86_400_000);

    const observation = ledger.getCacheObservation(result.record.txId);
    expect(observation).toMatchObject({
      status: "observing",
      sourceIds: ["l2-wechat"],
      fileCount: 1,
      totalBytes: Buffer.byteLength(content),
    });
    expect(observation?.observationDir).toContain("cache-observation");

    const undone = await executor.undo(result.record.txId, { reason: "it was still in use" });
    expect(undone.restored).toEqual([source]);
    expect(await readFile(source, "utf8")).toBe(content);
    expect(ledger.getCacheObservation(result.record.txId)?.status).toBe("restored");
    expect(undone.record.status).toBe("undone");
  });

  it("refuses to quarantine without explicit confirmation or a matching hash", async () => {
    const source = path.join(root, "_Cache", "unchecked.bin");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "unchecked", "utf8");

    const unconfirmedRequest: { sourcePath: string; confirmed: boolean } = {
      sourcePath: source,
      confirmed: false,
    };
    await expectGuardError(
      () =>
        executor.quarantineCacheFile(
          unconfirmedRequest as Parameters<FileExecutor["quarantineCacheFile"]>[0],
        ),
      "CACHE_OBSERVATION_CONFIRM_REQUIRED",
    );

    await expectGuardError(
      () =>
        executor.quarantineCacheFile({
          sourcePath: source,
          confirmed: true,
          expectedSha256: "b".repeat(64),
        }),
      "HASH_MISMATCH",
    );
    await expect(stat(source)).resolves.toBeTruthy();
  });

  it("rejects a file whose adapter context is not cache", async () => {
    const source = path.join(root, "_Cache", "asset.pdf");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "asset", "utf8");

    await expectGuardError(
      () =>
        executor.quarantineCacheFile({
          sourcePath: source,
          confirmed: true,
          sourceContext: { entryClass: "asset" },
        }),
      "INVALID_PATH",
    );
  });
});
