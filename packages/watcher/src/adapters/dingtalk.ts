import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import {
  MessengerAdapter,
  firstClueSegment,
  lastClueSegment,
  monthFromSegments,
  relativeDirectorySegments,
} from "./messenger-base.js";

/**
 * DingTalk desktop layouts seen in the wild:
 *
 *   <root>/<account>/File/YYYY-MM/<file>          (received documents)
 *   <root>/<account>/YYYY-MM/<file>               (flat month buckets)
 *   <root>/DingTalk Files/<org>/<chat>/<file>     (saved team files)
 *
 * Only the document subtrees are user assets. Image / Video / Voice / Emoji /
 * Cache / Update stay cache, and config/database state is protected.
 */
export const DINGTALK_ASSET_DIRS = new Set([
  "file",
  "files",
  "filestorage",
  "file_storage",
  "document",
  "documents",
  "docfile",
  "docfiles",
  "received files",
  "收到的文件",
]);

const DINGTALK_GENERIC = new Set(["dingtalk", "dingtalk files", "钉钉", "user", "users"]);

export interface DingTalkPathInfo {
  layout: "files" | "month" | "channel";
  account?: string;
  channel?: string;
  month?: string;
  asset: boolean;
}

export function dingtalkPathInfo(root: string, filePath: string): DingTalkPathInfo {
  const segments = relativeDirectorySegments(root, filePath);
  const lower = segments.map((segment) => segment.toLowerCase());
  const month = monthFromSegments(segments);
  const asset = lower.some((segment) => DINGTALK_ASSET_DIRS.has(segment));
  const account = firstClueSegment(segments, DINGTALK_GENERIC);
  const channel = lastClueSegment(segments, DINGTALK_GENERIC);
  return {
    layout: asset ? "files" : month ? "month" : "channel",
    ...(account ? { account } : {}),
    ...(channel ? { channel } : {}),
    ...(month ? { month } : {}),
    asset,
  };
}

export class DingTalkAdapter extends MessengerAdapter {
  constructor(policy: SourcePolicy) {
    super(policy, {
      ignoreNamePatterns: ["^dingtalk.*\\.db$", "^message_.*\\.db$"],
      cacheDirNames: ["filecache", "image", "video", "voice", "audio", "media"],
      cacheNamePatterns: ["^dd_", "^dingtalk_", "^msg_"],
    });
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = dingtalkPathInfo(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      `dingtalk-layout:${info.layout}`,
      ...(info.month ? [`dingtalk-month:${info.month}`] : []),
      ...(info.account ? [`dingtalk-account:${info.account}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "DingTalk",
      ...(context.channelOrProject ? {} : info.channel ? { channelOrProject: info.channel } : {}),
      hints: [...new Set(hints)].slice(0, 22),
    };
  }
}

/** Human-readable default layout used by presets, docs and diagnostics. */
export const DINGTALK_DEFAULT_LAYOUTS = [
  `${path.join("<root>", "<account>", "File", "YYYY-MM", "<file>")}`,
  `${path.join("<root>", "<account>", "YYYY-MM", "<file>")}`,
  `${path.join("<root>", "DingTalk Files", "<org>", "<chat>", "<file>")}`,
].map(toPosixPath);
