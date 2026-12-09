import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  asJsonObject,
  createServerFixture,
  jsonArr,
  jsonData,
  jsonProp,
  listenApp,
  type ListeningApp,
  type ServerFixture,
} from "./helpers.js";
import { enableL4, manualScan, readContent, waitForScan } from "./l4-test-helpers.js";
import { MockL4Plugin } from "./l4-mock-plugin.js";

describe("L4 end-to-end with an independent mock plugin", () => {
  let fixture: ServerFixture;
  let host: ListeningApp;
  let plugin: MockL4Plugin;
  let ingestToken: string;
  let pluginToken: string;

  beforeEach(async () => {
    fixture = await createServerFixture();
    host = await listenApp(fixture.app);
    pluginToken = "plugin-secret";
    ingestToken = "ingest-secret-123";
    plugin = new MockL4Plugin({
      token: pluginToken,
      host: { url: host.url, ingestToken },
    });
    await plugin.start();
    const documents = path.join(fixture.sandboxRoot, "Workspace", "Documents");
    await mkdir(documents, { recursive: true });
    await writeFile(
      path.join(documents, "guide.md"),
      "# Setup Guide\n\nInstall the vault and read the notes.",
      "utf8",
    );
    await writeFile(
      path.join(documents, "notes.txt"),
      "Meeting notes: ship the local library bridge.",
      "utf8",
    );
  });

  afterEach(async () => {
    await plugin.close();
    await host.close();
    await fixture.close();
  });

  async function search(query: string, limit = 10): Promise<Record<string, unknown>> {
    const response = await fixture.authed("/api/v1/l4/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit, maxExcerptChars: 120 }),
    });
    expect(response.status).toBe(200);
    return jsonData(response);
  }

  it("enables, pulls the manifest, searches, reads, and revalidates after changes", async () => {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken,
      pluginToken,
    });
    await waitForScan(fixture);
    expect(await plugin.syncFromHost()).toBe(2);
    expect(enabled.data.status).toMatchObject({ enabled: true });

    const results = await search("vault");
    const hits = jsonArr(results, "hits");
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    if (!hit) throw new Error("expected a hit");
    expect(hit.relativePath).toBe("Documents/guide.md");
    expect(hit.title).toBe("guide");
    expect(hit.section).toBe("Body");
    expect(String(hit.excerpt).length).toBeLessThanOrEqual(120);
    expect(results.filtered).toBe(0);

    const read = await fixture.authed("/api/v1/l4/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: hit.ref,
        version: hit.version,
        maxChars: 200,
      }),
    });
    expect(read.status).toBe(200);
    const readData = await jsonData(read);
    expect(readData.text).toContain("Install the vault");

    const limited = await search("the", 1);
    expect(jsonArr(limited, "hits").length).toBeLessThanOrEqual(1);

    await rename(
      path.join(fixture.sandboxRoot, "Workspace", "Documents", "guide.md"),
      path.join(fixture.sandboxRoot, "Workspace", "Documents", "moved.md"),
    );
    await manualScan(fixture);
    const staleGuidance = await search("guide");
    expect(jsonArr(staleGuidance, "hits")).toHaveLength(0);
    expect(staleGuidance.filtered).toBeGreaterThan(0);

    const oldRefRead = await readContent(fixture, ingestToken, String(hit.ref));
    expect(oldRefRead.status).toBe(409);
    expect(jsonProp(asJsonObject(oldRefRead.body), "error")).toMatchObject({
      code: "L4_FILE_MOVED",
    });

    expect(await plugin.syncFromHost()).toBe(2);
    const movedSearch = await search("install");
    const movedHit = jsonArr(movedSearch, "hits")[0];
    expect(movedHit?.relativePath).toBe("Documents/moved.md");

    await unlink(path.join(fixture.sandboxRoot, "Workspace", "Documents", "notes.txt"));
    await manualScan(fixture);
    expect(await plugin.syncFromHost()).toBe(1);
    const gone = await search("meeting");
    expect(jsonArr(gone, "hits")).toHaveLength(0);
  });

  it("keeps offline changes until re-enable and resync", async () => {
    await enableL4(fixture, plugin, { dirs: ["Documents"], ingestToken, pluginToken });
    await waitForScan(fixture);
    await plugin.syncFromHost();

    const disabled = await fixture.authed("/api/v1/l4/disable", { method: "POST" });
    expect(disabled.status).toBe(200);
    const disabledSearch = await fixture.authed("/api/v1/l4/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "vault" }),
    });
    expect(disabledSearch.status).toBe(409);
    expect(jsonProp(asJsonObject(await disabledSearch.json()), "error")).toMatchObject({
      code: "L4_DISABLED",
    });

    await writeFile(
      path.join(fixture.sandboxRoot, "Workspace", "Documents", "offline.md"),
      "# Offline\n\nA note added while L4 was stopped.",
      "utf8",
    );
    await enableL4(fixture, plugin, { dirs: ["Documents"], ingestToken, pluginToken });
    await waitForScan(fixture);
    expect(await plugin.syncFromHost()).toBe(3);
    const offline = await search("offline");
    expect(jsonArr(offline, "hits")[0]?.relativePath).toBe("Documents/offline.md");
  });

  it("does not let the plugin drop entries when a scan fails", async () => {
    await enableL4(fixture, plugin, { dirs: ["Documents"], ingestToken, pluginToken });
    await waitForScan(fixture);
    expect(await plugin.syncFromHost()).toBe(2);
    const before = plugin.documentsSnapshot();
    expect(before).toHaveLength(2);

    await rm(path.join(fixture.sandboxRoot, "Workspace", "Documents"), {
      recursive: true,
      force: true,
    });
    await manualScan(fixture);
    await expect(plugin.syncFromHost(2_000)).rejects.toThrow(/scan|read|manifest/i);
    expect(plugin.documentsSnapshot()).toHaveLength(2);
  });
});
