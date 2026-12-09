import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ActionPlan } from "@pifv/shared";
import type { RouterInput, SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function mustProcess(result: Awaited<ReturnType<TestEnvironment["pipeline"]["process"]>>) {
  if (result.status === "skipped") throw new Error(`unexpected skip: ${result.reason}`);
  return result;
}

function fakeRouter(create: (input: RouterInput) => ActionPlan): {
  router: SemanticRouter;
  calls: RouterInput[];
} {
  const calls: RouterInput[] = [];
  const router: SemanticRouter = {
    id: "mock",
    classify(input) {
      calls.push(input);
      return Promise.resolve(create(input));
    },
  };
  return { router, calls };
}

describe("feedback learning loop", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-learning-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("injects relevant recent corrections into the Tier-2 router input", async () => {
    const { router, calls } = fakeRouter((input) => ({
      sourcePath: input.profile.path,
      targetDir: "Workspace/Finance",
      category: "Finance",
      confidence: 0.91,
      strategy: "move",
      reasons: ["fake semantic decision"],
      tags: ["invoice"],
      review: false,
      router: "mock",
    }));
    env = await createTestEnvironment(tempDir, { router });
    env.ledger.recordFeedback({
      kind: "manual_move",
      fileName: "invoice-2025.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Finance",
      category: "Finance",
      reason: "invoices belong in Finance",
    });

    const source = path.join(env.sourceRoot, "invoice-2026.pdf");
    await writeFile(source, "invoice total 100 CNY", "utf8");
    const result = mustProcess(await env.pipeline.process(source, { dryRun: true }));

    expect(result.tier).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.feedback).toHaveLength(1);
    expect(calls[0]?.feedback?.[0]).toMatchObject({
      kind: "manual_move",
      correctedDir: "Workspace/Finance",
      reason: "invoices belong in Finance",
    });
  });

  it("promotes repeated corrections into a namePattern + extension + MIME proposal", async () => {
    env = await createTestEnvironment(tempDir);
    for (const name of ["invoice-2026.pdf", "invoice-2027.pdf"]) {
      env.ledger.recordFeedback({
        kind: "manual_move",
        fileName: name,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "Workspace/Documents/PDF",
        correctedDir: "Workspace/Finance",
        category: "Finance",
        reason: "invoices belong in Finance",
      });
    }

    const promoted = await env.learning.promote();
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({
      targetDir: "Workspace/Finance",
      sampleCount: 2,
    });

    const proposed = await readFile(path.join(env.config.configDir, "rules.proposed.yaml"), "utf8");
    expect(proposed).toContain("namePattern: invoice");
    expect(proposed).toContain("targetDir: Workspace/Finance");
    expect(proposed).toContain("- .pdf");
    expect(proposed).toContain("- application/pdf");

    expect(await env.learning.promote()).toHaveLength(0);
  });

  it("resolves a review item with a manual move and records the correction", async () => {
    const { router } = fakeRouter((input) => ({
      sourcePath: input.profile.path,
      targetDir: "Workspace/Finance",
      category: "Finance",
      confidence: 0.3,
      strategy: "move",
      reasons: ["too uncertain"],
      tags: ["invoice"],
      review: false,
      router: "mock",
    }));
    env = await createTestEnvironment(tempDir, { router });

    const source = path.join(env.sourceRoot, "invoice.pdf");
    await writeFile(source, "invoice total 250 CNY", "utf8");
    const applied = mustProcess(await env.pipeline.process(source, { dryRun: false }));
    expect(applied.plan.review).toBe(true);
    expect(applied.record.review).toBe(true);

    const items = await env.review.list();
    expect(items).toHaveLength(1);
    expect(items[0]?.suggestedDir).toBe("Workspace/Finance");

    const resolution = await env.review.resolve(applied.record.txId, {
      toDir: "Workspace/Finance",
      reason: "invoices belong in Finance",
    });
    expect(resolution.resolution).toBe("moved");
    expect(resolution.targetPath).toBe(path.join(env.sandboxRoot, "Workspace", "Finance", "invoice.pdf"));
    expect(await readFile(resolution.targetPath, "utf8")).toBe("invoice total 250 CNY");
    await expect(stat(path.join(env.sandboxRoot, "_Review", "invoice.pdf"))).rejects.toThrow();
    expect(await env.review.list()).toHaveLength(0);

    const feedback = env.ledger.listFeedback();
    expect(feedback[0]).toMatchObject({
      kind: "manual_move",
      correctedDir: "Workspace/Finance",
      reason: "invoices belong in Finance",
    });

    const undo = await env.executor.undoLast({ reason: "second thoughts" });
    expect(undo.feedback[0]).toMatchObject({ kind: "undo", reason: "second thoughts" });
    const reopened = await env.review.list();
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.txId).toBe(applied.record.txId);
  });

  it("approves the router suggestion even when it was parked in _Review", async () => {
    const { router } = fakeRouter((input) => ({
      sourcePath: input.profile.path,
      targetDir: "Workspace/Finance",
      category: "Finance",
      confidence: 0.3,
      strategy: "move",
      reasons: ["too uncertain"],
      tags: [],
      review: false,
      router: "mock",
    }));
    env = await createTestEnvironment(tempDir, { router });

    const source = path.join(env.sourceRoot, "statement.pdf");
    await writeFile(source, "bank statement", "utf8");
    const applied = mustProcess(await env.pipeline.process(source, { dryRun: false }));

    const resolution = await env.review.resolve(applied.record.txId, { approve: true });
    expect(resolution.resolution).toBe("approved");
    expect(resolution.targetPath).toBe(path.join(env.sandboxRoot, "Workspace", "Finance", "statement.pdf"));
    expect(env.ledger.listFeedback()[0]?.kind).toBe("review_resolve");
  });
});
