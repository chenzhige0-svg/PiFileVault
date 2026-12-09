import path from "node:path";

import type { FileProfile, RuleConfig } from "@pifv/shared";
import { RuleMatcher } from "@pifv/pipeline";
import { describe, expect, it } from "vitest";

function profileFor(name: string, overrides: Partial<FileProfile> = {}): FileProfile {
  return {
    path: `/inbox/${name}`,
    name,
    ext: path.extname(name).toLowerCase(),
    mime: "application/pdf",
    size: 2_048,
    sha256: "a".repeat(64),
    textPreview: "",
    metadata: { mtimeMs: new Date(2026, 11, 7, 12, 0, 0).getTime() },
    warnings: [],
    ...overrides,
  };
}

const rule: RuleConfig = {
  id: "wechat-invoice-pdfs",
  description: "Invoice PDFs from the WeChat cache",
  enabled: true,
  match: {
    extensions: [".pdf"],
    sourceIds: ["wechat"],
    minSizeBytes: 1_024,
    maxSizeBytes: 5_000,
    namePattern: "invoice",
  },
  action: {
    category: "Finance",
    targetDir: "Workspace/Finance",
    renameTemplate: "{date}_{name}",
    confidence: 0.95,
  },
};

describe("rule matcher extensions", () => {
  const matcher = new RuleMatcher([rule]);

  it("matches only the configured source id", () => {
    expect(matcher.match(profileFor("invoice-2026.pdf"), "copy", "wechat")?.ruleId).toBe(rule.id);
    expect(matcher.match(profileFor("invoice-2026.pdf"), "copy", "downloads")).toBeUndefined();
    expect(matcher.match(profileFor("invoice-2026.pdf"), "copy")).toBeUndefined();
  });

  it("enforces size bounds", () => {
    expect(matcher.match(profileFor("invoice-2026.pdf", { size: 512 }), "copy", "wechat")).toBeUndefined();
    expect(matcher.match(profileFor("invoice-2026.pdf", { size: 6_000 }), "copy", "wechat")).toBeUndefined();
  });

  it("renders the rename template with the source mtime and keeps the extension", () => {
    const plan = matcher.match(profileFor("invoice-2026.pdf"), "copy", "wechat");
    expect(plan?.targetName).toBe("2026-12-07_invoice-2026.pdf");
    expect(plan?.strategy).toBe("copy");
  });
});

describe("rule matcher source context", () => {
  const contextualRule: RuleConfig = {
    id: "wechat-project-media",
    enabled: true,
    match: {
      extensions: [".mp4"],
      sourceSoftware: ["wechat"],
      sourceProjects: ["BrandX"],
    },
    action: {
      category: "Media",
      targetDir: "Workspace/Media/Video",
      renameTemplate: "{project}_{software}_{date}_{name}",
      confidence: 1,
    },
  };

  it("matches software/project clues and renders them into the target name", () => {
    const matcher = new RuleMatcher([contextualRule]);
    const profile = profileFor("未命名.mp4", {
      mime: "video/mp4",
      sourceContext: {
        software: "WeChat",
        channelOrProject: "BrandX",
        entryClass: "asset",
      },
    });
    const plan = matcher.match(profile, "copy", "wechat");
    expect(plan?.ruleId).toBe(contextualRule.id);
    expect(plan?.targetName).toBe("BrandX_WeChat_2026-12-07_未命名.mp4");
    expect(matcher.match(profileFor("未命名.mp4"), "copy", "wechat")).toBeUndefined();
  });
});
