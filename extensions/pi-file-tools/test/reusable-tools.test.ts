import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { PlanStore } from "@pifv/pipeline";
import { loadProjectConfig, loadProposedRulesFile, scaffoldSkill } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerReusableCommands } from "../src/command-registry.js";
import {
  createL3ToolDefinitions,
  errorText,
  resolveInputPath,
  toolText,
  type L3Mutation,
  type L3ToolDeps,
} from "../src/l3-tools.js";

describe("L3 reusable capabilities", () => {
  let temp: string;
  let repo: string;
  let configDir: string;
  let dependencies: L3ToolDeps;
  let mutations: L3Mutation[];

  beforeEach(async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "pifv-loop-"));
    repo = path.join(temp, "project");
    configDir = path.join(repo, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "agent.yaml"),
      "sandbox:\n  root: ../vault\n  allowedRoots: [../vault]\nextraction:\n  enabled: false\n",
    );
    await writeFile(
      path.join(configDir, "sources.yaml"),
      "sources:\n  - id: inbox\n    root: ../inbox\n    kind: l1\n    adapter: generic-download\n    strategy: move\n",
    );
    await writeFile(path.join(configDir, "rules.yaml"), "rules: []\n");
    await writeFile(path.join(configDir, "taxonomy.md"), "# Fixture\n");
    mutations = [];
    dependencies = {
      config: () => loadProjectConfig({ configDir }),
      runtimeFor: () => Promise.reject(new Error("Unexpected file-routing runtime")),
      planStore: new PlanStore(),
      afterMutation: (event) => {
        mutations.push(event);
      },
      text: toolText,
      errorText,
      resolveInputPath,
    };
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  async function call(name: string, args: object, approve = true) {
    const tool = createL3ToolDefinitions(dependencies).find((entry) => entry.name === name);
    if (!tool) throw new Error(`Missing L3 tool ${name}`);
    const response = await tool.execute(name, args, undefined, undefined, {
      cwd: repo,
      hasUI: true,
      ui: { confirm: () => Promise.resolve(approve) },
    });
    return response.content[0]?.text ?? "";
  }

  it("preserves source provenance matchers and edits a proposal by id", async () => {
    const proposed = await call("propose_rule", {
      id: "from-reader",
      description: "Reader project exports",
      sourceSoftware: [" Reader "],
      sourceProjects: ["Design"],
      targetDir: "Workspace/Documents",
      category: "Documents",
    });
    expect(proposed).toContain("from-reader");
    expect(loadProposedRulesFile(configDir).rules[0]?.match).toMatchObject({
      sourceSoftware: ["Reader"],
      sourceProjects: ["Design"],
    });
    await call("update_rule", { id: "from-reader", proposed: true, patch: { enabled: false } });
    expect(loadProposedRulesFile(configDir).rules[0]?.enabled).toBe(false);
    await call("delete_rule", { id: "from-reader", proposed: true }, false);
    expect(loadProposedRulesFile(configDir).rules).toHaveLength(1);
    await call("delete_rule", { id: "from-reader", proposed: true });
    expect(loadProposedRulesFile(configDir).rules).toEqual([]);
  });

  it("previews a custom L2 source, protects application state and publishes only after approval", async () => {
    const root = path.join(temp, "reader");
    const asset = path.join(root, "Projects", "Design", "2026-11", "notes.txt");
    await mkdir(path.dirname(asset), { recursive: true });
    await mkdir(path.join(root, "Previews"));
    await writeFile(asset, "fixture");
    await writeFile(path.join(root, "state.sqlite"), "application state");
    await writeFile(path.join(root, "Previews", "image.png"), "fixture");
    await call("scaffold_adapter", {
      id: "reader-test",
      definition: {
        assetDirs: ["Projects"],
        cacheDirs: ["Previews"],
        projectParent: "Projects",
        dateFolders: true,
      },
    });
    await call("propose_source", { id: "reader-test", root, adapterId: "reader-test", software: "Reader" });
    const preview: unknown = JSON.parse(await call("test_source_proposal", { id: "reader-test" }));
    const protectedEntry: unknown = expect.objectContaining({
      path: "state.sqlite",
      kind: "protected",
      queued: false,
    });
    const cacheEntry: unknown = expect.objectContaining({
      path: "Previews/image.png",
      kind: "cache",
      queued: false,
    });
    const assetContext: unknown = expect.objectContaining({
      channelOrProject: "Design",
      hints: ["date-folder:2026-11"],
    });
    const assetEntry: unknown = expect.objectContaining({
      path: "Projects/Design/2026-11/notes.txt",
      kind: "asset",
      queued: true,
      context: assetContext,
    });
    const entriesMatcher: unknown = expect.arrayContaining([protectedEntry, cacheEntry, assetEntry]);
    expect(preview).toMatchObject({ entries: entriesMatcher });
    await call("promote_source", { id: "reader-test" }, false);
    expect((await dependencies.config()).sources.sources).toHaveLength(1);
    await call("promote_source", { id: "reader-test" });
    expect((await dependencies.config()).sources.sources).toContainEqual(
      expect.objectContaining({
        id: "reader-test",
        adapter: "user:reader-test",
        strategy: "index-only",
      }),
    );
    expect(mutations).toContainEqual({ kind: "source-promoted", sourceId: "reader-test" });
    await expect(call("propose_source", { id: "reader-test", root, strategy: "move" })).rejects.toThrow(
      /copy or index-only/,
    );
    expect(await readFile(asset, "utf8")).toBe("fixture");
  });

  it("runs audited scripts and refreshes command registration through pi's resource loader", async () => {
    const skills = path.join(repo, "extensions", "skills");
    await scaffoldSkill(skills, "demo", { description: "Use when checking a finance report for receipts." });
    const loader = new DefaultResourceLoader({
      cwd: repo,
      agentDir: path.join(temp, "agent"),
      noExtensions: true,
      extensionFactories: [(pi) => registerReusableCommands(pi, dependencies)],
    });
    const commandNames = () =>
      loader.getExtensions().extensions.flatMap((extension) => [...extension.commands.keys()]);
    await loader.reload();
    expect(commandNames()).toContain("pifv-skill-demo");
    expect(commandNames()).not.toContain("pifv-run-receipts");
    await call("update_skill", {
      id: "demo",
      operation: "save-script",
      script: "probe",
      json: JSON.stringify({
        version: 1,
        operation: "match-text",
        keywords: ["receipt"],
        examples: [{ text: "Receipt 34", matches: ["receipt"] }],
      }),
    });
    const replay: unknown = JSON.parse(await call("test_skill", { id: "demo", script: "probe" }));
    expect(replay).toMatchObject({ dryRun: true, examples: [{ example: 1, passed: true }] });
    expect(
      await call("run_skill_script", { id: "demo", script: "probe", args: { text: "Receipt 29" } }),
    ).toContain("receipt");
    await expect(
      call("update_skill", {
        id: "demo",
        operation: "save-script",
        script: "shell",
        json: '{"version":1,"operation":"exec","command":"node"}',
      }),
    ).rejects.toThrow();
    await call("scaffold_extension", {
      id: "receipts",
      description: "Preview receipt matching",
      target: "skill",
      targetId: "demo",
      script: "probe",
    });
    expect(commandNames()).not.toContain("pifv-run-receipts");
    await loader.reload();
    expect(commandNames()).toContain("pifv-run-receipts");
    await call("update_skill", { id: "demo", operation: "disable" });
    await loader.reload();
    expect(commandNames()).not.toContain("pifv-skill-demo");
    expect(commandNames()).not.toContain("pifv-run-receipts");
    await call("update_skill", { id: "demo", operation: "restore" });
    await loader.reload();
    expect(commandNames()).toContain("pifv-run-receipts");
  });
});
