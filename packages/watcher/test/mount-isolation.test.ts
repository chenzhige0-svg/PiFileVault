import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourcePolicySchema, type FileEvent, type SourcePolicy } from "@pifv/shared";
import { afterEach, describe, expect, it } from "vitest";

import {
  SourceMountError,
  createAdapter,
  startWatcher,
  type WatcherHandle,
  type WatcherSource,
} from "../src/index.js";

function policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return SourcePolicySchema.parse({
    id: "test",
    kind: "l1",
    adapter: "generic-download",
    root: "D:\\PiFileVault\\_Inbox_Test",
    strategy: "move",
    enabled: true,
    maxDepth: 0,
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    ...overrides,
  });
}

function watched(source: SourcePolicy): WatcherSource {
  return { source, adapter: createAdapter(source) };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("watcher source mount isolation", () => {
  const handles: WatcherHandle[] = [];
  const tempDirs: string[] = [];

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("keeps watching a valid root when a sibling source root is missing", async () => {
    const validRoot = await tempDir("pifv-mount-ok-");
    const missingRoot = path.join(await tempDir("pifv-mount-missing-"), "not-created");
    const valid = policy({ id: "valid", root: validRoot });
    const missing = policy({ id: "missing", root: missingRoot });
    const events: FileEvent[] = [];
    const errors: Error[] = [];

    const handle = await startWatcher({
      sources: [watched(missing), watched(valid)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      stabilityTimeoutMs: 5_000,
      onEvent: (event) => {
        events.push(event);
      },
      onError: (error) => errors.push(error),
    });
    handles.push(handle);

    expect(handle.activeSourceIds).toEqual(["valid"]);
    expect(handle.watchedRoots).toEqual([validRoot]);
    expect(handle.failedSources).toEqual([
      expect.objectContaining({ sourceId: "missing", root: missingRoot }),
    ]);

    await writeFile(path.join(validRoot, "fresh.txt"), "hello", "utf8");
    await waitFor(() => events.some((event) => path.basename(event.path) === "fresh.txt"), "valid event");
    expect(errors.some((error) => error.message.includes("missing"))).toBe(true);
  });

  it("rejects with an aggregate error when every enabled root is missing", async () => {
    const base = await tempDir("pifv-mount-all-missing-");
    const first = policy({ id: "first", root: path.join(base, "one") });
    const second = policy({ id: "second", root: path.join(base, "two") });

    const caught = await startWatcher({
      sources: [watched(first), watched(second)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      onEvent: () => Promise.resolve(),
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(SourceMountError);
    if (!(caught instanceof SourceMountError)) throw new Error("expected SourceMountError");
    expect(caught.failures.map((failure) => failure.sourceId).sort()).toEqual(["first", "second"]);
    expect(caught.message).toContain(path.join(base, "one"));
    expect(caught.message).toContain(path.join(base, "two"));
  });

  it("recovers a failed source through updateSources once its root exists", async () => {
    const validRoot = await tempDir("pifv-mount-valid-");
    const missingRoot = path.join(await tempDir("pifv-mount-recover-"), "late");
    const valid = policy({ id: "valid", root: validRoot });
    const late = policy({ id: "late", root: missingRoot });
    const events: FileEvent[] = [];

    const handle = await startWatcher({
      sources: [watched(valid), watched(late)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      stabilityTimeoutMs: 5_000,
      onEvent: (event) => {
        events.push(event);
      },
    });
    handles.push(handle);
    expect(handle.failedSources.map((failure) => failure.sourceId)).toEqual(["late"]);

    await mkdir(missingRoot, { recursive: true });
    const updated = await handle.updateSources([watched(valid), watched(late)]);
    expect(updated.added).toEqual([missingRoot]);
    expect(handle.failedSources).toEqual([]);
    expect(handle.activeSourceIds.sort()).toEqual(["late", "valid"]);

    await writeFile(path.join(missingRoot, "recovered.txt"), "back online", "utf8");
    await waitFor(
      () => events.some((event) => path.basename(event.path) === "recovered.txt"),
      "recovered source event",
    );
  });

  it("retries failed roots in the background without restarting the watcher", async () => {
    const validRoot = await tempDir("pifv-mount-retry-ok-");
    const missingRoot = path.join(await tempDir("pifv-mount-retry-late-"), "plugin");
    const valid = policy({ id: "valid", root: validRoot });
    const late = policy({ id: "late", root: missingRoot });

    const handle = await startWatcher({
      sources: [watched(valid), watched(late)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      sourceRetryIntervalMs: 1_000,
      stabilityTimeoutMs: 5_000,
      onEvent: () => Promise.resolve(),
    });
    handles.push(handle);
    expect(handle.failedSources.map((failure) => failure.sourceId)).toEqual(["late"]);

    await mkdir(missingRoot, { recursive: true });
    await waitFor(
      () => handle.activeSourceIds.includes("late") && handle.failedSources.length === 0,
      "background remount",
      10_000,
    );
  });

  it("does not emit pre-existing entries for new-only sources", async () => {
    const root = await tempDir("pifv-new-only-");
    const existing = path.join(root, "already-there.txt");
    await writeFile(existing, "old", "utf8");
    const events: FileEvent[] = [];
    const source = policy({ id: "new-only", root, initialScan: "new-only" });

    const handle = await startWatcher({
      sources: [watched(source)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      stabilityTimeoutMs: 5_000,
      onEvent: (event) => {
        events.push(event);
      },
    });
    handles.push(handle);
    await handle.ready;

    await writeFile(path.join(root, "after-start.txt"), "new", "utf8");
    await waitFor(
      () => events.some((event) => path.basename(event.path) === "after-start.txt"),
      "new-only event",
    );
    expect(events.some((event) => event.path === existing)).toBe(false);
  });

  it("emits pre-existing entries for catch-up sources", async () => {
    const root = await tempDir("pifv-catch-up-");
    const existing = path.join(root, "already-there.txt");
    await writeFile(existing, "old", "utf8");
    const events: FileEvent[] = [];
    const source = policy({ id: "catch-up", root, initialScan: "catch-up" });

    const handle = await startWatcher({
      sources: [watched(source)],
      stabilityMs: 30,
      pollIntervalMs: 10,
      stabilityTimeoutMs: 5_000,
      onEvent: (event) => {
        events.push(event);
      },
    });
    handles.push(handle);

    await waitFor(() => events.some((event) => event.path === existing), "catch-up event");
  });
});
