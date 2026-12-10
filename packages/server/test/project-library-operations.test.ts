import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApp, createServerHost } from "@pifv/server";

import {
  createServerFixture,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  type ServerFixture,
} from "./helpers.js";
import {
  createLibrary,
  docsOnlyRules,
  exists,
  HEADERS,
  importPreview,
  seedProject,
} from "./project-library-fixtures.js";

describe("project library operations", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("reloads rules after a server restart", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    await seedProject(active);
    const library = await createLibrary(active, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/restart-check",
      rules: docsOnlyRules(),
    });
    const libraryId = jsonStr(library.preview, "libraryId");
    const before = await jsonData(await active.authed(`/api/v1/libraries/${libraryId}/rules`));
    const version = before.version;
    await active.host.close();

    const host = await createServerHost({
      config: active.config,
      copilotDriver: "mock",
      noAuth: true,
      retryIntervalMs: 60_000,
      l4: { reconcileIntervalMs: 0 },
    });
    try {
      const app = createApp({ host });
      const response = await app.request(`http://127.0.0.1/api/v1/libraries/${libraryId}`);
      expect(response.status).toBe(200);
      const data = await jsonData(response);
      expect(jsonStr(data, "id")).toBe(libraryId);
      const rulesResponse = await app.request(`http://127.0.0.1/api/v1/libraries/${libraryId}/rules`);
      const rules = await jsonData(rulesResponse);
      expect(rules.version).toBe(version);
      expect(jsonStr(jsonProp(rules, "rules"), "defaultCategory")).toBe("docs");
    } finally {
      await host.close();
    }
  });

  it("rejects an approval from the wrong Copilot session", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    await seedProject(active);
    const createSession = async () => {
      const response = await active.authed("/api/v1/copilot/sessions", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          driver: "mock",
          context: { kind: "project-library", sourceId: "test-source", projectPath: "project-alpha" },
        }),
      });
      return jsonStr(await jsonData(response), "id");
    };
    const firstSession = await createSession();
    const secondSession = await createSession();
    const previewResponse = await active.authed("/api/v1/libraries/previews", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceId: "test-source",
        projectPath: "project-alpha",
        targetDir: "Projects/session-check",
        rules: docsOnlyRules(),
        sessionId: firstSession,
      }),
    });
    expect(previewResponse.status).toBe(201);
    const previewId = jsonStr(await jsonData(previewResponse), "previewId");
    const wrong = await active.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sessionId: secondSession }),
    });
    expect(wrong.status).toBe(409);
    expect(jsonStr(await jsonError(wrong), "code")).toBe("LIBRARY_SESSION_MISMATCH");
    const correct = await active.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sessionId: firstSession }),
    });
    expect(correct.status).toBe(200);
  });

  it("returns explicit expiry results for temporary previews", async () => {
    fixture = await createServerFixture({ projectLibrary: { previewTtlMs: 1 } });
    const active = fixture;
    await seedProject(active);
    const previewResponse = await active.authed("/api/v1/libraries/previews", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceId: "test-source",
        projectPath: "project-alpha",
        targetDir: "Projects/expiry-check",
        rules: docsOnlyRules(),
      }),
    });
    expect(previewResponse.status).toBe(201);
    const previewId = jsonStr(await jsonData(previewResponse), "previewId");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const expired = await jsonData(await active.authed(`/api/v1/libraries/previews/${previewId}`));
    expect(jsonStr(expired, "status")).toBe("expired");
    const approve = await active.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(approve.status).toBe(410);
    expect(jsonStr(await jsonError(approve), "code")).toBe("LIBRARY_PREVIEW_EXPIRED");
    expect(await exists(path.join(active.sandboxRoot, "Workspace", ".pifv-libraries"))).toBe(false);
  });

  it("blocks generic processing and plan execution from entering a library", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    await seedProject(active);
    const library = await createLibrary(active, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/bypass-check",
      rules: docsOnlyRules(),
    });
    const preview = await importPreview(active, jsonStr(library.preview, "libraryId"));
    const applied = await jsonData(
      await active.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const target = path.join(active.sandboxRoot, "Workspace", "Projects", "bypass-check", "docs", "guide.md");
    expect(await exists(target)).toBe(true);

    const process = await active.authed("/api/v1/process", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ path: target, dryRun: true }),
    });
    expect(process.status).toBe(403);
    expect(jsonStr(await jsonError(process), "code")).toBe("LIBRARY_MANAGED_PATH");

    const bypassTarget = path.join(
      active.sandboxRoot,
      "Workspace",
      "Projects",
      "bypass-check",
      "docs",
      "main.ts",
    );
    const plan = await active.host.runtime.executor.previewVaultBatch(
      {
        kind: "files",
        actions: [
          {
            action: "copy",
            sourcePath: path.join(active.sourceRoot, "project-alpha", "src", "main.ts"),
            targetPath: bypassTarget,
            reason: "bypass attempt",
          },
        ],
        cleanupDirs: [],
      },
      { readableRoots: [active.sourceRoot], mutableSourceRoots: [] },
    );
    const stored = active.host.planStore.add({
      files: [],
      skipped: [],
      routerMode: "mock",
      vaultBatch: plan,
    });
    const apply = await active.authed(`/api/v1/plans/${stored.id}/apply`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(apply.status).toBe(403);
    expect(jsonStr(await jsonError(apply), "code")).toBe("LIBRARY_MANAGED_PATH");
    expect(await exists(bypassTarget)).toBe(false);
    expect(jsonStr(jsonProp(applied, "preview"), "status")).toBe("applied");
  });

  it("refuses modified copies but preserves later-added files on undo", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    await seedProject(active);
    const library = await createLibrary(active, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/modify-check",
      rules: docsOnlyRules(),
    });
    const preview = await importPreview(active, jsonStr(library.preview, "libraryId"));
    const approve = await jsonData(
      await active.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const txId = jsonStr(jsonProp(approve, "transaction"), "txId");
    const copied = path.join(active.sandboxRoot, "Workspace", "Projects", "modify-check", "docs", "guide.md");
    await writeFile(copied, "# modified after import\n", "utf8");
    const blocked = await active.authed(`/api/v1/transactions/${txId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(blocked.status).not.toBe(200);
    expect(await readFile(copied, "utf8")).toBe("# modified after import\n");
    const transaction = await jsonData(await active.authed(`/api/v1/transactions/${txId}`));
    expect(jsonStr(transaction, "status")).toBe("applied");

    await writeFile(copied, "# guide\n", "utf8");
    const extra = path.join(path.dirname(copied), "extra.md");
    await writeFile(extra, "# added later\n", "utf8");
    const undo = await active.authed(`/api/v1/transactions/${txId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(undo.status).toBe(200);
    expect(await exists(copied)).toBe(false);
    expect(await readFile(extra, "utf8")).toBe("# added later\n");
  });

  it("protects dependent data during undo", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    await seedProject(active);
    const library = await createLibrary(active, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/undo-check",
      rules: docsOnlyRules(),
    });
    const libraryId = jsonStr(library.preview, "libraryId");
    const preview = await importPreview(active, libraryId);
    const approve = await jsonData(
      await active.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const importTxId = jsonStr(jsonProp(approve, "transaction"), "txId");
    const blocked = await active.authed(`/api/v1/transactions/${library.txId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(blocked.status).toBe(409);
    expect(jsonStr(await jsonError(blocked), "code")).toBe("LIBRARY_TX_DEPENDENCY");

    const undoImport = await active.authed(`/api/v1/transactions/${importTxId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(undoImport.status).toBe(200);
    expect(
      await exists(path.join(active.sandboxRoot, "Workspace", "Projects", "undo-check", "docs", "guide.md")),
    ).toBe(false);
    expect(await exists(path.join(active.sourceRoot, "project-alpha", "docs", "guide.md"))).toBe(true);

    const undoCreate = await active.authed(`/api/v1/transactions/${library.txId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(undoCreate.status).toBe(200);
    const after = await active.authed(`/api/v1/libraries/${libraryId}`);
    expect(after.status).toBe(404);
  });
});
