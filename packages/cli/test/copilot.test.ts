import path from "node:path";

import { loadProjectConfig } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import { buildCopilotLaunch } from "../src/copilot.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");

describe("copilot launch", () => {
  it("mounts the pinned pi CLI, the extension and the sandbox environment", async () => {
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    const launch = buildCopilotLaunch({ config, approve: true });

    expect(launch.cwd).toBe(config.repoRoot);
    expect(launch.args).toContain("--no-extensions");
    expect(launch.args).toContain("-e");
    expect(launch.args.join(" ")).toContain(path.join("extensions", "pi-file-tools", "index.ts"));
    expect(launch.env.PIFV_CONFIG_DIR).toBe(config.configDir);
    expect(launch.env.PIFV_SANDBOX_ROOT).toBe(config.agent.sandbox.root);
    expect(launch.env.PIFV_DB_PATH).toBe(config.paths.database);
    expect(launch.env.PIFV_COPILOT).toBe("1");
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
});
