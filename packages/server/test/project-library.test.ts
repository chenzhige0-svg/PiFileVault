import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createServerFixture,
  jsonArr,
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
  itemFor,
  seedProject,
} from "./project-library-fixtures.js";

describe("project library backend", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("discovers candidates without writing", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const response = await fixture.authed("/api/v1/libraries/discover?sourceId=test-source");
    expect(response.status).toBe(200);
    const data = await jsonData(response);
    const candidates = jsonArr(data, "candidates");
    const candidate = candidates.find((entry) => entry.projectPath === "project-alpha");
    expect(candidate).toBeDefined();
    expect(candidate?.proposedTargetDir).toBe("Projects/project-alpha");
    expect(Array.isArray(candidate?.reasons)).toBe(true);
    expect(await exists(path.join(fixture.sandboxRoot, "Workspace", ".pifv-libraries"))).toBe(false);
    expect(await exists(path.join(fixture.sandboxRoot, "Workspace", "Projects"))).toBe(false);
  });

  it("previews and rejects creation with zero writes", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const response = await fixture.authed("/api/v1/libraries/previews", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceId: "test-source",
        projectPath: "project-alpha",
        targetDir: "Projects/project-alpha",
        rules: docsOnlyRules(),
      }),
    });
    expect(response.status).toBe(201);
    const preview = await jsonData(response);
    expect(jsonStr(preview, "kind")).toBe("create");
    expect(preview.approvable).toBe(true);
    const previewId = jsonStr(preview, "previewId");
    const rejected = await fixture.authed(`/api/v1/libraries/previews/${previewId}/reject`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ reason: "not now" }),
    });
    expect(rejected.status).toBe(200);
    expect(jsonStr(await jsonData(rejected), "status")).toBe("rejected");
    expect(await exists(path.join(fixture.sandboxRoot, "Workspace", ".pifv-libraries"))).toBe(false);
    expect(await exists(path.join(fixture.sandboxRoot, "Workspace", "Projects", "project-alpha"))).toBe(
      false,
    );
    expect(jsonArr(await jsonData(await fixture.authed("/api/v1/libraries")), "items")).toHaveLength(0);
  });

  it("creates two libraries whose rules disagree on the same file", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const first = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/docs-alpha",
      rules: docsOnlyRules(),
    });
    const second = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/code-alpha",
      rules: {
        rules: [
          {
            id: "include-code",
            effect: "include",
            reason: "TypeScript sources",
            extensions: [".ts"],
            category: "code",
          },
        ],
        categories: [{ id: "code", label: "Code", targetDir: "code" }],
        defaultCategory: "code",
      },
    });

    const firstPreview = await importPreview(fixture, jsonStr(first.preview, "libraryId"));
    const secondPreview = await importPreview(fixture, jsonStr(second.preview, "libraryId"));
    expect(itemFor(firstPreview, "src/main.ts").verdict).toBe("needs_confirmation");
    expect(itemFor(secondPreview, "src/main.ts").verdict).toBe("included");
    expect(itemFor(firstPreview, "docs/guide.md").verdict).toBe("included");
    expect(itemFor(secondPreview, "docs/guide.md").verdict).toBe("needs_confirmation");
    expect(itemFor(firstPreview, "notes.tmp").verdict).toBe("excluded");

    const firstApprove = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(firstPreview, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    const secondApprove = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(secondPreview, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(firstApprove.status).toBe(200);
    expect(secondApprove.status).toBe(200);

    const sourceGuide = path.join(fixture.sourceRoot, "project-alpha", "docs", "guide.md");
    const sourceMain = path.join(fixture.sourceRoot, "project-alpha", "src", "main.ts");
    expect(
      await exists(path.join(fixture.sandboxRoot, "Workspace", "Projects", "docs-alpha", "docs", "guide.md")),
    ).toBe(true);
    expect(
      await exists(path.join(fixture.sandboxRoot, "Workspace", "Projects", "code-alpha", "code", "main.ts")),
    ).toBe(true);
    expect(await exists(sourceGuide)).toBe(true);
    expect(await exists(sourceMain)).toBe(true);
    // Every contract version materializes exactly the categories it declares.
    expect(
      await readdir(path.join(fixture.sandboxRoot, "Workspace", "Projects", "docs-alpha", "code")),
    ).toEqual([]);
    expect(await exists(path.join(fixture.sandboxRoot, "Workspace", "Projects", "code-alpha", "docs"))).toBe(
      false,
    );
  });

  it("rejects unauthorized paths and never follows a junction", async () => {
    fixture = await createServerFixture();
    const projectRoot = await seedProject(fixture);
    const outside = path.join(fixture.tempDir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.md"), "secret\n", "utf8");
    await symlink(
      outside,
      path.join(projectRoot, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const outsideResponse = await fixture.authed("/api/v1/libraries/previews", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceId: "test-source",
        projectPath: "../outside",
        targetDir: "Projects/escape",
        rules: docsOnlyRules(),
      }),
    });
    expect(outsideResponse.status).toBe(400);

    const missingSource = await fixture.authed("/api/v1/libraries/discover?sourceId=missing");
    expect(missingSource.status).toBe(404);

    const library = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/junction-check",
      rules: docsOnlyRules(),
    });
    const preview = await importPreview(fixture, jsonStr(library.preview, "libraryId"));
    const items = jsonArr(preview, "items");
    expect(items.some((entry) => String(entry.path).startsWith("linked/"))).toBe(false);

    const selectJunction = await fixture.authed(
      `/api/v1/libraries/${jsonStr(library.preview, "libraryId")}/previews`,
      {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ includePaths: ["linked/secret.md"] }),
      },
    );
    expect(selectJunction.status).toBe(400);
    expect(jsonStr(await jsonError(selectJunction), "code")).toBe("LIBRARY_SCOPE_INVALID");
  });

  it("blocks stale rules and changed source files", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const library = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/stale-check",
      rules: docsOnlyRules(),
    });
    const libraryId = jsonStr(library.preview, "libraryId");
    const stale = await importPreview(fixture, libraryId);

    const rulesPreviewResponse = await fixture.authed(`/api/v1/libraries/${libraryId}/rule-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        rules: {
          rules: [
            {
              id: "include-code",
              effect: "include",
              reason: "TypeScript sources",
              extensions: [".ts"],
              category: "code",
            },
          ],
          categories: [{ id: "code", label: "Code", targetDir: "code" }],
          defaultCategory: "code",
        },
      }),
    });
    expect(rulesPreviewResponse.status).toBe(201);
    const rulesPreview = await jsonData(rulesPreviewResponse);
    const rulesApprove = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(rulesPreview, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(rulesApprove.status).toBe(200);
    const rulesApplied = await jsonData(rulesApprove);
    expect(jsonStr(jsonProp(jsonProp(rulesApplied, "preview"), "execution"), "state")).toBe("applied");
    const afterRules = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/rules`));
    expect(afterRules.version).toBe(2);

    const staleApprove = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(stale, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(staleApprove.status).toBe(200);
    const staleData = await jsonData(staleApprove);
    expect(jsonStr(jsonProp(staleData, "preview"), "status")).toBe("failed");
    expect(jsonStr(jsonProp(jsonProp(staleData, "preview"), "execution"), "code")).toBe(
      "LIBRARY_PREVIEW_STALE",
    );

    const changed = await importPreview(fixture, libraryId);
    const mainFile = path.join(fixture.sourceRoot, "project-alpha", "src", "main.ts");
    await writeFile(mainFile, "export const main = 2;\n", "utf8");
    const changedApprove = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(changed, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(changedApprove.status).toBe(200);
    const changedData = await jsonData(changedApprove);
    expect(jsonStr(jsonProp(jsonProp(changedData, "preview"), "execution"), "state")).toBe("failed");
    expect(jsonStr(jsonProp(jsonProp(changedData, "preview"), "execution"), "code")).toBe("SOURCE_CHANGED");
    expect(await readFile(mainFile, "utf8")).toBe("export const main = 2;\n");
  });

  it("executes a preview at most once and returns the same transaction", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const library = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/once-check",
      rules: docsOnlyRules(),
    });
    const preview = await importPreview(fixture, jsonStr(library.preview, "libraryId"));
    const previewId = jsonStr(preview, "previewId");
    const active = fixture;
    const request = () =>
      active.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      });
    const first = await jsonData(await request());
    const second = await jsonData(await request());
    expect(jsonStr(jsonProp(first, "transaction"), "txId")).toBe(
      jsonStr(jsonProp(second, "transaction"), "txId"),
    );
    const results = await jsonData(
      await active.authed(`/api/v1/libraries/${jsonStr(library.preview, "libraryId")}/results`),
    );
    const importTransactions = jsonArr(results, "items").filter(
      (entry) => typeof entry.notes === "string" && entry.notes.includes(":import"),
    );
    expect(importTransactions).toHaveLength(1);
  });

  it("reports an execution failure without partial copies", async () => {
    fixture = await createServerFixture();
    await seedProject(fixture);
    const library = await createLibrary(fixture, {
      sourceId: "test-source",
      projectPath: "project-alpha",
      targetDir: "Projects/failure-check",
      rules: docsOnlyRules(),
    });
    const preview = await importPreview(fixture, jsonStr(library.preview, "libraryId"));
    const target = path.join(
      fixture.sandboxRoot,
      "Workspace",
      "Projects",
      "failure-check",
      "docs",
      "guide.md",
    );
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "sentinel\n", "utf8");

    const response = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(response.status).toBe(200);
    const data = await jsonData(response);
    const execution = jsonProp(jsonProp(data, "preview"), "execution");
    expect(jsonStr(execution, "state")).toBe("failed");
    expect(jsonStr(execution, "code")).toBe("DEST_EXISTS");
    expect(await readFile(target, "utf8")).toBe("sentinel\n");
    expect(await exists(path.join(fixture.sourceRoot, "project-alpha", "docs", "guide.md"))).toBe(true);
  });
});
