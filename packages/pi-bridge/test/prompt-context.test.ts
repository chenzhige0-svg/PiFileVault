import { describe, expect, it } from "vitest";

import { buildRouterPrompt, buildRouterPromptParts, type RouterInput } from "../src/index.js";

function input(): RouterInput {
  return {
    profile: {
      path: "D:\\PiFileVault\\_Inbox_Test\\payload.zip",
      name: "payload.zip",
      ext: ".zip",
      mime: "application/zip",
      size: 2048,
      sha256: "d".repeat(64),
      textPreview: "",
      metadata: {
        archive: "zip",
        entryCount: 2,
        entries: ["package.json", "src/index.ts"],
      },
      warnings: ["zip metadata is partially readable"],
    },
    taxonomy: "Archive code projects under Workspace/Code.",
    existingDirs: [{ path: "Workspace/Code", fileCount: 3, sampleFiles: ["main.ts"] }],
    sandboxRoot: "D:\\PiFileVault",
    sourcePolicy: {
      id: "l1-inbox",
      kind: "l1",
      adapter: "generic-download",
      strategy: "move",
      root: "D:\\PiFileVault\\_Inbox_Test",
    },
  };
}

describe("router prompt context", () => {
  it("includes the L1/L2 source policy so the model does not fight the pipeline", () => {
    const prompt = buildRouterPrompt(input());
    expect(prompt).toContain("SOURCE POLICY");
    expect(prompt).toContain("id: l1-inbox");
    expect(prompt).toContain("kind: l1");
    expect(prompt).toContain("adapter: generic-download");
    expect(prompt).toContain("strategy: move");
    expect(prompt).toContain("root: D:\\PiFileVault\\_Inbox_Test");
  });

  it("keeps ZIP entries, metadata, warnings and directory samples in the prompt", () => {
    const prompt = buildRouterPrompt(input());
    expect(prompt).toContain('"entryCount": 2');
    expect(prompt).toContain("src/index.ts");
    expect(prompt).toContain("zip metadata is partially readable");
    expect(prompt).toContain("Workspace/Code (3 direct files): main.ts");
  });

  it("explains a manual invocation when no source matched", () => {
    const { sourcePolicy: _ignored, ...withoutPolicy } = input();
    const prompt = buildRouterPrompt(withoutPolicy);
    expect(prompt).toContain("manual invocation");
  });

  it("injects bounded source context clues and keeps sidecar values inside untrusted boundaries", () => {
    const base = input();
    const prompt = buildRouterPrompt({
      ...base,
      sourcePolicy: {
        id: "l2-wechat",
        kind: "l2",
        adapter: "wechat-stub",
        strategy: "lifecycle-archive",
        root: "D:\\WeChat",
        role: "mixed",
        software: "WeChat",
        lifecycle: { minAgeDays: 30, archiveStrategy: "copy" },
        hardlinkFallback: "copy",
      },
      profile: {
        ...base.profile,
        name: "IMG_0001.jpg",
        ext: ".jpg",
        mime: "image/jpeg",
        sourceContext: {
          software: "WeChat",
          relativePath: "FileStorage/2026-01/ProjectA/IMG_0001.jpg",
          inferredDate: "2026-01-15",
          channelOrProject: "ProjectA",
          entryClass: "cache",
          classificationReason: "cache directory \"thumb\"",
          hints: ["entry:cache", "date-source:path"],
          lifecycle: {
            state: "cold",
            ageDays: 42.5,
            strategy: "copy",
            archiveStrategy: "copy",
            minAgeDays: 30,
          },
          sidecarMetadata: { title: "Kickoff photo", token: "[redacted]" },
        },
      },
    });

    expect(prompt).toContain("SOURCE CONTEXT CLUES");
    expect(prompt).toContain("software: WeChat");
    expect(prompt).toContain("channel/project: ProjectA");
    expect(prompt).toContain("inferred date: 2026-01-15");
    expect(prompt).toContain("entry class: cache");
    expect(prompt).toContain("lifecycle: cold");
    expect(prompt).toContain("Kickoff photo");
    expect(prompt).toContain("<<<BEGIN_UNTRUSTED_FILE_DATA>>>");
    expect(prompt).toContain("role: mixed");
    expect(prompt).toContain("lifecycle: archive files older than 30 day(s) via copy");
    expect(prompt).toContain("SOURCE CONTEXT CLUES describe where the file came from");
  });

  it("keeps systemPrompt byte-for-byte stable across files and protects taxonomy from dynamic overflow", () => {
    const base = input();
    const first = buildRouterPromptParts(base, { tools: true });
    const second = buildRouterPromptParts(
      {
        ...base,
        profile: {
          ...base.profile,
          path: "D:\\PiFileVault\\_Inbox_Test\\20261209_invoice.pdf",
          name: "20261209_invoice.pdf",
          ext: ".pdf",
          mime: "application/pdf",
          textPreview: "x".repeat(40_000),
          metadata: { blob: "y".repeat(40_000) },
        },
      },
      { tools: true, budget: { maxPromptChars: 6_000 } },
    );

    expect(first.systemPrompt).toBe(second.systemPrompt);
    expect(second.systemPrompt).toContain("TAXONOMY CONSTITUTION");
    expect(second.systemPrompt).toContain("Archive code projects under Workspace/Code.");
    expect(second.systemPrompt).toContain("DIRECTORY GROWTH POLICY");

    const combined = buildRouterPrompt(
      {
        ...base,
        profile: { ...base.profile, textPreview: "z".repeat(40_000) },
      },
      { tools: true, budget: { maxPromptChars: 5_000 } },
    );
    expect(combined).toContain("TAXONOMY CONSTITUTION");
    expect(combined).toContain("Archive code projects under Workspace/Code.");
  });
});
