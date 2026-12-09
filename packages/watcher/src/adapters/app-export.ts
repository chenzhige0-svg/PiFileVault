import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

const GENERIC_EXPORT_SEGMENTS = new Set([
  "cache",
  "caches",
  "capture",
  "captures",
  "draft",
  "drafts",
  "export",
  "exports",
  "final",
  "image",
  "images",
  "media",
  "output",
  "outputs",
  "project",
  "projects",
  "record",
  "records",
  "recording",
  "recordings",
  "render",
  "renders",
  "screen",
  "screens",
  "screenshot",
  "screenshots",
  "temp",
  "tmp",
  "video",
  "videos",
  "work",
  "workspace",
]);

const APP_MARKERS: Array<{ pattern: RegExp; software: string }> = [
  { pattern: /(?:^|[\\/])screen recordings(?:[\\/]|$)/i, software: "Screen Recordings" },
  { pattern: /(?:^|[\\/])screenshots?(?:[\\/]|$)/i, software: "Windows Screenshots" },
  { pattern: /(?:^|[\\/])captures?(?:[\\/]|$)/i, software: "Screen Captures" },
  { pattern: /(?:^|[\\/])snipaste(?:[\\/]|$)/i, software: "Snipaste" },
  { pattern: /(?:^|[\\/])obs(?:-studio)?(?:[\\/]|$)/i, software: "OBS" },
  { pattern: /(?:^|[\\/])(?:jianying|jianyingpro|剪映)(?:[\\/]|$)/i, software: "Jianying" },
  { pattern: /(?:^|[\\/])capcut(?:[\\/]|$)/i, software: "CapCut" },
  { pattern: /(?:^|[\\/])(?:davinci|resolve)(?:[\\/]|$)/i, software: "DaVinci Resolve" },
  { pattern: /(?:^|[\\/])premiere(?:\s*pro)?(?:[\\/]|$)/i, software: "Premiere Pro" },
  { pattern: /(?:^|[\\/])after\s*effects(?:[\\/]|$)/i, software: "After Effects" },
  { pattern: /(?:^|[\\/])photoshop(?:[\\/]|$)/i, software: "Photoshop" },
  { pattern: /(?:^|[\\/])camtasia(?:[\\/]|$)/i, software: "Camtasia" },
  { pattern: /(?:^|[\\/])(?:screenpal|screencast-o-matic)(?:[\\/]|$)/i, software: "ScreenPal" },
  { pattern: /(?:^|[\\/])bandicam(?:[\\/]|$)/i, software: "Bandicam" },
  { pattern: /(?:^|[\\/])sharex(?:[\\/]|$)/i, software: "ShareX" },
];

const DATE_SEGMENT = /^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/;
const OPAQUE_SEGMENT = /^[0-9a-f]{16,}$/i;
const LOW_INFORMATION_NAME =
  /^(?:screenshot|screen[\s_-]*shot|capture|recording|录屏|截图|未命名|untitled|img|dsc|vid)[\s_\-.()0-9]*$/i;

const GENERIC_EXPORT_ROOTS = new Set([
  "app-export",
  "capture",
  "captures",
  "export",
  "exports",
  "media",
  "output",
  "outputs",
  "recording",
  "recordings",
  "screenshot",
  "screenshots",
  "temp",
  "tmp",
  "video",
  "videos",
]);

export function appExportSoftware(policy: SourcePolicy, filePath?: string): string | undefined {
  if (policy.software) return policy.software;
  const haystack = `${policy.root}${filePath ? `/${toPosixPath(filePath)}` : ""}`;
  for (const marker of APP_MARKERS) {
    if (marker.pattern.test(haystack)) return marker.software;
  }
  const root = path.resolve(policy.root);
  const rootName = path.basename(root).trim();
  if (
    rootName &&
    rootName !== "." &&
    rootName !== path.parse(root).root &&
    !GENERIC_EXPORT_ROOTS.has(rootName.toLowerCase())
  ) {
    return rootName.length > 120 ? `${rootName.slice(0, 117)}...` : rootName;
  }
  return undefined;
}

/**
 * Picks the project folder nearest the file, skipping export/output and app
 * container names. `JianyingPro/Projects/BrandX/export.mp4` -> `BrandX`.
 */
export function appExportProject(root: string, filePath: string): string | undefined {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  if (relative.startsWith("..")) return undefined;
  const segments = relative.split("/").filter(Boolean).slice(0, -1);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]?.trim();
    if (!segment) continue;
    if (GENERIC_EXPORT_SEGMENTS.has(segment.toLowerCase())) continue;
    if (DATE_SEGMENT.test(segment) || /^\d+$/.test(segment) || OPAQUE_SEGMENT.test(segment)) continue;
    if (APP_MARKERS.some((marker) => marker.pattern.test(`/${segment}`))) continue;
    return segment.length > 160 ? `${segment.slice(0, 157)}...` : segment;
  }
  return undefined;
}

/**
 * Snipaste / OBS / Jianying and similar creative exports. The source folder is
 * a project container; the adapter reads name-adjacent JSON sidecars (the
 * generic context reader) and lifts the project folder into the prompt and the
 * ledger index. Semantic renaming itself stays in the router, which only
 * touches low-information names.
 */
export class AppExportAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: "asset" },
      {
        ignoreExtensions: [
          ".tmp",
          ".part",
          ".crdownload",
          ".download",
          ".log",
          ".db",
          ".db-shm",
          ".db-wal",
          ".ini",
          ".lock",
        ],
        ignoreNamePatterns: ["^~\\$", "^\\.", "^thumbs\\.db$", "^desktop\\.ini$"],
        ignoreDirNames: [
          "cache",
          "caches",
          "code cache",
          "cacheddata",
          "crashpad",
          "gpucache",
          "logs",
          "node_modules",
          "temp",
          "tmp",
          ".cache",
          ".git",
        ],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const software = appExportSoftware(this.policy, filePath);
    const project = appExportProject(this.policy.root, filePath);
    const lowInformation = LOW_INFORMATION_NAME.test(path.basename(filePath, path.extname(filePath)));
    const hints = [
      ...(context.hints ?? []),
      "app-export",
      ...(software ? [`app-software:${software}`] : []),
      ...(project ? [`project:${project}`] : []),
      ...(lowInformation ? ["app-export:low-information-name"] : []),
    ];
    return {
      ...context,
      ...(software ? { software } : {}),
      ...(project ? { channelOrProject: project } : {}),
      hints: [...new Set(hints)].slice(0, 20),
    };
  }
}
