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
 * QQ desktop layouts:
 *
 *   classic: <root>/<qq>/FileRecv/YYYY-MM/<file>
 *   classic: <root>/<qq>/Image/C2C/<group>/<file>
 *   NT:      <root>/<qq>/nt_qq/nt_data/File/<group>/<file>
 *
 * `FileRecv` / `File` are user documents. Pic / Image / Video / Ptt / Emoji
 * are chat caches; `nt_db` and config folders are protected.
 */
export const QQ_ASSET_DIRS = new Set([
  "filerecv",
  "file_recv",
  "file",
  "files",
  "filestorage",
  "file_storage",
  "received files",
  "收到的文件",
]);

const QQ_GENERIC = new Set(["tencent files", "tencent", "qq", "user", "users"]);

export interface QQPathInfo {
  layout: "nt" | "classic";
  account?: string;
  group?: string;
  month?: string;
  asset: boolean;
}

function qqAccount(segments: readonly string[]): string | undefined {
  return segments.find((segment) => /^\d{5,12}$/.test(segment));
}

function qqGroup(segments: readonly string[]): string | undefined {
  const marker = segments.findIndex((segment) => /^(?:group|groups|群)$/i.test(segment));
  if (marker >= 0) {
    for (let index = marker + 1; index < segments.length; index += 1) {
      const candidate = segments[index]?.trim();
      if (!candidate || candidate.startsWith(".")) continue;
      if (/^(?:image|images|pic|pics|video|videos|ptt|audio|file|files)$/i.test(candidate)) continue;
      if (/^\d{4}(?:[-_.]\d{1,2})?$/.test(candidate)) continue;
      return candidate.length > 160 ? `${candidate.slice(0, 157)}...` : candidate;
    }
  }
  return lastClueSegment(segments, QQ_GENERIC);
}

export function qqPathInfo(root: string, filePath: string): QQPathInfo {
  const segments = relativeDirectorySegments(root, filePath);
  const lower = segments.map((segment) => segment.toLowerCase());
  const month = monthFromSegments(segments);
  const asset = lower.some((segment) => QQ_ASSET_DIRS.has(segment));
  const account = qqAccount(segments) ?? firstClueSegment(segments, QQ_GENERIC);
  const group = qqGroup(segments);
  return {
    layout: lower.includes("nt_qq") || lower.includes("nt_data") ? "nt" : "classic",
    ...(account ? { account } : {}),
    ...(group ? { group } : {}),
    ...(month ? { month } : {}),
    asset,
  };
}

export class QQAdapter extends MessengerAdapter {
  constructor(policy: SourcePolicy) {
    super(policy, {
      ignoreDirNames: ["nt_db", "nt_temp", "qq_temp"],
      ignoreNamePatterns: ["^nt_.*\\.db$", "^qq_.*\\.db$", "^message_.*\\.db$"],
      cacheDirNames: ["pic", "ptt", "sns", "nt_temp", "qq_temp"],
      cacheNamePatterns: ["^qq_", "^nt_", "^ptt_", "^pic_"],
    });
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = qqPathInfo(this.policy.root, filePath);
    const hints = [
      ...(context.hints ?? []),
      `qq-layout:${info.layout}`,
      ...(info.month ? [`qq-month:${info.month}`] : []),
      ...(info.account ? [`qq-account:${info.account}`] : []),
      ...(info.group ? [`qq-group:${info.group}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "QQ",
      ...(context.channelOrProject ? {} : info.group ? { channelOrProject: info.group } : {}),
      hints: [...new Set(hints)].slice(0, 22),
    };
  }
}

/** Human-readable default layouts for presets, docs and diagnostics. */
export const QQ_DEFAULT_LAYOUTS = [
  `${path.join("<root>", "<qq>", "FileRecv", "YYYY-MM", "<file>")}`,
  `${path.join("<root>", "<qq>", "Image", "C2C", "<group>", "<file>")}`,
  `${path.join("<root>", "<qq>", "nt_qq", "nt_data", "File", "<group>", "<file>")}`,
].map(toPosixPath);
