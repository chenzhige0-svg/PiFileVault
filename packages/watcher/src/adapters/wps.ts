import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

const WPS_ASSET_EXTENSIONS = new Set([
  ".wps",
  ".et",
  ".dps",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".pdf",
  ".ofd",
  ".txt",
  ".md",
  ".rtf",
  ".csv",
]);

const WPS_GENERIC_SEGMENTS = new Set([
  "office6",
  "backup",
  "wps cloud files",
  "kingsoftdata",
  "documents",
  "document",
  "files",
  "file",
  "data",
  "users",
  "user",
  "profile",
  "profiles",
  "account",
  "accounts",
  "recent",
  "autosave",
  "temp",
  "tmp",
]);

const DATE_SEGMENT = /^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/;
const OPAQUE_SEGMENT = /^[0-9a-f]{16,}$/i;

export type WpsLayout = "backup" | "cloud" | "data" | "other";

export interface WpsPathInfo {
  layout: WpsLayout;
  project?: string;
}

function wpsProject(relativeDir: string): string | undefined {
  const segments = relativeDir
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (!segment) continue;
    if (WPS_GENERIC_SEGMENTS.has(segment.toLowerCase())) continue;
    if (DATE_SEGMENT.test(segment) || /^\d+$/.test(segment) || OPAQUE_SEGMENT.test(segment)) continue;
    return segment.length > 160 ? `${segment.slice(0, 157)}...` : segment;
  }
  return undefined;
}

export function wpsPathInfo(root: string, filePath: string): WpsPathInfo {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  const normalized = relative.startsWith("..") ? toPosixPath(filePath) : relative;
  const lower = normalized.toLowerCase();
  const project = wpsProject(path.posix.dirname(normalized));
  const layout: WpsLayout = /(?:^|\/)office6\/backup(?:\/|$)/.test(lower)
    ? "backup"
    : /(?:^|\/)(?:wps cloud files|kingsoftdata)(?:\/|$)/.test(lower)
      ? "cloud"
      : /(?:^|\/)userdata(?:\/|$)/.test(lower)
        ? "data"
        : "other";
  return { layout, ...(project ? { project } : {}) };
}

/**
 * WPS Office keeps local autosave/backup documents under `office6/backup`,
 * cloud documents under `WPS Cloud Files`, and account/session state under
 * `KingsoftData`, `kaccountsdk`, `kdynsdk`, `nse` and `userdata`. Only office
 * documents are user assets; logs, photo caches and offline preview files are
 * cache; SDK/config/database files are protected and never leave the root.
 */
export class WpsAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: policy.role === "cache" ? "cache" : "mixed" },
      {
        ignoreExtensions: [
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
          ".sqlite-shm",
          ".sqlite-wal",
          ".sqlite3",
          ".ini",
          ".lock",
          ".tmp",
        ],
        ignoreNamePatterns: ["^~\\$", "^\\.", "^thumbs\\.db$", "^desktop\\.ini$"],
        ignoreDirNames: ["kaccountsdk", "kdynsdk", "nse", "config", "userdata"],
        cacheExtensions: [".klog", ".klogz", ".info"],
        cacheDirNames: ["offlinelog", "personalofflinecache", "wpsphoto+", "cache", "logs"],
        cacheNamePatterns: ["^thumb", "^wpsphoto", "\\.klogz?$"],
      },
    );
  }

  override classifyEntry(filePath: string) {
    const base = super.classifyEntry(filePath);
    if (base.kind !== "asset") return base;
    const extension = path.extname(filePath).toLowerCase();
    if (WPS_ASSET_EXTENSIONS.has(extension)) return base;
    return {
      kind: "cache" as const,
      reason: `WPS support file outside document extensions (${extension || "no extension"})`,
    };
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = wpsPathInfo(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      "wps",
      `wps-layout:${info.layout}`,
      ...(info.project ? [`wps-project:${info.project}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "WPS Office",
      ...(info.project ? { channelOrProject: info.project } : {}),
      hints: [...new Set(hints)].slice(0, 20),
    };
  }
}

/** Human-readable default layouts for presets, docs and diagnostics. */
export const WPS_DEFAULT_LAYOUTS = [
  "<root>/office6/backup/<date>/<document>",
  "<root>/WPS Cloud Files/<team>/<document>",
  "<root>/KingsoftData/<document>",
].map(toPosixPath);
