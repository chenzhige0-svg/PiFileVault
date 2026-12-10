import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import {
  createServerFixture,
  jsonArr,
  jsonData,
  jsonProp,
  jsonStr,
  type JsonObject,
  type ServerFixture,
} from "./helpers.js";

async function post(fixture: ServerFixture, url: string, payload?: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

async function patch(fixture: ServerFixture, url: string, payload: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function waitForJob(fixture: ServerFixture, jobId: string): Promise<JsonObject> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await fixture.authed(`/api/v1/jobs/${jobId}`);
    expect(response.status).toBe(200);
    const job = await jsonData(response);
    if (job.status !== "queued" && job.status !== "running") return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("server core workflow", () => {
  let fixture: ServerFixture;

  beforeEach(async () => {
    fixture = await createServerFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("selects the runtime requested by /process while keeping the mutation lock", async () => {
    const source = path.join(fixture.sourceRoot, "invoice_router.txt");
    await writeFile(source, "invoice router selection", "utf8");

    const runtimeFor = vi.spyOn(fixture.host, "runtimeFor");
    const response = await post(fixture, "/api/v1/process", {
      path: source,
      dryRun: true,
      routerMode: "mock",
    });
    expect(response.status).toBe(200);
    expect(runtimeFor).toHaveBeenCalledWith("mock");
    runtimeFor.mockRestore();
  });

  it("runs process, lists files, previews text, and undoes a move", async () => {
    const source = path.join(fixture.sourceRoot, "invoice_2026.txt");
    await writeFile(source, "invoice total 100", "utf8");

    const dry = await post(fixture, "/api/v1/process", {
      path: source,
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    const planned = await jsonData(dry);
    expect(planned.status).toBe("planned");
    const plannedTargetPath = jsonStr(planned, "targetPath");
    expect(plannedTargetPath).toContain(path.join("Workspace", "Finance"));
    expect(existsSync(plannedTargetPath)).toBe(false);

    const applied = await post(fixture, "/api/v1/process", { path: source });
    expect(applied.status).toBe(200);
    const result = await jsonData(applied);
    expect(result.status).toBe("applied");
    expect(existsSync(jsonStr(result, "targetPath"))).toBe(true);
    expect(existsSync(source)).toBe(false);

    const files = await fixture.authed("/api/v1/files?query=invoice");
    expect(files.status).toBe(200);
    const items = jsonArr(await jsonData(files), "items");
    expect(items.length).toBeGreaterThan(0);
    const indexed = items[0];
    if (!indexed) throw new Error("Expected indexed file");
    const indexedId = Number(indexed.id);

    const preview = await fixture.authed(`/api/v1/files/${indexedId}/preview`);
    expect(preview.status).toBe(200);
    const previewData = await jsonData(preview);
    expect(previewData.previewType).toBe("text");
    expect(previewData.text).toContain("invoice total 100");

    const raw = await fixture.authed(`/api/v1/files/${indexedId}/preview?raw=1`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await raw.text()).toContain("invoice total 100");

    const undo = await post(fixture, "/api/v1/transactions/undo-last", { reason: "test" });
    expect(undo.status).toBe(200);
    const undoData = await jsonData(undo);
    expect(Array.isArray(undoData.restored) ? undoData.restored.length : 0).toBeGreaterThan(0);
    expect(existsSync(source)).toBe(true);
  });

  it("stages, overrides, applies, and lists a plan", async () => {
    await writeFile(path.join(fixture.sourceRoot, "invoice_a.txt"), "invoice a", "utf8");
    await writeFile(path.join(fixture.sourceRoot, "invoice_b.txt"), "invoice b", "utf8");

    const created = await post(fixture, "/api/v1/plans", { dir: fixture.sourceRoot });
    expect(created.status).toBe(201);
    const plan = await jsonData(created);
    const planFiles = jsonArr(plan, "files");
    expect(planFiles.length).toBe(2);
    expect(plan.applied).toBe(false);

    const listed = await fixture.authed("/api/v1/plans");
    expect(jsonArr(await jsonData(listed), "items").length).toBe(1);

    const item = planFiles[0];
    if (!item) throw new Error("Expected plan file");
    const planId = jsonStr(plan, "id");
    const overridden = await patch(fixture, `/api/v1/plans/${planId}/items`, {
      sourcePath: jsonStr(item, "sourcePath"),
      targetDir: "Workspace/Documents/Text",
      reason: "keep text notes together",
    });
    expect(overridden.status).toBe(200);
    const overrideData = await jsonData(overridden);
    expect(jsonProp(jsonProp(overrideData, "entry"), "plan").targetDir).toBe("Workspace/Documents/Text");
    expect(jsonProp(overrideData, "feedback").kind).toBe("override");

    const applied = await post(fixture, `/api/v1/plans/${planId}/apply`);
    expect(applied.status).toBe(200);
    const appliedData = await jsonData(applied);
    const appliedEntries = jsonArr(appliedData, "applied");
    expect(appliedEntries.length).toBe(2);
    for (const entry of appliedEntries) {
      expect(existsSync(jsonStr(entry, "targetPath"))).toBe(true);
    }

    const fetched = await fixture.authed(`/api/v1/plans/${planId}`);
    expect((await jsonData(fetched)).applied).toBe(true);
  });

  it("resolves a low-confidence file through the review API", async () => {
    const source = path.join(fixture.sourceRoot, "mystery.xyz");
    await writeFile(source, Buffer.from([0, 1, 2, 3, 4, 5]));

    const processed = await post(fixture, "/api/v1/process", { path: source });
    expect(processed.status).toBe(200);
    const result = await jsonData(processed);
    expect(result.status).toBe("applied");
    const record = jsonProp(result, "record");
    expect(record.review).toBe(true);

    const reviews = await fixture.authed("/api/v1/reviews");
    expect(reviews.status).toBe(200);
    const items = jsonArr(await jsonData(reviews), "items");
    expect(items.length).toBe(1);
    const reviewItem = items[0];
    if (!reviewItem) throw new Error("Expected review item");
    const txId = jsonStr(reviewItem, "txId");
    expect(txId).toBe(jsonStr(record, "txId"));

    const moved = await post(fixture, `/api/v1/reviews/${txId}/move`, {
      toDir: "Workspace/Documents/Text",
      reason: "explicit review decision",
    });
    expect(moved.status).toBe(200);
    const resolution = await jsonData(moved);
    expect(existsSync(jsonStr(resolution, "targetPath"))).toBe(true);
    expect(resolution.resolution).toBe("moved");

    const after = await fixture.authed("/api/v1/reviews");
    expect(jsonArr(await jsonData(after), "items").length).toBe(0);
  });

  it("runs a cancellable background scan job", async () => {
    await writeFile(path.join(fixture.sourceRoot, "scan_a.txt"), "a", "utf8");
    await writeFile(path.join(fixture.sourceRoot, "scan_b.txt"), "b", "utf8");

    const started = await post(fixture, "/api/v1/scans", {
      dir: fixture.sourceRoot,
      dryRun: true,
    });
    expect(started.status).toBe(202);
    const job = await jsonData(started);
    expect(job.kind).toBe("scan");

    const finished = await waitForJob(fixture, jsonStr(job, "id"));
    expect(finished.status).toBe("completed");
    const report = jsonProp(finished, "report");
    const counts = jsonProp(finished, "counts");
    expect(report.total).toBe(2);
    expect(Number(counts.planned) + Number(counts.skipped)).toBeGreaterThanOrEqual(2);

    const jobs = await fixture.authed("/api/v1/jobs");
    expect(jsonArr(await jsonData(jobs), "items").length).toBe(1);
  });

  it("starts and stops the watcher", async () => {
    const started = await post(fixture, "/api/v1/watcher/start", {});
    expect(started.status).toBe(200);
    expect((await jsonData(started)).running).toBe(true);

    const status = await fixture.authed("/api/v1/watcher");
    const watcher = await jsonData(status);
    expect(watcher.running).toBe(true);
    expect(watcher.sourceIds).toEqual(["test-source"]);
    expect(watcher.detectedCount).toBe(0);
    expect(watcher.stabilityMs).toBe(100);
    expect(watcher.concurrency).toBe(2);

    const systemStatus = await jsonData(await fixture.authed("/api/v1/status"));
    expect(jsonProp(systemStatus, "watcher")).toMatchObject({
      sourceIds: ["test-source"],
      detectedCount: 0,
      stabilityMs: 100,
      concurrency: 2,
    });

    const stopped = await post(fixture, "/api/v1/watcher/stop");
    expect(stopped.status).toBe(200);
    const stoppedData = await jsonData(stopped);
    expect(stoppedData.running).toBe(false);
    expect(stoppedData.sourceIds).toEqual([]);
  });

  it("hot-mounts a published custom source without restarting the watcher", async () => {
    const root = path.join(fixture.tempDir, "reader-export");
    await mkdir(root);
    const runtime = fixture.host.runtime;
    const started = fixture.host.watcher.status();
    expect(started.running).toBe(false);
    await fixture.host.watcher.start();
    const startedAt = fixture.host.watcher.status().startedAt;
    const response = await post(fixture, "/api/v1/sources", {
      id: "reader-export",
      root,
      kind: "l2",
      adapter: "user:reader-export",
      strategy: "index-only",
      customAdapter: { version: 1, id: "reader-export" },
    });
    expect(response.status).toBe(201);
    expect(fixture.host.runtime).toBe(runtime);
    expect(fixture.host.watcher.status()).toMatchObject({ running: true, startedAt });
    expect(fixture.host.watcher.status().watchedRoots).toContain(root);
    const file = path.join(root, "report.txt");
    await writeFile(file, "source fixture", "utf8");
    await expect
      .poll(() => runtime.ledger.searchFiles({ sourceId: "reader-export" }).length, {
        timeout: 5000,
      })
      .toBe(1);
    expect(await readFile(file, "utf8")).toBe("source fixture");
  });
});
