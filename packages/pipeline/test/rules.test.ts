import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadProjectConfig, type FileProfile, type RuleConfig } from "@pifv/shared";
import { RuleMatcher } from "@pifv/pipeline";
import { beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function profileFor(name: string): FileProfile {
  return {
    path: `/inbox/${name}`,
    name,
    ext: path.extname(name).toLowerCase(),
    mime: "application/octet-stream",
    size: 42,
    sha256: "a".repeat(64),
    textPreview: "",
    metadata: {},
    warnings: [],
  };
}

describe("Tier-1 rule boundaries", () => {
  let matcher: RuleMatcher;
  let rules: RuleConfig[];

  beforeAll(async () => {
    const config = await loadProjectConfig({ configDir: path.join(repoRoot, "config") });
    rules = config.rules.rules;
    matcher = new RuleMatcher(rules);
  });

  it("loads the shipped rule file", () => {
    expect(rules.length).toBeGreaterThan(0);
  });

  it.each([
    "document (1).pdf",
    "archive.zip",
    "20261207_193022.png",
    "report.docx",
    "notes.txt",
    "clip.mp4",
    "main.ts",
  ])("leaves %s to Tier-2", (name) => {
    expect(matcher.match(profileFor(name), "move")).toBeUndefined();
  });

  it("keeps only strong installer combinations in Tier-1", () => {
    expect(matcher.match(profileFor("Tool.msi"), "move")?.ruleId).toBe("windows-installer-packages");
    expect(matcher.match(profileFor("ToolSetup-x64.exe"), "move")?.ruleId).toBe(
      "named-windows-installers",
    );
    expect(matcher.match(profileFor("tool-portable.exe"), "move")?.ruleId).toBe(
      "named-portable-apps",
    );
    expect(matcher.match(profileFor("mystery.exe"), "move")).toBeUndefined();
  });

  it("lets excludeNamePatterns veto a would-be Tier-1 match", () => {
    expect(matcher.match(profileFor("20261207_193022_setup.exe"), "move")).toBeUndefined();
    expect(matcher.match(profileFor("未命名_setup.exe"), "move")).toBeUndefined();
    expect(matcher.match(profileFor("document_installer.exe"), "move")).toBeUndefined();
    expect(matcher.match(profileFor("archive-portable.exe"), "move")).toBeUndefined();
    expect(matcher.match(profileFor("新建-green.exe"), "move")).toBeUndefined();
  });

  it("keeps single-purpose subtitle and font formats in Tier-1", () => {
    expect(matcher.match(profileFor("movie.zh.srt"), "move")?.targetDir).toBe(
      "Workspace/Media/Subtitles",
    );
    expect(matcher.match(profileFor("Inter.woff2"), "move")?.targetDir).toBe(
      "Workspace/Design/Fonts",
    );
  });

  it("compiles filename patterns case-insensitively", () => {
    expect(matcher.match(profileFor("TOOLSETUP-X64.EXE"), "move")?.ruleId).toBe(
      "named-windows-installers",
    );
  });
});
