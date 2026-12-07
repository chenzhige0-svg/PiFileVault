import path from "node:path";

export class UnsafePathError extends Error {
  readonly value: string;

  constructor(value: string, message = "Path is not a safe relative path") {
    super(`${message}: ${JSON.stringify(value)}`);
    this.name = "UnsafePathError";
    this.value = value;
  }
}

/**
 * Rejects absolute paths, drive letters, UNC paths, NUL bytes and any `..`
 * segment. Both separators are accepted on input and treated identically, so a
 * Windows-style traversal cannot slip through on POSIX (or vice versa).
 */
export function isSafeRelativePath(value: string): boolean {
  if (typeof value !== "string") return false;
  if (!value.trim() || value.includes("\0")) return false;
  const normalized = value.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(normalized)) return false;
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return false;
  return !segments.includes("..");
}

export function assertSafeRelativePath(value: string, label = "path"): string {
  if (!isSafeRelativePath(value)) {
    throw new UnsafePathError(value, `Unsafe ${label}`);
  }
  return value;
}

/** Resolve a validated relative path under a trusted root. */
export function joinUnderRoot(root: string, relativePath: string): string {
  assertSafeRelativePath(relativePath);
  return path.resolve(root, relativePath.replace(/\\/g, "/"));
}

export function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/** True when `candidate` is `root` itself or lives below it. */
export function isInsideRoot(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative === "") return true;
  if (relative.startsWith(`..${path.sep}`) || relative === "..") return false;
  if (path.isAbsolute(relative)) return false;
  if (process.platform === "win32") {
    return !relative.toLowerCase().startsWith(`..${path.sep}`);
  }
  return true;
}
