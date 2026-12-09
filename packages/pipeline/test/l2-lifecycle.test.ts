import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ActionPlan } from "@pifv/shared";
import { LifecycleSweepService, VaultReconciler } from "@pifv/pipeline";
import type { SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function fixedRouter(plan: Omit<ActionPlan, "sourcePath">): SemanticRouter {
  return {
    id: "mock",
    classify: (input) => Promise.resolve({ ...plan, sourcePath: input.profile.path }),
  };
}

const DAY_MS = 86_400_000;

describe("L2 lifecycle archive", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-lifecycle-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("zips a cold file into a month folder and never re-copies an unchanged source", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "lifecycle-archive",
      source: {
        adapter: "wechat-stub",
        role: "asset",
        lifecycle: { minAgeDays: 1, archiveStrategy: "zip", archiveGrouping: "month" },
      },
      router: fixedRouter({
        targetDir: "Workspace/Archives",
        category: "Archives",
        confidence: 1,
        strategy: "copy",
        reasons: ["cold archive"],
        tags: [],
        review: false,
        router: "mock",
      }),
    });
    const sourceFile = path.join(env.sourceRoot, "report-2025.txt");
    await writeFile(sourceFile, "cold report bytes", "utf8");
    const old = new Date(Date.now() - 5 * DAY_MS);
    await utimes(sourceFile, old, old);

    const result = await env.pipeline.process(sourceFile, { sourceId: "test-source" });
    if (result.status === "skipped") throw new Error(result.reason);

    expect(result.plan.strategy).toBe("zip");
    expect(result.targetPath).toMatch(/Workspace[\\/]Archives[\\/]\d{4}-\d{2}[\\/]report-2025\.zip$/);
    const archive = await readFile(result.targetPath ?? "");
    expect(archive.subarray(0, 2).toString("utf8")).toBe("PK");
    await expect(stat(sourceFile)).resolves.toBeTruthy();

    const fingerprint = env.ledger.getSourceFingerprint("test-source", sourceFile);
    expect(fingerprint?.status).toBe("ingested");

    // Deleting the Workspace copy is a user decision; the unchanged source
    // fingerprint stops the original software folder from being copied again.
    await rm(result.targetPath ?? "", { force: true });
    const second = await env.pipeline.process(sourceFile, { sourceId: "test-source" });
    expect(second.status).toBe("skipped");
    if (second.status === "skipped") expect(second.reason).toContain("unchanged");
  });

  it("re-scans cold lifecycle sources without a filesystem event", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "lifecycle-archive",
      source: {
        adapter: "wechat-stub",
        role: "asset",
        lifecycle: { minAgeDays: 1, archiveStrategy: "copy" },
      },
      router: fixedRouter({
        targetDir: "Workspace/Archives",
        category: "Archives",
        confidence: 1,
        strategy: "copy",
        reasons: ["cold archive"],
        tags: [],
        review: false,
        router: "mock",
      }),
    });
    const coldDir = path.join(env.sourceRoot, "ProjectA");
    await mkdir(coldDir, { recursive: true });
    const cold = path.join(coldDir, "cold.pdf");
    const hot = path.join(coldDir, "hot.pdf");
    await writeFile(cold, "cold", "utf8");
    await writeFile(hot, "hot", "utf8");
    const old = new Date(Date.now() - 5 * DAY_MS);
    await utimes(cold, old, old);

    const sweep = new LifecycleSweepService({
      config: env.config,
      ledger: env.ledger,
      pipeline: env.pipeline,
    });
    const report = await sweep.sweep({ dryRun: true, maxFiles: 10 });
    expect(report.archived).toBe(1);
    expect(report.truncated).toBe(false);
    expect(report.outcomes.map((entry) => entry.path)).toContain(cold);
    expect(report.outcomes.find((entry) => entry.path === hot)?.status).toBe("skipped");
  });
});

describe("L2 semantic reshape", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-semantic-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("stores and searches displayTitle/project for index-only binary assets", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "index-only",
      source: { adapter: "knowledge-vault", role: "asset" },
      router: fixedRouter({
        targetDir: "Workspace/Documents",
        category: "Documents",
        confidence: 0.4,
        strategy: "index-only",
        reasons: ["bibliographic metadata"],
        tags: [],
        review: false,
        router: "mock",
        displayTitle: "Launch Final Cut",
        project: "BrandX",
        summary: "Final campaign cut for the BrandX launch",
      }),
    });
    const file = path.join(env.sourceRoot, "项目_未命名.bin");
    await writeFile(file, "binary", "utf8");

    const result = await env.pipeline.process(file, { sourceId: "test-source" });
    if (result.status === "skipped") throw new Error(result.reason);
    expect(result.plan.displayTitle).toBe("Launch Final Cut");
    expect(result.plan.project).toBe("BrandX");

    const byTitle = env.ledger.searchFiles({ query: "Launch Final Cut" });
    expect(byTitle).toHaveLength(1);
    expect(byTitle[0]?.displayTitle).toBe("Launch Final Cut");
    expect(byTitle[0]?.project).toBe("BrandX");

    const byProject = env.ledger.searchFiles({ query: "BrandX" });
    expect(byProject).toHaveLength(1);
  });

  it("prunes index-only dead links and marks the source fingerprint missing", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "index-only",
      source: { adapter: "knowledge-vault", role: "asset" },
      router: fixedRouter({
        targetDir: "Workspace/Documents",
        category: "Documents",
        confidence: 1,
        strategy: "index-only",
        reasons: ["index"],
        tags: [],
        review: false,
        router: "mock",
      }),
    });
    const file = path.join(env.sourceRoot, "library", "paper.pdf");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "paper bytes", "utf8");

    const processed = await env.pipeline.process(file, { sourceId: "test-source" });
    if (processed.status === "skipped") throw new Error(processed.reason);
    expect(env.ledger.findByPath(file)).toBeDefined();

    await rm(file, { force: true });
    const reconciler = new VaultReconciler({
      config: env.config,
      ledger: env.ledger,
      learning: env.learning,
      executor: env.executor,
    });
    const report = await reconciler.reconcile();
    expect(report.changes.some((change) => change.kind === "source_pruned" && change.from === file)).toBe(
      true,
    );
    expect(env.ledger.findByPath(file)).toBeUndefined();
    expect(env.ledger.getSourceFingerprint("test-source", file)?.status).toBe("missing");
  });
});
