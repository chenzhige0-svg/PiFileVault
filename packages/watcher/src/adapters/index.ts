import type { SourcePolicy } from "@pifv/shared";

import type { SourceAdapter } from "./base.js";
import { GenericDownloadAdapter } from "./generic-download.js";
import { WeChatStubAdapter } from "./wechat-stub.js";

export * from "./base.js";
export * from "./generic-download.js";
export * from "./third-party-base.js";
export * from "./wechat-stub.js";

export function createAdapter(policy: SourcePolicy): SourceAdapter {
  switch (policy.adapter) {
    case "generic-download":
      return new GenericDownloadAdapter(policy);
    case "wechat-stub":
      return new WeChatStubAdapter(policy);
    default:
      throw new Error(`Unknown source adapter "${policy.adapter}" for source ${policy.id}`);
  }
}
