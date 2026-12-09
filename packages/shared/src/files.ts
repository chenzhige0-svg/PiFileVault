import { tryOrFallbackAsync } from "./async.js";
import { lstat } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_TEMP_EXTENSIONS = [
  ".crdownload",
  ".part",
  ".tmp",
  ".download",
  ".partial",
  ".filepart",
  ".opdownload",
  ".!ut",
  ".aria2",
  ".xltd",
  ".xltd.cfg",
  ".td",
  ".td.cfg",
  ".baiduyun.p.downloading",
  ".downloading",
  ".!qb",
  ".bc!",
  ".fdmdownload",
  ".idm",
] as const;

const LOCK_FILE_PREFIXES = ["~$", ".~lock."];

/** Browser/download-manager temporary files that must never trigger work. */
export function isTemporaryFileName(fileName: string, extraExtensions: readonly string[] = []): boolean {
  const lower = fileName.toLowerCase();
  if (LOCK_FILE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  const extensions = new Set(
    [...DEFAULT_TEMP_EXTENSIONS, ...extraExtensions].map((value) => value.toLowerCase()),
  );
  for (const extension of extensions) {
    if (lower.endsWith(extension)) return true;
  }
  return false;
}

export function isJunkFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return ["thumbs.db", "desktop.ini", ".ds_store", ".localized"].includes(lower);
}

const WEBPAGE_EXTENSIONS = new Set([".html", ".htm", ".xhtml"]);

/**
 * Browsers save "Webpage, Complete" as `Page.html` alongside a resource
 * directory named `Page_files` or `Page.files`.
 */
export function isWebpageCompanionDirName(dirName: string): boolean {
  return /(_files|\.files)$/i.test(dirName);
}

/**
 * Returns the companion resource directory (`<stem>_files` or `<stem>.files`)
 * for a saved HTML file, if present as a non-symlink directory in the same folder.
 */
export async function findWebpageCompanionDir(filePath: string): Promise<string | null> {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!WEBPAGE_EXTENSIONS.has(ext)) return null;
  const dir = path.dirname(resolved);
  const stem = path.basename(resolved, path.extname(resolved));
  for (const suffix of ["_files", ".files"]) {
    const candidate = path.join(dir, `${stem}${suffix}`);
    const isDir = await tryOrFallbackAsync(async () => {
      const info = await lstat(candidate);
      return !info.isSymbolicLink() && info.isDirectory();
    }, false);
    if (isDir) return candidate;
  }
  return null;
}

/**
 * Returns the owning `.html`/`.htm`/`.xhtml` sibling when `dirPath` is a
 * webpage companion folder (`*_files` or `*.files`).
 */
export async function findMatchingWebpageFileForCompanionDir(dirPath: string): Promise<string | null> {
  const resolved = path.resolve(dirPath);
  const base = path.basename(resolved);
  const match = base.match(/^(.+?)(?:_files|\.files)$/i);
  if (!match?.[1]) return null;
  const stem = match[1];
  const parent = path.dirname(resolved);
  for (const ext of [".html", ".htm", ".xhtml", ".HTML", ".HTM"]) {
    const candidate = path.join(parent, `${stem}${ext}`);
    const isFile = await tryOrFallbackAsync(async () => {
      const info = await lstat(candidate);
      return !info.isSymbolicLink() && info.isFile();
    }, false);
    if (isFile) return candidate;
  }
  return null;
}
