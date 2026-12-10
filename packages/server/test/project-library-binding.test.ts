import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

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
  name: string,
  targetDir: string,
): Promise<Record<string, unknown>> {
  const response = await fixture.authed("/api/v1/libraries/idea-previews", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      name,
      purpose: `${name} purpose`,
      targetDir,
      directories: [],
      rules: videoProjectRules(),
    }),
  });
  expect(response.status).toBe(201);
  return jsonData(response);
}

async function approve(fixture: ServerFixture, previewId: string): Promise<Record<string, unknown>> {
  const response = await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({}),
  });
  expect(response.status).toBe(200);
  return jsonData(response);
}

describe("project library source bindings", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("previews a disabled source without approving or enabling it", async () => {
    fixture = await createServerFixture({
      extraSources: [
        {
          id: "l2-media-downloads",
          kind: "l2",
          adapter: "media-downloader",
          strategy: "copy",
          role: "asset",
          enabled: false,
        },
      ],
    });
    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    await mkdir(path.join(mediaRoot, "bilibili"), { recursive: true });
    const preview = await idea(fixture, "批量视频下载", "Media/批量视频下载");
    const libraryId = jsonStr(preview, "libraryId");
    await approve(fixture, jsonStr(preview, "previewId"));

    const binding = await fixture.authed(`/api/v1/libraries/${libraryId}/binding-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "bilibili" }),
    });
    expect(binding.status).toBe(201);
    const data = await jsonData(binding);
    expect(data.approvable).toBe(false);
    expect(jsonStrings(data, "conflictCodes")).toContain("SOURCE_DISABLED");
    expect(jsonStrings(data, "conflicts").join(" ")).toContain("enable the source");

    const blocked = await fixture.authed(`/api/v1/libraries/previews/${jsonStr(data, "previewId")}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(blocked.status).toBe(409);
    expect(jsonStr(await jsonError(blocked), "code")).toBe("LIBRARY_SOURCE_UNAUTHORIZED");
  });

  it("rejects overlapping active bindings and advances the contract version", async () => {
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
    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    await mkdir(path.join(mediaRoot, "bilibili"), { recursive: true });
    await writeFile(path.join(mediaRoot, "bilibili", "video.mp4"), "v", "utf8");

    const first = await idea(fixture, "批量视频下载", "Media/批量视频下载");
    const firstId = jsonStr(first, "libraryId");
    await approve(fixture, jsonStr(first, "previewId"));

    const binding = await fixture.authed(`/api/v1/libraries/${firstId}/binding-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "." }),
    });
    const bindingPreview = await jsonData(binding);
    expect(bindingPreview.approvable).toBe(true);
    const applied = await approve(fixture, jsonStr(bindingPreview, "previewId"));
    expect(jsonStr(jsonProp(applied, "preview"), "status")).toBe("applied");

    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${firstId}/contract`));
    expect(contract.contractVersion).toBe(2);
    const bindings = jsonArr(contract, "bindings");
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.subdir).toBe(".");
    expect(bindings[0]?.contractVersion).toBe(2);

    const second = await idea(fixture, "另一个视频项目", "Media/另一个视频项目");
    const secondId = jsonStr(second, "libraryId");
    await approve(fixture, jsonStr(second, "previewId"));
    const overlap = await fixture.authed(`/api/v1/libraries/${secondId}/binding-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "bilibili" }),
    });
    const overlapData = await jsonData(overlap);
    expect(overlapData.approvable).toBe(false);
    expect(jsonStrings(overlapData, "conflictCodes")).toContain("LIBRARY_BINDING_OVERLAP");

    // A later rules version must not rewrite the binding's approved version.
    const rules = videoProjectRules();
    rules.rules.push({
      id: "include-image",
      effect: "include",
      reason: "封面",
      extensions: [".png"],
      category: "videos",
    });
    const rulesPreview = await jsonData(
      await fixture.authed(`/api/v1/libraries/${firstId}/rule-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ rules }),
      }),
    );
    await approve(fixture, jsonStr(rulesPreview, "previewId"));
    const after = await jsonData(await fixture.authed(`/api/v1/libraries/${firstId}/contract`));
    expect(after.contractVersion).toBe(3);
    expect(jsonArr(after, "bindings")[0]?.contractVersion).toBe(2);
  });

  it("promotes repeated corrections into a project rule preview with impact", async () => {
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
    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    await mkdir(path.join(mediaRoot, "bilibili"), { recursive: true });
    const created = await idea(fixture, "批量视频下载", "Media/批量视频下载");
    const libraryId = jsonStr(created, "libraryId");
    await approve(fixture, jsonStr(created, "previewId"));
    const binding = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/binding-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ sourceId: "l2-media-downloads", subdir: "." }),
      }),
    );
    await approve(fixture, jsonStr(binding, "previewId"));

    for (const name of ["video-2025.mp4", "video-2026.mp4"]) {
      fixture.host.runtime.ledger.recordFeedback({
        kind: "manual_move",
        sourceId: "l2-media-downloads",
        fileName: name,
        fileExt: ".mp4",
        mime: "video/mp4",
        predictedDir: "Workspace/Media/批量视频下载/成品",
        correctedDir: "Workspace/Media/批量视频下载/成品",
        category: "成品",
      });
    }
    const promoted = await fixture.host.runtime.learning.promote();
    expect(promoted).toHaveLength(1);
    const marker = promoted[0]?.file ?? "";
    expect(marker.startsWith(`project-library:${libraryId}/`)).toBe(true);
    const previewId = marker.split("/")[1] ?? "";
    const preview = fixture.host.libraries.getPreview(previewId);
    expect(preview.derivedFrom?.sampleCount).toBe(2);
    expect(preview.impact?.stats.total).toBe(2);
    expect(preview.baseRuleVersion).toBe(2);

    const approved = await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(approved.status).toBe(200);
    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(contract.contractVersion).toBe(3);
  });
});
