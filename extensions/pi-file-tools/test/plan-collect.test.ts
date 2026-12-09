import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourcePolicySchema } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collectDirectoryFiles } from "../src/plan-collect.js";

describe("L3 plan directory collection", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-plan-collect-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("prunes adapter-ignored directories and enforces the source maxDepth", async () => {
    const source = SourcePolicySchema.parse({
      id: "test-source",
      kind: "l2",
      adapter: "third-party",
      root: tempDir,
      strategy: "copy",
      role: "mixed",
      enabled: true,
      maxDepth: 3,
      ignoreExtensions: [],
      ignoreNamePatterns: [],
    });
    const files = ["top.txt", "nested/one.txt", "cache/cold.jpg", "a/b/c/ok.txt", "a/b/c/d/too-deep.txt"];
    for (const relativePath of files) {
      const file = path.join(tempDir, ...relativePath.split("/"));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, relativePath, "utf8");
    }

    const collected = await collectDirectoryFiles([source], tempDir, {
      recursive: true,
      limit: 100,
    });
    const relative = collected.map((file) => path.relative(tempDir, file).replace(/\\/g, "/"));
    expect(relative).toContain("top.txt");
    expect(relative).toContain("nested/one.txt");
    expect(relative).toContain("a/b/c/ok.txt");
    expect(relative).not.toContain("cache/cold.jpg");
    expect(relative).not.toContain("a/b/c/d/too-deep.txt");
  });
});
