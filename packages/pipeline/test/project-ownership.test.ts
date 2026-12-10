import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProjectOwnership, ProjectOwnershipResolver } from "@pifv/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

function resolverFor(ownership: ProjectOwnership): ProjectOwnershipResolver & { calls: number } {
  const resolver = {
    calls: 0,
    resolve() {
      resolver.calls += 1;
      return Promise.resolve(ownership);
    },
  };
  return resolver;
}

describe("project ownership in the pipeline", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-ownership-"));
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("skips owned L2 files after dedupe and before Tier 1", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "media-downloader", role: "asset" },
    });
    const resolver = resolverFor({
      kind: "owned",
      libraryId: "lib_aaaaaaaaaaaa",
      contractVersion: 3,
      subdir: "bilibili",
    });
    env.pipeline.setProjectOwnershipResolver(resolver);
    const file = path.join(env.sourceRoot, "bilibili", "video.mp4");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "video", "utf8");

    const result = await env.pipeline.process(file, { sourceId: "test-source" });
    expect(resolver.calls).toBe(1);
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.tier).toBe(0);
      expect(result.reason).toBe(
        "owned by project lib_aaaaaaaaaaaa; intake is handled by the project contract",
      );
    }
    expect(env.ledger.getSourceFingerprint("test-source", file)).toBeUndefined();
  });

  it("skips ambiguous bindings with an explicit confirmation reason", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "media-downloader", role: "asset" },
    });
    env.pipeline.setProjectOwnershipResolver(
      resolverFor({
        kind: "ambiguous",
        candidates: [
          { libraryId: "lib_aaaaaaaaaaaa", subdir: "." },
          { libraryId: "lib_bbbbbbbbbbbb", subdir: "bilibili" },
        ],
      }),
    );
    const file = path.join(env.sourceRoot, "video.mp4");
    await writeFile(file, "video", "utf8");
    const result = await env.pipeline.process(file, { sourceId: "test-source" });
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") {
      expect(result.reason).toContain("multiple project bindings overlap");
      expect(result.reason).toContain("needs confirmation");
    }
  });

  it("keeps the existing behavior when no resolver is injected", async () => {
    env = await createTestEnvironment(tempDir, {
      kind: "l2",
      strategy: "copy",
      source: { adapter: "media-downloader", role: "asset" },
    });
    const file = path.join(env.sourceRoot, "document.txt");
    await writeFile(file, "notes\n", "utf8");
    const result = await env.pipeline.process(file, { sourceId: "test-source" });
    expect(result.status).not.toBe("skipped");
  });

  it("never calls ownership for the L1 inbox", async () => {
    env = await createTestEnvironment(tempDir);
    const resolver = resolverFor({
      kind: "owned",
      libraryId: "lib_aaaaaaaaaaaa",
      contractVersion: 1,
      subdir: ".",
    });
    env.pipeline.setProjectOwnershipResolver(resolver);
    const file = path.join(env.sourceRoot, "video.mp4");
    await writeFile(file, "video", "utf8");
    const result = await env.pipeline.process(file, { sourceId: "test-source" });
    expect(resolver.calls).toBe(0);
    expect(result.status).not.toBe("skipped");
    expect(env.ledger.listTransactionsPaged({ sourceId: "library:lib_aaaaaaaaaaaa" }).total).toBe(0);
  });
});
