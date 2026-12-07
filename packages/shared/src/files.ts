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
] as const;

const LOCK_FILE_PREFIXES = ["~$", ".~lock."];

/** Browser/download-manager temporary files that must never trigger work. */
export function isTemporaryFileName(fileName: string, extraExtensions: readonly string[] = []): boolean {
  const lower = fileName.toLowerCase();
  if (LOCK_FILE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  const extensions = new Set([...DEFAULT_TEMP_EXTENSIONS, ...extraExtensions].map((value) => value.toLowerCase()));
  for (const extension of extensions) {
    if (lower.endsWith(extension)) return true;
  }
  return false;
}

export function isJunkFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return ["thumbs.db", "desktop.ini", ".ds_store", ".localized"].includes(lower);
}
