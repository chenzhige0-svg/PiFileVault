import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createServerFixture,
  jsonArr,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  type ServerFixture,
} from "./helpers.js";

async function post(fixture: ServerFixture, url: string, payload?: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

describe("management API contract", () => {
  let fixture: ServerFixture;

  beforeEach(async () => {
    fixture = await createServerFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("exposes preview, summary, size and source metadata on GET /reviews", async () => {
    const source = path.join(fixture.sourceRoot, "pending-notes.txt");
    const body = "pending review notes for the finance team";
    await writeFile(source, body, "utf8");
    const target = path.join(fixture.sandboxRoot, "_Review", "pending-notes.txt");
    const result = await fixture.host.runtime.executor.execute({
      sourcePath: source,
      targetPath: target,
      strategy: "move",
      sourceId: "test-source",
      adapterId: "generic-download",
      confidence: 0.2,
      mime: "text/plain",
      category: "Documents/Text",
      tags: [],
      summary: "Pending review notes summary",
      originalName: "pending-notes.txt",
      router: "mock",
      textPreview: "pending review preview",
      targetDir: "_Review",
      suggestedDir: "Workspace/Documents/Text",
      review: true,
    });
    expect(result.record.review).toBe(true);

    const response = await fixture.authed("/api/v1/reviews");
    expect(response.status).toBe(200);
    const items = jsonArr(await jsonData(response), "items");
    expect(items).toHaveLength(1);
    const item = items[0];
    if (!item) throw new Error("Expected a pending review item");
    expect(jsonStr(item, "txId")).toBe(result.record.txId);
    expect(item.sourceId).toBe("test-source");
    expect(item.summary).toBe("Pending review notes summary");
    expect(item.textPreview).toBe("pending review preview");
    expect(item.size).toBe(Buffer.byteLength(body, "utf8"));
    expect("fileId" in item).toBe(false);
  });

  it("returns related transactions and feedback on file detail", async () => {
    const source = path.join(fixture.sourceRoot, "detail-report.txt");
    await writeFile(source, "detail report body", "utf8");

    const processed = await post(fixture, "/api/v1/process", { path: source });
    expect(processed.status).toBe(200);
    const result = await jsonData(processed);
    const txId = jsonStr(jsonProp(result, "record"), "txId");
    const indexed = fixture.host.runtime.ledger.findByPath(jsonStr(result, "targetPath"));
    if (!indexed) throw new Error("Expected the processed file to be indexed");

    const detail = await fixture.authed(`/api/v1/files/${indexed.id}`);
    expect(detail.status).toBe(200);
    const data = await jsonData(detail);
    expect(data.exists).toBe(true);
    expect(jsonArr(data, "transactions").map((entry) => entry.txId)).toContain(txId);
    expect(jsonArr(data, "feedback")).toEqual([]);

    const orphan = path.join(fixture.sandboxRoot, "Workspace", "Documents", "orphan-note.txt");
    await writeFile(orphan, "orphan note", "utf8");
    fixture.host.runtime.ledger.recordFile({
      path: orphan,
      sha256: "a".repeat(64),
      size: 11,
      mime: "text/plain",
      ext: ".txt",
      category: "Documents",
    });
    const orphanIndexed = fixture.host.runtime.ledger.findByPath(orphan);
    if (!orphanIndexed) throw new Error("Expected the orphan file to be indexed");

    const orphanDetail = await fixture.authed(`/api/v1/files/${orphanIndexed.id}`);
    expect(orphanDetail.status).toBe(200);
    const orphanData = await jsonData(orphanDetail);
    expect(jsonArr(orphanData, "transactions")).toEqual([]);
    expect(jsonArr(orphanData, "feedback")).toEqual([]);
  });

  it("lists skills with frontmatter description and validation state", async () => {
    const scaffolded = await post(fixture, "/api/v1/skills/scaffold", {
      id: "resume-sort",
      description:
        "Sort resumes and portfolio files into Workspace/Career. Use when the user asks where a CV belongs.",
    });
    expect(scaffolded.status).toBe(201);

    const response = await fixture.authed("/api/v1/skills");
    expect(response.status).toBe(200);
    const data = await jsonData(response);
    const skill = jsonArr(data, "skills").find((entry) => entry.id === "resume-sort");
    if (!skill) throw new Error("Expected scaffolded skill in GET /skills");
    expect(skill.name).toBe("resume-sort");
    expect(String(skill.description)).toContain("Sort resumes");
    expect(skill.valid).toBe(true);
  });

  it("deletes a source registration without touching user files", async () => {
    const root = path.join(fixture.tempDir, "delete-source-root");
    await mkdir(root);
    const keep = path.join(root, "keep.txt");
    await writeFile(keep, "keep me", "utf8");

    const created = await post(fixture, "/api/v1/sources", {
      id: "temp-source",
      root,
      kind: "l2",
      adapter: "user:temp-source",
      strategy: "index-only",
      customAdapter: { version: 1, id: "temp-source" },
    });
    expect(created.status).toBe(201);

    const removed = await fixture.authed("/api/v1/sources/temp-source", { method: "DELETE" });
    expect(removed.status).toBe(200);
    const result = await jsonData(removed);
    expect(result.id).toBe("temp-source");
    expect(result.deleted).toBe(true);
    expect(jsonArr(result, "sources").map((entry) => entry.id)).toEqual(["test-source"]);
    expect(existsSync(keep)).toBe(true);

    const listed = await fixture.authed("/api/v1/sources");
    expect(jsonArr(await jsonData(listed), "sources").map((entry) => entry.id)).toEqual(["test-source"]);

    const again = await fixture.authed("/api/v1/sources/temp-source", { method: "DELETE" });
    expect(again.status).toBe(404);
    expect((await jsonError(again)).code).toBe("SOURCE_NOT_FOUND");
    expect(existsSync(keep)).toBe(true);
  });

  it("returns real sandbox directories from POST /sandbox/init", async () => {
    const init = await post(fixture, "/api/v1/sandbox/init");
    expect(init.status).toBe(200);
    const data = await jsonData(init);
    const status = await jsonData(await fixture.authed("/api/v1/status"));
    expect(data.workspace).toBe(status.workspaceDir);
    expect(data.review).toBe(status.reviewDir);
    expect(data.trash).toBe(status.trashDir);
    expect(data.database).toBe(status.database);
    expect(data.driver).toBe(status.driver);
    expect(data.inbox).toBe(path.join(fixture.sandboxRoot, "_Inbox_Test"));
    expect(data.workspaceTopLevelDirs).toEqual(expect.arrayContaining(["Documents"]));
  });

  it("searches the knowledge base with filters and pagination", async () => {
    for (const name of ["kb-alpha.txt", "kb-beta.txt", "kb-gamma.md"]) {
      const source = path.join(fixture.sourceRoot, name);
      await writeFile(source, `knowledge base ${name}`, "utf8");
      const processed = await post(fixture, "/api/v1/process", { path: source });
      expect(processed.status).toBe(200);
    }

    const empty = await fixture.authed("/api/v1/knowledge/search?query=zzz-no-such-hit");
    expect(empty.status).toBe(200);
    expect(jsonArr(await jsonData(empty), "items")).toEqual([]);

    const byExtension = await fixture.authed("/api/v1/knowledge/search?extension=.txt");
    const txtItems = jsonArr(await jsonData(byExtension), "items");
    expect(txtItems.length).toBeGreaterThanOrEqual(2);
    expect(txtItems.every((entry) => entry.ext === ".txt")).toBe(true);

    const category = txtItems[0]?.category;
    expect(typeof category).toBe("string");
    const byCategory = await fixture.authed(
      `/api/v1/knowledge/search?category=${encodeURIComponent(String(category))}`,
    );
    const categoryItems = jsonArr(await jsonData(byCategory), "items");
    expect(categoryItems.length).toBeGreaterThanOrEqual(1);
    expect(categoryItems.every((entry) => entry.category === category)).toBe(true);

    const firstPage = await jsonData(await fixture.authed("/api/v1/knowledge/search?limit=1&offset=0"));
    const secondPage = await jsonData(await fixture.authed("/api/v1/knowledge/search?limit=1&offset=1"));
    const firstItem = jsonArr(firstPage, "items")[0];
    const secondItem = jsonArr(secondPage, "items")[0];
    if (!firstItem || !secondItem) throw new Error("Expected two paged knowledge results");
    expect(firstItem.id).not.toBe(secondItem.id);
    expect(Number(jsonProp(firstPage, "pagination").total)).toBeGreaterThanOrEqual(3);
  });
});
