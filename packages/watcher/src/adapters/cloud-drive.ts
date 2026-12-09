import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

const GENERIC_PROJECT_SEGMENTS = new Set([
  "download",
  "downloads",
  "file",
  "files",
  "document",
  "documents",
  "docs",
  "data",
  "content",
  "assets",
  "asset",
  "media",
  "video",
  "videos",
  "image",
  "images",
  "audio",
  "photos",
  "pictures",
  "export",
  "exports",
  "output",
  "outputs",
  "render",
  "renders",
  "temp",
  "tmp",
  "incomplete",
  "recycle",
  "trash",
  "新建文件夹",
  "下载",
  "资料",
  "文件",
  "我的文件",
]);

const DATE_SEGMENT = /^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/;
const OPAQUE_SEGMENT = /^[0-9a-f]{16,}$/i;

function meaningfulProjectSegment(segments: string[]): string | undefined {
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed.startsWith(".")) continue;
    if (GENERIC_PROJECT_SEGMENTS.has(trimmed.toLowerCase())) continue;
    if (DATE_SEGMENT.test(trimmed) || /^\d+$/.test(trimmed) || OPAQUE_SEGMENT.test(trimmed)) continue;
    return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
  }
  return undefined;
}

/**
 * Uses the first meaningful folder below the download root as the project
 * clue. Year buckets, generic `Downloads`/`output` folders and opaque hashes
 * are skipped so `2026/ProjectA/docs/file.pdf` still reports `ProjectA`.
 */
export function cloudProjectGroup(root: string, filePath: string): string | undefined {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  const segments = relative.startsWith("..") ? [] : relative.split("/").filter(Boolean);
  return meaningfulProjectSegment(segments.slice(0, -1));
}

function relativeDirectory(root: string, filePath: string): string | undefined {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  if (relative.startsWith("..")) return undefined;
  const directory = relative.split("/").slice(0, -1).join("/");
  return directory || undefined;
}

/**
 * Baidu Netdisk / Aliyun Drive / Quark and similar download roots. These are
 * user assets, not disposable caches, so the adapter defaults to role=asset
 * and lifecycle-archive: recent files stay in place, cold files are copied.
 *
 * The top source folder is kept as the project clue in `channelOrProject` and
 * as a hint; the router still sees the full relative path.
 */
export class CloudDriveAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: policy.role === "cache" ? "cache" : "asset" },
      {
        ignoreExtensions: [
          ".downloading",
          ".download",
          ".part",
          ".crdownload",
          ".qkdownload",
          ".aria2",
          ".td",
          ".xltd",
          ".baiduyun.p.downloading",
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
          ".ini",
          ".tmp",
          ".lock",
          ".log",
          ".cfg",
        ],
        ignoreNamePatterns: [
          "^~\\$",
          "^\\.",
          "^desktop\\.ini$",
          "^thumbs\\.db$",
          ".*\\.baiduyun\\.p\\.downloading$",
          ".*\\.qkdownload$",
          ".*\\.downloading$",
          // OneDrive sync internals and shortcuts are never user documents.
          "^Personal Vault.*\\.lnk$",
          ".*\\.lnk$",
          "^\\.849C",
        ],
        ignoreDirNames: [
          "$recycle.bin",
          "system volume information",
          ".trash",
          ".cache",
          "cache",
          "caches",
          "temp",
          "tmp",
          "incomplete",
          ".incomplete",
          ".baidu",
          ".pan",
          ".thumbnails",
          "recycle",
          "recycler",
        ],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const project = cloudProjectGroup(this.policy.root, filePath);
    const relativeDir = relativeDirectory(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      "cloud-drive:archive",
      ...(project ? [`cloud-project:${project}`] : []),
      ...(relativeDir && relativeDir !== project ? [`cloud-folder:${relativeDir.slice(0, 180)}`] : []),
    ];
    return {
      ...context,
      ...(project ? { channelOrProject: project } : {}),
      hints: [...new Set(hints)].slice(0, 20),
    };
  }
}
