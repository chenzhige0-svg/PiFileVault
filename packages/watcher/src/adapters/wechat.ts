import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

/**
 * WeChat keeps user files under a month bucket, not under a conversation
 * folder. Everything outside that bucket is cache, thumbnail, avatar, emoji,
 * database or an application asset and must never be archived as user content.
 *
 *   3.x  <root>/<wxid>/FileStorage/File/YYYY-MM/<file>
 *   4.x  <root>/<wxid>/msg/file/YYYY-MM/<file>
 *
 * The root may also already point at `FileStorage`, `FileStorage/File`, or one
 * account directory, so the matcher checks every suffix position.
 */
const WECHAT_ASSET_PATH =
  /(?:^|\/)(?:FileStorage\/File|msg\/file|File)\/\d{4}(?:-\d{2})?(?:\/|$)|^\d{4}(?:-\d{2})?(?:\/|$)/i;

export interface WeChatPathInfo {
  layout: "3.x" | "4.x";
  month?: string;
  asset: boolean;
}

export function wechatPathInfo(root: string, filePath: string): WeChatPathInfo {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  const normalized = relative.startsWith("..") ? toPosixPath(filePath) : relative;
  const month = /(?:^|\/)(\d{4}-\d{2})(?:\/|$)/.exec(normalized)?.[1];
  const layout: "3.x" | "4.x" = /(?:^|\/)(?:xwechat_files|msg\/file)(?:\/|$)/i.test(normalized)
    ? "4.x"
    : "3.x";
  return {
    layout,
    ...(month ? { month } : {}),
    asset: WECHAT_ASSET_PATH.test(normalized),
  };
}

export class WeChatAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2" },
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
          ".tmp",
          ".lock",
          ".crc",
          ".mmkv",
          ".kvdb",
          ".material",
        ],
        ignoreNamePatterns: ["^~\\$", "^\\.", "^message_.*\\.db$", "^msg_.*\\.db$"],
        ignoreDirNames: [
          "db_storage",
          "backup",
          "config",
          "crash",
          "log",
          "logs",
          "all_users",
          "apm_record",
          "business",
          "login",
          "sqlite",
          "migrate",
        ],
        cacheExtensions: [".thumb", ".thumbnail"],
        cacheDirNames: [
          "thumb",
          "thumbs",
          "thumbnail",
          "thumbnails",
          "avatar",
          "avatars",
          "emoji",
          "cache",
          "caches",
          "image",
          "images",
          "video",
          "videos",
          "voice",
          "voices",
          "audio",
          "audios",
          "attach",
          "attachment",
          "attachments",
          "msgattach",
          "head_imgs",
          "sns",
          "favorite",
          "favorites",
          "web",
          "xplugin",
          "update",
          "updates",
          "upgrade",
          "upgrades",
          "patch",
          "patches",
        ],
        cacheNamePatterns: ["^thumb", "^avatar", "^emoji", "^msg_", "^voice_", "^sns_"],
      },
    );
  }

  override classifyEntry(filePath: string) {
    // `super` owns the protected set (databases, config, temp files). Its
    // asset/cache answer is intentionally discarded: for WeChat only the
    // month-bucketed FileStorage path is an asset.
    const base = super.classifyEntry(filePath);
    if (base.kind === "protected") return base;
    const info = wechatPathInfo(this.policy.root, filePath);
    if (info.asset) {
      return {
        kind: "asset" as const,
        reason: `WeChat ${info.layout} FileStorage/File ${info.month ?? "YYYY-MM"} asset`,
      };
    }
    return {
      kind: "cache" as const,
      reason: "outside WeChat FileStorage/File/YYYY-MM or msg/file/YYYY-MM asset root",
    };
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = wechatPathInfo(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      `wechat-layout:${info.layout}`,
      ...(info.month ? [`wechat-month:${info.month}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "WeChat",
      hints: [...new Set(hints)].slice(0, 20),
    };
  }
}

/** Backwards-compatible alias for the first L2 stub. */
export class WeChatStubAdapter extends WeChatAdapter {}
