import type { SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

/**
 * L1: a normal download folder. Move is safe because the source is a staging
 * inbox, not a third-party application's data store.
 */
export class GenericDownloadAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(policy, {
      ignoreNamePatterns: ["^~\\$", "^\\.DS_Store$"],
    });
  }
}
