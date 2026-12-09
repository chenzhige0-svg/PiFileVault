import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadProposedRulesFile, loadRulesFile, type ActionPlan } from "@pifv/shared";
import { RuleEvolutionService } from "@pifv/pipeline";
import type { SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function financeRouter(): SemanticRouter {
  return {
    id: "mock",
    classify(input) {
      return Promise.resolve({
        sourcePath: input.profile.path,
        targetDir: "Workspace/Finance",
        category: "Finance",
        confidence: 0.95,
        strategy: "move",
        reasons: ["fake invoice decision"],
        tags: ["invoice"],
        review: false,
        router: "mock",
      } satisfies ActionPlan);
    },
  };
}

function mustProcess(result: Awaited<ReturnType<TestEnvironment["pipeline"]["process"]>>) {
  if (result.status === "skipped") throw new Error(`unexpected skip: ${result.reason}`);
  return result;
}

describe("rule evolution loop", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-evolution-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("mines Tier-2 decisions, replays the proposal, and promotes it atomically", async () => {
    env = await createTestEnvironment(tempDir, { router: financeRouter() });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");

    for (const name of ["invoice-2026.pdf", "invoice-2027.pdf"]) {
      const source = path.join(env.sourceRoot, name);
      await writeFile(source, `invoice ${name}`, "utf8");
      mustProcess(await env.pipeline.process(source, { dryRun: false }));
    }

    const evolution = new RuleEvolutionService(env.config, env.ledger);
    const analysis = await evolution.analyze({ minSamples: 2 });
    const tier2 = analysis.tier2.find(
      (candidate) => candidate.targetDir === "Workspace/Finance" && candidate.sampleCount === 2,
    );
    expect(tier2).toMatchObject({
      source: "tier2",
      namePattern: "invoice",
      fileExt: ".pdf",
      broad: false,
    });

    const written = await evolution.writeCandidates(analysis.tier2);
    expect(written.written).toHaveLength(1);
    const proposed = loadProposedRulesFile(env.config.configDir);
    expect(proposed.rules[0]?.id).toBe(written.written[0]?.ruleId);

    const before = await evolution.replay();
    expect(before.samples).toBe(2);
    expect(before.active.matched).toBe(0);
    expect(before.combined.newHits).toBe(2);
    expect(before.proposals[0]).toMatchObject({
      newHits: 2,
      expectedMatches: 2,
      shadowed: 0,
    });

    const promoted = await evolution.promote();
    expect(promoted.merge.promoted).toHaveLength(1);
    expect(promoted.merge.remaining).toEqual([]);
    expect(loadRulesFile(env.config.paths.rules).rules.map((rule) => rule.id)).toEqual([
      written.written[0]?.ruleId,
    ]);

    const after = await evolution.replay();
    expect(after.active.matched).toBe(2);
    expect(after.combined.newHits).toBe(0);
    expect(after.proposals).toEqual([]);

    // The running pipeline notices the rules.yaml mtime and uses the new rule.
    const next = path.join(env.sourceRoot, "invoice-2028.pdf");
    await writeFile(next, "invoice 2028", "utf8");
    const routed = mustProcess(await env.pipeline.process(next, { dryRun: true }));
    expect(routed.tier).toBe(1);
    expect(routed.plan.ruleId).toBe(written.written[0]?.ruleId);
  });

  it("scopes a learned rule to one L2 source when filenames share no token", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "third-party", role: "asset" },
      router: financeRouter(),
    });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");

    for (const name of ["alpha.pdf", "bravo.pdf"]) {
      const source = path.join(env.sourceRoot, name);
      await writeFile(source, `invoice ${name}`, "utf8");
      mustProcess(await env.pipeline.process(source, { dryRun: false }));
    }

    const evolution = new RuleEvolutionService(env.config, env.ledger);
    const analysis = await evolution.analyze({ minSamples: 2 });
    const candidate = analysis.tier2.find((entry) => entry.targetDir === "Workspace/Finance");
    expect(candidate).toMatchObject({
      sourceIds: ["test-source"],
      fileExt: ".pdf",
      broad: false,
    });
    expect(candidate?.namePattern).toBeUndefined();

    const written = await evolution.writeCandidates(analysis.tier2);
    expect(written.written).toHaveLength(1);
    const proposal = loadProposedRulesFile(env.config.configDir).rules[0];
    expect(proposal?.match.sourceIds).toEqual(["test-source"]);

    await evolution.promote();
    const next = path.join(env.sourceRoot, "charlie.pdf");
    await writeFile(next, "invoice charlie", "utf8");
    const routed = mustProcess(await env.pipeline.process(next, { dryRun: true }));
    expect(routed.tier).toBe(1);
    expect(routed.plan.strategy).toBe("copy");
  });

  it("mines a Tier-1.5 preview keyword and replays it without using the filenames", async () => {
    env = await createTestEnvironment(tempDir, { router: financeRouter() });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");
    for (const [name, preview] of [
      ["alfa.txt", "reimbursement amount"],
      ["bravo.txt", "pending reimbursement"],
    ]) {
      const source = path.join(env.sourceRoot, name ?? "");
      await writeFile(source, preview ?? "", "utf8");
      const result = mustProcess(await env.pipeline.process(source, { dryRun: false }));
      expect(result.tier).toBe(2);
    }

    const evolution = new RuleEvolutionService(env.config, env.ledger);
    const candidates = (await evolution.analyze()).tier2.filter((candidate) => candidate.contentPattern);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ broad: false, sampleCount: 2 });
    expect(candidates[0]?.contentPattern).toContain("reimbursement");
    expect((await evolution.writeCandidates(candidates)).written).toHaveLength(1);
    expect((await evolution.replay()).proposals[0]).toMatchObject({
      expectedMatches: 2,
      expectedMismatches: 0,
    });
    await evolution.promote();
    const next = path.join(env.sourceRoot, "delta.txt");
    await writeFile(next, "another reimbursement", "utf8");
    expect(mustProcess(await env.pipeline.process(next, { dryRun: true })).tier).toBe(1.5);
  });

  it("replays a shared archive entry from recorded manifest previews", async () => {
    env = await createTestEnvironment(tempDir);
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");
    const destination = path.join(env.sandboxRoot, "Workspace", "Code");
    for (const file of ["alpha.zip", "bravo.zip"]) {
      const sourcePath = path.join(env.sourceRoot, file);
      await writeFile(sourcePath, "synthetic archive fixture", "utf8");
      await env.executor.execute({
        sourcePath,
        targetPath: path.join(destination, file),
        strategy: "move",
        targetDir: "Workspace/Code",
        originalName: file,
        router: "mock",
        tier: 2,
        textPreview: '--- project/package.json ---\n{"name":"example"}',
      });
    }
    const evolution = new RuleEvolutionService(env.config, env.ledger);
    const candidates = (await evolution.analyze()).tier2.filter((candidate) => candidate.archiveEntries);
    expect(candidates.map((candidate) => candidate.archiveEntries)).toEqual([["package.json"]]);
    expect((await evolution.writeCandidates(candidates)).written).toHaveLength(1);
    expect((await evolution.replay()).proposals[0]).toMatchObject({ expectedMatches: 2 });
  });

  it("refuses to promote when an active rule shadows the proposal", async () => {
    env = await createTestEnvironment(tempDir, { router: financeRouter() });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: []\n", "utf8");

    for (const name of ["invoice-a.pdf", "invoice-b.pdf"]) {
      const source = path.join(env.sourceRoot, name);
      await writeFile(source, `invoice ${name}`, "utf8");
      mustProcess(await env.pipeline.process(source, { dryRun: false }));
    }

    const evolution = new RuleEvolutionService(env.config, env.ledger);
    const analysis = await evolution.analyze({ minSamples: 2 });
    await evolution.writeCandidates(analysis.tier2);

    await writeFile(
      env.config.paths.rules,
      `rules:
  - id: broad-pdf
    match:
      extensions: [.pdf]
    action:
      category: Documents/PDF
      targetDir: Workspace/Documents/PDF
`,
      "utf8",
    );

    const report = await evolution.replay();
    expect(report.totalConflicts).toBe(2);
    expect(report.proposals[0]?.shadowed).toBe(2);
    await expect(evolution.promote()).rejects.toThrow(/conflict/i);

    const proposedText = await readFile(path.join(env.config.configDir, "rules.proposed.yaml"), "utf8");
    expect(proposedText).not.toContain("broad-pdf");
    const activeText = await readFile(env.config.paths.rules, "utf8");
    expect(activeText).not.toContain("tier2-");
  });
});
