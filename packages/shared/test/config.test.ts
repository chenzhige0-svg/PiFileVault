import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ConfigError, SourcePolicySchema, appendProposedRule, loadProjectConfig } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

function yamlPath(value: string): string {
  return value.replace(/\\/g, "/");
}

async function writeConfig(
  tempDir: string,
  options: { maxDepth: number; strategy: "move" | "copy" },
): Promise<string> {
  const configDir = path.join(tempDir, "config");
  const sandboxRoot = path.join(tempDir, "sandbox");
  const sourceRoot = path.join(tempDir, "inbox");
  await mkdir(configDir, { recursive: true });

  await writeFile(
    path.join(configDir, "agent.yaml"),
    `sandbox:
  root: '${yamlPath(sandboxRoot)}'
  allowedRoots:
    - '${yamlPath(sandboxRoot)}'
watcher:
  stabilityMs: 100
  pollIntervalMs: 25
`,
    "utf8",
  );
  await writeFile(
    path.join(configDir, "sources.yaml"),
    `sources:
  - id: inbox
    kind: l1
    adapter: generic-download
    root: '${yamlPath(sourceRoot)}'
    strategy: ${options.strategy}
    maxDepth: ${options.maxDepth}
`,
    "utf8",
  );
  await writeFile(path.join(configDir, "rules.yaml"), "rules: []\n", "utf8");
  await writeFile(path.join(configDir, "taxonomy.md"), "# test taxonomy\n", "utf8");
  return configDir;
}

describe("source depth safety", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-config-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("defaults L1 to depth 0 and L2 to depth 3", () => {
    const base = {
      id: "source",
      adapter: "generic-download",
      root: "C:/PiFileVault/inbox",
      ignoreExtensions: [],
      ignoreNamePatterns: [],
    };
    expect(SourcePolicySchema.parse({ ...base, kind: "l1" }).maxDepth).toBe(0);
    expect(SourcePolicySchema.parse({ ...base, kind: "l2", strategy: "copy" }).maxDepth).toBe(3);
  });

  it("rejects an L1 move source that would recurse into folders", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 2, strategy: "move" });
    await expect(loadProjectConfig({ configDir })).rejects.toBeInstanceOf(ConfigError);
    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/maxDepth: 0/);
  });

  it("loads a top-level-only L1 source and applies watcher defaults", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    const config = await loadProjectConfig({ configDir });

    expect(config.sources.sources[0]?.maxDepth).toBe(0);
    expect(config.agent.watcher.concurrency).toBe(2);
    expect(config.agent.watcher.stabilityTimeoutMs).toBe(60_000);
    expect(config.agent.directoryGovernance).toMatchObject({
      enabled: true,
      maxDepth: 3,
      newDirConfidenceThreshold: 0.9,
      requireConfirmationForNewDirs: true,
    });
    expect(config.agent.directoryGovernance.topLevelAllowlist).toContain("Documents");
  });

  it("rejects an invalid top-level allowlist entry", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    const agentFile = path.join(configDir, "agent.yaml");
    const existing = await readFile(agentFile, "utf8");
    await writeFile(
      agentFile,
      `${existing}\ndirectoryGovernance:\n  topLevelAllowlist:\n    - "Bad Name"\n`,
      "utf8",
    );

    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/topLevelAllowlist entry/);
  });

  it("writes a proposed rule with namePattern, extension and MIME matchers", async () => {
    const configDir = path.join(tempDir, "proposed-config");
    const { rule } = await appendProposedRule(configDir, {
      id: "learned-invoice",
      description: "Learned from two invoice corrections",
      extensions: ["pdf"],
      namePattern: "invoice",
      mimePrefixes: ["application/pdf"],
      targetDir: "Workspace/Finance",
      category: "Finance",
    });

    expect(rule.match.extensions).toEqual([".pdf"]);
    expect(rule.match.namePattern).toBe("invoice");
    expect(rule.match.mimePrefixes).toEqual(["application/pdf"]);
    const text = await readFile(path.join(configDir, "rules.proposed.yaml"), "utf8");
    expect(text).toContain("namePattern: invoice");
    expect(text).toContain("- .pdf");
    expect(text).toContain("- application/pdf");
  });

  it("rejects a proposed rule without any real matcher", async () => {
    await expect(
      appendProposedRule(path.join(tempDir, "empty-config"), {
        id: "empty",
        description: "nothing to match",
        targetDir: "Workspace/Finance",
        category: "Finance",
      }),
    ).rejects.toBeInstanceOf(ConfigError);
  });
});
