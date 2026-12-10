import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourcePolicySchema, type FileEvent, type SourcePolicy } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAdapter, readSidecarMetadata, sourceWatchSignature, startWatcher } from "../src/index.js";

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
      { initialScan: "new-only" },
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

  it("hot-mounts a custom adapter and refreshes its classification when the approved definition changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pifv-adapter-reload-"));
    const events: FileEvent[] = [];
    const seen = new Map<string, () => void>();
    const watcher = await startWatcher({
      sources: [],
      stabilityMs: 40,
      pollIntervalMs: 15,
      onEvent(event) {
        events.push(event);
        seen.get(event.path)?.();
      },
    });
    try {
      const assets = path.join(root, "Projects", "Demo");
      const previews = path.join(root, "Previews");
      await mkdir(assets, { recursive: true });
      await mkdir(previews);
      const asset = path.join(assets, "design.txt");
      const preview = path.join(previews, "thumbnail.png");
      await writeFile(asset, "fixture");
      await writeFile(preview, "fixture");
      const original = SourcePolicySchema.parse({
        id: "reader",
        root,
        kind: "l2",
        adapter: "user:reader",
        strategy: "index-only",
        customAdapter: { version: 1, id: "reader", cacheDirs: ["Previews"], projectParent: "Projects" },
      });
      const assetEvent = new Promise<void>((resolve) => {
        seen.set(asset, resolve);
      });
      expect(
        (await watcher.updateSources([{ source: original, adapter: createAdapter(original) }])).added,
      ).toEqual([root]);
      await assetEvent;
      const demoContext: unknown = expect.objectContaining({ channelOrProject: "Demo" });
      expect(events).toContainEqual(
        expect.objectContaining({
          path: asset,
          sourceContext: demoContext,
        }),
      );
      expect(events.some((event) => event.path === preview)).toBe(false);
      const changed = SourcePolicySchema.parse({
        ...original,
        customAdapter: { ...original.customAdapter, cacheDirs: [] },
      });
      const previewEvent = new Promise<void>((resolve) => {
        seen.set(preview, resolve);
      });
      expect(await watcher.updateSources([{ source: changed, adapter: createAdapter(changed) }])).toEqual({
        added: [root],
        removed: [root],
      });
      await previewEvent;
      expect(events).toContainEqual(expect.objectContaining({ path: preview }));
    } finally {
      await watcher.close();
      await rm(root, { recursive: true, force: true });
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
