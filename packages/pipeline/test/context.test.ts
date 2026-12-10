import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildRouterPrompt } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ContextAssembler } from "../src/context.js";
import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

describe("shared L1/L2/L3 context assembler", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-context-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("renders taxonomy, vault tree, review backlog, rules and correction memory", async () => {
    env = await createTestEnvironment(tempDir, {
      rules: [
        {
          id: "installers",
          description: "Installer containers",
          enabled: true,
          match: { extensions: [".msi"] },
          action: { category: "Software", targetDir: "Workspace/Software/Installers", confidence: 1 },
        },
      ],
    });
    const finance = path.join(env.sandboxRoot, "Workspace", "Finance");
    await mkdir(finance, { recursive: true });
    await writeFile(path.join(finance, "invoice-2025.pdf"), "invoice", "utf8");

    const reviewFile = path.join(env.sandboxRoot, "_Review", "mystery.bin");
    await writeFile(reviewFile, "binary", "utf8");
    env.ledger.createTransaction({
      txId: "tx_review_context",
      createdAt: Date.now(),
      status: "applied",
      dryRun: false,
      category: "Review",
      review: true,
      suggestedDir: "Workspace/Finance",
      originalName: "mystery.bin",
      mime: "application/octet-stream",
      operations: [
        {
          seq: 0,
          type: "move",
          strategy: "move",
          status: "done",
          srcPath: path.join(env.sourceRoot, "mystery.bin"),
          dstPath: reviewFile,
          createdAt: Date.now(),
        },
      ],
    });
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

    const activeEnv = env;
    const assembler = new ContextAssembler(activeEnv.config, activeEnv.ledger, (profile) =>
      activeEnv.learning.recall(profile),
    );
    const snapshot = await assembler.snapshot();
    const prompt = assembler.renderSystemPrompt(snapshot);

    expect(snapshot.counts.reviewPending).toBe(1);
    expect(snapshot.counts.workspaceFiles).toBe(1);
    expect(snapshot.review[0]).toMatchObject({
      txId: "tx_review_context",
      suggestedDir: "Workspace/Finance",
    });
    expect(snapshot.directories.find((entry) => entry.path === "Workspace/Finance")).toMatchObject({
      fileCount: 1,
      sampleFiles: ["invoice-2025.pdf"],
    });

    expect(prompt).toContain("Test taxonomy");
    expect(prompt).toContain("Workspace/Finance (1 direct file): invoice-2025.pdf");
    expect(prompt).toContain("tx_review_context");
    expect(prompt).toContain("installers");
    expect(prompt).toContain("invoices belong in Finance");
    expect(prompt).toContain("CORRECTION MEMORY");
    expect(assembler.renderStatus(snapshot)).toContain("PIFV");

    const matched = await assembler.snapshot({ keyword: "invoice" });
    expect(matched.corrections[0]?.fileName).toBe("invoice-2025.pdf");
  });

  it("renders the operating procedure for the selected guard mode", async () => {
    env = await createTestEnvironment(tempDir);
    const activeEnv = env;
    const assembler = new ContextAssembler(activeEnv.config, activeEnv.ledger);

    const snapshot = await assembler.snapshot();
    expect(assembler.renderSystemPrompt(snapshot)).toContain("Never bypass fs-guard");
    expect(assembler.renderSystemPrompt(snapshot, { guardMode: "safe" })).toContain("Never bypass fs-guard");

    const dev = assembler.renderSystemPrompt(snapshot, { guardMode: "dev" });
    expect(dev).not.toContain("Never bypass fs-guard");
    expect(dev).toContain("may edit any file inside the repository");

    const unrestricted = assembler.renderSystemPrompt(snapshot, { guardMode: "unrestricted" });
    expect(unrestricted).not.toContain("Never bypass fs-guard");
    expect(unrestricted).toContain("not ledger-tracked");
    expect(unrestricted).toContain("cannot be undone");
    expect(unrestricted).toContain("plan_batch");
    expect(unrestricted).toContain("resolve_review");
  });

  it("feeds source policy, metadata, warnings and recalled corrections into the router prompt", async () => {
    env = await createTestEnvironment(tempDir);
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

    const sourcePath = path.join(env.sourceRoot, "invoice-2026.pdf");
    const activeEnv = env;
    const assembler = new ContextAssembler(activeEnv.config, activeEnv.ledger, (profile) =>
      activeEnv.learning.recall(profile),
    );
    const { input, directoryMap } = await assembler.buildRouterInput({
      profile: {
        path: sourcePath,
        name: "invoice-2026.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        size: 120,
        sha256: "a".repeat(64),
        textPreview: "invoice total 120 CNY",
        metadata: { archive: "zip", entries: ["2026-发票.pdf"] },
        warnings: ["zip metadata skipped: demo warning"],
      },
      sourcePolicy: env.config.sources.sources[0],
    });

    expect(directoryMap.length).toBeGreaterThan(0);
    expect(input.sourcePolicy).toMatchObject({
      id: "test-source",
      kind: "l1",
      adapter: "generic-download",
      strategy: "move",
    });
    expect(input.feedback?.[0]?.correctedDir).toBe("Workspace/Finance");

    const prompt = buildRouterPrompt(input);
    expect(prompt).toContain("SOURCE POLICY");
    expect(prompt).toContain("id: test-source");
    expect(prompt).toContain("kind: l1");
    expect(prompt).toContain('"entries": [');
    expect(prompt).toContain("demo warning");
    expect(prompt).toContain("invoices belong in Finance");
  });
});
