import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceContextSchema, SourcePolicySchema, type SourcePolicy } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DINGTALK_DEFAULT_LAYOUTS,
  FEISHU_DEFAULT_LAYOUTS,
  QQ_DEFAULT_LAYOUTS,
  READER_DEFAULT_LAYOUTS,
  createAdapter,
  describeEntry,
  dingtalkPathInfo,
  feishuPathInfo,
  qqPathInfo,
  readReaderFrontmatter,
  readerPathInfo,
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

describe("DingTalk / Feishu / QQ / reader presets", () => {
  const base = {
    kind: "l2",
    enabled: true,
    root: "D:/PiFileVault/_Fixtures/source",
    ignoreExtensions: [],
    ignoreNamePatterns: [],
  } as const;

  it("gives each new adapter a conservative default layout budget", () => {
    const dingtalk = SourcePolicySchema.parse({ ...base, id: "ding", adapter: "dingtalk" });
    expect(dingtalk).toMatchObject({ strategy: "copy", role: "mixed", maxDepth: 6 });

    const feishu = SourcePolicySchema.parse({ ...base, id: "fei", adapter: "feishu" });
    expect(feishu).toMatchObject({ strategy: "copy", role: "mixed", maxDepth: 6 });
    const lark = SourcePolicySchema.parse({ ...base, id: "lark", adapter: "lark" });
    expect(lark).toMatchObject({ strategy: "copy", role: "mixed", maxDepth: 6 });

    const qq = SourcePolicySchema.parse({ ...base, id: "qq", adapter: "qq" });
    expect(qq).toMatchObject({ strategy: "copy", role: "mixed", maxDepth: 7 });

    for (const adapter of ["reader", "rss", "readwise", "zotero-reader"]) {
      const reader = SourcePolicySchema.parse({ ...base, id: adapter, adapter });
      expect(reader).toMatchObject({ strategy: "index-only", role: "asset", maxDepth: 8 });
    }

    expect(DINGTALK_DEFAULT_LAYOUTS.some((entry) => entry.includes("File/YYYY-MM"))).toBe(true);
    expect(FEISHU_DEFAULT_LAYOUTS.some((entry) => entry.includes("attachments"))).toBe(true);
    expect(QQ_DEFAULT_LAYOUTS.some((entry) => entry.includes("nt_qq"))).toBe(true);
    expect(READER_DEFAULT_LAYOUTS.some((entry) => entry.includes("storage"))).toBe(true);
  });
});

describe("messaging adapters", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-messengers-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("separates DingTalk document trees from renderer caches", async () => {
    const root = path.join(tempDir, "DingTalk");
    const asset = path.join(root, "acme", "File", "2026-01", "contract.pdf");
    const image = path.join(root, "acme", "Image", "2026-01", "photo.jpg");
    const database = path.join(root, "acme", "config", "account.db");
    await mkdir(path.dirname(asset), { recursive: true });
    await writeFile(asset, "pdf bytes", "utf8");

    const adapter = createAdapter(source({ id: "ding", adapter: "dingtalk", root }));
    expect(adapter.classifyEntry(asset)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(image)).toMatchObject({ kind: "cache" });
    expect(adapter.classifyEntry(database)).toMatchObject({ kind: "protected" });
    expect(adapter.shouldIgnore(asset)).toBe(false);
    expect(adapter.shouldIgnore(image)).toBe(true);

    expect(dingtalkPathInfo(root, asset)).toMatchObject({
      layout: "files",
      month: "2026-01",
      asset: true,
    });
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, asset, { mtimeMs: Date.now(), size: 9 }),
    );
    expect(context.software).toBe("DingTalk");
    expect(context.channelOrProject).toBe("acme");
    expect(context.hints).toContain("dingtalk-layout:files");
    expect(context.hints).toContain("dingtalk-month:2026-01");
  });

  it("keeps Feishu chats as assets while isolating sdk_storage caches", async () => {
    const root = path.join(tempDir, "Feishu");
    const asset = path.join(root, "tenant", "Design Team", "spec.docx");
    const cache = path.join(root, "tenant", "sdk_storage", "blob_1");
    const adapter = createAdapter(source({ id: "fei", adapter: "feishu", root }));

    expect(adapter.classifyEntry(asset)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(cache)).toMatchObject({ kind: "cache" });
    expect(feishuPathInfo(root, asset)).toMatchObject({
      tenant: "tenant",
      chat: "Design Team",
      asset: false,
    });
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, asset, { mtimeMs: Date.now(), size: 9 }),
    );
    expect(context.software).toBe("Feishu");
    expect(context.channelOrProject).toBe("Design Team");
    expect(context.hints).toContain("feishu-layout:channel");
  });

  it("extracts QQ number, group and NT layout clues", async () => {
    const root = path.join(tempDir, "Tencent Files");
    const asset = path.join(root, "123456789", "FileRecv", "2026-02", "report.xlsx");
    const ntAsset = path.join(root, "123456789", "nt_qq", "nt_data", "File", "Design", "a.zip");
    const cache = path.join(root, "123456789", "Image", "C2C", "Design", "a.jpg");
    const adapter = createAdapter(source({ id: "qq", adapter: "qq", root }));

    expect(adapter.classifyEntry(asset)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(ntAsset)).toMatchObject({ kind: "asset" });
    expect(adapter.classifyEntry(cache)).toMatchObject({ kind: "cache" });
    expect(qqPathInfo(root, ntAsset)).toMatchObject({
      layout: "nt",
      account: "123456789",
      group: "Design",
      asset: true,
    });
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, ntAsset, { mtimeMs: Date.now(), size: 9 }),
    );
    expect(context.software).toBe("QQ");
    expect(context.hints).toContain("qq-layout:nt");
    expect(context.hints).toContain("qq-account:123456789");
  });
});

describe("reader / RSS adapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-reader-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("lifts Markdown frontmatter into searchable context without moving the file", async () => {
    const root = path.join(tempDir, "Readwise");
    const articleDir = path.join(root, "Articles");
    await mkdir(articleDir, { recursive: true });
    const article = path.join(articleDir, "deep-work.md");
    await writeFile(
      article,
      [
        "---",
        "title: Deep Work",
        "author: Cal Newport",
        "created: 2026-02-03",
        "source: Readwise Reader",
        "url: https://example.com/deep-work",
        "---",
        "",
        "Attention is the scarce resource.",
      ].join("\n"),
      "utf8",
    );

    const adapter = createAdapter(source({ id: "reader", adapter: "reader", root }));
    expect(adapter.defaultStrategy).toBe("index-only");
    expect(adapter.classifyEntry(article)).toMatchObject({ kind: "asset" });
    expect(readerPathInfo(root, article)).toMatchObject({ layout: "readwise" });
    expect(await readReaderFrontmatter(article)).toMatchObject({
      title: "Deep Work",
      author: "Cal Newport",
      created: "2026-02-03",
    });

    const context = SourceContextSchema.parse(
      await describeEntry(adapter, article, { mtimeMs: Date.now(), size: 120 }),
    );
    expect(context.software).toBe("Readwise");
    expect(context.channelOrProject).toBe("Deep Work");
    expect(context.inferredDate).toBe("2026-02-03");
    expect(context.sidecarMetadata).toMatchObject({
      title: "Deep Work",
      creators: ["Cal Newport"],
      source: "Readwise Reader",
    });
    expect(context.hints).toContain("reader-layout:readwise");
    expect(context.hints).toContain("reader-title:Deep Work");
  });

  it("recognizes Zotero storage attachments and protects its database", async () => {
    const root = path.join(tempDir, "Zotero");
    const attachment = path.join(root, "storage", "ABCD1234", "paper.pdf");
    await mkdir(path.dirname(attachment), { recursive: true });
    await writeFile(attachment, "pdf", "utf8");

    const adapter = createAdapter(source({ id: "zotero", adapter: "zotero-reader", root }));
    expect(readerPathInfo(root, attachment)).toMatchObject({
      layout: "zotero-storage",
      zoteroKey: "ABCD1234",
    });
    expect(adapter.classifyEntry(path.join(root, "zotero.sqlite"))).toMatchObject({
      kind: "protected",
    });
    const context = SourceContextSchema.parse(
      await describeEntry(adapter, attachment, { mtimeMs: Date.now(), size: 3 }),
    );
    expect(context.software).toBe("Zotero");
    expect(context.hints).toContain("reader-layout:zotero-storage");
    expect(context.hints).toContain("zotero-key:ABCD1234");
  });
});
