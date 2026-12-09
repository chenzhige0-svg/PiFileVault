import path from "node:path";

import { isInsideRoot, type CustomAdapter, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter, type EntryClassification } from "./base.js";

const SYSTEM_SUFFIX = /\.(?:db|sqlite3?|ldb)(?:[-.](?:wal|shm|journal))?$|\.(?:ini|lock|tmp)$/i;

/** Interprets path selectors only. User adapters receive no file handles or execution hooks. */
export class CustomSourceAdapter extends BaseSourceAdapter {
  private readonly assets: Set<string>;

  constructor(
    policy: SourcePolicy,
    private readonly spec: CustomAdapter,
  ) {
    super(policy, {
      ignoreDirNames: spec.protectedDirs,
      ignoreExtensions: spec.protectedExtensions,
      cacheDirNames: spec.cacheDirs,
      cacheExtensions: spec.cacheExtensions,
    });
    this.assets = new Set(spec.assetDirs.map((name) => name.toLowerCase()));
  }

  override classifyEntry(filePath: string): EntryClassification {
    if (!isInsideRoot(this.policy.root, filePath) || SYSTEM_SUFFIX.test(path.basename(filePath))) {
      return { kind: "protected", reason: "outside source or application state file" };
    }
    const base = super.classifyEntry(filePath);
    if (base.kind !== "asset" || this.assets.size === 0) return base;
    return this.relativeDirSegments(filePath).some((segment) => this.assets.has(segment))
      ? { kind: "asset", reason: "inside a declared asset directory" }
      : { kind: "protected", reason: "outside declared asset directories" };
  }

  override extractContext(filePath: string): Promise<SourceContext> {
    const { kind, reason } = this.classifyEntry(filePath);
    const relativePath = path.relative(this.policy.root, filePath).replace(/\\/g, "/");
    const parts = relativePath.split("/").slice(0, -1);
    const parent = this.spec.projectParent?.toLowerCase();
    const parentIndex = parent ? parts.findIndex((part) => part.toLowerCase() === parent) : -1;
    const project = parentIndex >= 0 ? parts[parentIndex + 1]?.slice(0, 120) : undefined;
    const date = this.spec.dateFolders
      ? parts.find((part) => /^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/.test(part))
      : undefined;
    return Promise.resolve({
      ...(this.policy.software ? { software: this.policy.software } : {}),
      relativePath: relativePath.slice(0, 1000),
      entryClass: kind,
      classificationReason: reason,
      ...(project ? { channelOrProject: project } : {}),
      ...(date ? { hints: [`date-folder:${date}`] } : {}),
    });
  }

  override companionFiles(): Promise<string[]> {
    return Promise.resolve([]);
  }
}
