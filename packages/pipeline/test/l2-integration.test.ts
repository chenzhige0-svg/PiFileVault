import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ActionPlan, SourceContext } from "@pifv/shared";
import type { SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function fixedRouter(plan: Omit<ActionPlan, "sourcePath">): SemanticRouter {
  return {
    id: "mock",
    classify: (input) => Promise.resolve({ ...plan, sourcePath: input.profile.path }),
  };
}

describe("L2 adapter integration", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-integration-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("indexes a knowledge-vault entry in place and makes its bibliography searchable", async () => {
    // Deliberately low confidence: an index-only file must not be parked in
    // _Review, because no directory is created and nothing is moved.
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "index-only",
      source: { adapter: "knowledge-vault", role: "asset" },
      router: fixedRouter({
        targetDir: "Workspace/Documents",
        category: "Documents",
        confidence: 0.3,
        strategy: "index-only",
        reasons: ["bibliographic metadata"],
        tags: ["book"],
        review: false,
        router: "mock",
      }),
    });

    const bookDir = path.join(env.sourceRoot, "Calibre Library", "Deep Work");
    await mkdir(bookDir, { recursive: true });
    const book = path.join(bookDir, "book.epub");
    await writeFile(book, "epub bytes", "utf8");

    const sourceContext: SourceContext = {
      software: "Calibre",
      relativePath: "Calibre Library/Deep Work/book.epub",
      channelOrProject: "Deep Work",
      inferredDate: "2016-01-05",
      entryClass: "asset",
      sidecarMetadata: {
        title: "Deep Work",
        creators: ["Cal Newport"],
        subjects: ["Productivity"],
      },
      hints: ["knowledge-vault", "index-only"],
    };

    const result = await env.pipeline.process(book, {
      sourceId: "test-source",
      adapterId: "knowledge-vault",
      sourceContext,
      dryRun: false,
    });
    if (result.status === "skipped") throw new Error(result.reason);

    expect(result.plan.strategy).toBe("index-only");
    expect(result.plan.review).toBe(false);
    expect(result.targetPath).toBeNull();
    await expect(stat(book)).resolves.toBeTruthy();

    const byTitle = env.ledger.searchFiles({ query: "Deep Work" });
    expect(byTitle).toHaveLength(1);
    expect(byTitle[0]?.path).toBe(book);

    const byCreator = env.ledger.searchFiles({ query: "Cal Newport" });
    expect(byCreator).toHaveLength(1);
    expect(byCreator[0]?.path).toBe(book);
  });

  it("renames a generic app export from its sidecar/project context", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "app-export", role: "asset" },
    });

    const projectDir = path.join(env.sourceRoot, "JianyingPro", "Projects", "BrandX");
    await mkdir(projectDir, { recursive: true });
    const source = path.join(projectDir, "output.mp4");
    await writeFile(source, "video bytes", "utf8");

    const sourceContext: SourceContext = {
      software: "Jianying",
      relativePath: "JianyingPro/Projects/BrandX/output.mp4",
      channelOrProject: "BrandX",
      inferredDate: "2026-03-01",
      entryClass: "asset",
      sidecarMetadata: { title: "Launch Final" },
      hints: ["app-export", "project:BrandX"],
    };

    const result = await env.pipeline.process(source, {
      sourceId: "test-source",
      adapterId: "app-export",
      sourceContext,
      dryRun: true,
    });
    if (result.status === "skipped") throw new Error(result.reason);

    expect(result.plan.router).toBe("mock");
    expect(result.plan.targetName).toBe("Launch_Final.mp4");
    expect(result.targetPath).toBe(
      path.join(env.sandboxRoot, "Workspace", "Media", "Video", "Launch_Final.mp4"),
    );
  });
});
