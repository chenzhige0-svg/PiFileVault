import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ConfigError,
  appendProposedRule,
  loadProposedRulesFile,
  loadRulesFile,
  mergeProposedRules,
} from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("rule proposal syntax", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-rule-config-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts source, size, strategy and rename-template matchers without extensions", async () => {
    const configDir = path.join(tempDir, "config");
    const { rule } = await appendProposedRule(configDir, {
      id: "wechat-invoices",
      description: "WeChat invoice PDFs from one L2 cache",
      sourceIds: ["wechat-cache"],
      mimePrefixes: ["application/pdf"],
      namePattern: "invoice",
      minSizeBytes: 1_024,
      maxSizeBytes: 20_000_000,
      targetDir: "Workspace/Finance",
      category: "Finance",
      strategy: "copy",
      renameTemplate: "{date}_{name}",
    });

    expect(rule.match).toMatchObject({
      sourceIds: ["wechat-cache"],
      mimePrefixes: ["application/pdf"],
      namePattern: "invoice",
      minSizeBytes: 1_024,
      maxSizeBytes: 20_000_000,
    });
    expect(rule.match.extensions).toBeUndefined();
    expect(rule.action).toMatchObject({
      strategy: "copy",
      renameTemplate: "{date}_{name}",
    });

    const text = await readFile(path.join(configDir, "rules.proposed.yaml"), "utf8");
    expect(text).toContain("sourceIds:");
    expect(text).toContain("renameTemplate:");
  });

  it("rejects an unknown rename token", async () => {
    await expect(
      appendProposedRule(path.join(tempDir, "config"), {
        id: "bad-template",
        description: "bad",
        extensions: ["pdf"],
        targetDir: "Workspace/Finance",
        category: "Finance",
        renameTemplate: "{data}_{name}",
      }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it("rejects sourceIds that do not exist when a rules file is loaded with a known source set", async () => {
    const configDir = path.join(tempDir, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "rules.yaml"),
      `rules:
  - id: ghost-source
    match:
      sourceIds: [missing-source]
    action:
      category: Finance
      targetDir: Workspace/Finance
`,
      "utf8",
    );
    expect(() => loadRulesFile(path.join(configDir, "rules.yaml"), { sourceIds: ["wechat"] })).toThrow(
      /unknown source id/,
    );
  });
});

describe("atomic proposal promotion", () => {
  let tempDir: string;
  let configDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-promote-"));
    configDir = path.join(tempDir, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "rules.yaml"),
      `# keep this comment
rules:
  - id: existing-iso
    match:
      extensions: [.iso]
    action:
      category: Archives
      targetDir: Workspace/Archives
      confidence: 1
`,
      "utf8",
    );
    await writeFile(
      path.join(configDir, "rules.proposed.yaml"),
      `rules:
  - id: proposed-invoice
    description: replay candidate
    match:
      extensions: [.pdf]
      namePattern: invoice
      sourceIds: [wechat]
    action:
      category: Finance
      targetDir: Workspace/Finance
      renameTemplate: '{date}_{name}'
      confidence: 0.9
  - id: proposed-resume
    description: not selected yet
    match:
      extensions: [.docx]
      namePattern: resume
    action:
      category: Career
      targetDir: Workspace/Career
      confidence: 0.9
`,
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("merges selected proposals without destroying rules.yaml comments", async () => {
    const result = await mergeProposedRules(configDir, {
      ids: ["proposed-invoice"],
      sourceIds: ["wechat"],
    });

    expect(result.promoted.map((rule) => rule.id)).toEqual(["proposed-invoice"]);
    expect(result.remaining.map((rule) => rule.id)).toEqual(["proposed-resume"]);

    const active = await readFile(path.join(configDir, "rules.yaml"), "utf8");
    expect(active).toContain("# keep this comment");
    expect(active).toContain("proposed-invoice");
    expect(active).not.toContain("proposed-resume");

    const proposed = loadProposedRulesFile(configDir);
    expect(proposed.rules.map((rule) => rule.id)).toEqual(["proposed-resume"]);
  });

  it("is idempotent when the same proposal was already promoted", async () => {
    await mergeProposedRules(configDir, { ids: ["proposed-invoice"], sourceIds: ["wechat"] });
    const again = await mergeProposedRules(configDir, {
      ids: ["proposed-invoice"],
      sourceIds: ["wechat"],
    });

    expect(again.promoted).toEqual([]);
    expect(again.alreadyActive).toEqual(["proposed-invoice"]);
    const proposed = loadProposedRulesFile(configDir);
    expect(proposed.rules.map((rule) => rule.id)).toEqual(["proposed-resume"]);
  });

  it("refuses to overwrite an active rule whose content changed", async () => {
    await mergeProposedRules(configDir, { ids: ["proposed-invoice"], sourceIds: ["wechat"] });
    const activeFile = path.join(configDir, "rules.yaml");
    const active = await readFile(activeFile, "utf8");
    await writeFile(activeFile, active.replace("Workspace/Finance", "Workspace/Personal"), "utf8");
    await writeFile(
      path.join(configDir, "rules.proposed.yaml"),
      `rules:
  - id: proposed-invoice
    description: replay candidate
    match:
      extensions: [.pdf]
      namePattern: invoice
    action:
      category: Finance
      targetDir: Workspace/Finance
      confidence: 0.9
`,
      "utf8",
    );

    await expect(
      mergeProposedRules(configDir, { ids: ["proposed-invoice"], sourceIds: ["wechat"] }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it("supports prepend and beforeRuleId insertion when promoting rules", async () => {
    const first = await mergeProposedRules(configDir, {
      ids: ["proposed-invoice"],
      sourceIds: ["wechat"],
      beforeRuleId: "existing-iso",
    });
    expect(first.promoted.map((r) => r.id)).toEqual(["proposed-invoice"]);

    const loaded = loadRulesFile(path.join(configDir, "rules.yaml"), { sourceIds: ["wechat"] });
    expect(loaded.rules.map((rule) => rule.id)).toEqual(["proposed-invoice", "existing-iso"]);

    const second = await mergeProposedRules(configDir, {
      ids: ["proposed-resume"],
      position: "prepend",
    });
    expect(second.promoted.map((r) => r.id)).toEqual(["proposed-resume"]);
    const loaded2 = loadRulesFile(path.join(configDir, "rules.yaml"), { sourceIds: ["wechat"] });
    expect(loaded2.rules.map((rule) => rule.id)).toEqual([
      "proposed-resume",
      "proposed-invoice",
      "existing-iso",
    ]);
  });

  it("validates Tier-1.5 archiveEntries and contentPattern matchers", async () => {
    const { rule } = await appendProposedRule(configDir, {
      id: "code-zip-manifest",
      description: "Code project ZIP archives",
      priority: 10,
      extensions: [".zip"],
      archiveEntries: ["package.json", "pyproject.toml"],
      contentPattern: "dependencies|devDependencies",
      targetDir: "Workspace/Code",
      category: "Code",
    });
    expect(rule.priority).toBe(10);
    expect(rule.match.archiveEntries).toEqual(["package.json", "pyproject.toml"]);
    expect(rule.match.contentPattern).toBe("dependencies|devDependencies");
  });
});
