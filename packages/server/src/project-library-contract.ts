import path from "node:path";
import { createHash } from "node:crypto";

import type {
  ProjectLibraryAccept,
  ProjectLibraryConfirmation,
  ProjectLibraryDirectoryNode,
  ProjectLibraryExample,
  ProjectLibraryRecord,
  ProjectLibraryRule,
} from "@pifv/api-contract";
import { toPosixPath } from "@pifv/shared";

import { evaluateFile } from "./project-library-rules.js";

export const LIBRARY_CONTRACT_FILE = "契约.json";
export const LIBRARY_README_FILE = "README.md";

function underTarget(targetDir: string, relative: string): string {
  return path.posix.join(toPosixPath(targetDir), toPosixPath(relative));
}

/** Declared directories plus the category target directories they must contain. */
export function contractDirectories(record: ProjectLibraryRecord): ProjectLibraryDirectoryNode[] {
  const entries = new Map<string, ProjectLibraryDirectoryNode>();
  const add = (node: ProjectLibraryDirectoryNode): void => {
    const key = node.path.toLowerCase();
    if (!entries.has(key)) entries.set(key, node);
  };
  for (const directory of record.directories) {
    entries.set(underTarget(record.targetDir, directory.path).toLowerCase(), {
      path: underTarget(record.targetDir, directory.path),
      kind: "directory",
      origin: "declared",
      purpose: directory.purpose,
    });
  }
  for (const category of record.rules.categories) {
    add({
      path: underTarget(record.targetDir, category.targetDir),
      kind: "directory",
      origin: "rules",
      ...(category.description ? { purpose: category.description } : { purpose: category.label }),
    });
  }
  // Nested declared directories imply their parents; show the whole tree.
  for (const node of [...entries.values()]) {
    let parent = path.posix.dirname(node.path);
    while (parent.startsWith(`${toPosixPath(record.targetDir)}/`)) {
      if (!entries.has(parent.toLowerCase())) {
        entries.set(parent.toLowerCase(), {
          path: parent,
          kind: "directory",
          origin: "declared",
          purpose: "隐含父目录",
        });
      }
      parent = path.posix.dirname(parent);
    }
  }
  return [...entries.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** Full tree shown in previews: two contract files, declared dirs and rule dirs. */
export function contractTree(record: ProjectLibraryRecord): ProjectLibraryDirectoryNode[] {
  const files: ProjectLibraryDirectoryNode[] = [
    {
      path: underTarget(record.targetDir, LIBRARY_CONTRACT_FILE),
      kind: "file",
      origin: "contract",
      purpose: "Machine-readable project contract mirror",
    },
    {
      path: underTarget(record.targetDir, LIBRARY_README_FILE),
      kind: "file",
      origin: "contract",
      purpose: "Rendered from the same contract",
    },
  ];
  return [...files, ...contractDirectories(record)].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

function conditionsFor(rule: ProjectLibraryRule): string[] {
  const conditions: string[] = [];
  if (rule.extensions?.length) conditions.push(`扩展名 ${rule.extensions.join(", ")}`);
  if (rule.pathGlobs?.length) conditions.push(`路径 ${rule.pathGlobs.join(", ")}`);
  if (rule.names?.length) conditions.push(`文件名 ${rule.names.join(", ")}`);
  return conditions;
}

export function acceptsFor(record: ProjectLibraryRecord): ProjectLibraryAccept[] {
  return record.rules.categories.map((category) => {
    const rules = record.rules.rules.filter(
      (rule) => rule.effect === "include" && (rule.category ?? record.rules.defaultCategory) === category.id,
    );
    return {
      category: category.id,
      label: category.label,
      targetDir: underTarget(record.targetDir, category.targetDir),
      ruleIds: rules.map((rule) => rule.id),
      conditions: rules.flatMap(conditionsFor),
    };
  });
}

export function confirmationsFor(record: ProjectLibraryRecord): ProjectLibraryConfirmation[] {
  const entries: ProjectLibraryConfirmation[] = [
    {
      code: "DEST_EXISTS",
      behavior: record.conflictPolicy.duplicateTarget,
      detail: "目标位置已有同名文件时停在 needs_confirmation，原文件保留在原处",
    },
    {
      code: "LIBRARY_BINDING_OVERLAP",
      behavior: record.conflictPolicy.ambiguousBinding,
      detail: "同一来源的两个 active 项目 subdir 互为前缀时，归属判断返回 ambiguous",
    },
    {
      code: "SUBTITLE_AMBIGUOUS",
      behavior: record.conflictPolicy.ambiguousBinding,
      detail: "字幕 stem 匹配到多个视频时不猜，整条字幕进入 needs_confirmation",
    },
    {
      code: "PROTECTED_SOURCE",
      behavior: record.conflictPolicy.protectedSource,
      detail: ".part、cookies、密钥和内置忽略目录永远不会被复制",
    },
    {
      code: "UNMATCHED_RULE",
      behavior: "ask",
      detail: "没有命中任何 include 规则的文件进入 needs_confirmation",
    },
  ];
  if (record.bindings.length === 0) {
    entries.push({
      code: "NO_BINDING",
      behavior: "ask",
      detail: "尚未绑定来源；归属判断与接入预览都不会命中任何文件",
    });
  }
  return entries;
}

function sampleForRule(rule: ProjectLibraryRule, index: number): string {
  const extension = rule.extensions?.[0] ?? ".md";
  const glob = rule.pathGlobs?.[0];
  if (glob) {
    const materialized = glob
      .split("/")
      .map((segment) => segment.replace(/\*\*/g, "nested").replace(/\*/g, "sample"))
      .join("/");
    return materialized || `样例/rule-${index}${extension}`;
  }
  if (rule.names?.[0]) return `样例/${rule.names[0].replace(/\*/g, "sample")}`;
  return `样例/${rule.id}${extension}`;
}

/**
 * Deterministic examples: every verdict comes from evaluateFile, never from a
 * hand-written expectation. The list always contains at least three entries.
 */
export function contractExamples(record: ProjectLibraryRecord, minimum = 3): ProjectLibraryExample[] {
  const include = record.rules.rules.filter((rule) => rule.effect === "include");
  const exclude = record.rules.rules.filter((rule) => rule.effect === "exclude");
  const candidates: string[] = [];
  include.slice(0, 2).forEach((rule, index) => candidates.push(sampleForRule(rule, index)));
  candidates.push("样例/not-in-any-rule.bin");
  exclude.slice(0, 1).forEach((rule, index) => candidates.push(sampleForRule(rule, include.length + index)));
  include.slice(2, 4).forEach((rule, index) => candidates.push(sampleForRule(rule, index + 2)));
  candidates.push("样例/readme.md", "样例/notes.txt");

  const examples: ProjectLibraryExample[] = [];
  const seen = new Set<string>();
  for (const relativePath of candidates) {
    const normalized = toPosixPath(relativePath).replace(/^\.\//, "");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const name = path.posix.basename(normalized);
    const evaluation = evaluateFile({
      relativePath: normalized,
      name,
      rules: record.rules,
      libraryTargetDir: record.targetDir,
    });
    examples.push({
      inputPath: normalized,
      verdict: evaluation.verdict,
      matchedRules: evaluation.matchedRules,
      reason: evaluation.reason,
      ...(evaluation.targetPath ? { targetPath: evaluation.targetPath } : {}),
    });
    if (examples.length >= Math.max(minimum, 3)) break;
  }
  return examples;
}

function directoryLines(record: ProjectLibraryRecord): string[] {
  const nodes = contractDirectories(record);
  if (nodes.length === 0) return ["- 暂无子目录"];
  return nodes.map((node) => {
    const relative = path.posix.relative(toPosixPath(record.targetDir), node.path) || ".";
    return `- \`${relative}/\` — ${node.purpose ?? (node.origin === "rules" ? "规则目标目录" : "声明目录")}`;
  });
}

function acceptLines(record: ProjectLibraryRecord): string[] {
  const accepts = acceptsFor(record);
  if (accepts.length === 0) return ["- 未声明接收范围"];
  return accepts.flatMap((accept) => {
    const conditions = accept.conditions.length > 0 ? accept.conditions.join("；") : "任意文件";
    return [`- ${accept.label} → \`${accept.targetDir}\`：${conditions}`];
  });
}

function sourceLines(record: ProjectLibraryRecord): string[] {
  if (record.bindings.length === 0) return ["- 尚未绑定来源。"];
  return record.bindings.map(
    (binding) =>
      `- \`${binding.sourceId}\` / \`${binding.subdir}\` — ${binding.mode}，契约版本 v${binding.contractVersion}`,
  );
}

/**
 * Pure renderer. Identical records must produce byte-identical README files, so
 * no timestamp, random id or clock value may enter the output.
 */
export function renderProjectReadme(record: ProjectLibraryRecord): string {
  const lines = [
    `# ${record.name}`,
    "",
    "## 用途",
    "",
    record.purpose ?? record.note ?? "尚未填写用途。",
    "",
    "## 目录",
    "",
    ...directoryLines(record),
    "",
    "## 接收什么",
    "",
    ...acceptLines(record),
    "",
    "## 从哪里接收",
    "",
    ...sourceLines(record),
    "",
    "## 需要确认",
    "",
    ...confirmationsFor(record).map((entry) => `- ${entry.code}：${entry.behavior} — ${entry.detail}`),
    "",
    "## 归档约定",
    "",
    "- 入库只做 copy，源文件原地保留。",
    "- 同名目标不覆盖，进入 needs_confirmation。",
    `- 规则与契约镜像保存在 \`.pifv-libraries/${record.id}/\`。`,
    "- 归属只认 bindings；扩展名和路径从不用于猜测项目。",
    "",
    "## 契约版本",
    "",
    `v${record.rules.version}`,
    "",
  ];
  return lines.join("\n");
}

export function contractJson(record: ProjectLibraryRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Contract identity hash. It deliberately excludes provenance.contractSha256
 * (a value cannot contain its own hash); every other field, including the
 * approving txId and previewId, is covered.
 */
export function contractDigest(record: ProjectLibraryRecord): string {
  const copy: Record<string, unknown> = { ...record };
  if (record.provenance) {
    const provenance: Record<string, unknown> = { ...record.provenance };
    delete provenance.contractSha256;
    copy.provenance = provenance;
  }
  return createHash("sha256").update(canonical(copy)).digest("hex");
}
