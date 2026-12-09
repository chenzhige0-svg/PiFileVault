import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { sha256File } from "@pifv/fs-guard";
import { L4Library } from "@pifv/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  asJsonObject,
  createServerFixture,
  jsonArr,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  type ServerFixture,
} from "./helpers.js";
import { allManifest, enableL4, manifestPage, readContent, waitForScan } from "./l4-test-helpers.js";
import { MockL4Plugin } from "./l4-mock-plugin.js";

describe("L4 manifest and content", () => {
  let fixture: ServerFixture;
  let plugin: MockL4Plugin;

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

  async function write(name: string, content: string): Promise<string> {
    const file = path.join(documentsDir(), name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
    return file;
  }

  it("stays off by default, keeps --no-auth open for management, and still requires the ingest credential", async () => {
    const noAuth = await createServerFixture({ noAuth: true });
    const openPlugin = new MockL4Plugin({ token: "plugin-secret" });
    await openPlugin.start();
    try {
      const status = await noAuth.request("/api/v1/l4/status");
      expect(status.status).toBe(200);
      const statusData = await jsonData(status);
      expect(statusData.enabled).toBe(false);
      expect(statusData.state).toBe("disabled");

      const missing = await noAuth.request("/api/v1/l4/files");
      expect(missing.status).toBe(401);
      expect((await jsonError(missing)).code).toBe("L4_CREDENTIAL_INVALID");

      await mkdir(path.join(noAuth.sandboxRoot, "Workspace", "Documents"), { recursive: true });
      await writeFile(path.join(noAuth.sandboxRoot, "Workspace", "Documents", "open.md"), "# open", "utf8");
      const enabled = await enableL4(noAuth, openPlugin, {
        dirs: ["Documents"],
        ingestToken: "ingest-secret-123",
      });
      expect(enabled.data.status).toMatchObject({ enabled: true });

      const managementToken = await noAuth.request("/api/v1/l4/files", {
        headers: { Authorization: `Bearer ${noAuth.token}` },
      });
      expect(managementToken.status).toBe(401);

      await waitForScan(noAuth);
      const withIngest = await noAuth.request("/api/v1/l4/files?limit=10", {
        headers: { Authorization: `Bearer ${enabled.token}` },
      });
      expect(withIngest.status).toBe(200);
      expect(jsonArr(await jsonData(withIngest), "items")).toHaveLength(1);
    } finally {
      await openPlugin.close();
      await noAuth.close();
    }
  });

  it("pages one consistent scan, returns opaque refs and ledger metadata, and limits content reads", async () => {
    await write("alpha.md", "# Alpha\nproject notes");
    await write("beta.txt", "plain text");
    await write("gamma.pdf", "%PDF-1.7 fake");
    await write("delta.docx", "fake docx");
    await write("nested/epsilon.md", "# Epsilon");
    await write("skip.exe", "not supported");
    const alpha = path.join(documentsDir(), "alpha.md");
    fixture.host.runtime.ledger.recordFile({
      path: alpha,
      sha256: await sha256File(alpha),
      size: 21,
      mime: "text/markdown",
      ext: ".md",
      category: "Notes",
      tags: ["alpha", "project"],
      project: "Alpha Project",
      displayTitle: "Alpha Notes",
    });

    const { token } = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);

    const first = await manifestPage(fixture, token, { limit: 2 });
    expect(first.complete).toBe(false);
    expect(first.nextCursor).toBeTruthy();
    expect(first.total).toBe(5);
    const second = await manifestPage(fixture, token, { cursor: first.nextCursor, limit: 2 });
    expect(second.scanId).toBe(first.scanId);
    const third = await manifestPage(fixture, token, { cursor: second.nextCursor, limit: 2 });
    expect(third.scanId).toBe(first.scanId);
    expect(third.complete).toBe(true);
    expect(third.nextCursor).toBeUndefined();

    const all = await allManifest(fixture, token, 2);
    expect(all.scanId).toBe(first.scanId);
    expect(all.items.map((item) => item.relativePath)).toEqual([
      "Documents/alpha.md",
      "Documents/beta.txt",
      "Documents/delta.docx",
      "Documents/gamma.pdf",
      "Documents/nested/epsilon.md",
    ]);
    const alphaEntry = all.items.find((item) => item.relativePath === "Documents/alpha.md");
    expect(alphaEntry).toMatchObject({
      title: "Alpha Notes",
      project: "Alpha Project",
      category: "Notes",
      tags: ["alpha", "project"],
      kind: "markdown",
    });
    expect(alphaEntry?.ref.startsWith("l4ref_")).toBe(true);
    expect(alphaEntry?.ref).not.toContain(fixture.sandboxRoot);

    const content = await readContent(fixture, token, alphaEntry?.ref ?? "", 1024);
    expect(content.status).toBe(200);
    const contentBody = asJsonObject(content.body);
    const contentData = jsonProp(contentBody, "data");
    expect(contentData).toMatchObject({
      relativePath: "Documents/alpha.md",
      encoding: "utf8",
      truncated: false,
    });
    expect(contentData.content).toContain("project notes");

    const bounded = await readContent(fixture, token, alphaEntry?.ref ?? "", 4);
    expect(jsonProp(asJsonObject(bounded.body), "data")).toMatchObject({ truncated: true });

    const invalidCursor = await fixture.request("/api/v1/l4/files?cursor=nope", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(invalidCursor.status).toBe(400);
    expect((await jsonError(invalidCursor)).code).toBe("L4_CURSOR_INVALID");

    const spec = await fixture.authed("/api/v1/openapi.json");
    expect(spec.status).toBe(200);
    const document = asJsonObject(await spec.json());
    expect(jsonProp(document, "paths")["/api/v1/l4/files"]).toBeTruthy();
    expect(jsonProp(jsonProp(document, "components"), "securitySchemes")).toHaveProperty("l4Ingest");
  });

  it("excludes hidden, internal, unsupported and linked entries", async () => {
    await write("keep.md", "# keep");
    await write(".hidden.md", "hidden");
    await write("_Private/secret.md", "internal");
    await write("node_modules/pkg/package.md", "vendor");
    await write(".hidden-dir/note.md", "hidden dir");
    await write("archive.zip", "zip");
    const outside = path.join(fixture.tempDir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "loot.md"), "outside data", "utf8");
    const link = path.join(documentsDir(), "escape");
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

    const { token } = await enableL4(fixture, plugin, {
      dirs: ["Documents"],
      ingestToken: "ingest-secret-123",
    });
    await waitForScan(fixture);
    const manifest = await allManifest(fixture, token, 20);
    expect(manifest.items.map((item) => item.relativePath)).toEqual(["Documents/keep.md"]);

    const disabled = await fixture.request("/api/v1/l4/files?limit=10", {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(disabled.status).toBe(401);
    expect(jsonStr(await jsonError(disabled), "code")).toBe("L4_CREDENTIAL_INVALID");
  });

  it("reports an unreadable file distinctly when the content reader denies access", async () => {
    await write("denied.md", "# denied");
    const library = new L4Library({
      getConfig: () => fixture.config,
      getLedger: () => fixture.host.runtime.ledger,
      databasePath: () => fixture.config.paths.database,
      reconcileIntervalMs: 0,
      readFile: () => Promise.reject(Object.assign(new Error("access denied"), { code: "EACCES" })),
    });
    try {
      await library.init();
      await library.setAuthorization(["Documents"]);
      library.start();
      await library.rescan();
      const page = library.manifestPage({ limit: 10 });
      const entry = page.items.find((item) => item.relativePath === "Documents/denied.md");
      expect(entry).toBeTruthy();
      await expect(library.readContent(entry?.ref ?? "", 1024)).rejects.toMatchObject({
        code: "L4_FILE_UNREADABLE",
      });
    } finally {
      library.close();
    }
  });
});
