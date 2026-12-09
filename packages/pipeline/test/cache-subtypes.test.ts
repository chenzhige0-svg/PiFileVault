import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CacheGovernanceService } from "@pifv/pipeline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

const DAY_MS = 86_400_000;

describe("browser and Electron cache subtypes", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-cache-subtypes-"));
    env = await createTestEnvironment(tempDir, { kind: "l2", strategy: "copy" });
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("makes extensionless render/app/offline cache files stageable", async () => {
    const activeEnv = env;
    if (!activeEnv) throw new Error("test environment was not created");
    const service = new CacheGovernanceService({
      config: activeEnv.config,
      ledger: activeEnv.ledger,
      checkLocked: () => Promise.resolve(false),
    });
    const cases: Array<{ relativePath: string; subtype: string }> = [
      { relativePath: "Cache/data_1", subtype: "app-cache" },
      { relativePath: "GPUCache/data_0", subtype: "render-cache" },
      { relativePath: "Code Cache/js/index", subtype: "render-cache" },
      { relativePath: "Service Worker/CacheStorage/data_1", subtype: "offline-cache" },
    ];
    const old = new Date(Date.now() - 60 * DAY_MS);
    for (const entry of cases) {
      const file = path.join(activeEnv.sourceRoot, ...entry.relativePath.split("/"));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `cache bytes for ${entry.relativePath}`, "utf8");
      await utimes(file, old, old);
    }

    const report = await service.audit({
      includeEntries: true,
      maxEntries: 100,
      maxManifestEntries: 100,
    });
    const candidates = new Map(report.manifest.candidates.map((entry) => [entry.relativePath, entry]));
    for (const entry of cases) {
      expect(candidates.get(entry.relativePath)).toMatchObject({
        subtype: entry.subtype,
        disposition: "release",
      });
    }
  });
});
