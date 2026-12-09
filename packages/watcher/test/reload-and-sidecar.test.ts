import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourcePolicySchema, type SourcePolicy } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readSidecarMetadata, sourceWatchSignature } from "../src/index.js";

function policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return SourcePolicySchema.parse({
    id: "test",
    kind: "l2",
    adapter: "wechat",
    root: "D:\\PiFileVault\\_Fixtures\\wechat",
    strategy: "copy",
    role: "mixed",
    enabled: true,
    maxDepth: 4,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    ...overrides,
  });
}

describe("watcher source signature", () => {
  it("changes when adapter, role, lifecycle, software, or declarative filters change", () => {
    const base = policy();
    const signature = sourceWatchSignature(base);
    const variants: Array<Partial<SourcePolicy>> = [
      { adapter: "third-party" },
      { role: "cache" },
      { software: "WeChat" },
      { lifecycle: { minAgeDays: 1, archiveStrategy: "copy", archiveGrouping: "none" } },
      { includeExtensions: [".pdf"] },
      { includeNamePatterns: ["^report"] },
      { ignoreDirNames: ["tmp"] },
      { ignorePathPatterns: ["secret"] },
    ];
    for (const variant of variants) {
      expect(sourceWatchSignature({ ...base, ...variant })).not.toBe(signature);
    }
  });
});

describe("key-value sidecar sanitization", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-sidecar-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("redacts sensitive keys and clamps long values in .meta files", async () => {
    const file = path.join(tempDir, "report.pdf");
    await writeFile(file, "pdf bytes", "utf8");
    await writeFile(
      `${file}.meta`,
      ["token=super-secret", "title=Quarterly Report", `note=${"x".repeat(700)}`].join("\n"),
      "utf8",
    );

    const sidecar = await readSidecarMetadata(file);
    expect(sidecar.metadata.token).toBe("[redacted]");
    expect(sidecar.metadata.title).toBe("Quarterly Report");
    expect(typeof sidecar.metadata.note).toBe("string");
    expect((sidecar.metadata.note as string).length).toBe(500);
    expect((sidecar.metadata.note as string).endsWith("...")).toBe(true);
  });
});
