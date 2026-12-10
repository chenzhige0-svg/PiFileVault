import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { jsonArr, jsonData, jsonProp, jsonStr, type ServerFixture } from "./helpers.js";

export const HEADERS = { "Content-Type": "application/json" };

export function docsOnlyRules() {
  return {
    rules: [
      {
        id: "include-docs",
        effect: "include",
        reason: "Markdown documentation belongs in the docs category",
        extensions: [".md"],
        category: "docs",
      },
      {
        id: "exclude-tmp",
        effect: "exclude",
        reason: "Temporary files are never archival",
        extensions: [".tmp"],
      },
    ],
    categories: [
      { id: "docs", label: "Documentation", targetDir: "docs" },
      { id: "code", label: "Code", targetDir: "code" },
    ],
    defaultCategory: "docs",
  };
}

export function codeOnlyRules() {
  return {
    rules: [
      {
        id: "include-code",
        effect: "include",
        reason: "TypeScript sources belong in the code category",
        extensions: [".ts"],
        category: "code",
      },
      {
        id: "exclude-tmp",
        effect: "exclude",
        reason: "Temporary files are never archival",
        extensions: [".tmp"],
      },
    ],
    categories: [
      { id: "docs", label: "Documentation", targetDir: "docs" },
      { id: "code", label: "Code", targetDir: "code" },
    ],
    defaultCategory: "code",
  };
}

export function videoProjectRules() {
  return {
    rules: [
      {
        id: "include-video",
        effect: "include",
        reason: "视频成品",
        extensions: [".mp4", ".mkv"],
        category: "videos",
      },
      {
        id: "include-subtitle",
        effect: "include",
        reason: "能配对的字幕",
        extensions: [".srt", ".vtt"],
        category: "videos",
      },
      {
        id: "include-script",
        effect: "include",
        reason: "用户导入的脚本",
        extensions: [".py"],
        category: "scripts",
      },
      { id: "exclude-part", effect: "exclude", reason: "未完成下载", extensions: [".part"] },
    ],
    categories: [
      { id: "videos", label: "成品", targetDir: "成品" },
      { id: "scripts", label: "脚本", targetDir: "脚本" },
    ],
    defaultCategory: "videos",
  };
}

export async function seedProject(fixture: ServerFixture, name = "project-alpha"): Promise<string> {
  const root = path.join(fixture.sourceRoot, name);
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, "README.md"), `# ${name}\n`, "utf8");
  await writeFile(path.join(root, "docs", "guide.md"), "# guide\n", "utf8");
  await writeFile(path.join(root, "src", "main.ts"), "export const main = 1;\n", "utf8");
  await writeFile(path.join(root, "notes.tmp"), "scratch\n", "utf8");
  return root;
}

export async function createLibrary(
  fixture: ServerFixture,
  input: { sourceId: string; projectPath: string; targetDir: string; rules: unknown; sessionId?: string },
) {
  const previewResponse = await fixture.authed("/api/v1/libraries/previews", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(input),
  });
  if (previewResponse.status !== 201) {
    throw new Error(`Library preview failed: ${previewResponse.status} ${await previewResponse.text()}`);
  }
  const preview = await jsonData(previewResponse);
  const previewId = jsonStr(preview, "previewId");
  const approveResponse = await fixture.authed(`/api/v1/libraries/previews/${previewId}/approve`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({}),
  });
  if (approveResponse.status !== 200) {
    throw new Error(`Library approval failed: ${approveResponse.status} ${await approveResponse.text()}`);
  }
  const approval = await jsonData(approveResponse);
  if (jsonStr(jsonProp(approval, "preview"), "status") !== "applied") {
    throw new Error(`Library approval did not apply: ${JSON.stringify(approval)}`);
  }
  const transaction = jsonProp(approval, "transaction");
  return { preview, approval, previewId, txId: jsonStr(transaction, "txId") };
}

export async function importPreview(
  fixture: ServerFixture,
  libraryId: string,
  body: Record<string, unknown> = {},
) {
  const response = await fixture.authed(`/api/v1/libraries/${libraryId}/previews`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    throw new Error(`Import preview failed: ${response.status} ${await response.text()}`);
  }
  return jsonData(response);
}

export function itemFor(preview: Record<string, unknown>, relativePath: string): Record<string, unknown> {
  const items = jsonArr(preview, "items");
  const item = items.find((entry) => entry.path === relativePath);
  if (!item) throw new Error(`Missing preview item ${relativePath}`);
  return item;
}

export async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
