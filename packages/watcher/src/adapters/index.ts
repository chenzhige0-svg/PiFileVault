import { SourcePolicySchema, type SourcePolicy } from "@pifv/shared";

import type { SourceAdapter } from "./base.js";
import { AppExportAdapter } from "./app-export.js";
import { CacheStoreAdapter } from "./cache-store.js";
import { CloudDriveAdapter } from "./cloud-drive.js";
import { CustomSourceAdapter } from "./custom.js";
import { DingTalkAdapter } from "./dingtalk.js";
import { FeishuAdapter } from "./feishu.js";
import { GenericDownloadAdapter } from "./generic-download.js";
import { KnowledgeVaultAdapter } from "./knowledge-vault.js";
import { MediaDownloaderAdapter } from "./media-downloader.js";
import { QQAdapter } from "./qq.js";
import { ReadestAdapter } from "./readest.js";
import { ReaderAdapter } from "./reader.js";
import { DeclarativeThirdPartyAdapter } from "./third-party-base.js";
import { WeChatAdapter, WeChatStubAdapter } from "./wechat.js";
import { WpsAdapter } from "./wps.js";

export * from "./base.js";
export * from "./app-export.js";
export * from "./cache-store.js";
export * from "./cloud-drive.js";
export * from "./context.js";
export * from "./dingtalk.js";
export * from "./entry.js";
export * from "./feishu.js";
export * from "./generic-download.js";
export * from "./knowledge-vault.js";
export * from "./media-downloader.js";
export * from "./messenger-base.js";
export * from "./qq.js";
export * from "./readest.js";
export * from "./reader.js";
export * from "./third-party-base.js";
export * from "./wechat.js";
export * from "./wechat-stub.js";
export * from "./wps.js";

export type AdapterFactory = (policy: SourcePolicy) => SourceAdapter;

const adapterRegistry = new Map<string, AdapterFactory>([
  ["generic-download", (policy) => new GenericDownloadAdapter(policy)],
  ["wechat", (policy) => new WeChatAdapter(policy)],
  ["wechat-stub", (policy) => new WeChatStubAdapter(policy)],
  ["cloud-drive", (policy) => new CloudDriveAdapter(policy)],
  ["dingtalk", (policy) => new DingTalkAdapter(policy)],
  ["feishu", (policy) => new FeishuAdapter(policy)],
  ["lark", (policy) => new FeishuAdapter(policy)],
  ["qq", (policy) => new QQAdapter(policy)],
  ["reader", (policy) => new ReaderAdapter(policy)],
  ["rss", (policy) => new ReaderAdapter(policy)],
  ["readwise", (policy) => new ReaderAdapter(policy)],
  ["zotero-reader", (policy) => new ReaderAdapter(policy)],
  ["knowledge-vault", (policy) => new KnowledgeVaultAdapter(policy)],
  ["readest", (policy) => new ReadestAdapter(policy)],
  ["wps", (policy) => new WpsAdapter(policy)],
  ["kingsoft", (policy) => new WpsAdapter(policy)],
  ["media-downloader", (policy) => new MediaDownloaderAdapter(policy)],
  ["yt-dlp", (policy) => new MediaDownloaderAdapter(policy)],
  ["stacher", (policy) => new MediaDownloaderAdapter(policy)],
  ["app-export", (policy) => new AppExportAdapter(policy)],
  ["cache-store", (policy) => new CacheStoreAdapter(policy)],
  ["declarative", (policy) => new DeclarativeThirdPartyAdapter(policy)],
  ["third-party", (policy) => new DeclarativeThirdPartyAdapter(policy)],
  ["generic-third-party", (policy) => new DeclarativeThirdPartyAdapter(policy)],
]);

/** Registers a custom source adapter factory at runtime. */
export function registerAdapter(adapterId: string, factory: AdapterFactory): void {
  adapterRegistry.set(adapterId, factory);
}

export function listRegisteredAdapters(): string[] {
  return [...adapterRegistry.keys()];
}

export function createAdapter(policy: SourcePolicy): SourceAdapter {
  if (policy.customAdapter || policy.adapter.startsWith("user:")) {
    const source = SourcePolicySchema.parse(policy);
    if (!source.customAdapter) throw new Error(`Missing approved adapter definition for ${source.id}`);
    return new CustomSourceAdapter(source, source.customAdapter);
  }
  const registered = adapterRegistry.get(policy.adapter);
  if (registered) return registered(policy);

  const hasDeclarativeFilters = Boolean(
    policy.includeExtensions?.length ||
    policy.includeNamePatterns?.length ||
    policy.ignoreDirNames?.length ||
    policy.ignorePathPatterns?.length,
  );
  if (policy.kind === "l2" && hasDeclarativeFilters) {
    return new DeclarativeThirdPartyAdapter(policy);
  }
  throw new Error(`Unknown source adapter "${policy.adapter}" for source ${policy.id}`);
}
