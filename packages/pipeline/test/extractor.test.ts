import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { ExtractionConfig } from "@pifv/shared";
import { FileProfileSchema } from "@pifv/shared";
import { ExtractorClient } from "@pifv/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const extractorProject = path.join(repoRoot, "workers", "extractor");
const uvAvailable = spawnSync("uv", ["--version"], { encoding: "utf8" }).status === 0;

function config(overrides: Partial<ExtractionConfig> = {}): ExtractionConfig {
  return {
    enabled: true,
    command: "uv",
    pythonCommand: "python",
    projectDir: extractorProject,
    timeoutMs: 120_000,
    maxPreviewChars: 500,
    ...overrides,
  };
}

describe("ExtractorClient", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-extract-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("degrades to the TypeScript extractor when the sidecar cannot start", async () => {
    const file = path.join(tempDir, "fallback.txt");
    const content = "fallback preview 中文内容";
    await writeFile(file, content, "utf8");

    const client = new ExtractorClient(
      config({
        command: "pifv-command-that-does-not-exist",
        pythonCommand: "pifv-python-that-does-not-exist",
      }),
    );
    const profile = await client.extract(file);

    expect(FileProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile.name).toBe("fallback.txt");
    expect(profile.ext).toBe(".txt");
    expect(profile.mime).toBe("text/plain");
    expect(profile.textPreview).toContain("fallback preview");
    expect(profile.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(profile.metadata.extractor).toBe("typescript-fallback");
    expect(profile.warnings.join(" ")).toContain("Python extractor unavailable");
  });

  it.skipIf(!uvAvailable)("runs the real Python sidecar and emits a valid FileProfile", async () => {
    const file = path.join(tempDir, "sidecar.txt");
    const content = "real python sidecar 中文测试\n";
    await writeFile(file, content, "utf8");

    const client = new ExtractorClient(config());
    const profile = await client.extract(file);

    expect(FileProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile.path).toBe(file);
    expect(profile.ext).toBe(".txt");
    expect(profile.mime).toBe("text/plain");
    expect(profile.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(profile.textPreview).toContain("real python sidecar");
    expect(profile.metadata.extractor).toBe("python-sidecar");
    expect(profile.warnings.join(" ")).not.toContain("Python extractor unavailable");
  });
});
