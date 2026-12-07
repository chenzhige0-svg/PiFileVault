import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SourcePolicy } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GenericDownloadAdapter,
  WeChatStubAdapter,
  isTemporaryFileName,
  startWatcher,
  waitForStable,
} from "../src/index.js";

function policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return {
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
  };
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
    const adapter = new WeChatStubAdapter(
      policy({ kind: "l2", adapter: "wechat-stub", strategy: "copy" }),
    );
    expect(adapter.defaultStrategy).toBe("copy");
    expect(adapter.shouldIgnore("D:\\WeChat\\cache\\voice.dat")).toBe(true);
    expect(adapter.shouldIgnore("D:\\WeChat\\FileStorage\\thumb\\a.jpg")).toBe(true);
    expect(adapter.shouldIgnore("D:\\WeChat\\FileStorage\\File\\2026\\report.pdf")).toBe(false);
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
});
