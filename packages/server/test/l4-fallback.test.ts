import { writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createServerFixture, jsonData, type ServerFixture } from "./helpers.js";
import { enableL4, waitForScan } from "./l4-test-helpers.js";
import { MockL4Plugin } from "./l4-mock-plugin.js";

describe("L4 failure isolation", () => {
  let fixture: ServerFixture;
  let plugin: MockL4Plugin;

  beforeEach(async () => {
    fixture = await createServerFixture();
    plugin = new MockL4Plugin({ token: "plugin-secret", indexState: "ready" });
    await plugin.start();
  });

  afterEach(async () => {
    await plugin.close();
    await fixture.close();
  });

  async function processSource(name: string): Promise<void> {
    const source = path.join(fixture.sourceRoot, name);
    await writeFile(source, `invoice ${name}`, "utf8");
    const response = await fixture.authed("/api/v1/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: source }),
    });
    expect(response.status).toBe(200);
    expect((await jsonData(response)).status).toBe("applied");
  }

  it("keeps file organization working when L4 was never enabled", async () => {
    await processSource("never_l4.txt");
    const files = await fixture.authed("/api/v1/files?query=never_l4");
    expect(files.status).toBe(200);
    const items = (await jsonData(files)).items;
    expect(Array.isArray(items) ? items.length : 0).toBeGreaterThan(0);
  });

  it("keeps file organization working after the plugin drops offline", async () => {
    await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    await plugin.close();
    await expect(fixture.host.l4.search({ query: "anything" })).rejects.toMatchObject({
      code: "L4_PLUGIN_OFFLINE",
    });

    await processSource("after_drop.txt");
    const files = await fixture.authed("/api/v1/files?query=after_drop");
    expect(files.status).toBe(200);
    const items = (await jsonData(files)).items;
    expect(Array.isArray(items) ? items.length : 0).toBeGreaterThan(0);
  });
});
