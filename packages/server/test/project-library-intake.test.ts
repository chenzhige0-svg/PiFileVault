import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createServerFixture,
  jsonArr,
  jsonData,
  jsonStr,
  jsonStrings,
  type ServerFixture,
} from "./helpers.js";
import { HEADERS, videoProjectRules } from "./project-library-fixtures.js";

const OLD = new Date(Date.now() - 120_000);

async function stableFile(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf8");
  await utimes(file, OLD, OLD);
}

async function createIdea(fixture: ServerFixture, name: string): Promise<string> {
  const response = await fixture.authed("/api/v1/libraries/idea-previews", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      name,
      purpose: "管理批量脚本下载的视频",
      targetDir: `Media/${name}`,
      directories: [],
      rules: videoProjectRules(),
    }),
  });
  const preview = await jsonData(response);
  await fixture.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({}),
  });
  return jsonStr(preview, "libraryId");
}

async function bind(
  fixture: ServerFixture,
  libraryId: string,
  subdir: string,
  sourceId = "l2-media-downloads",
): Promise<void> {
  const preview = await jsonData(
    await fixture.authed(`/api/v1/libraries/${libraryId}/binding-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceId, subdir }),
    }),
  );
  const response = await fixture.authed(
    `/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`,
    { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
  );
  expect(response.status).toBe(200);
}

function mediaFixture(): Promise<ServerFixture> {
  return createServerFixture({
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
}

describe("project library intake", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("skips owned files in the pipeline and pairs finished subtitles in intake", async () => {
    fixture = await mediaFixture();
    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    await mkdir(path.join(mediaRoot, "bilibili"), { recursive: true });
    await stableFile(path.join(mediaRoot, "bilibili", "video.mp4"), "video");
    await stableFile(path.join(mediaRoot, "bilibili", "video.zh-Hans.srt"), "subtitle");
    await stableFile(path.join(mediaRoot, "bilibili", "lonely.en.vtt"), "lonely");
    await stableFile(path.join(mediaRoot, "bilibili", "pending.mp4"), "pending");
    await utimes(path.join(mediaRoot, "bilibili", "pending.mp4"), new Date(), new Date());
    await writeFile(path.join(mediaRoot, "bilibili", "cookies.json"), "{}", "utf8");
    await mkdir(path.join(mediaRoot, "scripts"), { recursive: true });
    await stableFile(path.join(mediaRoot, "scripts", "download.py"), "print(1)");
    await mkdir(path.join(mediaRoot, "bilibili", "成品"), { recursive: true });

    const libraryId = await createIdea(fixture, "批量视频下载");
    await bind(fixture, libraryId, "bilibili");
    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(jsonArr(contract, "bindings")).toHaveLength(1);
    await writeFile(
      path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载", "成品", "video.mp4"),
      "existing",
      "utf8",
    );

    const owned = await fixture.host.runtime.pipeline.process(path.join(mediaRoot, "bilibili", "video.mp4"), {
      sourceId: "l2-media-downloads",
    });
    expect(owned.status).toBe("skipped");
    if (owned.status === "skipped") {
      expect(owned.tier).toBe(0);
      expect(owned.reason).toContain(`owned by project ${libraryId}`);
    }

    const preview = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const items = jsonArr(preview, "items");
    const video = items.find((item) => item.path === "video.mp4");
    expect(video?.verdict).toBe("needs_confirmation");
    expect(video?.conflict).toBe("DEST_EXISTS");
    expect(items.find((item) => item.path === "video.zh-Hans.srt")?.verdict).toBe("needs_confirmation");
    const lonely = items.find((item) => item.path === "lonely.en.vtt");
    expect(lonely?.verdict).toBe("needs_confirmation");
    expect(lonely?.conflict).toBe("SUBTITLE_UNPAIRED");
    expect(items.some((item) => item.path === "pending.mp4")).toBe(false);
    expect(items.some((item) => jsonStr(item, "path").includes("cookies"))).toBe(false);
    expect(items.some((item) => jsonStr(item, "path").includes("scripts"))).toBe(false);
    expect(jsonArr(preview, "groups")[0]?.contractVersion).toBe(2);
    expect(preview.approvable).toBe(false);

    // Remove the pre-existing destination and retry: both files are included and paired.
    await rm(path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载", "成品", "video.mp4"));
    const clean = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const cleanItems = jsonArr(clean, "items");
    const paired = cleanItems.find((item) => item.path === "video.zh-Hans.srt");
    expect(paired?.verdict).toBe("included");
    expect(paired?.targetPath).toBe("Media/批量视频下载/成品/video.zh-Hans.srt");
    expect(paired?.pairedWith).toBe("video.mp4");
    expect(clean.approvable).toBe(true);

    const repeat = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    expect(jsonStr(repeat, "previewId")).toBe(jsonStr(clean, "previewId"));

    const approved = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(clean, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(approved.status).toBe(200);
    expect(
      await readFile(
        path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载", "成品", "video.zh-Hans.srt"),
        "utf8",
      ),
    ).toBe("subtitle");
    expect(await readFile(path.join(mediaRoot, "bilibili", "video.zh-Hans.srt"), "utf8")).toBe("subtitle");

    const results = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/results`));
    const notes = jsonArr(results, "items")
      .map((item) => item.notes)
      .filter((note): note is string => typeof note === "string")
      .join("\n");
    expect(notes).toContain("contractVersion=2");
    expect(notes).toContain("previewId=");
    expect(notes).toContain("ruleIds=");
    expect(notes).toContain("pairedWith=video.mp4");
    const destinations = jsonArr(results, "items").flatMap((item) =>
      jsonArr(item, "operations").flatMap((operation) =>
        typeof operation.dstPath === "string" ? [operation.dstPath] : [],
      ),
    );
    expect(destinations.some((entry) => entry.endsWith("video.zh-Hans.srt"))).toBe(true);

    const after = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    expect(jsonArr(after, "items").some((item) => item.path === "video.mp4")).toBe(false);
  });

  it("marks ambiguous subtitles and duplicate targets without guessing", async () => {
    fixture = await mediaFixture();
    const mediaRoot = fixture.sourceRoots["l2-media-downloads"] ?? "";
    for (const subdir of ["a", "b"]) {
      await mkdir(path.join(mediaRoot, subdir), { recursive: true });
      await stableFile(path.join(mediaRoot, subdir, "same.mp4"), subdir);
    }
    await stableFile(path.join(mediaRoot, "a", "clip.mp4"), "one");
    await stableFile(path.join(mediaRoot, "a", "clip.mkv"), "two");
    await stableFile(path.join(mediaRoot, "a", "clip.zh.srt"), "ambiguous");

    const libraryId = await createIdea(fixture, "批量视频下载");
    await bind(fixture, libraryId, "a");
    await bind(fixture, libraryId, "b");

    const preview = await jsonData(
      await fixture.authed(`/api/v1/libraries/${libraryId}/intake-previews`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const items = jsonArr(preview, "items");
    const ambiguous = items.find((item) => item.path === "clip.zh.srt");
    expect(ambiguous?.verdict).toBe("needs_confirmation");
    expect(ambiguous?.conflict).toBe("SUBTITLE_AMBIGUOUS");
    expect(items.filter((item) => item.path === "same.mp4")).toHaveLength(2);
    expect(items.filter((item) => item.conflict === "DEST_DUPLICATE_TARGET")).toHaveLength(2);
    expect(jsonStrings(preview, "conflictCodes")).toContain("DEST_DUPLICATE_TARGET");
    expect(preview.approvable).toBe(false);
  });

  it("keeps the L1 inbox outside project ownership", async () => {
    fixture = await mediaFixture();
    const libraryId = await createIdea(fixture, "批量视频下载");
    await bind(fixture, libraryId, ".");
    const inboxVideo = path.join(fixture.sourceRoot, "video.mp4");
    await writeFile(inboxVideo, "generic inbox video", "utf8");

    const result = await fixture.host.runtime.pipeline.process(inboxVideo, {
      sourceId: "test-source",
    });
    if (result.status === "skipped") {
      expect(result.reason).not.toContain("owned by project");
    }
    const libraryTx = fixture.host.runtime.ledger.listTransactionsPaged({
      sourceId: `library:${libraryId}`,
      limit: 200,
    });
    expect(libraryTx.items.some((tx) => tx.notes?.includes(":import"))).toBe(false);
  });
});
