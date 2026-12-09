import type { SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter, type AdapterDefaults } from "./base.js";

/**
 * Shared behaviour for L2 adapters. Third-party stores are treated as
 * read-mostly: the default strategy is copy/index-only, and cache/database
 * noise is filtered before it reaches the pipeline.
 */
export abstract class ThirdPartyBaseAdapter extends BaseSourceAdapter {
  protected constructor(policy: SourcePolicy, defaults: AdapterDefaults = {}) {
    super(policy, {
      ignoreExtensions: [
        ".db",
        ".db-shm",
        ".db-wal",
        ".ini",
        ".tmp",
        ".lock",
        ...(defaults.ignoreExtensions ?? []),
      ],
      ignoreNamePatterns: [
        "^~\\$",
        "^\\.",
        "^_cache",
        "^cache_",
        ...(defaults.ignoreNamePatterns ?? []),
      ],
      cacheExtensions: [".thumb", ".thumbnail", ".log", ...(defaults.cacheExtensions ?? [])],
      cacheDirNames: [
        "cache",
        "caches",
        "thumb",
        "thumbs",
        "thumbnail",
        "thumbnails",
        "avatar",
        "avatars",
        "emoji",
        "log",
        "logs",
        "temp",
        "tmp",
        // Third-party caches commonly keep disposable media and update
        // payloads in these trees; assets such as FileStorage stay separate.
        "image",
        "images",
        "img",
        "video",
        "videos",
        "voice",
        "voices",
        "audio",
        "media",
        "update",
        "updates",
        "upgrade",
        "upgrades",
        "patch",
        "patches",
        "installer",
        "installers",
        ...(defaults.cacheDirNames ?? []),
      ],
      cacheNamePatterns: ["^thumb", "^avatar", "^emoji", ...(defaults.cacheNamePatterns ?? [])],
      ...(defaults.ignoreDirNames ? { ignoreDirNames: defaults.ignoreDirNames } : {}),
    });
  }
}

/**
 * Config-driven L2 adapter for third-party software caches (QQ, DingTalk,
 * Feishu, cloud drives, etc.) declared directly in `config/sources.yaml`
 * without editing TypeScript code.
 */
export class DeclarativeThirdPartyAdapter extends ThirdPartyBaseAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2" },
      {
        // Cache subtrees stay observable for lifecycle-archive. Config-level
        // ignoreDirNames/ignorePathPatterns remain the explicit protected set.
        ignoreDirNames: [],
      },
    );
  }
}
