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
 * Feishu / Lark desktop downloads:
 *
 *   <root>/<tenant>/<chat>/<file>
 *   <root>/<tenant>/File/YYYY-MM/<file>
 *   <root>/attachments/<chat>/<file>
 *
 * Feishu keeps renderer caches under Cache / GPUCache / sdk_storage next to
 * the attachment tree. Those subtrees, plus thumbnails and stickers, are
 * disposable cache; databases and app state are protected.
 */
export const FEISHU_ASSET_DIRS = new Set([
  "file",
  "files",
  "filestorage",
  "file_storage",
  "attachment",
  "attachments",
  "document",
  "documents",
  "docs",
  "download",
  "downloads",
  "收到的文件",
  "文件",
]);

const FEISHU_GENERIC = new Set(["feishu", "lark", "飞书", "user", "users"]);

export interface FeishuPathInfo {
  layout: "files" | "attachments" | "channel";
  tenant?: string;
  chat?: string;
  month?: string;
  asset: boolean;
}

export function feishuPathInfo(root: string, filePath: string): FeishuPathInfo {
  const segments = relativeDirectorySegments(root, filePath);
  const lower = segments.map((segment) => segment.toLowerCase());
  const month = monthFromSegments(segments);
  const asset = lower.some((segment) => FEISHU_ASSET_DIRS.has(segment));
  const tenant = firstClueSegment(segments, FEISHU_GENERIC);
  const chat = lastClueSegment(segments, FEISHU_GENERIC);
  const layout = lower.includes("attachments") ? "attachments" : asset ? "files" : "channel";
  return {
    layout,
    ...(tenant ? { tenant } : {}),
    ...(chat ? { chat } : {}),
    ...(month ? { month } : {}),
    asset,
  };
}

export class FeishuAdapter extends MessengerAdapter {
  constructor(policy: SourcePolicy) {
    super(policy, {
      ignoreNamePatterns: ["^lark.*\\.db$", "^feishu.*\\.db$", "^sdk.*\\.db$"],
      cacheDirNames: ["sdk_storage", "ttnet", "webcache", "gpucache", "filecache"],
      cacheNamePatterns: ["^lark_", "^feishu_", "^sdk_"],
    });
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = feishuPathInfo(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      `feishu-layout:${info.layout}`,
      ...(info.month ? [`feishu-month:${info.month}`] : []),
      ...(info.tenant ? [`feishu-tenant:${info.tenant}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "Feishu",
      ...(context.channelOrProject ? {} : info.chat ? { channelOrProject: info.chat } : {}),
      hints: [...new Set(hints)].slice(0, 22),
    };
  }
}

/** Human-readable default layouts for presets, docs and diagnostics. */
export const FEISHU_DEFAULT_LAYOUTS = [
  `${path.join("<root>", "<tenant>", "<chat>", "<file>")}`,
  `${path.join("<root>", "<tenant>", "File", "YYYY-MM", "<file>")}`,
  `${path.join("<root>", "attachments", "<chat>", "<file>")}`,
].map(toPosixPath);
