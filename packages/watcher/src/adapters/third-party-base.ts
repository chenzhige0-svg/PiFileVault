import type { SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";

/**
 * Shared behaviour for L2 adapters. Third-party stores are treated as
 * read-mostly: the default strategy is copy/index-only, and cache/database
 * noise is filtered before it reaches the pipeline.
 */
export abstract class ThirdPartyBaseAdapter extends BaseSourceAdapter {
  protected constructor(policy: SourcePolicy) {
    super(policy, {
      ignoreExtensions: [".db", ".db-shm", ".db-wal", ".ini", ".tmp", ".lock"],
      ignoreNamePatterns: ["^~\\$", "^\\.", "^_cache", "^cache_"],
    });
  }
}
