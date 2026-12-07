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
  const spaced = stem
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2");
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
export function feedbackSignature(input: {
  fileExt: string;
  mime: string;
  correctedDir: string;
}): string {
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
  const normalized = toPosixPath(targetDir).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (normalized === "Workspace") return "Workspace";
  return normalized.startsWith("Workspace/") ? normalized.slice("Workspace/".length) : normalized;
}

/** True for routing directories that are safe to learn as a positive target. */
export function isWorkspaceTargetDir(targetDir: string): boolean {
  const normalized = toPosixPath(targetDir).replace(/^\.\/+/, "");
  return normalized === "Workspace" || normalized.startsWith("Workspace/");
}
