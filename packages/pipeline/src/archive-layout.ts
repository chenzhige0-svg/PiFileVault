import path from "node:path";

import type { SourceContext } from "@pifv/shared";

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function sanitizeTargetName(
  requested: string | undefined,
  fallback: string,
  sourceExtension: string,
): string {
  const raw = (requested ?? fallback).replace(/\\/g, "/");
  let candidate = path.posix
    .basename(raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!candidate || candidate === "." || candidate === "..") return fallback;

  // The model may rename, but it never changes the file type. Force the
  // original extension so a vision/typo mistake cannot turn a PDF into .exe.
  const extension = path.extname(candidate).toLowerCase();
  const originalExtension = sourceExtension.toLowerCase();
  if (originalExtension && extension !== originalExtension) {
    const stem = extension ? candidate.slice(0, -extension.length) : candidate;
    candidate = `${stem.replace(/[. ]+$/g, "")}${originalExtension}`;
  }
  if (WINDOWS_RESERVED_NAME.test(candidate)) candidate = `_${candidate}`;
  if (candidate.length > 180) {
    const suffix = path.extname(candidate);
    candidate = `${candidate.slice(0, 180 - suffix.length)}${suffix}`;
  }
  return candidate || fallback;
}

export function sanitizePathSegment(value: string, fallback: string): string {
  const candidate = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 80);
  return candidate && candidate !== "." && candidate !== ".." ? candidate : fallback;
}

/** Deterministic cold-archive subfolder (`YYYY-MM` or project/channel clue). */
export function archiveGroupingDir(
  targetDir: string,
  grouping: "none" | "month" | "project",
  context: SourceContext | undefined,
  mtimeMs: number | undefined,
): string {
  if (grouping === "none") return targetDir;
  if (grouping === "month") {
    if (mtimeMs === undefined) return targetDir;
    const date = new Date(mtimeMs);
    if (Number.isNaN(date.getTime())) return targetDir;
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    return `${targetDir}/${month}`;
  }
  const project = context?.channelOrProject?.trim();
  if (!project) return targetDir;
  return `${targetDir}/${sanitizePathSegment(project, "Unsorted")}`;
}
