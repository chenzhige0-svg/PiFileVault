import { existsSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { SourcePolicySchema } from "@pifv/shared";
import type { ServerEvent } from "@pifv/api-contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createServerFixture, jsonArr, jsonData, jsonProp, jsonStr, type ServerFixture } from "./helpers.js";

const DAY_MS = 86_400_000;

async function post(fixture: ServerFixture, url: string, payload: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function addCacheSource(fixture: ServerFixture): Promise<{ root: string; file: string }> {
  const root = path.join(fixture.sandboxRoot, "_Fixtures", "cache-api");
  const file = path.join(root, "Thumb", "old-thumb.jpg");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "old thumbnail bytes", "utf8");
  const old = new Date(Date.now() - 10 * DAY_MS);
  await utimes(file, old, old);

  fixture.config.agent.cacheGovernance.observationDays = 0;
  fixture.config.sources.sources.push(
    SourcePolicySchema.parse({
      id: "l2-test-cache",
      kind: "l2",
      enabled: true,
      adapter: "cache-store",
      role: "cache",
      strategy: "index-only",
      root,
      software: "Test Cache",
      cacheGovernance: {
        coldAfterDays: 1,
        observationDays: 0,
        bloatThresholdBytes: 1,
      },
    }),
  );
  return { root, file };
}

describe("cache governance HTTP API", () => {
  let fixture: ServerFixture;

  beforeEach(async () => {
    fixture = await createServerFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("audits, stages, reports status and releases an expired observation", async () => {
    const { file } = await addCacheSource(fixture);
    const events: ServerEvent[] = [];
    const unsubscribe = fixture.host.events.subscribe((event) => events.push(event));

    const audit = await fixture.authed(
      "/api/v1/cache/audit?includeEntries=true&maxEntries=10&maxManifestEntries=10&thresholdBytes=1",
    );
    expect(audit.status).toBe(200);
    const auditData = await jsonData(audit);
    expect(jsonProp(auditData, "summary").files).toBeGreaterThanOrEqual(1);
    const candidates = jsonArr(jsonProp(auditData, "manifest"), "candidates");
    expect(candidates.some((entry) => jsonStr(entry, "path") === file)).toBe(true);

    const dryRun = await post(fixture, "/api/v1/cache/stage", {
      sources: ["l2-test-cache"],
      maxFiles: 10,
    });
    expect(dryRun.status).toBe(200);
    const dryRunData = await jsonData(dryRun);
    expect(dryRunData.dryRun).toBe(true);
    expect(existsSync(file)).toBe(true);

    const staged = await post(fixture, "/api/v1/cache/stage", {
      sources: ["l2-test-cache"],
      maxFiles: 10,
      dryRun: false,
    });
    expect(staged.status).toBe(200);
    const stagedData = await jsonData(staged);
    const txId = jsonStr(stagedData, "txId");
    const observationDir = jsonStr(stagedData, "observationDir");
    expect(existsSync(file)).toBe(false);

    const status = await fixture.authed("/api/v1/cache/status?limit=10");
    expect(status.status).toBe(200);
    const statusData = await jsonData(status);
    expect(jsonProp(statusData, "summary").due).toBe(1);
    const observations = jsonArr(statusData, "observations");
    const observation = observations.find((entry) => jsonStr(jsonProp(entry, "record"), "txId") === txId);
    expect(observation?.due).toBe(true);

    const refused = await post(fixture, "/api/v1/cache/release", { txId, confirm: false });
    expect(refused.status).toBe(409);
    expect(existsSync(observationDir)).toBe(true);

    const released = await post(fixture, "/api/v1/cache/release", { txId, confirm: true });
    expect(released.status).toBe(200);
    const releasedData = await jsonData(released);
    expect(releasedData.releasedFiles).toBe(1);
    expect(existsSync(observationDir)).toBe(false);
    expect(jsonProp(releasedData, "record").status).toBe("released");

    unsubscribe();
    const types = events.map((event) => event.type);
    expect(types).toContain("cache.audited");
    expect(types).toContain("cache.staged");
    expect(types).toContain("cache.released");
  });

  it("quarantines one explicit cache entry and reports the exact trash path", async () => {
    const { root } = await addCacheSource(fixture);
    const live = path.join(root, "Other", "live-cache.bin");
    await mkdir(path.dirname(live), { recursive: true });
    await writeFile(live, "cache bytes", "utf8");

    const events: ServerEvent[] = [];
    const unsubscribe = fixture.host.events.subscribe((event) => events.push(event));
    const response = await post(fixture, "/api/v1/cache/quarantine", {
      path: live,
      reason: "api test",
    });
    expect(response.status).toBe(200);
    const data = await jsonData(response);
    expect(data.dryRun).toBe(false);
    expect(existsSync(jsonStr(data, "trashPath"))).toBe(true);
    expect(existsSync(live)).toBe(false);
    unsubscribe();
    expect(events.map((event) => event.type)).toContain("cache.quarantined");
  });
});
