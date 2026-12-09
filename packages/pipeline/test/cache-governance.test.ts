import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FsGuardError, initSandbox } from "@pifv/fs-guard";
import {
  CacheGovernanceService,
  CachePatrolService,
  ContextAssembler,
  createL2Fixtures,
  createRuntime,
} from "@pifv/pipeline";
import { loadProjectConfig } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function expectGuardError(promise: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await promise();
    throw new Error("expected an FsGuardError");
  } catch (error) {
    expect(error).toBeInstanceOf(FsGuardError);
    expect((error as FsGuardError).code).toBe(code);
  }
}

function must<T>(value: T | undefined | null, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe("L2 cache governance", () => {
  let tempDir: string;
  let env: TestEnvironment | undefined;
  let service: CacheGovernanceService;
  let cacheRoot: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-cache-"));
    env = await createTestEnvironment(tempDir, { kind: "l2", strategy: "copy" });
    const fixtures = await createL2Fixtures({ sandboxRoot: env.sandboxRoot });
    cacheRoot = fixtures.root;
    const source = must(env.config.sources.sources[0], "source");
    source.root = cacheRoot;
    source.software = "WeChat";
    service = new CacheGovernanceService({
      config: env.config,
      ledger: env.ledger,
      checkLocked: () => Promise.resolve(false),
    });
  });

  afterEach(async () => {
    env?.close();
    env = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("aggregates cold and hot cache files by subtype and protects companions", async () => {
    const report = await service.audit({
      includeEntries: true,
      maxEntries: 1_000,
      maxManifestEntries: 1_000,
      bloatThresholdBytes: 1,
    });

    expect(report.sources).toHaveLength(1);
    const source = must(report.sources[0], "audit source");
    expect(source.status).toBe("ok");
    expect(source.software).toBe("WeChat");
    expect(source.overThreshold).toBe(true);
    expect(report.software).toHaveLength(1);
    expect(report.software[0]?.software).toBe("WeChat");
    expect(report.software[0]?.sourceIds).toEqual(["test-source"]);
    expect(report.software[0]?.files).toBe(source.files);

    const byName = new Map(report.manifest.candidates.map((entry) => [path.basename(entry.path), entry]));
    expect(byName.has("holiday-cold.jpg")).toBe(true);
    expect(byName.has("thumb_cold.jpg")).toBe(true);
    expect(byName.has("thumb_cold.jpg.json")).toBe(true);
    expect(byName.has("avatar_01.png")).toBe(true);
    expect(byName.has("msg_2025-08.mp4")).toBe(true);
    expect(byName.has("WeChat_Update_3.9.0.exe")).toBe(true);
    expect(byName.has("wechat.log")).toBe(true);

    // Hot files, companion metadata, databases and temporary downloads never
    // appear as candidates.
    expect(byName.has("holiday-hot.jpg")).toBe(false);
    expect(byName.has("holiday-hot.jpg.json")).toBe(false);
    expect(byName.has("thumb_hot.jpg")).toBe(false);
    expect(byName.has("account.db")).toBe(false);
    expect(byName.has("WeChat_Setup.part")).toBe(false);
    expect(byName.has("cold-asset.pdf")).toBe(false);

    const hotSidecar = must(report.sources[0], "audit source").entries.find((entry) =>
      entry.path.endsWith("holiday-hot.jpg.json"),
    );
    expect(hotSidecar?.disposition).toBe("protected");
    expect(hotSidecar?.reason).toContain("companion pair");

    const thumbnails = must(
      source.subtypes.find((entry) => entry.subtype === "thumbnails"),
      "thumbnails subtype",
    );
    expect(thumbnails.files).toBeGreaterThanOrEqual(3);
    expect(thumbnails.coldFiles).toBeGreaterThanOrEqual(2);
    expect(thumbnails.releasableFiles).toBeGreaterThanOrEqual(2);
    expect(thumbnails.overThreshold).toBe(true);

    const database = source.entries.find((entry) => entry.path.endsWith("account.db"));
    expect(database?.disposition).toBe("protected");
  });

  it("skips asset-oriented L2 sources by default but audits them when explicitly selected", async () => {
    const activeEnv = must(env, "env");
    const source = must(activeEnv.config.sources.sources[0], "source");
    activeEnv.config.sources.sources.push({
      ...source,
      id: "l2-asset-vault",
      adapter: "cloud-drive",
      role: "asset",
      strategy: "index-only",
      software: "Cloud Drive",
    });

    const report = await service.audit({ includeEntries: false });
    expect(report.sources.map((entry) => entry.sourceId)).not.toContain("l2-asset-vault");
    expect(report.warnings.join(" ")).toContain("Skipped 1 enabled asset L2 source");

    const explicit = await service.audit({ sourceIds: ["l2-asset-vault"], includeEntries: false });
    expect(explicit.sources.map((entry) => entry.sourceId)).toContain("l2-asset-vault");
  });

  it("stages a reversible observation, undoes it, and releases only after the deadline", async () => {
    const activeEnv = must(env, "env");
    const dryRun = await service.stage({ dryRun: true });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.totals.files).toBeGreaterThan(0);
    expect(dryRun.txId).toBeUndefined();
    expect(activeEnv.ledger.stats().transactions).toBe(0);
    const coldImage = path.join(cacheRoot, "Image", "2025-08", "holiday-cold.jpg");
    expect(await pathExists(coldImage)).toBe(true);

    const staged = await service.stage();
    const stagedTxId = must(staged.txId, "staged txId");
    const stagedManifestPath = must(staged.manifestPath, "manifestPath");
    expect(staged.totals.files).toBeGreaterThan(0);
    expect(staged.observationDir).toBeTruthy();
    expect(await pathExists(coldImage)).toBe(false);
    expect(await pathExists(path.join(cacheRoot, "Image", "2026-12", "holiday-hot.jpg"))).toBe(true);
    expect(await pathExists(path.join(cacheRoot, "config", "account.db"))).toBe(true);

    const observation = activeEnv.ledger.getCacheObservation(stagedTxId);
    expect(observation?.status).toBe("observing");
    expect(observation?.fileCount).toBe(staged.staged.length);
    expect(observation?.releaseAfter).toBe(staged.releaseAfter);
    const manifest = JSON.parse(await readFile(stagedManifestPath, "utf8")) as {
      status: string;
      entries: Array<{ status: string }>;
    };
    expect(manifest.status).toBe("observing");
    expect(manifest.entries.every((entry) => entry.status === "staged")).toBe(true);

    const status = await service.status();
    expect(status.summary.observing).toBe(1);
    expect(status.observations[0]?.due).toBe(false);

    const undo = await activeEnv.executor.undo(stagedTxId);
    expect(undo.restored.length).toBe(staged.staged.length);
    expect(undo.feedback).toHaveLength(0);
    expect(await pathExists(coldImage)).toBe(true);
    expect(activeEnv.ledger.getCacheObservation(stagedTxId)?.status).toBe("restored");

    const second = await service.stage();
    const secondTxId = must(second.txId, "second txId");
    const secondReleaseAfter = must(second.releaseAfter, "second releaseAfter");
    const secondObservationDir = must(second.observationDir, "second observationDir");
    await expectGuardError(() => service.release(secondTxId, { confirm: true }), "CACHE_OBSERVATION_NOT_DUE");
    await expectGuardError(
      () => service.release(secondTxId, { confirm: false, now: secondReleaseAfter + 1 }),
      "CACHE_OBSERVATION_CONFIRM_REQUIRED",
    );

    const released = await service.release(secondTxId, {
      confirm: true,
      now: secondReleaseAfter + 1,
    });
    expect(released.releasedFiles).toBe(second.staged.length);
    expect(await pathExists(secondObservationDir)).toBe(false);
    expect(activeEnv.ledger.getCacheObservation(secondTxId)?.status).toBe("released");
    expect(await pathExists(coldImage)).toBe(false);
  });

  it("never stages a locked candidate", async () => {
    const activeEnv = must(env, "env");
    const source = must(activeEnv.config.sources.sources[0], "source");
    source.root = cacheRoot;
    const lockedService = new CacheGovernanceService({
      config: activeEnv.config,
      ledger: activeEnv.ledger,
      checkLocked: (filePath) => Promise.resolve(filePath.endsWith("holiday-cold.jpg")),
    });
    const report = await lockedService.audit({ includeEntries: true, maxEntries: 1_000 });
    const locked = must(report.sources[0], "audit source").entries.find((entry) =>
      entry.path.endsWith("holiday-cold.jpg"),
    );
    expect(locked?.disposition).toBe("locked");
    expect(report.manifest.candidates.some((entry) => entry.path.endsWith("holiday-cold.jpg"))).toBe(false);
  });

  it("patrols cache bloat and exposes the advisory in the L3 prompt", async () => {
    const activeEnv = must(env, "env");
    const patrol = new CachePatrolService({
      config: activeEnv.config,
      cache: service,
      ledger: activeEnv.ledger,
    });
    const report = await patrol.patrol({ bloatThresholdBytes: 1 });
    expect(report.alerts.some((alert) => alert.kind === "bloat")).toBe(true);

    const assembler = new ContextAssembler(activeEnv.config, activeEnv.ledger);
    const snapshot = await assembler.snapshot({ maxDirectorySamples: 0 });
    expect(snapshot.cache?.bloat.length).toBeGreaterThan(0);
    expect(assembler.renderSystemPrompt(snapshot)).toContain("CACHE GOVERNANCE");
  });
});

describe("explicitly selected disabled L2 fixtures", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("stages a disabled source and restores it through a fresh runtime", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-cache-fixture-"));
    const sandboxRoot = path.join(tempDir, "sandbox");
    await initSandbox(sandboxRoot);
    const config = await loadProjectConfig({
      configDir: path.join(repoRoot, "config"),
      overrides: {
        sandboxRoot,
        databasePath: path.join(tempDir, "ledger.db"),
      },
    });
    const fixtures = await createL2Fixtures({ sandboxRoot });
    const source = config.sources.sources.find((entry) => entry.id === "l2-wechat-demo");
    expect(source?.enabled).toBe(false);
    expect(source?.root).toBe(fixtures.root);

    const first = await createRuntime(config, { routerMode: "mock" });
    let txId: string | undefined;
    try {
      const staged = await first.cache.stage({ sourceIds: ["l2-wechat-demo"] });
      txId = staged.txId;
      expect(txId).toBeTruthy();
      expect(staged.totals.files).toBeGreaterThan(0);
    } finally {
      await first.close();
    }

    const coldImage = path.join(fixtures.root, "Image", "2025-08", "holiday-cold.jpg");
    expect(await pathExists(coldImage)).toBe(false);

    const second = await createRuntime(config, { routerMode: "mock" });
    try {
      const stagedTxId = must(txId, "txId");
      const undo = await second.executor.undo(stagedTxId);
      expect(undo.restored.length).toBeGreaterThan(0);
      expect(await pathExists(coldImage)).toBe(true);
      expect(second.ledger.getCacheObservation(stagedTxId)?.status).toBe("restored");
    } finally {
      await second.close();
    }
  });
});
