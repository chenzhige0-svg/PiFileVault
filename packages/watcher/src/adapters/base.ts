import path from "node:path";

import type { SourcePolicy, SourceStrategy } from "@pifv/shared";

import { isJunkFileName, isTemporaryFileName } from "../stability.js";

export interface SourceAdapter {
  readonly id: string;
  readonly kind: "l1" | "l2";
  readonly policy: SourcePolicy;
  readonly defaultStrategy: SourceStrategy;
  shouldIgnore(filePath: string): boolean;
}

export interface AdapterDefaults {
  ignoreExtensions?: string[];
  ignoreNamePatterns?: string[];
}

export abstract class BaseSourceAdapter implements SourceAdapter {
  readonly id: string;
  readonly kind: "l1" | "l2";
  readonly policy: SourcePolicy;
  readonly defaultStrategy: SourceStrategy;
  protected readonly extraExtensions: string[];
  protected readonly patterns: RegExp[];

  protected constructor(policy: SourcePolicy, defaults: AdapterDefaults = {}) {
    this.id = policy.id;
    this.kind = policy.kind;
    this.policy = policy;
    this.defaultStrategy = policy.strategy;
    this.extraExtensions = [...(defaults.ignoreExtensions ?? []), ...policy.ignoreExtensions].map((value) =>
      value.toLowerCase(),
    );
    this.patterns = [...(defaults.ignoreNamePatterns ?? []), ...policy.ignoreNamePatterns].map(
      (pattern) => new RegExp(pattern),
    );
  }

  shouldIgnore(filePath: string): boolean {
    const fileName = path.basename(filePath);
    if (isTemporaryFileName(fileName, this.extraExtensions)) return true;
    if (isJunkFileName(fileName)) return true;
    return this.patterns.some((pattern) => pattern.test(fileName));
  }
}
