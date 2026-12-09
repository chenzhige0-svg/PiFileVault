import { mkdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { asJsonObject, createServerFixture, jsonData, jsonProp, type ServerFixture } from "./helpers.js";
import { allManifest, enableL4, manualScan, readContent, waitForScan } from "./l4-test-helpers.js";
import { MockL4Plugin } from "./l4-mock-plugin.js";

describe("L4 reference lifecycle and authorization", () => {
  let fixture: ServerFixture;
  let plugin: MockL4Plugin;
  let token: string;

  beforeEach(async () => {
    fixture = await createServerFixture();
    plugin = new MockL4Plugin({ token: "plugin-secret" });
    await plugin.start();
  });

  afterEach(async () => {
    await plugin.close();
    await fixture.close();
  });

  function documentsDir(): string {
    return path.join(fixture.sandboxRoot, "Workspace", "Documents");
  }

  async function enableDocuments(): Promise<void> {
    const enabled = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    token = enabled.token;
    await waitForScan(fixture);
  }

  async function refFor(relativePath: string): Promise<string> {
    const manifest = await allManifest(fixture, token, 50);
    const entry = manifest.items.find((item) => item.relativePath === relativePath);
    if (!entry) throw new Error(`missing manifest entry ${relativePath}`);
    return entry.ref;
  }

  it("distinguishes moved, deleted and changed files after reconciliation", async () => {
    await mkdir(documentsDir(), { recursive: true });
    await writeFile(path.join(documentsDir(), "move.md"), "# move", "utf8");
    await writeFile(path.join(documentsDir(), "delete.md"), "# delete", "utf8");
    await writeFile(path.join(documentsDir(), "change.md"), "# short", "utf8");
    await enableDocuments();

    const moveRef = await refFor("Documents/move.md");
    const deleteRef = await refFor("Documents/delete.md");
    const changeRef = await refFor("Documents/change.md");

    await rename(path.join(documentsDir(), "move.md"), path.join(documentsDir(), "moved.md"));
    await manualScan(fixture);
    const moved = await readContent(fixture, token, moveRef);
    expect(moved.status).toBe(409);
    expect(jsonProp(asJsonObject(moved.body), "error")).toMatchObject({ code: "L4_FILE_MOVED" });
    const movedError = jsonProp(asJsonObject(moved.body), "error");
    const movedDetails = jsonProp(movedError, "details");
    expect(movedDetails.currentRef).toBeTruthy();
    const movedRead = await readContent(fixture, token, String(movedDetails.currentRef));
    expect(movedRead.status).toBe(200);

    await unlink(path.join(documentsDir(), "delete.md"));
    await manualScan(fixture);
    const deleted = await readContent(fixture, token, deleteRef);
    expect(deleted.status).toBe(409);
    expect(jsonProp(asJsonObject(deleted.body), "error")).toMatchObject({ code: "L4_FILE_DELETED" });

    await writeFile(path.join(documentsDir(), "change.md"), "# a much longer replacement body", "utf8");
    await manualScan(fixture);
    const changed = await readContent(fixture, token, changeRef);
    expect(changed.status).toBe(409);
    const changedError = jsonProp(asJsonObject(changed.body), "error");
    expect(changedError).toMatchObject({ code: "L4_FILE_CHANGED" });
    const changedDetails = jsonProp(changedError, "details");
    expect(changedDetails.currentRef).toBeTruthy();
    expect(typeof changedDetails.currentVersion).toBe("string");
    const changedRead = await readContent(fixture, token, String(changedDetails.currentRef));
    expect(changedRead.status).toBe(200);
  });

  it("revokes refs on authorization changes and rejects traversal or junction authorization", async () => {
    await mkdir(documentsDir(), { recursive: true });
    await writeFile(path.join(documentsDir(), "note.md"), "# note", "utf8");
    await enableDocuments();
    const oldRef = await refFor("Documents/note.md");

    const revoke = await fixture.authed("/api/v1/l4/authorization", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceSubdirs: [] }),
    });
    expect(revoke.status).toBe(200);
    const revokedRead = await readContent(fixture, token, oldRef);
    expect(revokedRead.status).toBe(403);
    expect(jsonProp(asJsonObject(revokedRead.body), "error")).toMatchObject({
      code: "L4_AUTHORIZATION_REVOKED",
    });

    const emptyManifest = await allManifest(fixture, token, 50);
    expect(emptyManifest.items).toHaveLength(0);

    const restore = await fixture.authed("/api/v1/l4/authorization", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceSubdirs: ["Documents"] }),
    });
    expect(restore.status).toBe(200);
    const stale = await readContent(fixture, token, oldRef);
    expect(stale.status).toBe(403);
    expect(jsonProp(asJsonObject(stale.body), "error")).toMatchObject({
      code: "L4_AUTHORIZATION_REVOKED",
    });
    const newRef = await refFor("Documents/note.md");
    expect(newRef).not.toBe(oldRef);
    expect((await readContent(fixture, token, newRef)).status).toBe(200);

    const traversal = await fixture.authed("/api/v1/l4/authorization", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceSubdirs: ["../outside"] }),
    });
    expect(traversal.status).toBe(400);
    expect(jsonProp(asJsonObject(await traversal.json()), "error")).toMatchObject({
      code: "L4_NOT_AUTHORIZED",
    });

    const outside = path.join(fixture.tempDir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.md"), "secret", "utf8");
    const link = path.join(fixture.sandboxRoot, "Workspace", "linked");
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    const junction = await fixture.authed("/api/v1/l4/authorization", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceSubdirs: ["linked"] }),
    });
    expect(junction.status).toBe(400);
    expect(jsonProp(asJsonObject(await junction.json()), "error")).toMatchObject({
      code: "L4_NOT_AUTHORIZED",
    });
  });

  it("returns a scan error on an unreadable snapshot and recovers on the next complete scan", async () => {
    await mkdir(documentsDir(), { recursive: true });
    await writeFile(path.join(documentsDir(), "note.md"), "# note", "utf8");
    await enableDocuments();
    const oldRef = await refFor("Documents/note.md");

    await rm(documentsDir(), { recursive: true, force: true });
    await manualScan(fixture);
    const failedManifest = await fixture.request("/api/v1/l4/files?limit=10", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(failedManifest.status).toBe(409);
    expect(jsonProp(asJsonObject(await failedManifest.json()), "error")).toMatchObject({
      code: "L4_SCAN_FAILED",
    });
    const failedRead = await readContent(fixture, token, oldRef);
    expect(failedRead.status).toBe(409);
    expect(jsonProp(asJsonObject(failedRead.body), "error")).toMatchObject({
      code: "L4_SCAN_FAILED",
    });

    await mkdir(documentsDir(), { recursive: true });
    await writeFile(path.join(documentsDir(), "recovered.md"), "# recovered", "utf8");
    await manualScan(fixture);
    const recovered = await allManifest(fixture, token, 10);
    expect(recovered.items.map((item) => item.relativePath)).toEqual(["Documents/recovered.md"]);
    const status = await fixture.authed("/api/v1/l4/status");
    const statusData = await jsonData(status);
    expect(statusData.scan).toMatchObject({ status: "complete", files: 1 });
  });
});
