import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { SemanticRouter } from "@pifv/pi-bridge";
import type { ActionPlan } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function mustProcess(result: Awaited<ReturnType<TestEnvironment["pipeline"]["process"]>>) {
  if (result.status === "skipped") throw new Error(`unexpected skip: ${result.reason}`);
  return result;
}

function fixedRouter(plan: Omit<ActionPlan, "sourcePath">): SemanticRouter {
  return {
    id: "mock",
    classify: (input) => Promise.resolve({ ...plan, sourcePath: input.profile.path }),
  };
}

describe("new directory growth", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-newdir-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates a missing allow-listed top-level domain instead of rejecting its child", async () => {
    env = await createTestEnvironment(tempDir, {
      directoryGovernance: { requireConfirmationForNewDirs: false },
      router: fixedRouter({
        targetDir: "Workspace/Documents/Text",
        category: "Documents/Text",
        confidence: 0.95,
        isNewDir: true,
        strategy: "move",
        reasons: ["workshop notes"],
        tags: ["notes"],
        review: false,
        router: "pi",
      }),
    });
    await rm(path.join(env.sandboxRoot, "Workspace", "Documents"), { recursive: true, force: true });

    const source = path.join(env.sourceRoot, "Workshop-Notes.txt");
    await writeFile(source, "workshop agenda and follow-up schedule", "utf8");
    const result = mustProcess(await env.pipeline.process(source, { dryRun: false }));

    expect(result.plan.review).toBe(false);
    expect(result.plan.isNewDir).toBe(true);
    expect(result.targetPath).toBe(
      path.join(env.sandboxRoot, "Workspace", "Documents", "Text", "Workshop-Notes.txt"),
    );
    await expect(stat(result.targetPath as string)).resolves.toBeTruthy();
  });

  it("keeps a missing-parent proposal approvable when confirmation is enabled", async () => {
    env = await createTestEnvironment(tempDir, {
      directoryGovernance: { requireConfirmationForNewDirs: true },
      router: fixedRouter({
        targetDir: "Workspace/Documents/Text",
        category: "Documents/Text",
        confidence: 0.95,
        isNewDir: true,
        strategy: "move",
        reasons: ["workshop notes"],
        tags: ["notes"],
        review: false,
        router: "pi",
      }),
    });
    await rm(path.join(env.sandboxRoot, "Workspace", "Documents"), { recursive: true, force: true });

    const source = path.join(env.sourceRoot, "Workshop-Notes-2.txt");
    await writeFile(source, "workshop agenda and follow-up schedule", "utf8");
    const result = mustProcess(await env.pipeline.process(source, { dryRun: false }));

    expect(result.plan.review).toBe(true);
    expect(result.plan.suggestedNewDir).toBe("Workspace/Documents/Text");
    expect(result.record.suggestedDir).toBe("Workspace/Documents/Text");
    await expect(stat(path.join(env.sandboxRoot, "Workspace", "Documents", "Text"))).rejects.toThrow();

    const resolved = await env.review.resolve(result.record.txId, { approve: true });
    expect(resolved.targetPath).toBe(
      path.join(env.sandboxRoot, "Workspace", "Documents", "Text", "Workshop-Notes-2.txt"),
    );
    await expect(stat(resolved.targetPath)).resolves.toBeTruthy();
  });
});
