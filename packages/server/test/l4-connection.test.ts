import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { asJsonObject, createServerFixture, jsonData, jsonProp, type ServerFixture } from "./helpers.js";
import { allManifest, enableL4, manifestPage, postJson, waitForScan } from "./l4-test-helpers.js";
import { MockL4Plugin } from "./l4-mock-plugin.js";

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("L4 connection lifecycle", () => {
  let fixture: ServerFixture;
  let plugin: MockL4Plugin;

  beforeEach(async () => {
    fixture = await createServerFixture();
    plugin = new MockL4Plugin({ token: "plugin-secret", indexState: "ready" });
    await plugin.start();
    const documents = path.join(fixture.sandboxRoot, "Workspace", "Documents");
    await mkdir(documents, { recursive: true });
    await writeFile(path.join(documents, "note.md"), "# note", "utf8");
  });

  afterEach(async () => {
    await plugin.close();
    await fixture.close();
  });

  it("rejects a wrong protocol version and leaves L4 disabled", async () => {
    plugin.setProtocolVersion(2);
    const response = await postJson(fixture, "/api/v1/l4/enable", {
      plugin: { url: plugin.url, token: "plugin-secret", timeoutMs: 1_000 },
      authorization: { workspaceSubdirs: ["Documents"] },
      ingestToken: "ingest-secret-123",
    });
    expect(response.status).toBe(502);
    expect(jsonProp(asJsonObject(await response.json()), "error")).toMatchObject({
      code: "L4_PROTOCOL_MISMATCH",
    });
    const status = await fixture.host.l4.status(false);
    expect(status.enabled).toBe(false);
    expect(status.state).toBe("disabled");
  });

  it("reports an indexing plugin and refuses search until the index is ready", async () => {
    plugin.setIndexState("indexing");
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    expect(enabled.data.status).toMatchObject({ state: "indexing" });
    await waitForScan(fixture);
    await expect(fixture.host.l4.search({ query: "note" })).rejects.toMatchObject({
      code: "L4_INDEX_NOT_READY",
    });
    plugin.setIndexState("ready");
    const result = await fixture.host.l4.search({ query: "note" });
    expect(result.hits).toEqual([]);
  });

  it("times out a slow plugin and recovers on the next query", async () => {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
      timeoutMs: 150,
    });
    await waitForScan(fixture);
    plugin.setDelay(400);
    await expect(fixture.host.l4.search({ query: "note" })).rejects.toMatchObject({
      code: "L4_TIMEOUT",
    });
    plugin.setDelay(0);
    await expect(fixture.host.l4.search({ query: "note" })).resolves.toMatchObject({ hits: [] });
    expect(enabled.token).toBeTruthy();
  });

  it("revokes the credential on disable and discards a late response", async () => {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    expect((await manifestPage(fixture, enabled.token, { limit: 10 })).items).toHaveLength(1);

    plugin.holdNextSearch();
    const pending = fixture.host.l4.search({ query: "note" });
    await waitFor(() => plugin.requests.some((request) => request.path.includes("/search")));
    await fixture.host.l4.disable();
    plugin.releaseHeldSearch();
    await expect(pending).rejects.toMatchObject({ code: "L4_STALE_INSTANCE" });

    const revoked = await fixture.request("/api/v1/l4/files?limit=10", {
      headers: { Authorization: `Bearer ${enabled.token}` },
    });
    expect(revoked.status).toBe(401);
    expect(jsonProp(asJsonObject(await revoked.json()), "error")).toMatchObject({
      code: "L4_CREDENTIAL_INVALID",
    });
  });

  it("keeps the old plugin when replacement validation fails", async () => {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    const before = plugin.requests.filter((request) => request.path.includes("/search")).length;

    const broken = new MockL4Plugin({ token: "other-secret", protocolVersion: 2 });
    await broken.start();
    try {
      const response = await postJson(fixture, "/api/v1/l4/replace", {
        plugin: { url: broken.url, token: "other-secret", timeoutMs: 1_000 },
        ingestToken: "ingest-secret-123",
      });
      expect(response.status).toBe(502);
      expect(jsonProp(asJsonObject(await response.json()), "error")).toMatchObject({
        code: "L4_PROTOCOL_MISMATCH",
      });
    } finally {
      await broken.close();
    }

    await fixture.host.l4.search({ query: "note" });
    expect(plugin.requests.filter((request) => request.path.includes("/search")).length).toBe(before + 1);
    expect(enabled.token).toBeTruthy();
  });

  it("switches query traffic after a ready replacement and revokes the old credential", async () => {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    const replacement = new MockL4Plugin({ token: "new-secret", indexState: "ready" });
    await replacement.start();
    try {
      const response = await postJson(fixture, "/api/v1/l4/replace", {
        plugin: { url: replacement.url, token: "new-secret", timeoutMs: 1_000 },
        ingestToken: "new-ingest-secret",
      });
      expect(response.status).toBe(200);
      const data = await jsonData(response);
      const credential = jsonProp(data, "credential");
      expect(credential.token).toBe("new-ingest-secret");

      await fixture.host.l4.search({ query: "note" });
      expect(replacement.requests.some((request) => request.path.includes("/search"))).toBe(true);

      const oldCredential = await fixture.request("/api/v1/l4/files?limit=10", {
        headers: { Authorization: `Bearer ${enabled.token}` },
      });
      expect(oldCredential.status).toBe(401);
      const newCredential = await fixture.request("/api/v1/l4/files?limit=10", {
        headers: { Authorization: `Bearer ${String(credential.token)}` },
      });
      expect(newCredential.status).toBe(200);
    } finally {
      await replacement.close();
    }
  });

  it("reports offline when the plugin disappears", async () => {
    await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    await plugin.close();
    const status = await fixture.host.l4.status(true);
    expect(status.state).toBe("offline");
    expect(status.lastError).toBeTruthy();
    await expect(fixture.host.l4.search({ query: "note" })).rejects.toMatchObject({
      code: "L4_PLUGIN_OFFLINE",
    });
  });

  it("refreshes the manifest on the periodic reconcile interval", async () => {
    const periodic = await createServerFixture({ l4: { reconcileIntervalMs: 50 } });
    const periodicPlugin = new MockL4Plugin({ token: "plugin-secret", indexState: "ready" });
    await periodicPlugin.start();
    try {
      const documents = path.join(periodic.sandboxRoot, "Workspace", "Documents");
      await mkdir(documents, { recursive: true });
      await writeFile(path.join(documents, "first.md"), "# first", "utf8");
      const enabled = await enableL4(periodic, periodicPlugin, {
        dirs: ["Documents"],
        ingestToken: "ingest-secret-123",
      });
      await waitForScan(periodic);
      await writeFile(path.join(documents, "second.md"), "# second", "utf8");
      await waitFor(async () => {
        const page = await manifestPage(periodic, enabled.token, { limit: 20 });
        return page.items.some((item) => item.relativePath === "Documents/second.md");
      }, 8_000);
      const manifest = await allManifest(periodic, enabled.token, 20);
      expect(manifest.items).toHaveLength(2);
    } finally {
      await periodicPlugin.close();
      await periodic.close();
    }
  });
});
