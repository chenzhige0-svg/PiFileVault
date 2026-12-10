import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ProjectLibraryRecordSchema, ProjectLibraryRulesSchema } from "@pifv/api-contract";

import { renderProjectReadme } from "../src/project-library-contract.js";
import { evaluateFile } from "../src/project-library-rules.js";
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

async function ideaPreview(fixture: ServerFixture, body: Record<string, unknown> = {}) {
  const response = await fixture.authed("/api/v1/libraries/idea-previews", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      name: "批量视频下载",
      purpose: "管理批量脚本下载的视频",
      targetDir: "Media/批量视频下载",
      directories: [
        { path: "脚本", purpose: "用户主动导入的脚本" },
        { path: "归档", purpose: "暂存已完成但尚未分类的视频" },
      ],
      rules: videoProjectRules(),
      ...body,
    }),
  });
  return response;
}

describe("project library idea contracts", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("previews a complete tree, accepts, empty bindings and computed examples", async () => {
    fixture = await createServerFixture();
    const response = await ideaPreview(fixture);
    expect(response.status).toBe(201);
    const preview = await jsonData(response);
    expect(jsonStr(preview, "kind")).toBe("idea");
    expect(preview.approvable).toBe(true);

    const tree = jsonArr(preview, "directoryTree").map((node) => node.path);
    expect(tree).toContain("Media/批量视频下载/README.md");
    expect(tree).toContain("Media/批量视频下载/契约.json");
    expect(tree).toContain("Media/批量视频下载/脚本");
    expect(tree).toContain("Media/批量视频下载/成品");
    expect(tree).toContain("Media/批量视频下载/归档");

    expect(jsonArr(preview, "accepts").length).toBeGreaterThan(0);
    expect(jsonArr(preview, "sources")).toEqual([]);
    expect(jsonArr(preview, "confirmations").some((entry) => entry.code === "DEST_EXISTS")).toBe(true);
    expect(jsonArr(preview, "confirmations").some((entry) => entry.code === "NO_BINDING")).toBe(true);

    const examples = jsonArr(preview, "examples");
    expect(examples.length).toBeGreaterThanOrEqual(3);
    const parsedRules = ProjectLibraryRulesSchema.parse(preview.rules);
    for (const example of examples) {
      const inputPath = jsonStr(example, "inputPath");
      const expected = evaluateFile({
        relativePath: inputPath,
        name: path.posix.basename(inputPath),
        rules: parsedRules,
        libraryTargetDir: "Media/批量视频下载",
      });
      expect(example.verdict).toBe(expected.verdict);
      expect(example.matchedRules).toEqual(expected.matchedRules);
      expect(example.targetPath).toBe(expected.targetPath);
      expect(jsonStr(example, "reason")).toBe(expected.reason);
    }
    expect(examples.some((entry) => entry.verdict === "included")).toBe(true);
    expect(examples.some((entry) => entry.verdict !== "included")).toBe(true);
  });

  it("approves into one fs-guard transaction and is idempotent on repeat approval", async () => {
    fixture = await createServerFixture();
    const preview = await jsonData(await ideaPreview(fixture));
    const previewId = jsonStr(preview, "previewId");
    const libraryId = jsonStr(preview, "libraryId");

    const approved = await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(approved.status).toBe(200);
    const approval = await jsonData(approved);
    const txId = jsonStr(jsonProp(approval, "transaction"), "txId");

    const root = path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载");
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    for (const section of [
      "## 用途",
      "## 目录",
      "## 接收什么",
      "## 从哪里接收",
      "## 需要确认",
      "## 归档约定",
      "## 契约版本",
    ]) {
      expect(readme).toContain(section);
    }
    expect(readme).toContain("批量视频下载");
    expect(readme).toContain("尚未绑定来源");
    expect(await readFile(path.join(root, "契约.json"), "utf8")).toBe(
      await readFile(
        path.join(fixture.sandboxRoot, "Workspace", ".pifv-libraries", libraryId, "rule.json"),
        "utf8",
      ),
    );
    expect(
      await readFile(
        path.join(fixture.sandboxRoot, "Workspace", ".pifv-libraries", libraryId, "rules", "v1.json"),
        "utf8",
      ),
    ).toContain('"contractVersion": 1');

    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(contract.contractVersion).toBe(1);
    expect(jsonProp(contract, "drift").state).toBe("ok");
    expect(jsonStr(contract, "contractPath")).toBe("Media/批量视频下载/契约.json");

    const again = await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(again.status).toBe(200);
    expect(jsonStr(jsonProp(await jsonData(again), "transaction"), "txId")).toBe(txId);
  });

  it("blocks approval when the target already contains entries", async () => {
    fixture = await createServerFixture();
    await mkdir(path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载"), { recursive: true });
    await writeFile(
      path.join(fixture.sandboxRoot, "Workspace", "Media", "批量视频下载", "leftover.txt"),
      "x",
      "utf8",
    );
    const preview = await jsonData(await ideaPreview(fixture));
    expect(preview.approvable).toBe(false);
    expect(jsonStrings(preview, "conflictCodes")).toContain("LIBRARY_TARGET_NOT_EMPTY");
    expect(JSON.stringify(preview.conflicts)).toContain("leftover.txt");
    const approve = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(approve.status).toBe(409);
    expect(jsonStr(await jsonError(approve), "code")).toBe("LIBRARY_TARGET_NOT_EMPTY");
  });

  it("computes the impact of a learned rules preview before approval", async () => {
    fixture = await createServerFixture();
    const preview = await jsonData(await ideaPreview(fixture));
    await fixture.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    const libraryId = jsonStr(preview, "libraryId");
    const rules = videoProjectRules();
    rules.categories = [
      { id: "videos", label: "成品", targetDir: "视频" },
      { id: "scripts", label: "脚本", targetDir: "脚本" },
    ];
    const learned = await fixture.authed(`/api/v1/libraries/${libraryId}/rule-previews`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        rules,
        derivedFrom: {
          sampleCount: 3,
          sampleFileNames: ["成品/video.mp4", "成品/video.zh-Hans.srt"],
          signature: "sig-1",
        },
      }),
    });
    expect(learned.status).toBe(201);
    const data = await jsonData(learned);
    expect(jsonProp(data, "derivedFrom")).toMatchObject({ sampleCount: 3, signature: "sig-1" });
    const impact = jsonProp(data, "impact");
    expect(impact.stats).toMatchObject({ total: 2, changed: 2, unchanged: 0 });
    const changed = jsonArr(impact, "changed");
    expect(changed[0]?.oldTargetPath).toContain("/成品/");
    expect(changed[0]?.newTargetPath).toContain("/视频/");

    const approved = await fixture.authed(
      `/api/v1/libraries/previews/${jsonStr(data, "previewId")}/approve`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({}) },
    );
    expect(approved.status).toBe(200);
    const approvedBody = await jsonData(approved);
    expect(jsonStr(jsonProp(approvedBody, "preview"), "status")).toBe("applied");
    const contract = await jsonData(await fixture.authed(`/api/v1/libraries/${libraryId}/contract`));
    expect(contract.contractVersion).toBe(2);
  });

  it("renders a byte-identical README snapshot for Chinese names and empty directories", async () => {
    fixture = await createServerFixture();
    const preview = await jsonData(await ideaPreview(fixture));
    const approved = await jsonData(
      await fixture.authed(`/api/v1/libraries/previews/${jsonStr(preview, "previewId")}/approve`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({}),
      }),
    );
    const record = ProjectLibraryRecordSchema.parse(jsonProp(approved, "library"));
    const first = renderProjectReadme(record);
    const second = renderProjectReadme(record);
    expect(second).toBe(first);
    expect(first).toContain("用户主动导入的脚本");
    expect(first).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});
