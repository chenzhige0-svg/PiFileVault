import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceContextSchema, SourcePolicySchema, type SourcePolicy } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appExportProject,
  cloudProjectGroup,
  createAdapter,
  describeEntry,
  wechatPathInfo,
} from "../src/index.js";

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

describe("L2 adapter presets", () => {
  const base = {
    kind: "l2",
    enabled: true,
    root: "D:/PiFileVault/_Fixtures/source",
    ignoreExtensions: [],
    ignoreNamePatterns: [],
  } as const;

  it("gives each named adapter its safe default strategy, role and depth", () => {
    const wechat = SourcePolicySchema.parse({ ...base, id: "wechat", adapter: "wechat" });
    expect(wechat).toMatchObject({ strategy: "copy", role: "mixed", maxDepth: 6 });

    const cloud = SourcePolicySchema.parse({ ...base, id: "cloud", adapter: "cloud-drive" });
    expect(cloud).toMatchObject({ strategy: "lifecycle-archive", role: "asset", maxDepth: 6 });
    expect(cloud.lifecycle).toEqual({
      minAgeDays: 30,
      archiveStrategy: "copy",
      archiveGrouping: "none",
    });

    const knowledge = SourcePolicySchema.parse({ ...base, id: "vault", adapter: "knowledge-vault" });
    expect(knowledge).toMatchObject({ strategy: "index-only", role: "asset", maxDepth: 6 });

    const appExport = SourcePolicySchema.parse({ ...base, id: "app", adapter: "app-export" });
    expect(appExport).toMatchObject({ strategy: "copy", role: "asset", maxDepth: 4 });

    const cache = SourcePolicySchema.parse({ ...base, id: "cache", adapter: "cache-store" });
    expect(cache).toMatchObject({ strategy: "index-only", role: "cache", maxDepth: 8 });
  });
});

describe("WeChat adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-wechat-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps the 3.x/4.x month bucket as assets and treats everything else as cache", () => {
    const adapter = createAdapter(
      source({
        id: "wechat",
        adapter: "wechat",
        root: "D:/WeChat Files",
        strategy: "copy",
      }),
    );

    const asset3 = "D:/WeChat Files/wxid_abc/FileStorage/File/2026-01/report.pdf";
    const asset4 = "D:/xwechat_files/wxid_abc/msg/file/2026-02/report.pdf";
    const cacheThumb = "D:/WeChat Files/wxid_abc/FileStorage/Thumb/2026-01/thumb.jpg";
    const cacheImage = "D:/WeChat Files/wxid_abc/FileStorage/Image/2026-01/secret.dat";
    const database = "D:/WeChat Files/wxid_abc/FileStorage/File/2026-01/msg.db";

    expect(adapter.classifyEntry(asset3)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(asset4)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(cacheThumb)).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(cacheImage)).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(database)).toMatchObject({ kind: "protected" });
    expect(adapter.shouldIgnore(asset3)).toBe(false);
    expect(adapter.shouldIgnore(cacheThumb)).toBe(true);
    expect(adapter.shouldIgnore(database)).toBe(true);

    expect(wechatPathInfo("D:/WeChat Files", asset3)).toMatchObject({
      layout: "3.x",
      month: "2026-01",
      asset: true,
    });
    expect(wechatPathInfo("D:/xwechat_files", asset4)).toMatchObject({
      layout: "4.x",
      month: "2026-02",
      asset: true,
    });
  });

  it("lets lifecycle-archive observe cache entries without calling them assets", () => {
    const adapter = createAdapter(
      source({
        id: "wechat",
        adapter: "wechat",
        root: "D:/WeChat Files",
        strategy: "lifecycle-archive",
      }),
    );
    const cache = "D:/WeChat Files/wxid_abc/FileStorage/Thumb/2026-01/thumb.jpg";
    expect(adapter.classifyEntry(cache)).toMatchObject({ kind: "cache" });
    expect(adapter.shouldIgnore(cache)).toBe(false);
  });
});

describe("cloud-drive adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-cloud-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps the first meaningful source folder as the project clue", async () => {
    const root = "D:/BaiduNetdiskDownload";
    const file = "D:/BaiduNetdiskDownload/2026/ProjectA/docs/contract.pdf";
    expect(cloudProjectGroup(root, file)).toBe("ProjectA");

    const adapter = createAdapter(
      source({ id: "cloud", adapter: "cloud-drive", root, strategy: "lifecycle-archive" }),
    );
    expect(adapter.shouldIgnore("D:/BaiduNetdiskDownload/ProjectA/file.downloading")).toBe(true);
    expect(adapter.shouldIgnore("D:/BaiduNetdiskDownload/.baidu/cache.db")).toBe(true);

    const context = SourceContextSchema.parse(
      await describeEntry(adapter, file, { mtimeMs: Date.now(), size: 10 }),
    );
    expect(context.software).toBe("Baidu Netdisk");
    expect(context.channelOrProject).toBe("ProjectA");
    expect(context.hints).toContain("cloud-project:ProjectA");
    expect(context.lifecycle?.strategy).toBe("index-only");
  });
});

describe("knowledge-vault adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-vault-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("is index-only and lifts Calibre metadata into source context", async () => {
    const root = path.join(tempDir, "Calibre Library");
    const bookDir = path.join(root, "Cal Newport", "Deep Work (12)");
    await mkdir(path.join(root, ".obsidian"), { recursive: true });
    await mkdir(bookDir, { recursive: true });
    const book = path.join(bookDir, "Deep Work - Cal Newport.epub");
    await writeFile(book, "epub bytes", "utf8");
    await writeFile(path.join(root, ".obsidian", "workspace.json"), "{}", "utf8");
    await writeFile(path.join(root, "zotero.sqlite"), "db", "utf8");
    await writeFile(
      path.join(bookDir, "metadata.opf"),
      `<package><metadata>
        <dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Deep Work</dc:title>
        <dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">Cal Newport</dc:creator>
        <dc:date xmlns:dc="http://purl.org/dc/elements/1.1/">2016-01-05</dc:date>
      </metadata></package>`,
      "utf8",
    );

    const adapter = createAdapter(
      source({ id: "vault", adapter: "knowledge-vault", root, strategy: "index-only" }),
    );
    expect(adapter.defaultStrategy).toBe("index-only");
    expect(adapter.classifyEntry(book)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(path.join(bookDir, "metadata.opf"))).toMatchObject({
      kind: "protected",
    });
    expect(adapter.classifyEntry(path.join(root, "zotero.sqlite"))).toMatchObject({
      kind: "protected",
    });
    expect(adapter.classifyEntry(path.join(root, ".obsidian", "workspace.json"))).toMatchObject({
      kind: "protected",
    });

    const info = await stat(book);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, book, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Calibre");
    expect(context.channelOrProject).toBe("Deep Work");
    expect(context.inferredDate).toBe("2016-01-05");
    expect(context.sidecarMetadata).toMatchObject({
      title: "Deep Work",
      creators: ["Cal Newport"],
      knowledgeFormat: "opf",
    });
    expect(context.hints).toContain("knowledge-vault");
    expect(context.hints).toContain("index-only");
  });
});

describe("app-export adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-export-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("uses the project folder and name-adjacent sidecar for prompt evidence", async () => {
    const root = path.join(tempDir, "JianyingPro");
    const projectDir = path.join(root, "Projects", "BrandX");
    await mkdir(projectDir, { recursive: true });
    const file = path.join(projectDir, "export.mp4");
    await writeFile(file, "video bytes", "utf8");
    await writeFile(
      path.join(projectDir, "export.json"),
      JSON.stringify({ title: "Launch Final", createdAt: "2026-03-01T10:00:00Z" }),
      "utf8",
    );
    await writeFile(
      path.join(projectDir, "draft_meta_info.json"),
      JSON.stringify({ project: "BrandX", title: "Launch Final Cut" }),
      "utf8",
    );
    await writeFile(path.join(projectDir, "refs.bib"), "@article{demo}", "utf8");

    expect(appExportProject(root, file)).toBe("BrandX");

    const adapter = createAdapter(source({ id: "app", adapter: "app-export", root, strategy: "copy" }));
    expect(adapter.shouldIgnore(path.join(root, "GPUCache", "data.bin"))).toBe(true);
    const info = await stat(file);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, file, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Jianying");
    expect(context.channelOrProject).toBe("BrandX");
    expect(context.inferredDate).toBe("2026-03-01");
    expect(context.sidecarMetadata).toMatchObject({ title: "Launch Final" });
    expect(context.hints).toContain("app-export");
    expect(context.companionFiles?.some((entry) => entry.endsWith("draft_meta_info.json"))).toBe(true);
    expect(context.companionFiles?.some((entry) => entry.endsWith("refs.bib"))).toBe(true);
  });
});

describe("cache-store adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-cache-store-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("classifies the whole source as cache and keeps it out of the normal archive path", async () => {
    const root = path.join(tempDir, "Google", "Chrome", "User Data", "Default", "Cache");
    await mkdir(root, { recursive: true });
    const file = path.join(root, "data_1");
    await writeFile(file, "cache bytes", "utf8");

    const adapter = createAdapter(
      source({ id: "cache", adapter: "cache-store", root, strategy: "index-only", role: "cache" }),
    );
    expect(adapter.classifyEntry(file)).toMatchObject({ kind: "cache" });
    expect(adapter.shouldIgnore(file)).toBe(true);

    const info = await stat(file);
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, file, { mtimeMs: info.mtimeMs, size: info.size }),
    );
    expect(context.software).toBe("Chrome");
    expect(context.hints).toContain("audit-only");
  });
});
