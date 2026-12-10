import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PipelineProcessed, PipelineResult } from "@pifv/pipeline";
import type { SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function mustProcess(result: PipelineResult): PipelineProcessed {
  if (result.status === "skipped") throw new Error(result.reason);
  return result;
}

describe("_Review resolution provenance", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-review-provenance-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps the original L2 source path and context after a review move", async () => {
    const router: SemanticRouter = {
      id: "mock",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/PDF",
          category: "Documents/PDF",
          confidence: 0.3,
          strategy: "copy",
          reasons: ["unsure"],
          tags: [],
          review: true,
          router: "mock",
        }),
    };
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "wechat", role: "mixed" },
      router,
    });

    const file = path.join(env.sourceRoot, "FileStorage", "File", "2025-08", "review-me.pdf");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "review provenance bytes", "utf8");

    const processed = mustProcess(
      await env.pipeline.process(file, {
        sourceContext: {
          software: "WeChat",
          relativePath: "FileStorage/File/2025-08/review-me.pdf",
          entryClass: "asset",
        },
      }),
    );
    expect(processed.plan.review).toBe(true);

    const resolved = await env.review.resolve(processed.record.txId, {
      toDir: "Workspace/Documents/PDF",
    });
    expect(resolved.targetPath).toBe(
      path.join(env.sandboxRoot, "Workspace", "Documents", "PDF", "review-me.pdf"),
    );

    const indexed = env.ledger.searchFiles({ query: "review-me" });
    expect(indexed).toHaveLength(1);
    expect(indexed[0]?.path).toBe(resolved.targetPath);
    expect(indexed[0]?.sourcePath).toBe(file);
    expect(indexed[0]?.sourceContext).toMatchObject({
      software: "WeChat",
      entryClass: "asset",
    });
  });

  it("exposes provenance, size and preview metadata for pending review items", async () => {
    const router: SemanticRouter = {
      id: "mock",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/Text",
          category: "Documents/Text",
          confidence: 0.2,
          strategy: "move",
          reasons: ["unsure"],
          tags: [],
          review: true,
          router: "mock",
        }),
    };
    env = await createTestEnvironment(tempDir, { router });

    const file = path.join(env.sourceRoot, "quarterly-notes.txt");
    const body = "quarterly planning notes for the finance team";
    await writeFile(file, body, "utf8");

    const processed = mustProcess(await env.pipeline.process(file));
    expect(processed.record.review).toBe(true);

    const items = await env.review.list(20);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (!item) throw new Error("Expected a pending review item");
    expect(item.txId).toBe(processed.record.txId);
    expect(item.sourceId).toBe("test-source");
    expect(item.summary).toBe(processed.record.summary);
    expect(item.summary).toBeTruthy();
    expect(item.textPreview).toContain("quarterly planning notes");
    expect(item.size).toBe(Buffer.byteLength(body, "utf8"));
    expect(item.exists).toBe(true);
    expect(item.fileId).toBeUndefined();
  });
});
