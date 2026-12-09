import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  SourceContextSchema,
  SourcePolicySchema,
  type SourcePolicy,
  type SourceRole,
  type SourceStrategy,
} from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appExportSoftware,
  createAdapter,
  describeEntry,
  mediaDownloaderPathInfo,
  readestPathInfo,
  wechatPathInfo,
  wpsPathInfo,
} from "../src/index.js";

const DAY_MS = 86_400_000;

function source(
  overrides: Partial<SourcePolicy> & Pick<SourcePolicy, "id" | "adapter" | "root">,
): SourcePolicy {
  return SourcePolicySchema.parse({
    kind: "l2",
    enabled: true,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    ...overrides,
  });
}

function preset(adapter: string): { strategy: SourceStrategy; role: SourceRole; maxDepth?: number } {
  const parsed = SourcePolicySchema.parse({
    id: adapter,
    kind: "l2",
    enabled: true,
    adapter,
    root: "D:/fixtures/source",
    ignoreExtensions: [],
    ignoreNamePatterns: [],
  });
  return {
    strategy: parsed.strategy,
    role: parsed.role,
    ...(parsed.maxDepth !== undefined ? { maxDepth: parsed.maxDepth } : {}),
  };
}

describe("first-batch L2 presets", () => {
  it("uses copy/index-only/lifecycle defaults that never move live software data", () => {
    expect(preset("wechat")).toEqual({ strategy: "copy", role: "mixed", maxDepth: 6 });
    expect(preset("wps")).toEqual({ strategy: "copy", role: "mixed", maxDepth: 6 });
    expect(preset("kingsoft")).toEqual({ strategy: "copy", role: "mixed", maxDepth: 6 });
    expect(preset("readest")).toEqual({ strategy: "index-only", role: "asset", maxDepth: 6 });
    expect(preset("media-downloader")).toEqual({
      strategy: "lifecycle-archive",
      role: "asset",
      maxDepth: 5,
    });
    expect(preset("yt-dlp")).toMatchObject({ strategy: "lifecycle-archive", role: "asset" });
    expect(preset("app-export")).toEqual({ strategy: "copy", role: "asset", maxDepth: 4 });
    expect(preset("cache-store")).toEqual({ strategy: "index-only", role: "cache", maxDepth: 8 });
  });
});

describe("WeChat 4.x first-batch coverage", () => {
  const root = "D:/fixtures/chat-root";
  const adapter = createAdapter(source({ id: "wechat", adapter: "wechat", root }));

  it("keeps nested msg/file month assets and protects account state", () => {
    const nested = `${root}/wxid_fixture/msg/file/2026-02/project-a/sub/report.pdf`;
    expect(wechatPathInfo(root, nested)).toMatchObject({ layout: "4.x", month: "2026-02", asset: true });
    expect(adapter.classifyEntry(nested)).toMatchObject({ kind: "asset" });

    expect(adapter.classifyEntry(`${root}/wxid_fixture/msg/attach/2026-02/x.dat`)).toMatchObject({
      kind: "cache",
    });
    expect(adapter.classifyEntry(`${root}/wxid_fixture/msg/video/2026-02/x.mp4`)).toMatchObject({
      kind: "cache",
    });
    expect(adapter.classifyEntry(`${root}/wxid_fixture/msg/image/2026-02/x.dat`)).toMatchObject({
      kind: "cache",
    });
    expect(adapter.classifyEntry(`${root}/wxid_fixture/msg/head_imgs/head.jpg`)).toMatchObject({
      kind: "cache",
    });

    for (const relative of [
      "all_users/config/global.ini",
      "apm_record/trace.kvdb",
      "business/license.material",
      "login/account.mmkv",
      "sqlite/message.db",
      "migrate/legacy.db",
      "db_storage/message_0.db",
      "config/account.crc",
    ]) {
      expect(adapter.classifyEntry(`${root}/wxid_fixture/${relative}`)).toMatchObject({
        kind: "protected",
      });
      expect(adapter.shouldIgnore(`${root}/wxid_fixture/${relative}`)).toBe(true);
    }
    expect(adapter.shouldIgnoreDirectory(`${root}/wxid_fixture/all_users`)).toBe(true);
    expect(adapter.shouldIgnoreDirectory(`${root}/wxid_fixture/msg/file`)).toBe(false);
  });
});

describe("wps adapter", () => {
  const root = "D:/fixtures/wps-root";
  const adapter = createAdapter(source({ id: "wps", adapter: "wps", root }));

  it("classifies office backups/cloud documents and filters cache/protected state", () => {
    const backup = `${root}/office6/backup/2025-08/合同-001.docx`;
    const cloud = `${root}/WPS Cloud Files/团队/报告-002.xlsx`;
    expect(wpsPathInfo(root, backup)).toMatchObject({ layout: "backup" });
    expect(wpsPathInfo(root, cloud)).toMatchObject({ layout: "cloud", project: "团队" });
    expect(adapter.classifyEntry(backup)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(cloud)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(`${root}/KingsoftData/文档/手册.pdf`)).toMatchObject({ kind: "asset" });

    for (const relative of [
      "offlinelog/wps.klog",
      "personalofflinecache/cache.bin",
      "wpsphoto+/photo.jpg",
      "cache/data.info",
      "logs/wps.log",
    ]) {
      expect(adapter.classifyEntry(`${root}/${relative}`)).toMatchObject({ kind: "cache" });
      expect(adapter.shouldIgnore(`${root}/${relative}`)).toBe(true);
    }
    for (const relative of [
      "kaccountsdk/account.db",
      "kdynsdk/config.ini",
      "nse/session.dat",
      "config/settings.ini",
      "userdata/profile.sqlite",
      "office6/backup/draft.lock",
    ]) {
      expect(adapter.classifyEntry(`${root}/${relative}`)).toMatchObject({ kind: "protected" });
    }
    expect(adapter.shouldIgnoreDirectory(`${root}/kaccountsdk`)).toBe(true);
    expect(adapter.shouldIgnoreDirectory(`${root}/WPS Cloud Files`)).toBe(false);
  });
});

describe("readest adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-readest-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("is index-only and lifts bounded book JSON metadata without treating the hash as a project", async () => {
    const root = path.join(tempDir, "Readest");
    const key = "0123456789abcdef0123456789abcdef";
    const bookDir = path.join(root, "Books", key);
    await mkdir(bookDir, { recursive: true });
    const book = path.join(bookDir, "Deep Work.epub");
    await writeFile(book, "PK\u0003\u0004 ebook fixture", "utf8");
    await writeFile(
      path.join(bookDir, "book.json"),
      JSON.stringify({
        title: "Deep Work",
        author: "Cal Newport",
        createdAt: "2016-01-05T10:00:00Z",
        token: "must-be-redacted",
      }),
      "utf8",
    );
    await writeFile(path.join(bookDir, "cover.jpg"), "cover fixture", "utf8");
    const protectedDir = path.join(root, "EBWebView", "Default");
    await mkdir(protectedDir, { recursive: true });
    await writeFile(path.join(protectedDir, "000001.ldb"), "webview", "utf8");
    await writeFile(path.join(bookDir, "library.db"), "sqlite", "utf8");
    await writeFile(path.join(bookDir, "device.pem"), "pem", "utf8");
    await writeFile(path.join(bookDir, ".persisted-scope"), "scope", "utf8");

    const adapter = createAdapter(
      source({ id: "readest", adapter: "readest", root, strategy: "index-only" }),
    );
    expect(adapter.defaultStrategy).toBe("index-only");
    expect(readestPathInfo(root, book)).toMatchObject({ layout: "books-hash", bookKey: key });
    expect(adapter.classifyEntry(book)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(path.join(bookDir, "cover.jpg"))).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(path.join(bookDir, "book.json"))).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(path.join(protectedDir, "000001.ldb"))).toMatchObject({
      kind: "protected",
    });
    expect(adapter.classifyEntry(path.join(bookDir, "library.db"))).toMatchObject({ kind: "protected" });
    expect(adapter.classifyEntry(path.join(bookDir, "device.pem"))).toMatchObject({ kind: "protected" });
    expect(adapter.classifyEntry(path.join(bookDir, ".persisted-scope"))).toMatchObject({
      kind: "protected",
    });
    expect(adapter.shouldIgnoreDirectory(path.join(root, "EBWebView"))).toBe(true);

    const info = await stat(book);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, book, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Readest");
    expect(context.channelOrProject).toBe("Deep Work");
    expect(context.inferredDate).toBe("2016-01-05");
    expect(context.sidecarMetadata).toMatchObject({ title: "Deep Work", creators: ["Cal Newport"] });
    expect(context.sidecarMetadata?.token).toBeUndefined();
    expect(context.hints).toContain("readest-layout:books-hash");
    expect(context.hints).toContain("index-only");
    expect(context.lifecycle?.strategy).toBe("index-only");
  });
});

describe("media-downloader adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-media-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps platform folders as project clues and protects cookies/partial state", async () => {
    const root = path.join(tempDir, "downloads");
    const channelDir = path.join(root, "youtube", "Tech Channel");
    await mkdir(channelDir, { recursive: true });
    const video = path.join(channelDir, "demo.mp4");
    await writeFile(video, "ftypisom fixture", "utf8");
    await writeFile(path.join(channelDir, "demo.info.json"), JSON.stringify({ title: "Demo" }), "utf8");
    await writeFile(path.join(channelDir, "demo.srt"), "1\n00:00:00,000 --> 00:00:01,000\nhi\n", "utf8");

    const adapter = createAdapter(source({ id: "media", adapter: "media-downloader", root }));
    expect(mediaDownloaderPathInfo(root, video)).toEqual({ platform: "youtube", channel: "Tech Channel" });
    expect(adapter.classifyEntry(video)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(path.join(channelDir, "demo.info.json"))).toMatchObject({
      kind: "asset",
    });
    for (const relative of [
      "cookies/cookies.txt",
      "config/yt-dlp.conf",
      "scripts/post.cmd",
      "youtube/Tech Channel/demo.mp4.part",
      "youtube/Tech Channel/demo.ytdl",
      ".tmp/scratch.tmp",
      ".archive/archive.txt",
    ]) {
      expect(adapter.classifyEntry(path.join(root, relative))).toMatchObject({ kind: "protected" });
      expect(adapter.shouldIgnore(path.join(root, relative))).toBe(true);
    }
    expect(adapter.shouldIgnoreDirectory(path.join(root, "cookies"))).toBe(true);

    const info = await stat(video);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, video, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Media Downloader");
    expect(context.channelOrProject).toBe("youtube");
    expect(context.hints).toContain("platform:youtube");
    expect(context.companionFiles?.some((entry) => entry.endsWith("demo.srt"))).toBe(true);

    const cold = adapter.evaluateLifecycle(video, { mtimeMs: Date.now() - 40 * DAY_MS });
    expect(cold).toMatchObject({ state: "cold", strategy: "copy" });
    const hot = adapter.evaluateLifecycle(video, { mtimeMs: Date.now() });
    expect(hot).toMatchObject({ state: "hot", strategy: "index-only" });
  });
});

describe("app-export windows captures", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-captures-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("labels Screenshots/Screen Recordings and flags low-information names", async () => {
    const root = path.join(tempDir, "screenshots");
    const file = path.join(root, "Screenshot 2026-08-12 101010.png");
    await mkdir(root, { recursive: true });
    await writeFile(file, "\u0089PNG fixture", "utf8");
    const policy = source({ id: "captures", adapter: "app-export", root, software: "Windows Screenshots" });
    const adapter = createAdapter(policy);
    expect(appExportSoftware(policy, file)).toBe("Windows Screenshots");
    expect(
      appExportSoftware(
        source({ id: "rec", adapter: "app-export", root: path.join(tempDir, "Screen Recordings") }),
        path.join(tempDir, "Screen Recordings", "20260812_101010.mp4"),
      ),
    ).toBe("Screen Recordings");

    expect(adapter.classifyEntry(path.join(root, "Thumbs.db"))).toMatchObject({ kind: "protected" });
    expect(adapter.classifyEntry(path.join(root, "Cache", "thumb.png"))).toMatchObject({
      kind: "protected",
    });
    const info = await stat(file);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, file, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Windows Screenshots");
    expect(context.hints).toContain("app-export:low-information-name");
  });
});

describe("first-batch context signals", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-context-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("labels WPS, Quark, Readest cache and OneDrive entries", async () => {
    const wpsRoot = path.join(tempDir, "wps");
    const wpsDir = path.join(wpsRoot, "office6", "backup", "2025-08", "项目");
    await mkdir(wpsDir, { recursive: true });
    const wpsFile = path.join(wpsDir, "合同.docx");
    await writeFile(wpsFile, "PK\u0003\u0004 docx", "utf8");
    const wpsAdapter = createAdapter(source({ id: "wps", adapter: "wps", root: wpsRoot }));
    const wpsInfo = await stat(wpsFile);
    const wpsContext = SourceContextSchema.parse(
      await describeEntry(wpsAdapter, wpsFile, { mtimeMs: wpsInfo.mtimeMs, size: wpsInfo.size }),
    );
    expect(wpsContext.software).toBe("WPS Office");
    expect(wpsContext.channelOrProject).toBe("项目");
    expect(wpsContext.hints).toContain("wps-layout:backup");

    const quarkRoot = path.join(tempDir, "Quark", "User Data", "Default", "Cache");
    await mkdir(quarkRoot, { recursive: true });
    const quarkFile = path.join(quarkRoot, "data_1");
    await writeFile(quarkFile, "cache", "utf8");
    const quarkAdapter = createAdapter(
      source({ id: "quark", adapter: "cache-store", root: quarkRoot, role: "cache", strategy: "index-only" }),
    );
    const quarkInfo = await stat(quarkFile);
    const quarkContext = SourceContextSchema.parse(
      await describeEntry(quarkAdapter, quarkFile, { mtimeMs: quarkInfo.mtimeMs, size: quarkInfo.size }),
    );
    expect(quarkContext.software).toMatch(/^Quark/);
    expect(quarkContext.hints).toContain("audit-only");

    const readestCacheRoot = path.join(tempDir, "com.bilingify.readest");
    const readestCacheDir = path.join(readestCacheRoot, "EBWebView", "Default", "Cache");
    await mkdir(readestCacheDir, { recursive: true });
    const readestCacheFile = path.join(readestCacheDir, "data_1");
    await writeFile(readestCacheFile, "cache", "utf8");
    const readestCacheAdapter = createAdapter(
      source({
        id: "readest-cache",
        adapter: "cache-store",
        root: readestCacheRoot,
        role: "cache",
        strategy: "index-only",
      }),
    );
    const readestCacheInfo = await stat(readestCacheFile);
    const readestCacheContext = SourceContextSchema.parse(
      await describeEntry(readestCacheAdapter, readestCacheFile, {
        mtimeMs: readestCacheInfo.mtimeMs,
        size: readestCacheInfo.size,
      }),
    );
    expect(readestCacheContext.software).toBe("Readest");

    const oneDriveRoot = path.join(tempDir, "OneDrive");
    const oneDriveDir = path.join(oneDriveRoot, "文档");
    await mkdir(oneDriveDir, { recursive: true });
    const oneDriveFile = path.join(oneDriveDir, "合同.docx");
    await writeFile(oneDriveFile, "PK\u0003\u0004 docx", "utf8");
    const oneDriveAdapter = createAdapter(
      source({ id: "onedrive", adapter: "cloud-drive", root: oneDriveRoot }),
    );
    const oneDriveInfo = await stat(oneDriveFile);
    const oneDriveContext = SourceContextSchema.parse(
      await describeEntry(oneDriveAdapter, oneDriveFile, {
        mtimeMs: oneDriveInfo.mtimeMs,
        size: oneDriveInfo.size,
      }),
    );
    expect(oneDriveContext.software).toBe("OneDrive");
  });
});

describe("cache-store Quark/Readest and OneDrive protection", () => {
  it("labels Quark and Readest caches and protects OneDrive sync markers", () => {
    const quark = createAdapter(
      source({
        id: "quark",
        adapter: "cache-store",
        root: "D:/fixtures/Quark/User Data/Default/Cache",
        role: "cache",
        strategy: "index-only",
      }),
    );
    expect(quark.classifyEntry("D:/fixtures/Quark/User Data/Default/Cache/data_1")).toMatchObject({
      kind: "cache",
    });
    expect(quark.shouldIgnore("D:/fixtures/Quark/User Data/Default/Cache/data_1")).toBe(true);

    const readest = createAdapter(
      source({
        id: "readest-cache",
        adapter: "cache-store",
        root: "D:/fixtures/com.bilingify.readest",
        role: "cache",
        strategy: "index-only",
      }),
    );
    expect(
      readest.classifyEntry("D:/fixtures/com.bilingify.readest/EBWebView/Default/Cache/data_1"),
    ).toMatchObject({
      kind: "cache",
    });

    const oneDrive = createAdapter(
      source({ id: "onedrive", adapter: "cloud-drive", root: "D:/fixtures/OneDrive" }),
    );
    expect(oneDrive.classifyEntry("D:/fixtures/OneDrive/文档/合同.docx")).toMatchObject({
      kind: "asset",
    });
    for (const relative of [
      ".849C2A6B4E8F",
      "Personal Vault.lnk",
      "文档/快捷方式.lnk",
      "desktop.ini",
      "config/account.db",
    ]) {
      expect(oneDrive.classifyEntry(`D:/fixtures/OneDrive/${relative}`)).toMatchObject({
        kind: "protected",
      });
    }
  });
});
