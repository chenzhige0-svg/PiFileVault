import path from "node:path";

import type { SourcePolicy } from "@pifv/shared";

import { ThirdPartyBaseAdapter } from "./third-party-base.js";

/**
 * L2 stub for a WeChat-like cache tree. Real installations contain databases,
 * thumbnails, voice caches and avatars; those are noise for file management.
 * Business files are copied or indexed, never moved by default.
 */
export class WeChatStubAdapter extends ThirdPartyBaseAdapter {
  constructor(policy: SourcePolicy) {
    super({ ...policy, kind: "l2" });
  }

  override shouldIgnore(filePath: string): boolean {
    if (super.shouldIgnore(filePath)) return true;
    const segments = path
      .normalize(filePath)
      .split(path.sep)
      .map((segment) => segment.toLowerCase());
    return segments.some((segment) => ["cache", "thumb", "avatar", "emoji"].includes(segment));
  }
}
