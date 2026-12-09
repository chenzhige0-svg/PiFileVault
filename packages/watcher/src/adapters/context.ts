import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

const MAX_SIDECAR_BYTES = 32_768;
const MAX_SIDECAR_FILES = 3;
const MAX_SIDECAR_KEYS = 40;
const MAX_SIDECAR_ITEMS = 20;
const MAX_STRING = 500;
const MAX_CHANNEL = 160;

const SENSITIVE_KEY = /(?:token|secret|password|passwd|api[_-]?key|cookie|authorization|credential|session)/i;

const GENERIC_SEGMENTS = new Set([
  "file",
  "files",
  "filestorage",
  "msg",
  "message",
  "messages",
  "attach",
  "attachment",
  "attachments",
  "cache",
  "caches",
  "thumb",
  "thumbs",
  "thumbnail",
  "thumbnails",
  "avatar",
  "avatars",
  "emoji",
  "image",
  "images",
  "video",
  "videos",
  "audio",
  "audios",
  "photo",
  "photos",
  "picture",
  "pictures",
  "download",
  "downloads",
  "temp",
  "tmp",
  "data",
  "user",
  "users",
  "account",
  "accounts",
  "document",
  "documents",
  "wechat files",
  "wechat",
  "qq",
  "project",
  "projects",
  "export",
  "exports",
  "output",
  "outputs",
  "recording",
  "recordings",
  "capture",
  "captures",
  "screenshot",
  "screenshots",
  "render",
  "renders",
  "asset",
  "assets",
  "workspace",
  "work",
]);

const DATE_KEY =
  /^(?:date|created|createdat|created_at|time|timestamp|modified|modifiedat|modified_at|sent|sentat|sent_at)$/i;

const FULL_DATE = /(?<!\d)(20\d{2})[-_.](\d{1,2})[-_.](\d{1,2})(?!\d)/;
const COMPACT_DATE = /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/;
const MONTH_ONLY = /(?<!\d)(20\d{2})[-_.](\d{1,2})(?![\d])/;

interface SidecarResult {
  metadata: Record<string, unknown>;
  files: string[];
}

function clampString(value: string, max = MAX_STRING): string {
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
    result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

async function readOneSidecar(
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

/**
 * Reads at most three name-adjacent `.json` / `.meta` sidecars with a hard byte
 * cap. Values are clamped and credential-looking keys are redacted. Missing or
 * malformed sidecars are ignored: context extraction must never fail a file.
 */
export async function readSidecarMetadata(filePath: string): Promise<SidecarResult> {
  const extension = path.extname(filePath);
  const stem = extension ? filePath.slice(0, -extension.length) : filePath;
  const candidates = [
    ...new Set([
      `${filePath}.json`,
      `${stem}.json`,
      `${stem}.info.json`,
      `${filePath}.info.json`,
      `${stem}.metadata.json`,
      `${filePath}.metadata.json`,
      `${filePath}.meta`,
      `${stem}.meta`,
    ]),
  ];
  const metadata: Record<string, unknown> = {};
  const files: string[] = [];
  for (const candidate of candidates) {
    if (files.length >= MAX_SIDECAR_FILES) break;
    const parsed = await readOneSidecar(candidate, filePath);
    if (!parsed) continue;
    files.push(candidate);
    for (const [key, value] of Object.entries(parsed)) {
      if (metadata[key] === undefined) metadata[key] = value;
    }
  }
  return { metadata, files };
}

function validDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function dateFromText(text: string): { date?: string; month?: string } {
  const full = FULL_DATE.exec(text);
  if (full) {
    const date = validDate(Number(full[1]), Number(full[2]), Number(full[3]));
    if (date) return { date };
  }
  const compact = COMPACT_DATE.exec(text);
  if (compact) {
    const date = validDate(Number(compact[1]), Number(compact[2]), Number(compact[3]));
    if (date) return { date };
  }
  const month = MONTH_ONLY.exec(text);
  if (month) {
    const monthNumber = Number(month[2]);
    if (Number.isInteger(monthNumber) && monthNumber >= 1 && monthNumber <= 12) {
      return { month: `${month[1]}-${String(monthNumber).padStart(2, "0")}` };
    }
  }
  return {};
}

function dateFromMetadata(metadata: Record<string, unknown>): string | undefined {
  const queue: Array<{ value: unknown; depth: number; dateKey: boolean }> = Object.entries(metadata).map(
    ([key, value]) => ({ value, depth: 0, dateKey: DATE_KEY.test(key) }),
  );
  for (let index = 0; index < queue.length && index < 80; index += 1) {
    const entry = queue[index];
    if (!entry || entry.depth > 3) continue;
    const { value, dateKey } = entry;
    if (dateKey) {
      if (typeof value === "string") {
        const parsed = dateFromText(value);
        if (parsed.date) return parsed.date;
        const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
        if (iso) {
          const date = validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
          if (date) return date;
        }
      } else if (typeof value === "number") {
        const millis = value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
        if (millis !== undefined) {
          const date = new Date(millis);
          if (
            !Number.isNaN(date.getTime()) &&
            date.getUTCFullYear() >= 2000 &&
            date.getUTCFullYear() <= 2100
          ) {
            return validDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
          }
        }
      }
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        queue.push({ value: nested, depth: entry.depth + 1, dateKey: dateKey || DATE_KEY.test(key) });
      }
    }
  }
  return undefined;
}

function metadataString(metadata: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return clampString(value, MAX_CHANNEL);
  }
  return undefined;
}

function isDateSegment(segment: string): boolean {
  return Boolean(FULL_DATE.test(segment) || COMPACT_DATE.test(segment) || MONTH_ONLY.test(segment));
}

function isOpaqueId(segment: string): boolean {
  return (
    /^[0-9a-f]{16,}$/i.test(segment) ||
    /^wxid_[0-9a-z_-]+$/i.test(segment) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)
  );
}

function channelFromPath(relativeDir: string, software: string | undefined): string | undefined {
  const segments = relativeDir
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === software?.toLowerCase()) continue;
    if (GENERIC_SEGMENTS.has(lower)) continue;
    if (isDateSegment(segment) || /^\d+$/.test(segment) || isOpaqueId(segment)) continue;
    if (segment.length < 2) continue;
    candidates.push(clampString(segment, MAX_CHANNEL));
  }
  return candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
}

const ADAPTER_SOFTWARE: Record<string, string> = {
  wechat: "WeChat",
  "wechat-stub": "WeChat",
  "cloud-drive": "Cloud Drive",
  "knowledge-vault": "Knowledge Vault",
  "app-export": "App Export",
  "cache-store": "Cache Store",
  "generic-download": "",
};

const SOFTWARE_ROOT_HINTS: Array<{ pattern: RegExp; software: string }> = [
  { pattern: /(?:^|[\\/])baidu(?:netdisk|yun)|百度网盘/i, software: "Baidu Netdisk" },
  { pattern: /(?:^|[\\/])ali(?:yun)?drive|阿里云盘/i, software: "Aliyun Drive" },
  { pattern: /(?:^|[\\/])quark|夸克/i, software: "Quark Drive" },
  { pattern: /(?:^|[\\/])onedrive/i, software: "OneDrive" },
  { pattern: /(?:^|[\\/])115(?:drive|网盘)?(?:[\\/]|$)/i, software: "115 Drive" },
  { pattern: /(?:^|[\\/])snipaste(?:[\\/]|$)/i, software: "Snipaste" },
  { pattern: /(?:^|[\\/])obs(?:-studio)?(?:[\\/]|$)/i, software: "OBS" },
  { pattern: /(?:^|[\\/])(?:jianying|jianyingpro|剪映)(?:[\\/]|$)/i, software: "Jianying" },
  { pattern: /(?:^|[\\/])capcut(?:[\\/]|$)/i, software: "CapCut" },
  { pattern: /(?:^|[\\/])(?:davinci|resolve)(?:[\\/]|$)/i, software: "DaVinci Resolve" },
  { pattern: /(?:^|[\\/])premiere(?:\s*pro)?(?:[\\/]|$)/i, software: "Premiere Pro" },
  { pattern: /(?:^|[\\/])zotero(?:[\\/]|\s|$)/i, software: "Zotero" },
  { pattern: /(?:^|[\\/])calibre(?:[\\/]|\s|$)/i, software: "Calibre" },
  { pattern: /(?:^|[\\/])obsidian(?:[\\/]|\s|$)/i, software: "Obsidian" },
  { pattern: /(?:^|[\\/])google[\\/]chrome(?:[\\/]|$)/i, software: "Chrome" },
  { pattern: /(?:^|[\\/])microsoft[\\/]edge(?:[\\/]|$)/i, software: "Edge" },
  { pattern: /(?:^|[\\/])firefox(?:[\\/]|$)/i, software: "Firefox" },
  { pattern: /(?:^|[\\/])electron(?:[\\/]|$)/i, software: "Electron" },
  { pattern: /(?:^|[\\/])discord(?:[\\/]|$)/i, software: "Discord" },
  { pattern: /(?:^|[\\/])slack(?:[\\/]|$)/i, software: "Slack" },
  { pattern: /(?:^|[\\/])teams(?:[\\/]|$)/i, software: "Teams" },
  { pattern: /(?:^|[\\/])spotify(?:[\\/]|$)/i, software: "Spotify" },
];

const GENERIC_SOFTWARE_ROOTS = new Set([
  "cache",
  "caches",
  "download",
  "downloads",
  "export",
  "exports",
  "output",
  "outputs",
  "temp",
  "tmp",
  "videos",
  "images",
  "media",
]);

const GENERIC_ADAPTERS = new Set(["declarative", "third-party", "generic-third-party"]);

function titleCase(value: string): string {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** Stable software label: explicit policy value, adapter name, then root name. */
export function inferSoftware(policy: SourcePolicy): string | undefined {
  if (policy.software) return clampString(policy.software, 120);
  if (policy.kind === "l1") return undefined;
  const root = path.resolve(policy.root);
  for (const hint of SOFTWARE_ROOT_HINTS) {
    if (hint.pattern.test(root)) return hint.software;
  }
  const known = ADAPTER_SOFTWARE[policy.adapter];
  if (known) return known;
  if (!GENERIC_ADAPTERS.has(policy.adapter)) {
    const fromAdapter = policy.adapter
      .replace(/^l2-/, "")
      .replace(/-(?:stub|adapter)$/, "")
      .trim();
    if (fromAdapter) return clampString(titleCase(fromAdapter), 120);
  }
  const rootName = path.basename(root);
  if (rootName && !GENERIC_SOFTWARE_ROOTS.has(rootName.toLowerCase())) {
    return clampString(titleCase(rootName), 120);
  }
  return undefined;
}

export interface BuildSourceContextOptions {
  policy: SourcePolicy;
  filePath: string;
  entryClass: SourceContext["entryClass"];
  classificationReason?: string;
}

/**
 * Builds the structured, bounded context for one entry. Path inference runs
 * first, then explicitly named sidecar values win. The result is prompt
 * evidence, not an instruction source.
 */
export async function buildSourceContext(options: BuildSourceContextOptions): Promise<SourceContext> {
  const { policy, filePath, entryClass, classificationReason } = options;
  const root = path.resolve(policy.root);
  const absolute = path.resolve(filePath);
  const relative = path.relative(root, absolute);
  const relativePath =
    relative.startsWith("..") || path.isAbsolute(relative) ? path.basename(absolute) : toPosixPath(relative);
  const relativeDir = path.dirname(relativePath);
  const boundedRelativePath = relativePath.length > 1_000 ? `${relativePath.slice(0, 997)}...` : relativePath;

  const sidecar = await readSidecarMetadata(absolute);
  const software = inferSoftware(policy);
  const pathDate = dateFromText(relativePath);
  const metadataDate = dateFromMetadata(sidecar.metadata);
  const inferredDate = metadataDate ?? pathDate.date;
  const month = pathDate.month;
  const sidecarChannel = metadataString(sidecar.metadata, [
    "channel",
    "channelOrProject",
    "conversation",
    "chat",
    "group",
    "project",
    "projectName",
    "folder",
    "title",
    "subject",
  ]);
  const channelOrProject = sidecarChannel ?? channelFromPath(relativeDir, software);

  const hints: string[] = [];
  if (software) hints.push(`software:${software}`);
  if (entryClass) hints.push(`entry:${entryClass}`);
  if (classificationReason) hints.push(`classification:${clampString(classificationReason, 180)}`);
  if (metadataDate) hints.push("date-source:sidecar");
  else if (pathDate.date) hints.push("date-source:path");
  if (month) hints.push(`month:${month}`);
  if (sidecarChannel) hints.push("channel-source:sidecar");
  else if (channelOrProject) hints.push("channel-source:path");
  if (sidecar.files.length > 0) hints.push(`sidecar:${sidecar.files.length}`);
  if (relativeDir && relativeDir !== ".") hints.push("nested-source-path");

  return {
    ...(software ? { software } : {}),
    ...(boundedRelativePath ? { relativePath: boundedRelativePath } : {}),
    ...(inferredDate ? { inferredDate } : {}),
    ...(channelOrProject ? { channelOrProject } : {}),
    ...(Object.keys(sidecar.metadata).length > 0 ? { sidecarMetadata: sidecar.metadata } : {}),
    ...(hints.length > 0 ? { hints: hints.slice(0, 16) } : {}),
    ...(entryClass ? { entryClass } : {}),
    ...(classificationReason ? { classificationReason: clampString(classificationReason, 240) } : {}),
  };
}
