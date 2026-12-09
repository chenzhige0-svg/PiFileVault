import { readdir } from "node:fs/promises";
import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

const PLATFORMS: Array<{ match: RegExp; label: string }> = [
  { match: /^bilibili$/i, label: "bilibili" },
  { match: /^youtube$/i, label: "youtube" },
  { match: /^douyin$/i, label: "douyin" },
  { match: /^tiktok$/i, label: "tiktok" },
  { match: /^xiaohongshu$/i, label: "xiaohongshu" },
  { match: /^weibo$/i, label: "weibo" },
  { match: /^(?:twitter|x)$/i, label: "twitter" },
  { match: /^instagram$/i, label: "instagram" },
  { match: /^vimeo$/i, label: "vimeo" },
  { match: /^soundcloud$/i, label: "soundcloud" },
];

const SIDECAR_EXTENSIONS = new Set([".srt", ".vtt", ".description", ".info.json"]);

const GENERIC_SEGMENTS = new Set([
  "downloads",
  "download",
  "videos",
  "video",
  "audio",
  "media",
  "output",
  "outputs",
  "archive",
  "library",
]);

function platformFromSegments(segments: readonly string[]): string | undefined {
  for (const segment of segments) {
    const platform = PLATFORMS.find((entry) => entry.match.test(segment));
    if (platform) return platform.label;
  }
  return undefined;
}

function channelFromSegments(segments: readonly string[], platform: string | undefined): string | undefined {
  if (!platform) return undefined;
  const platformIndex = segments.findIndex((segment) => segment.toLowerCase() === platform);
  for (let index = platformIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index]?.trim();
    if (!segment) continue;
    if (GENERIC_SEGMENTS.has(segment.toLowerCase())) continue;
    if (/^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/.test(segment)) continue;
    return segment.length > 160 ? `${segment.slice(0, 157)}...` : segment;
  }
  return undefined;
}

export interface MediaDownloaderPathInfo {
  platform?: string;
  channel?: string;
}

export function mediaDownloaderPathInfo(root: string, filePath: string): MediaDownloaderPathInfo {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  const segments = relative.startsWith("..") ? [] : relative.split("/").filter(Boolean).slice(0, -1);
  const platform = platformFromSegments(segments);
  const channel = channelFromSegments(segments, platform);
  return {
    ...(platform ? { platform } : {}),
    ...(channel ? { channel } : {}),
  };
}

async function siblingSidecars(filePath: string): Promise<string[]> {
  const directory = path.dirname(filePath);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const stem = path.basename(filePath, path.extname(filePath));
  return names
    .filter((name) => {
      if (name === path.basename(filePath)) return false;
      if (!name.startsWith(stem)) return false;
      const lower = name.toLowerCase();
      return [...SIDECAR_EXTENSIONS].some((extension) => lower.endsWith(extension));
    })
    .slice(0, 8)
    .map((name) => path.join(directory, name));
}

/**
 * yt-dlp / Stacher download trees. Platform folders are intentionally the
 * top-level project clue (`youtube`, `bilibili`, ...); `.info.json` and
 * subtitle siblings stay with the asset as evidence.
 *
 * Cookies, archive/config state and partial download markers are protected:
 * they never reach the archive queue, the prompt or the ledger.
 */
export class MediaDownloaderAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: "asset" },
      {
        ignoreExtensions: [
          ".part",
          ".ytdl",
          ".aria2",
          ".temp",
          ".log",
          ".cmd",
          ".cookies",
          ".tmp",
          ".lock",
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
        ],
        ignoreNamePatterns: [
          "^~\\$",
          "^\\.",
          "cookies?",
          "^youtube-dl\\.conf$",
          "^yt-dlp\\.conf$",
          "^\\.gitkeep$",
          "^\\.archive$",
        ],
        ignoreDirNames: ["cookies", "cookie", ".archive", ".tmp", "config", "scripts", ".git"],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = mediaDownloaderPathInfo(this.policy.root, filePath);
    const sidecars = await siblingSidecars(filePath);
    const hints = [
      ...(context.hints ?? []),
      "media-downloader",
      "downloader:yt-dlp",
      ...(info.platform ? [`platform:${info.platform}`] : []),
      ...(info.channel ? [`media-channel:${info.channel}`] : []),
      ...(sidecars.some((entry) => entry.endsWith(".info.json")) ? ["media-sidecar:info"] : []),
      ...(sidecars.some((entry) => /\.(?:srt|vtt)$/i.test(entry)) ? ["media-sidecar:subtitle"] : []),
    ];
    return {
      ...context,
      software: context.software ?? "Media Downloader",
      ...(info.platform ? { channelOrProject: info.platform } : {}),
      ...(sidecars.length > 0
        ? { companionFiles: [...new Set([...(context.companionFiles ?? []), ...sidecars])].slice(0, 8) }
        : {}),
      hints: [...new Set(hints)].slice(0, 20),
    };
  }
}

/** Human-readable default layout for presets, docs and diagnostics. */
export const MEDIA_DOWNLOADER_DEFAULT_LAYOUT = toPosixPath(
  path.join("<root>", "<platform>", "<channel-or-playlist>", "<title>.mp4"),
);
