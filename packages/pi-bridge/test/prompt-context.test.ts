import { describe, expect, it } from "vitest";

import { buildRouterPrompt, type RouterInput } from "../src/index.js";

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
});
