import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createL2BatchFixtures,
  L2_BATCH_PROFILES,
  runL2BatchEval,
  runL2LocalSampleEval,
} from "../src/index.js";

describe("L2 high-volume batch fixtures and evaluation", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-batch-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("generates every first-batch profile with assets, cache and protected entries", async () => {
    const sandboxRoot = path.join(tempDir, "sandbox");
    await mkdir(sandboxRoot, { recursive: true });
    const result = await createL2BatchFixtures({ sandboxRoot, profile: "all", scale: 20, force: true });
    expect(result.profiles.map((entry) => entry.profile)).toEqual([...L2_BATCH_PROFILES]);
    expect(result.totalFiles).toBeGreaterThanOrEqual(L2_BATCH_PROFILES.length * 20);
    for (const profile of result.profiles) {
      expect(profile.files.length).toBe(profile.specs.length);
      if (profile.profile !== "cache-store") expect(profile.counts.asset).toBeGreaterThan(0);
      expect(profile.counts.protected).toBeGreaterThan(0);
      if (["wechat", "wps", "readest", "cache-store"].includes(profile.profile)) {
        expect(profile.counts.cache).toBeGreaterThan(0);
      }
    }
  });

  it("scans a 100+ file multi-software tree without leaks or source mutation", async () => {
    const runRoot = path.join(tempDir, "run");
    const result = await runL2BatchEval({
      runRoot,
      profiles: [...L2_BATCH_PROFILES],
      scale: 18,
      concurrency: 4,
      maxFiles: 5_000,
      routerMode: "mock",
    });
    expect(result.report.totalFiles).toBeGreaterThanOrEqual(100);
    expect(result.report.checks.protectedLeaks).toBe(0);
    expect(result.report.checks.originalSha256Unchanged).toBe(true);
    expect(result.report.checks.indexOnlySha256Unchanged).toBe(true);
    expect(result.report.checks.failures).toBe(0);
    expect(result.report.checks.ledgerIndexConsistent).toBe(true);
    expect(result.report.checks.ledgerFiles).toBeGreaterThan(0);
    expect(result.report.throughput.filesPerSecond).toBeGreaterThan(0);
    for (const profile of result.report.profiles) {
      expect(profile.exists).toBe(true);
      expect(profile.mismatches).toEqual([]);
      expect(profile.expected).toEqual(profile.observed);
      expect(profile.expected.protected).toBeGreaterThan(0);
    }
    const cacheProfiles = result.report.profiles.filter((profile) => profile.cache);
    expect(cacheProfiles.length).toBeGreaterThanOrEqual(3);
    for (const profile of cacheProfiles) {
      expect(profile.cache?.files ?? 0).toBeGreaterThan(0);
      expect(profile.cache?.protectedFiles ?? 0).toBeGreaterThan(0);
    }
    await expect(readFile(result.jsonPath, "utf8")).resolves.toContain('"mode": "batch"');
    await expect(readFile(result.markdownPath, "utf8")).resolves.toContain("Safety checks");
  });
});

describe("L2 local-sample read-only mirroring", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-l2-sample-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("copies a stratified sample, skips protected files and never writes the source", async () => {
    const wechatRoot = path.join(tempDir, "wechat-source");
    const wpsRoot = path.join(tempDir, "wps-source");
    const assetDir = path.join(wechatRoot, "wxid_fixture", "msg", "file", "2025-08");
    await mkdir(assetDir, { recursive: true });
    const asset = path.join(assetDir, "report.pdf");
    await writeFile(asset, "%PDF-1.4 fixture report", "utf8");
    const cacheDir = path.join(wechatRoot, "wxid_fixture", "msg", "attach", "2025-08");
    await mkdir(cacheDir, { recursive: true });
    const cache = path.join(cacheDir, "attach.dat");
    await writeFile(cache, "encrypted attach fixture", "utf8");
    const protectedDir = path.join(wechatRoot, "wxid_fixture", "db_storage");
    await mkdir(protectedDir, { recursive: true });
    const protectedFile = path.join(protectedDir, "message.db");
    await writeFile(protectedFile, "sqlite fixture", "utf8");
    const accountDir = path.join(wechatRoot, "wxid_fixture", "all_users", "config");
    await mkdir(accountDir, { recursive: true });
    await writeFile(path.join(accountDir, "global.ini"), "[account]\n", "utf8");

    const wpsBackup = path.join(wpsRoot, "office6", "backup", "2025-08");
    await mkdir(wpsBackup, { recursive: true });
    const wpsDoc = path.join(wpsBackup, "合同.docx");
    await writeFile(wpsDoc, "PK\u0003\u0004 docx fixture", "utf8");
    const wpsProtected = path.join(wpsRoot, "kaccountsdk");
    await mkdir(wpsProtected, { recursive: true });
    await writeFile(path.join(wpsProtected, "account.db"), "db fixture", "utf8");

    const sourceBefore = new Map([
      [asset, await readFile(asset, "utf8")],
      [cache, await readFile(cache, "utf8")],
      [protectedFile, await readFile(protectedFile, "utf8")],
      [wpsDoc, await readFile(wpsDoc, "utf8")],
    ]);

    const result = await runL2LocalSampleEval({
      runRoot: path.join(tempDir, "sample-run"),
      sourceMap: { wechat: wechatRoot, wps: wpsRoot },
      samplePerSource: 10,
      maxFileMB: 1,
      concurrency: 2,
      routerMode: "mock",
    });

    expect(result.report.totalFiles).toBeGreaterThanOrEqual(3);
    expect(result.report.checks.sourceSha256Unchanged).toBe(true);
    expect(result.report.checks.originalSha256Unchanged).toBe(true);
    expect(result.report.checks.protectedLeaks).toBe(0);
    expect(result.report.checks.failures).toBe(0);
    const wechatReport = result.report.profiles.find((profile) => profile.profile === "wechat");
    expect(wechatReport?.exists).toBe(true);
    expect(wechatReport?.expected.protected).toBe(0);
    expect(wechatReport?.skipReasons?.["protected-directory"]).toBeGreaterThan(0);
    expect(wechatReport?.details?.length).toBeGreaterThan(0);
    const wpsReport = result.report.profiles.find((profile) => profile.profile === "wps");
    expect(wpsReport?.exists).toBe(true);
    expect(wpsReport?.details?.some((row) => row.entryClass === "asset")).toBe(true);
    expect(result.report.profiles.find((profile) => profile.profile === "readest")?.exists).toBe(false);

    for (const [file, content] of sourceBefore) {
      await expect(readFile(file, "utf8")).resolves.toBe(content);
    }
    await expect(
      readFile(
        path.join(result.report.runRoot, "mirror", "wechat", "wxid_fixture", "db_storage", "message.db"),
        "utf8",
      ),
    ).rejects.toThrow();
  });
});
