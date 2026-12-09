import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { RuleConfig } from "@pifv/shared";
import type { RouterInput, SemanticRouter } from "@pifv/pi-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

const textRule: RuleConfig = {
  id: "text-rule",
  enabled: true,
  match: { extensions: [".txt"] },
  action: { category: "Documents/Text", targetDir: "Workspace/Documents/Text", confidence: 1 },
};

function mustProcess(result: Awaited<ReturnType<TestEnvironment["pipeline"]["process"]>>) {
  if (result.status === "skipped") throw new Error(`unexpected skip: ${result.reason}`);
  return result;
}

describe("configuration hot reload", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-reload-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("picks up a new taxonomy before the next Tier-2 classification", async () => {
    const calls: RouterInput[] = [];
    const router: SemanticRouter = {
      id: "mock",
      classify(input) {
        calls.push(input);
        return Promise.resolve({
          sourcePath: input.profile.path,
          targetDir: "Workspace/Documents/PDF",
          category: "Documents/PDF",
          confidence: 0.95,
          strategy: "move",
          reasons: ["test"],
          tags: [],
          review: false,
          router: "mock",
        });
      },
    };
    env = await createTestEnvironment(tempDir, { router });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.taxonomy, "# Reloaded taxonomy\nNew rule goes here.\n", "utf8");

    const source = path.join(env.sourceRoot, "mystery-file.pdf");
    await writeFile(source, "content", "utf8");
    mustProcess(await env.pipeline.process(source, { dryRun: true }));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.taxonomy).toContain("Reloaded taxonomy");
  });

  it("keeps the last known-good rules when the new rules.yaml is invalid", async () => {
    env = await createTestEnvironment(tempDir, { rules: [textRule] });
    await mkdir(env.config.configDir, { recursive: true });
    await writeFile(env.config.paths.rules, "rules: [this is not valid yaml\n", "utf8");

    const source = path.join(env.sourceRoot, "notes.txt");
    await writeFile(source, "hello", "utf8");
    const result = mustProcess(await env.pipeline.process(source, { dryRun: true }));

    expect(result.tier).toBe(1);
    expect(result.plan.ruleId).toBe("text-rule");
  });
});
