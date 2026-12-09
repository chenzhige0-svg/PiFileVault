import path from "node:path";

import { toPosixPath, type SourcePolicy } from "@pifv/shared";

import { ThirdPartyBaseAdapter } from "./third-party-base.js";
import type { AdapterDefaults } from "./base.js";

const DATE_SEGMENT = /^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/;
const OPAQUE_SEGMENT = /^[0-9a-f]{8,}(?:-[0-9a-f-]+)?$/i;

/** Disposable subtrees shared by DingTalk, Feishu/Lark and QQ. */
export const MESSENGER_CACHE_DIRS = [
  "filecache",
  "file_cache",
  "pic",
  "pics",
  "picture",
  "pictures",
  "ptt",
  "sns",
  "sticker",
  "stickers",
  "webcache",
  "sdk_storage",
  "ttnet",
  "gpucache",
  "dawncache",
  "shader_cache",
  "code cache",
  "blob_storage",
  "emoji",
  "emojis",
  "表情",
  "图片",
  "视频",
  "语音",
];

/** Application state that must never be archived, indexed or staged. */
export const MESSENGER_PROTECTED_DIRS = [
  "config",
  "configs",
  "db",
  "database",
  "databases",
  "db_storage",
  "nt_db",
  "indexeddb",
  "local storage",
  "session storage",
  "service worker",
];

export const MESSENGER_CACHE_EXTENSIONS = [
  ".thumb",
  ".thumbnail",
  ".crdownload",
  ".downloading",
  ".part",
  ".partial",
  ".download",
];

export const MESSENGER_IGNORE_EXTENSIONS = [
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite-shm",
  ".sqlite-wal",
  ".sqlite3",
  ".ini",
  ".tmp",
  ".lock",
];

export const MESSENGER_GENERIC_SEGMENTS = new Set([
  "file",
  "files",
  "filestorage",
  "file_storage",
  "filerecv",
  "file_recv",
  "received files",
  "收到的文件",
  "document",
  "documents",
  "docs",
  "attachment",
  "attachments",
  "download",
  "downloads",
  "msg",
  "message",
  "messages",
  "c2c",
  "group",
  "groups",
  "nt_qq",
  "nt_data",
  "data",
  "user",
  "users",
  "account",
  "accounts",
  "temp",
  "tmp",
  "cache",
  "caches",
  "log",
  "logs",
  "update",
  "updates",
  "upgrade",
  "upgrades",
  "installer",
  "installers",
  "image",
  "images",
  "img",
  "video",
  "videos",
  "voice",
  "voices",
  "audio",
  "audios",
  "media",
  "avatar",
  "avatars",
  "thumb",
  "thumbs",
  "thumbnail",
  "thumbnails",
  "emoji",
  "emojis",
  "sns",
  "ptt",
  "pic",
  "pics",
]);

/** POSIX-normalized directory segments below the source root, file excluded. */
export function relativeDirectorySegments(root: string, filePath: string): string[] {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  if (relative.startsWith("..")) return [];
  return relative.split("/").filter(Boolean).slice(0, -1);
}

/** Month bucket such as `2026-01` or `202601`, normalized to `YYYY-MM`. */
export function monthFromSegments(segments: readonly string[]): string | undefined {
  for (const segment of segments) {
    const dashed = /^(?:19|20)\d{2}[-_.](\d{1,2})$/.exec(segment);
    if (dashed?.[1]) {
      const month = Number(dashed[1]);
      if (month >= 1 && month <= 12) {
        return `${segment.slice(0, 4)}-${String(month).padStart(2, "0")}`;
      }
    }
    const compact = /^(?:19|20)\d{2}(\d{2})$/.exec(segment);
    if (compact?.[1]) {
      const month = Number(compact[1]);
      if (month >= 1 && month <= 12) {
        return `${segment.slice(0, 4)}-${String(month).padStart(2, "0")}`;
      }
    }
  }
  return undefined;
}

export function isDateOrOpaqueSegment(segment: string): boolean {
  return DATE_SEGMENT.test(segment) || /^\d+$/.test(segment) || OPAQUE_SEGMENT.test(segment);
}

export function firstClueSegment(
  segments: readonly string[],
  extraSkip: ReadonlySet<string> = new Set(),
): string | undefined {
  for (const segment of segments) {
    const trimmed = segment.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || trimmed.startsWith(".")) continue;
    if (MESSENGER_GENERIC_SEGMENTS.has(lower) || extraSkip.has(lower)) continue;
    if (isDateOrOpaqueSegment(trimmed)) continue;
    return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
  }
  return undefined;
}

export function lastClueSegment(
  segments: readonly string[],
  extraSkip: ReadonlySet<string> = new Set(),
): string | undefined {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (!segment) continue;
    const trimmed = segment.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || trimmed.startsWith(".")) continue;
    if (MESSENGER_GENERIC_SEGMENTS.has(lower) || extraSkip.has(lower)) continue;
    if (isDateOrOpaqueSegment(trimmed)) continue;
    return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
  }
  return undefined;
}

/**
 * Messaging apps mix user attachments with renderer caches in one tree.
 * The base class owns the shared noise rules; subclasses add the layout
 * matchers and clue extraction for their software.
 */
export abstract class MessengerAdapter extends ThirdPartyBaseAdapter {
  protected constructor(policy: SourcePolicy, defaults: AdapterDefaults = {}) {
    super(
      { ...policy, kind: "l2", role: policy.role === "cache" ? "cache" : "mixed" },
      {
        ignoreExtensions: [...MESSENGER_IGNORE_EXTENSIONS, ...(defaults.ignoreExtensions ?? [])],
        ignoreNamePatterns: ["^~\\$", "^\\.", ...(defaults.ignoreNamePatterns ?? [])],
        ignoreDirNames: [...MESSENGER_PROTECTED_DIRS, ...(defaults.ignoreDirNames ?? [])],
        cacheExtensions: [...MESSENGER_CACHE_EXTENSIONS, ...(defaults.cacheExtensions ?? [])],
        cacheDirNames: [...MESSENGER_CACHE_DIRS, ...(defaults.cacheDirNames ?? [])],
        cacheNamePatterns: ["^thumb", "^avatar", "^emoji", ...(defaults.cacheNamePatterns ?? [])],
      },
    );
  }
}
