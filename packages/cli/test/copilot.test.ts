import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { loadProjectConfig } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import { buildCopilotLaunch } from "../src/copilot.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

describe("copilot launch", () => {
  it("mounts the pinned pi CLI, the extension, skills directory, and safe guard env", async () => {
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const launch = buildCopilotLaunch({ config, approve: true });

    expect(launch.cwd).toBe(config.repoRoot);
    expect(launch.args).toContain("--no-extensions");
    expect(launch.args).toContain("-e");
    expect(launch.args.join(" ")).toContain(path.join("extensions", "pi-file-tools", "index.ts"));
    expect(launch.args).toContain(path.join(config.repoRoot, "extensions", "skills"));
    expect(launch.env.PIFV_CONFIG_DIR).toBe(config.configDir);
    expect(launch.env.PIFV_SANDBOX_ROOT).toBe(config.agent.sandbox.root);
    expect(launch.env.PIFV_DB_PATH).toBe(config.paths.database);
    expect(launch.env.PIFV_COPILOT).toBe("1");
    expect(launch.env.PIFV_GUARD_STRICT).toBe("1");
    expect(launch.env.PIFV_COPILOT_DEV).toBe("0");
  });

  it("supports --dev mode to unlock repository edits while preserving core env", async () => {
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const launch = buildCopilotLaunch({ config, approve: true, dev: true });
    expect(launch.env.PIFV_GUARD_STRICT).toBe("0");
    expect(launch.env.PIFV_COPILOT_DEV).toBe("1");
  });

  it("forwards print mode, unknown pi args and extra skills", async () => {
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const launch = buildCopilotLaunch({
      config,
      approve: false,
      print: "classify the inbox",
      piArgs: ["--thinking", "high"],
      extraSkills: [path.join(repoRoot, "extensions", "skills", "demo", "SKILL.md")],
    });

    expect(launch.args).toContain("--no-approve");
    expect(launch.args).toContain("--thinking");
    expect(launch.args.join(" ")).toContain("demo");
    expect(launch.args.slice(-2)).toEqual(["--print", "classify the inbox"]);
  });

  it("discovers newly added skills on resource reload when mounting a skills directory", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pifv-copilot-reload-"));
    try {
      const skillsDir = path.join(tmp, "skills");
      const agentDir = path.join(tmp, "agent");
      mkdirSync(skillsDir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });

      const loader = new DefaultResourceLoader({
        cwd: tmp,
        agentDir,
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalSkillPaths: [skillsDir],
      });
      await loader.reload();
      expect(loader.getSkills().skills.map((s) => s.name)).not.toContain("newly-scaffolded");

      const newSkillDir = path.join(skillsDir, "newly-scaffolded");
      mkdirSync(newSkillDir, { recursive: true });
      writeFileSync(
        path.join(newSkillDir, "SKILL.md"),
        "---\nname: newly-scaffolded\ndescription: Temporary skill used when testing copilot reload discovery.\n---\n\n# Test\n",
        "utf8",
      );

      await loader.reload();
      expect(loader.getSkills().skills.map((s) => s.name)).toContain("newly-scaffolded");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
