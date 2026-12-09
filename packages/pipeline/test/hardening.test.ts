import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  RulesFileSchema,
  appendProposedRule,
  expandUserPath,
  validateRules,
  type ActionPlan,
} from "@pifv/shared";
import type { RouterInput, SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ExtractorClient,
  LearningService,
  VaultReconciler,
  areDirectoryNamesEquivalent,
  isClearFromLightProfile,
} from "../src/index.js";
import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

describe("pillars 1-5 hardening", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-hardening-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("schedules exponential backoff retries in task_queue for transient errors and consumes due tasks", async () => {
    let failNext = true;
    const router: SemanticRouter = {
      id: "mock",
      classify: (input) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("ETIMEDOUT upstream model timeout"));
        }
        return Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Finance",
          category: "Finance",
          confidence: 0.9,
          strategy: "move",
          reasons: ["recovered"],
          tags: [],
          review: false,
          router: "pi",
        });
      },
    };
    env = await createTestEnvironment(tempDir, { router });

    const src = path.join(env.sourceRoot, "timeout-invoice.txt");
    await writeFile(src, "invoice retry payload", "utf8");

    await expect(env.pipeline.process(src, { sourceId: "test-source" })).rejects.toThrow(/ETIMEDOUT/);
    const task = env.ledger.getTask(src, "test-source");
    expect(task?.status).toBe("failed");
    expect(task?.attempts).toBe(1);
    expect(task?.nextRetryAt).toBeGreaterThan(Date.now() - 100);

    // Before backoff expires, retryDueTasks does nothing
    const premature = await env.pipeline.retryDueTasks({ now: (task?.nextRetryAt ?? 0) - 100 });
    expect(premature).toEqual([]);

    // Once due, retryDueTasks reprocesses the file cleanly
    const retried = await env.pipeline.retryDueTasks({ now: (task?.nextRetryAt ?? 0) + 10 });
    expect(retried).toHaveLength(1);
    expect(retried[0]?.status).toBe("retried");
    expect(env.ledger.getTask(src, "test-source")?.status).toBe("done");
    expect(
      await readFile(path.join(env.sandboxRoot, "Workspace", "Finance", "timeout-invoice.txt"), "utf8"),
    ).toBe("invoice retry payload");
  });

  it("never skips extraction solely because a PDF/image filename looks clear when supportsTools is true", async () => {
    const extractSpy = vi.fn((filePath: string): Promise<string> =>
      Promise.resolve(`extracted ${path.basename(filePath)}`),
    );
    const classify = vi.fn((input: RouterInput): Promise<ActionPlan> =>
      Promise.resolve({
        sourcePath: input.profile.path,
        targetDir: "Workspace/Finance",
        category: "Finance",
        confidence: 0.95,
        strategy: "move",
        reasons: ["ok"],
        tags: [],
        review: false,
        router: "pi",
      }),
    );
    const router: SemanticRouter = { id: "pi", supportsTools: true, classify };
    env = await createTestEnvironment(tempDir, { router });

    // Verify isClearFromLightProfile returns false for rich documents even with "invoice" in filename
    expect(
      isClearFromLightProfile({
        path: path.join(env.sourceRoot, "invoice_scan.pdf"),
        name: "invoice_scan.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        size: 100,
        sha256: "a".repeat(64),
        textPreview: "",
        metadata: {},
        warnings: [],
      }),
    ).toBe(false);

    const extractSpyWrapper = vi
      .spyOn(ExtractorClient.prototype, "extract")
      .mockImplementation(async (filePath: string) => ({
        path: filePath,
        name: path.basename(filePath),
        ext: ".pdf",
        mime: "application/pdf",
        size: 12,
        sha256: "b".repeat(64),
        textPreview: await extractSpy(filePath),
        metadata: { extractor: "mock-light" },
        warnings: [],
      }));

    const pdf = path.join(env.sourceRoot, "invoice_scan.pdf");
    await writeFile(pdf, "%PDF-1.4\ninvoice content", "utf8");
    await env.pipeline.process(pdf);
    expect(extractSpyWrapper).toHaveBeenCalledWith(pdf, expect.any(String), { light: true });
    expect(classify.mock.calls[0]?.[0].profile.textPreview).toContain("extracted invoice_scan.pdf");
  });

  it("ignores unresolved _Review copies during Tier-0 dedup and trashes L1 duplicate downloads", async () => {
    const lowRouter: SemanticRouter = {
      id: "mock",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Finance",
          category: "Finance",
          confidence: 0.4,
          strategy: "move",
          reasons: ["unsure"],
          tags: [],
          review: true,
          router: "mock",
        }),
    };
    env = await createTestEnvironment(tempDir, { router: lowRouter });

    const first = path.join(env.sourceRoot, "ambiguous-1.txt");
    await writeFile(first, "identical content bytes", "utf8");
    const firstRes = await env.pipeline.process(first);
    expect(firstRes.status).toBe("applied");
    if (firstRes.status === "applied") expect(firstRes.plan.review).toBe(true);

    // Second copy with identical bytes must NOT be skipped just because first copy is parked in _Review
    const second = path.join(env.sourceRoot, "ambiguous-2.txt");
    await writeFile(second, "identical content bytes", "utf8");
    const secondRes = await env.pipeline.process(second);
    expect(secondRes.status).toBe("applied");

    // Once approved into Workspace, a 3rd L1 duplicate copy IS deduplicated and moved to _Trash
    if (firstRes.status === "applied") {
      await env.review.resolve(firstRes.record.txId, { toDir: "Workspace/Finance" });
    }
    const third = path.join(env.sourceRoot, "ambiguous-3.txt");
    await writeFile(third, "identical content bytes", "utf8");
    const thirdRes = await env.pipeline.process(third);
    expect(thirdRes.status).toBe("skipped");
    if (thirdRes.status === "skipped") {
      expect(thirdRes.tier).toBe(0);
      expect(thirdRes.reason).toContain("duplicate content");
    }
    await expect(stat(third)).rejects.toThrow();
  });

  it("enforces governance on review move --to, batch approves by suggestedDir, and preserves originalName in _Review", async () => {
    const suggestRouter: SemanticRouter = {
      id: "pi",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/Contracts",
          targetName: "Hallucinated_Rename.txt",
          category: "Documents/Contracts",
          confidence: 0.95,
          isNewDir: true,
          strategy: "move",
          reasons: ["contract"],
          tags: ["contract"],
          review: false,
          router: "pi",
        }),
    };
    env = await createTestEnvironment(tempDir, {
      router: suggestRouter,
      directoryGovernance: { requireConfirmationForNewDirs: true },
    });
    await mkdir(path.join(env.sandboxRoot, "Workspace", "Documents", "Books"), { recursive: true });

    const a = path.join(env.sourceRoot, "raw_contract_1.txt");
    const b = path.join(env.sourceRoot, "raw_contract_2.txt");
    await writeFile(a, "contract a", "utf8");
    await writeFile(b, "contract b", "utf8");
    const resA = await env.pipeline.process(a);
    const resB = await env.pipeline.process(b);
    expect(resA.status).toBe("applied");
    expect(resB.status).toBe("applied");

    // Physically stored in _Review under originalName rather than Hallucinated_Rename.txt
    expect(await readFile(path.join(env.sandboxRoot, "_Review", "raw_contract_1.txt"), "utf8")).toBe(
      "contract a",
    );
    const items = await env.review.list();
    expect(items[0]?.suggestedName).toBe("Hallucinated_Rename.txt");

    // Reject illegal paths on review move --to
    if (resA.status === "applied") {
      await expect(
        env.review.resolve(resA.record.txId, { toDir: "Workspace/Documents/中文目录/深层" }),
      ).rejects.toThrow(/governance/i);
      await expect(
        env.review.resolve(resA.record.txId, { toDir: "Workspace/Documents/Ebooks" }),
      ).rejects.toThrow(/near-duplicate/i);
    }

    // Batch approve remaining/matching items with --restore-name behavior
    const batch = await env.review.approveBySuggestedDir("Workspace/Documents/Contracts", {
      restoreName: true,
      reason: "contracts verified",
    });
    expect(batch.matched).toBe(2);
    expect(batch.resolved).toHaveLength(2);
    expect(
      await readFile(
        path.join(env.sandboxRoot, "Workspace", "Documents", "Contracts", "raw_contract_1.txt"),
        "utf8",
      ),
    ).toBe("contract a");
    expect(
      await readFile(
        path.join(env.sandboxRoot, "Workspace", "Documents", "Contracts", "raw_contract_2.txt"),
        "utf8",
      ),
    ).toBe("contract b");
  });

  it("serializes concurrent finalize checks so parallel new-dir requests do not race", async () => {
    const newDirRouter: SemanticRouter = {
      id: "pi",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/InvoicesArchive",
          category: "Documents/InvoicesArchive",
          confidence: 0.96,
          isNewDir: true,
          strategy: "move",
          reasons: ["new subdir"],
          tags: [],
          review: false,
          router: "pi",
        }),
    };
    env = await createTestEnvironment(tempDir, {
      router: newDirRouter,
      directoryGovernance: { requireConfirmationForNewDirs: false, newDirConfidenceThreshold: 0.9 },
    });

    const f1 = path.join(env.sourceRoot, "concurrent-1.txt");
    const f2 = path.join(env.sourceRoot, "concurrent-2.txt");
    await writeFile(f1, "c1", "utf8");
    await writeFile(f2, "c2", "utf8");

    const [r1, r2] = await Promise.all([env.pipeline.process(f1), env.pipeline.process(f2)]);
    expect(r1.status).toBe("applied");
    expect(r2.status).toBe("applied");
    if (r1.status === "applied" && r2.status === "applied") {
      const newFlags = [r1.plan.isNewDir, r2.plan.isNewDir].sort();
      expect(newFlags).toEqual([false, true]);
    }
  });

  it("validates rules.yaml targetDir under Workspace/**, expands aliases + ~/, and reconciles manual Explorer moves", async () => {
    const badRules = RulesFileSchema.parse({
      rules: [
        {
          id: "outside-ws",
          description: "invalid rule outside Workspace",
          match: { extensions: [".txt"] },
          action: { category: "Docs", targetDir: "Documents/PDF", confidence: 1 },
        },
      ],
    });
    expect(() => validateRules(badRules)).toThrow(/Workspace/);

    const configDir = path.join(tempDir, "cfg");
    await mkdir(configDir, { recursive: true });
    await expect(
      appendProposedRule(configDir, {
        id: "bad-prop",
        description: "outside",
        extensions: [".txt"],
        targetDir: "_Trash/Foo",
        category: "Foo",
      }),
    ).rejects.toThrow(/Workspace/);

    expect(expandUserPath("~/Downloads")).toBe(path.join(os.homedir(), "Downloads"));

    expect(areDirectoryNamesEquivalent("Contracts", "Agreements")).toBe(true);
    expect(areDirectoryNamesEquivalent("Contracts", "合同")).toBe(true);
    expect(areDirectoryNamesEquivalent("Books", "Ebooks")).toBe(true);
    expect(areDirectoryNamesEquivalent("Notes", "Memos")).toBe(true);
    expect(areDirectoryNamesEquivalent("Screenshots", "Captures")).toBe(true);
    expect(areDirectoryNamesEquivalent("Blueprints", "Schematics", [["Blueprints", "Schematics"]])).toBe(
      true,
    );

    // Explorer reconciliation + non-repeated broad promotion skipping
    const unsureRouter: SemanticRouter = {
      id: "mock",
      classify: (input) =>
        Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Unsorted",
          category: "Unsorted",
          confidence: 0.3,
          strategy: "move",
          reasons: ["unsure"],
          tags: [],
          review: true,
          router: "mock",
        }),
    };
    env = await createTestEnvironment(tempDir, { router: unsureRouter });
    await writeFile(path.join(env.config.configDir, "rules.yaml").replace("config", "config"), "").catch(
      () => undefined,
    );
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");

    const fileA = path.join(env.sourceRoot, "scanned-doc.pdf");
    await writeFile(fileA, "scanned doc payload", "utf8");
    const res = await env.pipeline.process(fileA);
    expect(res.status).toBe("applied");

    const reviewCopy = path.join(env.sandboxRoot, "_Review", "scanned-doc.pdf");
    const draggedTo = path.join(env.sandboxRoot, "Workspace", "Finance", "scanned-doc.pdf");
    await rename(reviewCopy, draggedTo);

    const reconciler = new VaultReconciler({
      config: env.config,
      ledger: env.ledger,
      learning: env.learning,
      executor: env.executor,
    });
    const rep = await reconciler.reconcile();
    expect(rep.changes.some((c) => c.kind === "review_moved")).toBe(true);
    expect(await env.review.list()).toHaveLength(0);
    expect(env.ledger.findByPath(draggedTo)).toBeDefined();

    // Drag inside Workspace/Finance -> Workspace/Career
    const draggedAgain = path.join(env.sandboxRoot, "Workspace", "Career", "scanned-doc.pdf");
    await rename(draggedTo, draggedAgain);
    const rep2 = await reconciler.reconcile();
    expect(rep2.changes.some((c) => c.kind === "workspace_moved")).toBe(true);
    expect(env.ledger.findByPath(draggedAgain)).toBeDefined();
    expect(env.ledger.findByPath(draggedTo)).toBeUndefined();

    // Broad ambiguous .pdf preference without common namePattern must mark evaluated instead of promoting or looping
    for (const name of ["alpha.pdf", "bravo.pdf", "charlie.pdf"]) {
      env.ledger.recordFeedback({
        kind: "manual_move",
        fileName: name,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "_Review",
        correctedDir: "Workspace/Finance",
        summary: "unrelated docs",
      });
    }
    const learning = new LearningService(env.config, env.ledger);
    expect(await learning.promote()).toEqual([]);
    expect(env.ledger.listPromotablePreferences(2)).toEqual([]);

    // Content-aware recall prevents generic name cross-contamination
    env.ledger.recordFeedback({
      kind: "manual_move",
      fileName: "未命名_1.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      correctedDir: "Workspace/Documents/Contracts",
      summary: "rental lease contract agreement",
      reason: "lease contract",
    });
    const unrelatedRecall = env.ledger.recallFeedback({
      name: "未命名.pdf",
      ext: ".pdf",
      mime: "application/pdf",
      textPreview: "medical hospital blood test result",
    });
    expect(unrelatedRecall.some((e) => e.correctedDir === "Workspace/Documents/Contracts")).toBe(false);

    const matchingRecall = env.ledger.recallFeedback({
      name: "未命名.pdf",
      ext: ".pdf",
      mime: "application/pdf",
      textPreview: "rental lease agreement signed",
    });
    expect(matchingRecall[0]?.correctedDir).toBe("Workspace/Documents/Contracts");
  });
});
