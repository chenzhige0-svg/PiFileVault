import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { bibliographicDate, bibliographicToSidecar, readBibliographicMetadata } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("bibliographic metadata", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-biblio-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reads Obsidian-style Markdown frontmatter", async () => {
    const file = path.join(tempDir, "Deep Work.md");
    await writeFile(
      file,
      [
        "---",
        "title: Deep Work",
        "author: [Cal Newport]",
        "date: 2016-01-05",
        "tags: [productivity, focus]",
        "publisher: Grand Central",
        "---",
        "",
        "# Notes",
      ].join("\n"),
      "utf8",
    );

    const result = await readBibliographicMetadata(file);
    expect(result.metadata).toMatchObject({
      format: "frontmatter",
      title: "Deep Work",
      creators: ["Cal Newport"],
      date: "2016-01-05",
      publisher: "Grand Central",
      subjects: ["productivity", "focus"],
    });
    expect(result.metadata).toBeDefined();
    if (result.metadata) {
      expect(bibliographicToSidecar(result.metadata)).toMatchObject({
        title: "Deep Work",
        subject: "productivity",
        knowledgeFormat: "frontmatter",
      });
    }
  });

  it("reads a Calibre metadata.opf beside the book file", async () => {
    const bookDir = path.join(tempDir, "Cal Newport", "Deep Work (12)");
    await mkdir(bookDir, { recursive: true });
    const book = path.join(bookDir, "Deep Work - Cal Newport.epub");
    await writeFile(book, "epub bytes", "utf8");
    await writeFile(
      path.join(bookDir, "metadata.opf"),
      `<?xml version="1.0" encoding="utf-8"?>
<package xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata>
    <dc:title>Deep Work</dc:title>
    <dc:creator>Cal Newport</dc:creator>
    <dc:date>2016-01-05T00:00:00+00:00</dc:date>
    <dc:publisher>Grand Central</dc:publisher>
    <dc:identifier>urn:isbn:9781455586691</dc:identifier>
    <dc:subject>Productivity</dc:subject>
    <meta name="calibre:series" content="Business" />
  </metadata>
</package>`,
      "utf8",
    );

    const result = await readBibliographicMetadata(book);
    expect(result.metadata).toMatchObject({
      format: "opf",
      title: "Deep Work",
      creators: ["Cal Newport"],
      publisher: "Grand Central",
      identifiers: ["urn:isbn:9781455586691"],
      subjects: ["Productivity"],
    });
    expect(result.metadata?.fields?.["calibre:series"]).toBe("Business");
  });

  it("reads a Zotero-shaped JSON export", async () => {
    const file = path.join(tempDir, "zotero-export.json");
    await writeFile(
      file,
      JSON.stringify({
        data: {
          itemType: "journalArticle",
          title: "Attention Is All You Need",
          creators: [{ firstName: "Ashish", lastName: "Vaswani" }],
          date: "2017-06-12",
          publicationTitle: "NeurIPS",
          DOI: "10.5555/3295222",
          tags: [{ tag: "transformers" }, { tag: "attention" }],
          abstractNote: "The Transformer architecture.",
        },
      }),
      "utf8",
    );

    const result = await readBibliographicMetadata(file);
    expect(result.metadata).toMatchObject({
      format: "json",
      title: "Attention Is All You Need",
      creators: ["Ashish Vaswani"],
      itemType: "journalArticle",
      subjects: ["transformers", "attention"],
    });
    expect(result.metadata?.identifiers).toContain("10.5555/3295222");
  });

  it("keeps titles from a multi-item Zotero export searchable", async () => {
    const file = path.join(tempDir, "zotero-collection.json");
    await writeFile(
      file,
      JSON.stringify({
        items: [
          { data: { itemType: "journalArticle", title: "Attention Is All You Need" } },
          { data: { itemType: "journalArticle", title: "BERT" } },
        ],
      }),
      "utf8",
    );

    const result = await readBibliographicMetadata(file);
    expect(result.metadata?.fields?.exportedTitles).toEqual(["Attention Is All You Need", "BERT"]);
    expect(result.metadata?.fields?.itemCount).toBe("2");
  });

  it("returns no metadata for an unrelated JSON object and never throws on malformed input", async () => {
    const plain = path.join(tempDir, "settings.json");
    await writeFile(plain, JSON.stringify({ theme: "dark", fontSize: 14 }), "utf8");
    const none = await readBibliographicMetadata(plain);
    expect(none.metadata).toBeUndefined();

    const broken = path.join(tempDir, "broken.json");
    await writeFile(broken, "{ not valid json", "utf8");
    const failed = await readBibliographicMetadata(broken);
    expect(failed.metadata).toBeUndefined();
    expect(failed.warnings.join(" ")).toContain("JSON metadata parse failed");
  });

  it("normalises bibliographic dates and ignores impossible ones", () => {
    expect(bibliographicDate("2016-1-5")).toBe("2016-01-05");
    expect(bibliographicDate("2016-01-05T10:00:00Z")).toBe("2016-01-05");
    expect(bibliographicDate("2016-02-31")).toBeUndefined();
    expect(bibliographicDate(undefined)).toBeUndefined();
  });
});
