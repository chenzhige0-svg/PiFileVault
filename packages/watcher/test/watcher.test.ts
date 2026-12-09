import { appendFile, chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SourcePolicy } from "@pifv/shared";
import { SourcePolicySchema, ignoreExpectedError } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GenericDownloadAdapter,
  WeChatStubAdapter,
  collectSourceFiles,
  createAdapter,
  describeEntry,
  isTemporaryFileName,
  startWatcher,
  waitForStable,
} from "../src/index.js";

function policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return SourcePolicySchema.parse({
    id: "test",
    kind: "l1",
    adapter: "generic-download",
    root: "D:\\PiFileVault\\_Inbox_Test",
    strategy: "move",
    enabled: true,
    maxDepth: 0,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    ...overrides,
  });
}

describe("download stability", () => {
  let tempDir: string;
  let file: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-stability-"));
    file = path.join(tempDir, "stable.txt");
    await writeFile(file, "stable content", "utf8");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("recognises browser and archive temporary suffixes", () => {
    expect(isTemporaryFileName("movie.mp4.crdownload")).toBe(true);
    expect(isTemporaryFileName("archive.zip.part")).toBe(true);
    expect(isTemporaryFileName("report.pdf.tmp")).toBe(true);
    expect(isTemporaryFileName("~$budget.xlsx")).toBe(true);
    expect(isTemporaryFileName("report.pdf")).toBe(false);
    expect(isTemporaryFileName("custom.download", [".download"])).toBe(true);
  });

  it("returns only after the quiet window", async () => {
    const started = Date.now();
    const result = await waitForStable(file, {
      stabilityMs: 80,
      pollIntervalMs: 20,
      timeoutMs: 5_000,
    });
    expect(result.size).toBe(Buffer.byteLength("stable content"));
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
  });

  it("renews the timeout while the file keeps growing", async () => {
    const growing = path.join(tempDir, "growing.bin");
    await writeFile(growing, "start", "utf8");

    const writer = setInterval(() => {
      void appendFile(growing, "x");
    }, 30);
    const stopWriter = setTimeout(() => clearInterval(writer), 450);

    try {
      const result = await waitForStable(growing, {
        stabilityMs: 80,
        pollIntervalMs: 20,
        timeoutMs: 250,
      });
      expect(result.size).toBeGreaterThan(Buffer.byteLength("start"));
    } finally {
      clearInterval(writer);
      clearTimeout(stopWriter);
    }
  }, 10_000);

  it("waits for a browser temp sibling to finish renaming", async () => {
    const finalFile = path.join(tempDir, "movie.mp4");
    const temporary = `${finalFile}.crdownload`;
    await writeFile(finalFile, "payload", "utf8");
    await writeFile(temporary, "partial", "utf8");

    const removal = setTimeout(() => {
      void rm(temporary, { force: true });
    }, 120);

    try {
      const started = Date.now();
      const result = await waitForStable(finalFile, {
        stabilityMs: 40,
        pollIntervalMs: 20,
        timeoutMs: 2_000,
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(result.size).toBe(Buffer.byteLength("payload"));
    } finally {
      clearTimeout(removal);
    }
  });

  it("times out when the file never becomes stable", async () => {
    await expect(
      waitForStable(path.join(tempDir, "missing.txt"), {
        stabilityMs: 50,
        pollIntervalMs: 10,
        timeoutMs: 200,
      }),
    ).rejects.toThrow();
  });
});

describe("source adapters", () => {
  it("uses move for the L1 test inbox and filters download noise", () => {
    const adapter = new GenericDownloadAdapter(policy());
    expect(adapter.defaultStrategy).toBe("move");
    expect(adapter.shouldIgnore("setup.exe.crdownload")).toBe(true);
    expect(adapter.shouldIgnore("Thumbs.db")).toBe(true);
    expect(adapter.shouldIgnore("archive.zip")).toBe(false);
  });

  it("uses copy for the WeChat stub and filters cache/thumbnail paths", () => {
    const adapter = new WeChatStubAdapter(policy({ kind: "l2", adapter: "wechat-stub", strategy: "copy" }));
    expect(adapter.defaultStrategy).toBe("copy");
    expect(adapter.shouldIgnore("D:\\WeChat\\cache\\voice.dat")).toBe(true);
    expect(adapter.shouldIgnore("D:\\WeChat\\FileStorage\\thumb\\a.jpg")).toBe(true);
    expect(adapter.shouldIgnore("D:\\WeChat\\FileStorage\\File\\2026\\report.pdf")).toBe(false);
  });

  it("creates config-driven declarative third-party L2 adapters without code edits", () => {
    const adapter = createAdapter(
      policy({
        id: "l2-feishu",
        kind: "l2",
        adapter: "third-party",
        strategy: "copy",
        includeExtensions: [".pdf", ".docx"],
        ignoreDirNames: ["Logs"],
        ignorePathPatterns: ["/temp/"],
      }),
    );
    expect(adapter.defaultStrategy).toBe("copy");
    expect(adapter.shouldIgnore("D:\\Feishu\\Logs\\app.pdf")).toBe(true);
    expect(adapter.shouldIgnore("D:\\Feishu\\temp\\draft.pdf")).toBe(true);
    expect(adapter.shouldIgnore("D:\\Feishu\\Downloads\\raw.exe")).toBe(true);
    expect(adapter.shouldIgnore("D:\\Feishu\\Downloads\\contract.pdf")).toBe(false);
  });
});

describe("L2 entry classification and context", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-context-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function l2Policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
    return policy({
      kind: "l2",
      adapter: "wechat-stub",
      strategy: "copy",
      root: tempDir,
      maxDepth: 4,
      ...overrides,
    });
  }

  it("classifies protected, cache and asset entries and lets lifecycle reach cache files", () => {
    const adapter = new WeChatStubAdapter(l2Policy());
    const asset = path.join(tempDir, "FileStorage", "File", "2026", "report.pdf");
    const cache = path.join(tempDir, "FileStorage", "thumb", "preview.jpg");
    const temporary = path.join(tempDir, "download.part");

    expect(adapter.classifyEntry(asset)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(cache)).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(temporary)).toMatchObject({ kind: "protected" });
    expect(adapter.shouldIgnore(cache)).toBe(true);
    expect(adapter.shouldIgnore(asset)).toBe(false);

    const lifecycle = new WeChatStubAdapter(l2Policy({ strategy: "lifecycle-archive" }));
    expect(lifecycle.shouldIgnore(cache)).toBe(false);
    expect(lifecycle.shouldIgnore(asset)).toBe(false);
  });

  it("maps age to hot/cold concrete strategies", () => {
    const adapter = new WeChatStubAdapter(
      l2Policy({
        strategy: "lifecycle-archive",
        lifecycle: { minAgeDays: 30, archiveStrategy: "hardlink" },
      }),
    );
    const old = Date.now() - 45 * 86_400_000;
    const file = path.join(tempDir, "FileStorage", "File", "2025-08", "old-contract.pdf");

    const cold = adapter.evaluateLifecycle(file, { mtimeMs: old });
    expect(cold.state).toBe("cold");
    expect(cold.strategy).toBe("hardlink");
    expect(cold.minAgeDays).toBe(30);

    const hot = adapter.evaluateLifecycle(file, { mtimeMs: Date.now() });
    expect(hot.state).toBe("hot");
    expect(hot.strategy).toBe("index-only");
  });

  it("extracts software, relative path, inferred date, channel and redacted sidecar", async () => {
    const nested = path.join(tempDir, "FileStorage", "File", "2026-01", "ProjectA");
    await mkdir(nested, { recursive: true });
    const file = path.join(nested, "IMG_0001.jpg");
    await writeFile(file, "image bytes", "utf8");
    await writeFile(
      `${file}.json`,
      JSON.stringify({
        project: "Alpha",
        createdAt: "2025-12-31T10:20:30Z",
        token: "should-not-leak",
        title: "Kickoff photo",
      }),
      "utf8",
    );

    const adapter = new WeChatStubAdapter(l2Policy({ software: "Feishu" }));
    const context = await describeEntry(adapter, file, { mtimeMs: Date.now(), size: 11 });

    expect(context.software).toBe("Feishu");
    expect(context.relativePath).toBe("FileStorage/File/2026-01/ProjectA/IMG_0001.jpg");
    expect(context.inferredDate).toBe("2025-12-31");
    expect(context.channelOrProject).toBe("Alpha");
    expect(context.entryClass).toBe("asset");
    expect(context.sidecarMetadata).toMatchObject({
      project: "Alpha",
      token: "[redacted]",
    });
    expect(context.hints).toContain("date-source:sidecar");
  });

  it("walks nested L2 trees without following symlinks or ignoring maxDepth", async () => {
    const nested = path.join(tempDir, "nested");
    const deep = path.join(nested, "deep");
    const cache = path.join(tempDir, "cache");
    const outside = await mkdtemp(path.join(os.tmpdir(), "pifv-outside-"));
    await mkdir(deep, { recursive: true });
    await mkdir(cache, { recursive: true });
    await writeFile(path.join(tempDir, "top.txt"), "top", "utf8");
    await writeFile(path.join(nested, "one.txt"), "one", "utf8");
    await writeFile(path.join(deep, "two.txt"), "two", "utf8");
    await writeFile(path.join(cache, "cold.jpg"), "cold", "utf8");
    await writeFile(path.join(outside, "secret.txt"), "secret", "utf8");

    let linked = false;
    try {
      await symlink(outside, path.join(tempDir, "linked"), "junction");
      linked = true;
    } catch (symlinkError) {
      // Symlink creation may be unavailable in locked-down environments.
      ignoreExpectedError(symlinkError);
    }

    try {
      const copy = createAdapter(l2Policy({ adapter: "third-party", role: "mixed" }));
      const shallow = await collectSourceFiles({ root: tempDir, maxDepth: 1, adapter: copy });
      expect(shallow.files.map((entry) => entry.relativePath)).toEqual(["top.txt", "nested/one.txt"]);
      if (linked) expect(shallow.skippedSymlinks).toBeGreaterThan(0);

      const deeper = await collectSourceFiles({ root: tempDir, maxDepth: 3, adapter: copy });
      expect(deeper.files.map((entry) => entry.relativePath)).toContain("nested/deep/two.txt");
      expect(deeper.files.map((entry) => entry.relativePath)).not.toContain("cache/cold.jpg");
      expect(deeper.files.map((entry) => entry.relativePath)).not.toContain("linked/secret.txt");

      const lifecycle = createAdapter(
        l2Policy({ adapter: "third-party", role: "mixed", strategy: "lifecycle-archive" }),
      );
      const observed = await collectSourceFiles({ root: tempDir, maxDepth: 1, adapter: lifecycle });
      expect(observed.files.map((entry) => entry.relativePath)).toContain("cache/cold.jpg");
      expect(observed.files.map((entry) => entry.relativePath)).not.toContain("linked/secret.txt");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("watcher scheduling", () => {
  let tempDir: string;
  let handle: Awaited<ReturnType<typeof startWatcher>> | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-watch-"));
    await writeFile(path.join(tempDir, "one.txt"), "one", "utf8");
    await writeFile(path.join(tempDir, "two.txt"), "two", "utf8");
    await writeFile(path.join(tempDir, "three.txt"), "three", "utf8");
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("catches up on existing files and keeps concurrency bounded", async () => {
    const source = policy({ root: tempDir, maxDepth: 0 });
    let active = 0;
    let maxActive = 0;
    const seen: string[] = [];
    const errors: Error[] = [];
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    handle = await startWatcher({
      sources: [{ source, adapter: new GenericDownloadAdapter(source) }],
      stabilityMs: 40,
      pollIntervalMs: 10,
      stabilityTimeoutMs: 5_000,
      concurrency: 1,
      onEvent: async (event) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        seen.push(event.path);
        active -= 1;
        if (seen.length === 3) resolveDone?.();
      },
      onError: (error) => {
        errors.push(error);
      },
    });

    await done;
    expect(errors).toEqual([]);
    expect(maxActive).toBe(1);
    expect(new Set(seen).size).toBe(3);
  }, 20_000);

  it("recognises Thunder, Baidu Netdisk and downloader temp suffixes and does not stall on read-only files", async () => {
    expect(isTemporaryFileName("video.mp4.xltd")).toBe(true);
    expect(isTemporaryFileName("video.mp4.xltd.cfg")).toBe(true);
    expect(isTemporaryFileName("archive.zip.td")).toBe(true);
    expect(isTemporaryFileName("archive.zip.td.cfg")).toBe(true);
    expect(isTemporaryFileName("report.pdf.baiduyun.p.downloading")).toBe(true);
    expect(isTemporaryFileName("installer.exe.!qb")).toBe(true);
    expect(isTemporaryFileName("iso.bc!")).toBe(true);
    expect(isTemporaryFileName("setup.fdmdownload")).toBe(true);

    const roDir = await mkdtemp(path.join(os.tmpdir(), "pifv-ro-"));
    try {
      const roFile = path.join(roDir, "readonly.txt");
      await writeFile(roFile, "locked attribute only", "utf8");
      await chmod(roFile, 0o444);
      const stable = await waitForStable(roFile, {
        stabilityMs: 40,
        pollIntervalMs: 10,
        timeoutMs: 2_000,
      });
      expect(stable.size).toBe(Buffer.byteLength("locked attribute only", "utf8"));
      await chmod(roFile, 0o644);
    } finally {
      await rm(roDir, { recursive: true, force: true });
    }
  });

  it("does not re-trigger and error when a file is moved during processing with dirty flag set", async () => {
    const inbox = await mkdtemp(path.join(os.tmpdir(), "pifv-dirty-move-"));
    const dest = await mkdtemp(path.join(os.tmpdir(), "pifv-dirty-dst-"));
    try {
      const src = path.join(inbox, "report.txt");
      await writeFile(src, "initial", "utf8");
      const source = policy({ root: inbox, maxDepth: 0 });
      const errors: Error[] = [];
      let processed = 0;

      handle = await startWatcher({
        sources: [{ source, adapter: new GenericDownloadAdapter(source) }],
        stabilityMs: 30,
        pollIntervalMs: 10,
        stabilityTimeoutMs: 2_000,
        emitInitial: true,
        onEvent: async (event) => {
          processed += 1;
          // Simulate a trailing change arriving while onEvent runs, then moving the file away.
          await appendFile(event.path, "!", "utf8").catch(() => undefined);
          await new Promise((r) => setTimeout(r, 40));
          await rename(event.path, path.join(dest, "report.txt"));
        },
        onError: (err) => errors.push(err),
      });

      const deadline = Date.now() + 3_000;
      while (processed === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      // Wait well past the 250ms dirty recheck timer.
      await new Promise((r) => setTimeout(r, 450));
      expect(processed).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await handle?.close();
      handle = undefined;
      await rm(inbox, { recursive: true, force: true });
      await rm(dest, { recursive: true, force: true });
    }
  }, 20_000);

  it("bundles webpage companion directories, treats top-level folders atomically, and supports updateSources", async () => {
    const inbox = await mkdtemp(path.join(os.tmpdir(), "pifv-bundle-"));
    const extraInbox = await mkdtemp(path.join(os.tmpdir(), "pifv-bundle-extra-"));
    try {
      const htmlPath = path.join(inbox, "Guide.html");
      const filesDir = path.join(inbox, "Guide_files");
      await mkdir(filesDir, { recursive: true });
      await writeFile(htmlPath, "<html><body>Guide</body></html>", "utf8");
      await writeFile(path.join(filesDir, "style.css"), "body{}", "utf8");

      const folderDir = path.join(inbox, "ExtractedTool");
      await mkdir(folderDir, { recursive: true });
      await writeFile(path.join(folderDir, "tool.exe"), "MZ", "utf8");

      const source1 = policy({ id: "l1-main", root: inbox, maxDepth: 0 });
      const source2 = policy({ id: "l1-extra", root: extraInbox, maxDepth: 0 });
      const events: Array<{ path: string; entryType?: string; companionPaths?: string[] }> = [];
      const errors: Error[] = [];

      handle = await startWatcher({
        sources: [{ source: source1, adapter: new GenericDownloadAdapter(source1) }],
        stabilityMs: 40,
        pollIntervalMs: 15,
        stabilityTimeoutMs: 5_000,
        onEvent: (event) => {
          events.push({
            path: event.path,
            entryType: event.entryType,
            ...(event.companionPaths ? { companionPaths: event.companionPaths } : {}),
          });
          return Promise.resolve();
        },
        onError: (err) => errors.push(err),
      });

      const deadline = Date.now() + 4_000;
      while (events.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }

      const htmlEvt = events.find((e) => path.basename(e.path) === "Guide.html");
      const folderEvt = events.find((e) => path.basename(e.path) === "ExtractedTool");
      const orphanCompanionEvt = events.find((e) => path.basename(e.path) === "Guide_files");
      expect(htmlEvt?.companionPaths).toEqual([path.resolve(filesDir)]);
      expect(folderEvt?.entryType).toBe("directory");
      expect(orphanCompanionEvt).toBeUndefined();

      // Hot-reload new source via updateSources
      await writeFile(path.join(extraInbox, "fresh.txt"), "hot reloaded source", "utf8");
      const updated = await handle.updateSources([
        { source: source1, adapter: new GenericDownloadAdapter(source1) },
        { source: source2, adapter: new GenericDownloadAdapter(source2) },
      ]);
      expect(updated.added).toContain(path.resolve(extraInbox));

      const deadline2 = Date.now() + 4_000;
      while (!events.some((e) => path.basename(e.path) === "fresh.txt") && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(events.some((e) => path.basename(e.path) === "fresh.txt")).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await handle?.close();
      handle = undefined;
      await rm(inbox, { recursive: true, force: true });
      await rm(extraInbox, { recursive: true, force: true });
    }
  }, 20_000);
});
