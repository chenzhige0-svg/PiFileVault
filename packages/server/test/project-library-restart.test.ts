import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createServerFixture,
  jsonArr,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  jsonStrings,
  type ServerFixture,
} from "./helpers.js";
import { HEADERS, videoProjectRules } from "./project-library-fixtures.js";

async function idea(
  fixture: ServerFixture,
  targetDir = "Media/批量视频下载",
): Promise<Record<string, unknown>> {
  const preview = await jsonData(
    await fixture.authed("/api/v1/libraries/idea-previews", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        name: "批量视频下载",
        purpose: "管理批量脚本下载的视频",
        targetDir,
        directories: [{ path: "脚本", purpose: "用户主动导入的脚本" }],
        rules: videoProjectRules(),
      }),
    }),
  );
  const approved = await fixture.authed(
    `/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`,
    { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
  );
  expect(approved.status).toBe(200);
  return preview;
}

describe("project library restart and drift", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("rebuilds projects, bindings and versions from disk plus ledger after restart", async () => {
    const extraSources = [
      {
        id: "l2-media-downloads",
        kind: "l2",
        adapter: "media-downloader",
        strategy: "copy",
        role: "asset",
        enabled: true,
      },
    ];
    fixture = await createServerFixture({ cleanup: false, extraSources });
    const tempDir = fixture.tempDir;
    const preview = await idea(fixture);
    const libraryId = jsonStr(preview, "libraryId");
    const binding = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/binding-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "." }),
      }),
    );
    await fixture.authed(`/api/v1/libraries/previews/${jsonStr(binding, "previewId")}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    await fixture.host.close();

    const restarted = await createServerFixture({ tempDir, cleanup: false, extraSources });
    fixture = restarted;
    const list = await jsonData(await restarted.authed("/api/v1/libraries"));
    expect(jsonArr(list, "items").map((item) => item.id)).toContain(libraryId);
    const contract = await jsonData(await restarted.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(contract.contractVersion).toBe(2);
    expect(jsonArr(contract, "bindings")[0]?.sourceId).toBe("l2-media-downloads");
    expect(
      (
        await restarted.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
          method: "POST",
          headers: HEADERS,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(201);
  });

  it("detects contract drift by hash and pauses ownership", async () => {
    fixture = await createServerFixture({
      extraSources: [
        {
          id: "l2-media-downloads",
          kind: "l2",
          adapter: "media-downloader",
          strategy: "copy",
          role: "asset",
          enabled: true,
        },
      ],
    });
    const preview = await idea(fixture);
    const libraryId = jsonStr(preview, "libraryId");
    const binding = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/binding-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "." }),
      }),
    );
    await fixture.authed(`/api/v1/libraries/previews/${jsonStr(binding, "previewId")}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });

    const rulePath = path.join(fixture.sandboxRoot, "Workspace", ".pifv-libraries", libraryId, "rule.json");
    const record = JSON.parse(await readFile(rulePath, "utf8")) as Record<string, unknown>;
    record.updatedAt = 1;
    await writeFile(rulePath, JSON.stringify(record, null, 2), "utf8");

    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(jsonStr(jsonProp(contract, "drift"), "state")).toBe("drift");
    const reasons = jsonStrings(jsonProp(contract, "drift"), "reasons");
    expect(reasons.length).toBeGreaterThan(0);

    const intake = await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(intake.status).toBe(409);
    expect(jsonStr(await jsonError(intake), "code")).toBe("LIBRARY_CONTRACT_DRIFT");

    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    const file = path.join(mediaRoot, "video.mp4");
    await writeFile(file, "video", "utf8");
    const fallback = await fixture.host.runtime.pipeline.process(file, {
      sourceId: "l2-media-downloads",
      dryRun: true,
    });
    if (fallback.status === "skipped") {
      expect(fallback.reason).not.toContain("owned by project");
    }
  });

  it("does not activate a create preview that was never approved", async () => {
    fixture = await createServerFixture();
    const preview = await jsonData(
      await fixture.authed("/api/v1/libraries/idea-previews", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          name: "待批准项目",
          targetDir: "Media/待批准项目",
          rules: videoProjectRules(),
        }),
      }),
    );
    expect(jsonArr(await jsonData(await fixture.authed("/api/v1/libraries")), "items")).toEqual([]);
    expect(jsonStr(preview, "status")).toBe("pending");
  });

  it("blocks undo when the project contains files the create transaction did not write", async () => {
    fixture = await createServerFixture();
    const preview = await idea(fixture, "Media/undo-extra");
    const previewId = jsonStr(preview, "previewId");
    const approved = await jsonData(
      await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const txId = jsonStr(jsonProp(approved, "transaction"), "txId");
    const extra = path.join(fixture.sandboxRoot, "Workspace", "Media", "undo-extra", "user-extra.txt");
    await writeFile(extra, "mine", "utf8");

    const blocked = await fixture.authed(`/api/v1/transactions/${txId}/undo`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(blocked.status).toBe(409);
    const error = await jsonError(blocked);
    expect(jsonStr(error, "code")).toBe("LIBRARY_TX_DEPENDENCY");
    expect(JSON.stringify(error.details ?? {})).toContain("user-extra.txt");
  });

  it("undoes one project without touching another library's store", async () => {
    fixture = await createServerFixture();
    const first = await idea(fixture, "Media/undo-a");
    const firstApproved = await jsonData(
      await fixture.authed(`/api/v1/libraries/previews/${jsonStr(first, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const second = await idea(fixture, "Media/undo-b");
    const secondId = jsonStr(second, "libraryId");
    await fixture.authed(`/api/v1/libraries/previews/${jsonStr(second, "previewId")}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });

    const undo = await fixture.authed(
      `/api/v1/transactions/${jsonStr(jsonProp(firstApproved, "transaction"), "txId")}/undo`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(undo.status).toBe(200);
    const secondContract = await fixture.authed(`/api/v1/libraries/${secondId}/contract`);
    expect(secondContract.status).toBe(200);
  });

  it("leaves no active contract when the create transaction fails", async () => {
    fixture = await createServerFixture();
    const preview = await jsonData(
      await fixture.authed("/api/v1/libraries/idea-previews", {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({
          name: "失败建项",
          targetDir: "Media/失败建项",
          rules: videoProjectRules(),
        }),
      }),
    );
    const spy = vi
      .spyOn(fixture.host.runtime.executor, "executeVaultBatch")
      .mockRejectedValueOnce(new Error("simulated crash"));
    try {
      const approved = await fixture.authed(
        `/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`,
        { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
      );
      expect(approved.status).toBe(200);
      const body = await jsonData(approved);
      expect(jsonStr(jsonProp(body, "preview"), "status")).toBe("failed");
    } finally {
      spy.mockRestore();
    }
    expect(jsonArr(await jsonData(await fixture.authed("/api/v1/libraries")), "items")).toEqual([]);
    const contract = await fixture.authed(`/api/v1/libraries/${jsonStr(preview, "libraryId")}/contract`);
    expect(contract.status).toBe(404);
  });

  it("falls back to the previous applied version when a rules write fails", async () => {
    fixture = await createServerFixture();
    const created = await idea(fixture, "Media/rules-failure");
    const libraryId = jsonStr(created, "libraryId");
    const rulesPreview = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/rule-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ rules: videoProjectRules() }),
      }),
    );
    const spy = vi
      .spyOn(fixture.host.runtime.executor, "executeVaultBatch")
      .mockRejectedValueOnce(new Error("simulated crash"));
    try {
      const approved = await fixture.authed(
        `/api/v1/libraries/previews/${jsonStr(rulesPreview, "previewId")}/approve`,
        { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
      );
      expect(approved.status).toBe(200);
      expect(jsonStr(jsonProp(await jsonData(approved), "preview"), "status")).toBe("failed");
    } finally {
      spy.mockRestore();
    }
    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(contract.contractVersion).toBe(1);
    const rules = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/rules`));
    expect(rules.version).toBe(1);
  });

  it("undone create removes the contract and its directory immediately", async () => {
    fixture = await createServerFixture();
    const preview = await idea(fixture, "Media/undo-immediate");
    const approved = await jsonData(
      await fixture.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const undo = await fixture.authed(
      `/api/v1/transactions/${jsonStr(jsonProp(approved, "transaction"), "txId")}/undo`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(undo.status).toBe(200);
    const list = await jsonData(await fixture.authed("/api/v1/libraries"));
    expect(jsonArr(list, "items").some((item) => item.id === jsonStr(preview, "libraryId"))).toBe(false);
    const contract = await fixture.authed(`/api/v1/libraries/${jsonStr(preview, "libraryId")}/contract`);
    expect(contract.status).toBe(404);
  });
});
