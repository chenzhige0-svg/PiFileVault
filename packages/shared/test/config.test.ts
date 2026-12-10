import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ConfigError,
  SourcePolicySchema,
  appendProposedRule,
  loadProjectConfig,
  removeSourceConfig,
} from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

function yamlPath(value: string): string {
  return value.replace(/\\/g, "/");
}

async function writeConfig(
  tempDir: string,
  options: { maxDepth: number; strategy: "move" | "copy" | "lifecycle-archive" },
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
    const l1 = SourcePolicySchema.parse({ ...base, kind: "l1" });
    const l2 = SourcePolicySchema.parse({
      ...base,
      kind: "l2",
      strategy: "lifecycle-archive",
    });
    expect(l1.maxDepth).toBe(0);
    expect(l1.role).toBe("asset");
    expect(l1.hardlinkFallback).toBe("fail");
    expect(l1.cacheGovernance).toBeUndefined();
    const custom = SourcePolicySchema.parse({
      ...base,
      kind: "l1",
      cacheGovernance: {
        bloatThresholdBytes: 16 * 1024 * 1024,
        coldAfterDays: 7,
        observationDays: 2,
      },
    });
    expect(custom.cacheGovernance).toMatchObject({
      bloatThresholdBytes: 16 * 1024 * 1024,
      coldAfterDays: 7,
      observationDays: 2,
    });
    expect(l2.maxDepth).toBe(3);
    expect(l2.role).toBe("mixed");
    expect(l2.lifecycle).toEqual({
      minAgeDays: 30,
      archiveStrategy: "copy",
      archiveGrouping: "none",
    });
  });

  it("rejects lifecycle-archive on an L1 inbox", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "lifecycle-archive" });
    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/lifecycle-archive is an L2/);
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
      requireConfirmationForNewDirs: false,
    });
    expect(config.agent.directoryGovernance.topLevelAllowlist).toContain("Documents");
    expect(config.agent.cacheGovernance).toMatchObject({
      enabled: true,
      coldAfterDays: 30,
      hotWindowDays: 7,
      observationDays: 7,
      bloatThresholdBytes: 512 * 1024 * 1024,
      observationDir: "cache-observation",
    });
    expect(config.agent.cacheGovernance.stagingSubtypes).toContain("thumbnails");
    expect(config.agent.cacheGovernance.stagingSubtypes).not.toContain("documents");
  });

  it("inherits agent cache settings without MB conversion and rejects legacy source names", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    const agentFile = path.join(configDir, "agent.yaml");
    const existing = await readFile(agentFile, "utf8");
    await writeFile(
      agentFile,
      `${existing}\ncacheGovernance:\n  coldAfterDays: 45\n  observationDays: 3\n  bloatThresholdBytes: 123456789\n`,
      "utf8",
    );

    const loaded = await loadProjectConfig({ configDir });
    expect(loaded.sources.sources[0]?.cacheGovernance).toEqual({
      coldAfterDays: 45,
      observationDays: 3,
      bloatThresholdBytes: 123_456_789,
    });

    const sourceRoot = path.join(tempDir, "inbox");
    await writeFile(
      path.join(configDir, "sources.yaml"),
      `sources:
  - id: inbox
    kind: l1
    adapter: generic-download
    root: '${yamlPath(sourceRoot)}'
    strategy: move
    maxDepth: 0
    cacheGovernance:
      coldAfterDays: 10
`,
      "utf8",
    );
    const partial = await loadProjectConfig({ configDir });
    expect(partial.sources.sources[0]?.cacheGovernance).toEqual({
      coldAfterDays: 10,
      observationDays: 3,
      bloatThresholdBytes: 123_456_789,
    });

    await writeFile(
      path.join(configDir, "sources.yaml"),
      `sources:
  - id: inbox
    kind: l1
    adapter: generic-download
    root: '${yamlPath(sourceRoot)}'
    strategy: move
    maxDepth: 0
    cacheGovernance:
      coldCacheDays: 7
`,
      "utf8",
    );
    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/coldCacheDays|cacheGovernance/);
  });

  it("rejects an invalid cache protection regex", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    const agentFile = path.join(configDir, "agent.yaml");
    const existing = await readFile(agentFile, "utf8");
    await writeFile(
      agentFile,
      `${existing}\ncacheGovernance:\n  protectedPathPatterns:\n    - "[unterminated"\n`,
      "utf8",
    );

    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/protectedPathPatterns/);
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

  it("applies the cloud-drive lifecycle default when strategy is omitted", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    await writeFile(
      path.join(configDir, "sources.yaml"),
      `sources:
  - id: cloud
    kind: l2
    adapter: cloud-drive
    root: '${yamlPath(path.join(tempDir, "cloud"))}'
`,
      "utf8",
    );

    const config = await loadProjectConfig({ configDir });
    expect(config.sources.sources[0]).toMatchObject({
      strategy: "lifecycle-archive",
      role: "asset",
      maxDepth: 6,
      lifecycle: { minAgeDays: 30, archiveStrategy: "copy" },
    });
  });

  it("rejects a knowledge-vault source that tries to copy instead of index-only", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    await writeFile(
      path.join(configDir, "sources.yaml"),
      `sources:
  - id: vault
    kind: l2
    adapter: knowledge-vault
    role: asset
    root: '${yamlPath(path.join(tempDir, "vault"))}'
    strategy: copy
`,
      "utf8",
    );

    await expect(loadProjectConfig({ configDir })).rejects.toThrow(
      /knowledge-vault.*forces strategy "index-only"/,
    );
  });

  it("rejects a cache-store source that is configured as an asset archive", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    await writeFile(
      path.join(configDir, "sources.yaml"),
      `sources:
  - id: cache
    kind: l2
    adapter: cache-store
    role: asset
    root: '${yamlPath(path.join(tempDir, "cache"))}'
    strategy: index-only
`,
      "utf8",
    );

    await expect(loadProjectConfig({ configDir })).rejects.toThrow(/cache-store sources are audit-only/);
  });

  it("removes one source registration and keeps the rest of sources.yaml valid", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    const sourcesFile = path.join(configDir, "sources.yaml");
    const existing = await readFile(sourcesFile, "utf8");
    await writeFile(
      sourcesFile,
      `${existing}  - id: vault
    kind: l2
    adapter: knowledge-vault
    role: asset
    root: '${yamlPath(path.join(tempDir, "vault"))}'
    strategy: index-only
`,
      "utf8",
    );

    const result = await removeSourceConfig(configDir, "inbox");
    expect(result.deleted).toBe(true);
    expect(result.id).toBe("inbox");
    expect(result.file).toBe(sourcesFile);
    expect(result.sources.map((source) => source.id)).toEqual(["vault"]);

    const text = await readFile(sourcesFile, "utf8");
    expect(text).not.toContain("id: inbox");

    const reloaded = await loadProjectConfig({ configDir });
    expect(reloaded.sources.sources.map((source) => source.id)).toEqual(["vault"]);
  });

  it("rejects deleting an unknown source with a NOT_FOUND config error", async () => {
    const configDir = await writeConfig(tempDir, { maxDepth: 0, strategy: "move" });
    await expect(removeSourceConfig(configDir, "missing-source")).rejects.toMatchObject({
      name: "ConfigError",
      code: "NOT_FOUND",
    });
    const reloaded = await loadProjectConfig({ configDir });
    expect(reloaded.sources.sources.map((source) => source.id)).toEqual(["inbox"]);
  });
});
