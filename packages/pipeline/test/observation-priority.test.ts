import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PipelineProcessed, PipelineResult } from "@pifv/pipeline";
import type { SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

const DAY_MS = 86_400_000;

function mustProcess(result: PipelineResult): PipelineProcessed {
  if (result.status === "skipped") throw new Error(result.reason);
  return result;
}

describe("L2 observation priority", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-observation-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("keeps a cold mixed-source cache index-only even when a global rule matches", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "lifecycle-archive",
      source: {
        adapter: "wechat",
        role: "mixed",
        lifecycle: { minAgeDays: 30, archiveStrategy: "copy" },
      },
      rules: [
        {
          id: "global-jpg",
          enabled: true,
          match: { extensions: [".jpg"] },
          action: { targetDir: "Workspace/Media/Images", category: "Media/Images", confidence: 1 },
        },
      ],
    });

    const file = path.join(env.sourceRoot, "FileStorage", "Thumb", "2025-08", "thumb.jpg");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "cold thumbnail bytes", "utf8");
    const old = new Date(Date.now() - 60 * DAY_MS);
    await utimes(file, old, old);

    const result = mustProcess(await env.pipeline.process(file));
    expect(result.tier).toBe(0);
    expect(result.plan.strategy).toBe("index-only");
    expect(result.plan.category).toBe("Cache");
    expect(result.plan.ruleId).toBeUndefined();
    expect(result.targetPath).toBeNull();
    expect(result.profile.sourceContext).toMatchObject({
      software: "WeChat",
      entryClass: "cache",
      lifecycle: { strategy: "index-only" },
    });
  });

  it("lets an explicitly source-scoped rule annotate observation but not archive it", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "lifecycle-archive",
      source: {
        adapter: "wechat",
        role: "asset",
        lifecycle: { minAgeDays: 30, archiveStrategy: "copy" },
      },
      rules: [
        {
          id: "global-msi",
          enabled: true,
          match: { extensions: [".msi"] },
          action: { targetDir: "Workspace/Software/Installers", category: "Software", confidence: 1 },
        },
        {
          id: "source-ttf",
          enabled: true,
          match: { extensions: [".ttf"], sourceIds: ["test-source"] },
          action: { targetDir: "Workspace/Design/Fonts", category: "Design/Fonts", confidence: 1 },
        },
      ],
    });

    const globalFile = path.join(env.sourceRoot, "FileStorage", "File", "2026-12", "hot.msi");
    const explicitFile = path.join(env.sourceRoot, "FileStorage", "File", "2026-12", "font.ttf");
    await mkdir(path.dirname(globalFile), { recursive: true });
    await writeFile(globalFile, "hot installer bytes", "utf8");
    await writeFile(explicitFile, "hot font bytes", "utf8");

    const globalResult = mustProcess(await env.pipeline.process(globalFile));
    expect(globalResult.tier).toBe(0);
    expect(globalResult.plan.category).toBe("Deferred");
    expect(globalResult.plan.ruleId).toBeUndefined();
    expect(globalResult.plan.strategy).toBe("index-only");

    const explicitResult = mustProcess(await env.pipeline.process(explicitFile));
    expect(explicitResult.tier).toBe(1);
    expect(explicitResult.plan.ruleId).toBe("source-ttf");
    expect(explicitResult.plan.strategy).toBe("index-only");
    expect(explicitResult.targetPath).toBeNull();
  });

  it("applies declarative include filters when process has no adapter context", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "index-only",
      source: { adapter: "third-party", role: "asset", includeExtensions: [".pdf"] },
    });

    const file = path.join(env.sourceRoot, "notes.txt");
    await writeFile(file, "not a pdf", "utf8");

    const result = await env.pipeline.process(file);
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.tier).toBe(0);
      expect(result.reason).toContain("source adapter");
    }
  });

  it("rebuilds adapter context when a failed task is retried", async () => {
    let attempts = 0;
    const router: SemanticRouter = {
      id: "mock",
      classify: (input) => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("ECONNRESET while classifying"));
        return Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/PDF",
          category: "Documents/PDF",
          confidence: 1,
          strategy: "copy",
          reasons: ["recovered"],
          tags: [],
          review: false,
          router: "mock",
        });
      },
    };
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "wechat", role: "mixed" },
      router,
    });

    const file = path.join(env.sourceRoot, "FileStorage", "File", "2025-08", "retry.pdf");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "retry me", "utf8");

    await expect(env.pipeline.process(file, { sourceId: "test-source" })).rejects.toThrow("ECONNRESET");
    const outcomes = await env.pipeline.retryDueTasks({ now: Date.now() + 120_000 });
    const retried = outcomes.find((entry) => entry.path === file);
    expect(retried?.status).toBe("retried");
    const result = retried?.result;
    expect(result?.status).not.toBe("skipped");
    if (result && result.status !== "skipped") {
      expect(result.profile.sourceContext).toMatchObject({
        software: "WeChat",
        entryClass: "asset",
      });
    }
  });
});
