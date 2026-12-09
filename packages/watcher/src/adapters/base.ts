import path from "node:path";

import {
  evaluateSourceLifecycle,
  type SourceContext,
  type SourceEntryClass,
  type SourceLifecycleSnapshot,
  type SourcePolicy,
  type SourceStrategy,
} from "@pifv/shared";

import { isJunkFileName, isTemporaryFileName } from "../stability.js";
import { buildSourceContext, readDirectoryRecords } from "./context.js";

const AUDITABLE_DIRECTORY_NAMES = new Set([
  "log",
  "logs",
  "crash",
  "crashes",
  "crashdumps",
  "diagnostics",
  "temp",
  "tmp",
  "cache",
  "caches",
]);

export interface SourceAdapter {
  readonly id: string;
  readonly kind: "l1" | "l2";
  readonly policy: SourcePolicy;
  readonly defaultStrategy: SourceStrategy;
  /** asset / cache / protected classification for one file. */
  classifyEntry(filePath: string): EntryClassification;
  /** Bounded software/path/sidecar evidence for prompts and the ledger. */
  extractContext(filePath: string): Promise<SourceContext>;
  /** Directory-level export/project records the router may read in place. */
  companionFiles?(filePath: string): Promise<string[]>;
  /** Hot/cold decision plus the concrete strategy that may reach fs-guard. */
  evaluateLifecycle(filePath: string, stat: EntryStat): SourceLifecycleSnapshot;
  /** Backwards-compatible shortcut: protected entries, and cache entries unless
   * the source uses lifecycle-archive, are excluded from the normal queue. */
  shouldIgnore(filePath: string): boolean;
  /** Directory pruning for recursive traversal and watcher setup. */
  shouldIgnoreDirectory(directoryPath: string): boolean;
  /** True when a directory name is explicitly protected by adapter/policy ignore lists. */
  isIgnoredDirectoryName(directoryName: string): boolean;
}

export interface EntryClassification {
  kind: SourceEntryClass;
  reason: string;
}

export interface EntryStat {
  mtimeMs: number;
  size?: number;
}

export interface AdapterDefaults {
  /** Temporary/lock/system extensions that must never be read. */
  ignoreExtensions?: string[];
  ignoreNamePatterns?: string[];
  ignoreDirNames?: string[];
  /** Extensions that mark a disposable cache entry, not user content. */
  cacheExtensions?: string[];
  /** Directory names that mark a cache subtree (traversed for lifecycle). */
  cacheDirNames?: string[];
  cacheNamePatterns?: string[];
}

function normalizeExt(value: string): string {
  const lower = value.trim().toLowerCase();
  if (!lower) return "";
  return lower.startsWith(".") ? lower : `.${lower}`;
}

export abstract class BaseSourceAdapter implements SourceAdapter {
  readonly id: string;
  readonly kind: "l1" | "l2";
  readonly policy: SourcePolicy;
  readonly defaultStrategy: SourceStrategy;
  protected readonly extraExtensions: string[];
  protected readonly patterns: RegExp[];
  protected readonly includeExtensions?: Set<string>;
  protected readonly includePatterns?: RegExp[];
  protected readonly ignoreDirNames: Set<string>;
  protected readonly ignorePathPatterns: RegExp[];
  protected readonly cacheExtensions: Set<string>;
  protected readonly cacheDirNames: Set<string>;
  protected readonly cachePatterns: RegExp[];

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
    if (policy.includeExtensions?.length) {
      this.includeExtensions = new Set(policy.includeExtensions.map(normalizeExt).filter(Boolean));
    }
    if (policy.includeNamePatterns?.length) {
      this.includePatterns = policy.includeNamePatterns.map((pattern) => new RegExp(pattern, "i"));
    }
    this.ignoreDirNames = new Set(
      [...(defaults.ignoreDirNames ?? []), ...(policy.ignoreDirNames ?? [])].map((name) =>
        name.toLowerCase(),
      ),
    );
    this.ignorePathPatterns = (policy.ignorePathPatterns ?? []).map((pattern) => new RegExp(pattern, "i"));
    this.cacheExtensions = new Set((defaults.cacheExtensions ?? []).map(normalizeExt).filter(Boolean));
    this.cacheDirNames = new Set((defaults.cacheDirNames ?? []).map((name) => name.toLowerCase()));
    this.cachePatterns = (defaults.cacheNamePatterns ?? []).map((pattern) => new RegExp(pattern, "i"));
  }

  /** Path segments below the source root, excluding the file name itself. */
  protected relativeDirSegments(filePath: string): string[] {
    const root = path.resolve(this.policy.root);
    const absolute = path.resolve(filePath);
    const relative = path.relative(root, absolute);
    const relativeDir =
      relative.startsWith("..") || path.isAbsolute(relative)
        ? path.dirname(absolute)
        : path.dirname(relative);
    return relativeDir
      .split(path.sep)
      .filter(Boolean)
      .map((segment) => segment.toLowerCase());
  }

  private protectedReason(fileName: string, filePath: string): string | undefined {
    if (isTemporaryFileName(fileName, this.extraExtensions)) return "temporary or in-progress file";
    if (isJunkFileName(fileName) || fileName.startsWith(".")) return "system or hidden file";
    if (this.patterns.some((pattern) => pattern.test(fileName))) return "ignored by name pattern";

    if (this.ignoreDirNames.size > 0) {
      const dirSegments = this.relativeDirSegments(filePath);
      if (dirSegments.some((segment) => this.ignoreDirNames.has(segment))) {
        return "inside an ignored directory";
      }
    }

    const posixPath = filePath.replace(/\\/g, "/");
    if (this.ignorePathPatterns.some((pattern) => pattern.test(posixPath))) {
      return "ignored by path pattern";
    }

    if (this.includeExtensions) {
      const ext = path.extname(fileName).toLowerCase();
      if (!this.includeExtensions.has(ext)) return "extension is outside the source include list";
    }
    if (this.includePatterns && !this.includePatterns.some((pattern) => pattern.test(fileName))) {
      return "name is outside the source include list";
    }
    return undefined;
  }

  private cacheReason(fileName: string, filePath: string): string | undefined {
    const extension = path.extname(fileName).toLowerCase();
    if (this.cacheExtensions.has(extension)) return `cache extension ${extension}`;
    const dirSegments = this.relativeDirSegments(filePath);
    const cacheSegment = dirSegments.find((segment) => this.cacheDirNames.has(segment));
    if (cacheSegment) return `cache directory "${cacheSegment}"`;
    if (this.cachePatterns.some((pattern) => pattern.test(fileName))) return "cache file-name pattern";
    return undefined;
  }

  /**
   * Classifies one entry without touching the filesystem. `protected` entries
   * are never read, indexed or archived; `cache` entries are observed in place
   * unless the source policy explicitly uses `lifecycle-archive`.
   */
  classifyEntry(filePath: string): EntryClassification {
    const fileName = path.basename(filePath);
    const protectedReason = this.protectedReason(fileName, filePath);
    if (protectedReason) return { kind: "protected", reason: protectedReason };

    if (this.policy.role === "asset") {
      return { kind: "asset", reason: "source role is asset" };
    }
    if (this.policy.role === "cache") {
      return { kind: "cache", reason: "source role is cache" };
    }

    const cacheReason = this.cacheReason(fileName, filePath);
    if (cacheReason) return { kind: "cache", reason: cacheReason };
    return { kind: "asset", reason: "no cache signal in path or extension" };
  }

  async extractContext(filePath: string): Promise<SourceContext> {
    const classification = this.classifyEntry(filePath);
    return buildSourceContext({
      policy: this.policy,
      filePath,
      entryClass: classification.kind,
      classificationReason: classification.reason,
    });
  }

  async companionFiles(filePath: string): Promise<string[]> {
    const records = await readDirectoryRecords(filePath);
    return records.files.slice(0, 8);
  }

  evaluateLifecycle(filePath: string, stat: EntryStat): SourceLifecycleSnapshot {
    return evaluateSourceLifecycle(this.policy, {
      entryClass: this.classifyEntry(filePath).kind,
      mtimeMs: stat.mtimeMs,
    });
  }

  shouldIgnore(filePath: string): boolean {
    const classification = this.classifyEntry(filePath);
    if (classification.kind === "protected") return true;
    if (classification.kind === "cache") {
      return this.policy.strategy !== "lifecycle-archive";
    }
    return false;
  }

  shouldIgnoreDirectory(directoryPath: string): boolean {
    const resolved = path.resolve(directoryPath);
    const root = path.resolve(this.policy.root);
    if (resolved === root) return false;
    const fileName = path.basename(resolved);
    if (fileName.startsWith(".")) return true;
    if (this.ignoreDirNames.has(fileName.toLowerCase())) return true;
    if (this.ignorePathPatterns.some((pattern) => pattern.test(resolved.replace(/\\/g, "/")))) return true;
    if (this.policy.role !== "asset" && this.cacheDirNames.has(fileName.toLowerCase())) {
      // A lifecycle source must be able to observe cold cache subtrees; every
      // other strategy prunes them so watchers do not churn on thumbnails.
      return this.policy.strategy !== "lifecycle-archive";
    }
    return false;
  }

  isIgnoredDirectoryName(directoryName: string): boolean {
    const lower = directoryName.trim().toLowerCase();
    if (!this.ignoreDirNames.has(lower)) return false;
    // Cache audits still need to see staging/log directories; destructive
    // protection is for containers such as `db_storage`, not report surfaces.
    return !AUDITABLE_DIRECTORY_NAMES.has(lower);
  }
}
