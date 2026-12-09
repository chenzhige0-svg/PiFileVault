import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const MAX_SIDECAR_BYTES = 32_768;
export const MAX_SIDECAR_KEYS = 40;
export const MAX_SIDECAR_ITEMS = 20;
export const MAX_STRING = 500;

const SENSITIVE_KEY = /(?:token|secret|password|passwd|api[_-]?key|cookie|authorization|credential|session)/i;

export interface SidecarResult {
  metadata: Record<string, unknown>;
  files: string[];
}

export function clampString(value: string, max = MAX_STRING): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

/** Keeps sidecar data small and strips likely credentials before prompting. */
export function sanitizeSidecarValue(value: unknown, depth = 0): unknown {
  if (depth > 3 || value === null || value === undefined) return undefined;
  if (typeof value === "string") return clampString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_SIDECAR_ITEMS)
      .map((entry) => sanitizeSidecarValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_SIDECAR_KEYS)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (SENSITIVE_KEY.test(key)) {
        result[key] = "[redacted]";
        continue;
      }
      const sanitized = sanitizeSidecarValue(entry, depth + 1);
      if (sanitized !== undefined) result[key] = sanitized;
    }
    return result;
  }
  return undefined;
}

function parseKeyValue(text: string): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  for (const line of text.split(/\r?\n/).slice(0, 80)) {
    const match = /^\s*([^:=]{1,60}?)\s*[:=]\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]?.trim();
    const value = match[2]?.trim();
    if (!key || value === undefined) continue;
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    // Non-JSON sidecars must not bypass the same redaction and length clamp.
    result[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : clampString(value);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export async function readOneSidecar(
  filePath: string,
  sourcePath: string,
): Promise<Record<string, unknown> | undefined> {
  const key = process.platform === "win32" ? filePath.toLowerCase() : filePath;
  const sourceKey = process.platform === "win32" ? sourcePath.toLowerCase() : sourcePath;
  if (key === sourceKey) return undefined;
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_SIDECAR_BYTES) return undefined;
    const text = await readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return parseKeyValue(text);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const sanitized = sanitizeSidecarValue(parsed);
    return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
      ? (sanitized as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Case-normalized absolute path used for companion/self comparisons. */
export function normalizeCompanionPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
