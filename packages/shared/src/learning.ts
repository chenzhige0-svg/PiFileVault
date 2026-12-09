import { createHash } from "node:crypto";

import { toPosixPath } from "./paths.js";

/**
 * Tokens that describe the container rather than the content. A learned rule
 * built only from these would match everything and silently misroute files.
 */
const GENERIC_TOKENS = new Set([
  "document",
  "documents",
  "doc",
  "docs",
  "scan",
  "scanned",
  "file",
  "files",
  "image",
  "images",
  "photo",
  "photos",
  "picture",
  "pictures",
  "screenshot",
  "screen",
  "shot",
  "unnamed",
  "untitled",
  "new",
  "copy",
  "final",
  "draft",
  "temp",
  "temporary",
  "download",
  "downloads",
  "output",
  "outputs",
  "export",
  "exports",
  "render",
  "renders",
  "recording",
  "recordings",
  "capture",
  "captures",
  "received",
  "attachment",
  "img",
  "dsc",
  "dscn",
  "pix",
  "新建",
  "未命名",
  "副本",
  "文档",
  "文件",
  "图片",
  "照片",
  "截图",
  "扫描",
  "下载",
  "微信",
]);

function hasHan(value: string): boolean {
  return /\p{Script=Han}/u.test(value);
}

/** Lowercase word tokens from the filename stem, split on digits and separators. */
export function tokenizeFileName(fileName: string): string[] {
  const stem = fileName.replace(/\.[^./\\]+$/, "");
  const spaced = stem.replace(/(\p{L})(\p{N})/gu, "$1 $2").replace(/(\p{N})(\p{L})/gu, "$1 $2");
  return spaced
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

function isUsefulToken(token: string): boolean {
  if (/^\d+$/.test(token)) return false;
  if (GENERIC_TOKENS.has(token)) return false;
  return hasHan(token) ? token.length >= 2 : token.length >= 3;
}

/** Tokens that carry naming signal; excludes numbers and generic container words. */
export function meaningfulFileNameTokens(fileName: string): string[] {
  return tokenizeFileName(fileName).filter(isUsefulToken);
}

/**
 * Extensions whose learned corrections need stronger evidence: a single PDF or
 * image correction must not become a rule for every PDF or image.
 */
export const AMBIGUOUS_FEEDBACK_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".zip",
  ".7z",
  ".rar",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".mp3",
]);

const LOW_INFORMATION_PATTERNS = [
  /^(?:微信|wechat|qq)?(?:图片|照片|图像|截图|视频|语音|文件|文档)(?:[_\-\s]*(?:19|20)\d{4,8})?$/iu,
  /^(?:新建|未命名|无标题|扫描|下载|副本|微信|qq)(?:文档|文件|图片|照片|图像|截图|件)?(?:[_\-\s]*(?:19|20)\d{4,8})?$/iu,
  /^(?:屏幕|手机|电脑)?截图(?:[_\-\s]*(?:19|20)\d{4,8})?$/iu,
  /^(?:img|dsc|dscn|pxl|image|photo|picture|screenshot|screen[ _-]?shot|untitled|unnamed|document|file|new file)(?:[_\-\s()]*\d+)*$/iu,
];

/**
 * True when the filename carries no usable identity: generic containers
 * (`document (1)`, `IMG_0001`, `微信图片_20240101`) or pure numbers. The router
 * may propose a semantic targetName for these files when source context
 * supplies stable evidence.
 */
export function isLowInformationFileName(fileName: string): boolean {
  const stem = fileName.replace(/\.[^./\\]+$/, "").trim();
  if (!stem) return true;
  if (LOW_INFORMATION_PATTERNS.some((pattern) => pattern.test(stem))) return true;
  return meaningfulFileNameTokens(fileName).length === 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Derives one conservative filename token shared by every correction in a
 * group. Returning `undefined` is better than writing a rule that matches all
 * PDFs: the proposal then relies on extension + MIME only.
 */
export function deriveNamePattern(fileNames: string[]): string | undefined {
  const tokenLists = fileNames.map((fileName) => meaningfulFileNameTokens(fileName));
  if (tokenLists.length === 0) return undefined;

  const [first, ...rest] = tokenLists;
  if (!first) return undefined;
  const common =
    rest.length === 0 ? first : first.filter((token) => rest.every((tokens) => tokens.includes(token)));
  if (common.length === 0) return undefined;

  const [best] = [...new Set(common)].sort(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );
  return best ? escapeRegExp(best) : undefined;
}

export function normalizeExtension(extension: string): string {
  const lower = extension.trim().toLowerCase();
  if (!lower) return "";
  return lower.startsWith(".") ? lower : `.${lower}`;
}

export function mimeTypeOf(mime: string): string {
  return mime.split("/")[0]?.toLowerCase() ?? "";
}

/** Stable key for aggregation: same extension + MIME + corrected directory. */
export function feedbackSignature(input: { fileExt: string; mime: string; correctedDir: string }): string {
  return [
    normalizeExtension(input.fileExt),
    input.mime.trim().toLowerCase(),
    toPosixPath(input.correctedDir).replace(/\\/g, "/").toLowerCase(),
  ].join("|");
}

/** Stable id for a learned correction rule; the same preference always maps to one id. */
export function learnedRuleId(preference: { signature: string; correctedDir: string }): string {
  const dirSlug = categoryFromTargetDir(preference.correctedDir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(preference.signature).digest("hex").slice(0, 8);
  return `learned-${dirSlug || "workspace"}-${hash}`;
}

/** Stable id for a Tier-2 pattern candidate. */
export function tier2RuleId(input: { key: string; targetDir: string }): string {
  const dirSlug = categoryFromTargetDir(input.targetDir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(input.key).digest("hex").slice(0, 8);
  return `tier2-${dirSlug || "workspace"}-${hash}`;
}

/** `Workspace/Documents/PDF` -> `Documents/PDF`, for transaction metadata. */
export function categoryFromTargetDir(targetDir: string): string {
  const normalized = toPosixPath(targetDir)
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (normalized === "Workspace") return "Workspace";
  return normalized.startsWith("Workspace/") ? normalized.slice("Workspace/".length) : normalized;
}

/** True for routing directories that are safe to learn or target under `<workspaceDir>/...`. */
export function isWorkspaceTargetDir(targetDir: string, workspaceDir = "Workspace"): boolean {
  const normalized = toPosixPath(targetDir)
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  const workspace = toPosixPath(workspaceDir)
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  const normLower = normalized.toLowerCase();
  const wsLower = workspace.toLowerCase();
  return normLower === wsLower || normLower.startsWith(`${wsLower}/`);
}
