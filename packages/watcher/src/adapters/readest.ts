import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { BaseSourceAdapter } from "./base.js";
import { clampString, readOneSidecar } from "./sidecar-values.js";

const READEST_ASSET_EXTENSIONS = new Set([
  ".epub",
  ".pdf",
  ".mobi",
  ".azw",
  ".azw3",
  ".fb2",
  ".cbz",
  ".cbr",
  ".djvu",
  ".txt",
  ".md",
]);

const READEST_CACHE_DIRS = new Set([
  "cover-thumbnails",
  "page-thumbnails",
  "logs",
  "localsend",
  "cache",
  "caches",
]);

const READEST_BOOK_HASH = /^[0-9a-f]{32}$/i;
const FULL_DATE = /(?<!\d)(20\d{2})[-_.](\d{1,2})[-_.](\d{1,2})(?!\d)/;

export interface ReadestPathInfo {
  layout: "books-hash" | "library";
  bookKey?: string;
}

export function readestPathInfo(root: string, filePath: string): ReadestPathInfo {
  const relative = toPosixPath(path.relative(path.resolve(root), path.resolve(filePath)));
  const segments = relative.startsWith("..") ? [] : relative.split("/").filter(Boolean);
  const booksIndex = segments.findIndex((segment) => segment.toLowerCase() === "books");
  const hashCandidate = booksIndex >= 0 ? segments[booksIndex + 1] : undefined;
  if (hashCandidate && READEST_BOOK_HASH.test(hashCandidate)) {
    return { layout: "books-hash", bookKey: hashCandidate };
  }
  return { layout: "library" };
}

function dateFromValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const match = FULL_DATE.exec(value);
    if (!match) return undefined;
    return `${match[1]}-${String(Number(match[2])).padStart(2, "0")}-${String(Number(match[3])).padStart(2, "0")}`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const millis = value > 1e12 ? value : value > 1e9 ? value * 1000 : undefined;
    if (millis === undefined) return undefined;
    const date = new Date(millis);
    if (Number.isNaN(date.getTime())) return undefined;
    return date.toISOString().slice(0, 10);
  }
  return undefined;
}

function firstString(metadata: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return clampString(value, 200);
  }
  return undefined;
}

async function readBookMetadata(
  filePath: string,
): Promise<{ title?: string; author?: string; date?: string } | undefined> {
  const extension = path.extname(filePath);
  const stem = extension ? filePath.slice(0, -extension.length) : filePath;
  const candidates = [
    ...new Set([
      path.join(path.dirname(filePath), "book.json"),
      path.join(path.dirname(filePath), "metadata.json"),
      path.join(path.dirname(filePath), "book.info.json"),
      path.join(path.dirname(filePath), "info.json"),
      `${stem}.json`,
    ]),
  ];
  for (const candidate of candidates) {
    const parsed = await readOneSidecar(candidate, filePath);
    if (!parsed) continue;
    const title = firstString(parsed, ["title", "bookTitle", "name", "displayTitle"]);
    const author =
      firstString(parsed, ["author", "creator", "authors", "bookAuthor"]) ??
      (Array.isArray(parsed.authors)
        ? parsed.authors.find(
            (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
          )
        : undefined);
    const date = dateFromValue(parsed.createdAt ?? parsed.date ?? parsed.publishedAt ?? parsed.addedAt);
    return {
      ...(title ? { title } : {}),
      ...(author ? { author: clampString(author, 200) } : {}),
      ...(date ? { date } : {}),
    };
  }
  return undefined;
}

/**
 * Readest stores each imported book in `Readest/Books/<32-hex book key>/`.
 * The key is an opaque cache address, not a collection, so it never becomes a
 * channel/project clue. Only ebook files are assets; covers, page thumbnails,
 * webview profiles and local caches are skipped. The adapter is index-only:
 * the library is never copied, moved or renamed.
 */
export class ReadestAdapter extends BaseSourceAdapter {
  constructor(policy: SourcePolicy) {
    super(
      { ...policy, kind: "l2", role: "asset", strategy: "index-only" },
      {
        ignoreExtensions: [
          ".db",
          ".db-shm",
          ".db-wal",
          ".sqlite",
          ".sqlite-shm",
          ".sqlite-wal",
          ".sqlite3",
          ".pem",
          ".persisted-scope",
          ".lock",
          ".tmp",
        ],
        ignoreNamePatterns: ["^~\\$", "^\\.", "^thumbs\\.db$", "^desktop\\.ini$"],
        ignoreDirNames: ["ebwebview", "ebookwebview", "node_modules"],
        cacheExtensions: [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bak", ".log"],
        cacheDirNames: [...READEST_CACHE_DIRS],
        cacheNamePatterns: ["^cover", "^thumb", "\\.bak$"],
      },
    );
  }

  override classifyEntry(filePath: string) {
    const base = super.classifyEntry(filePath);
    if (base.kind === "protected") return base;
    const info = readestPathInfo(this.policy.root, filePath);
    if (info.layout !== "books-hash") {
      return { kind: "cache" as const, reason: "outside Readest Books/<book-key> library layout" };
    }
    const extension = path.extname(filePath).toLowerCase();
    if (READEST_ASSET_EXTENSIONS.has(extension)) {
      return { kind: "asset" as const, reason: `Readest ebook asset (${extension})` };
    }
    return {
      kind: "cache" as const,
      reason: `Readest support file inside a book directory (${extension || "no extension"})`,
    };
  }

  override shouldIgnoreDirectory(directoryPath: string): boolean {
    if (super.shouldIgnoreDirectory(directoryPath)) return true;
    const name = path.basename(path.resolve(directoryPath)).toLowerCase();
    // Index-only sources do not archive cache, so pruning these subtrees is
    // both faster and safer than walking every webview profile file.
    return READEST_CACHE_DIRS.has(name);
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = readestPathInfo(this.policy.root, filePath);
    const metadata = await readBookMetadata(filePath);
    const fileStem = path.basename(filePath, path.extname(filePath));
    const fallbackTitle = READEST_BOOK_HASH.test(fileStem) ? undefined : clampString(fileStem, 160);
    const title = metadata?.title ?? fallbackTitle;
    const hints = [
      ...(context.hints ?? []),
      "readest",
      "index-only",
      `readest-layout:${info.layout}`,
      ...(info.bookKey ? [`readest-book-key:${info.bookKey.slice(0, 8)}`] : []),
      ...(metadata?.title ? [`readest-title:${metadata.title}`] : []),
      ...(metadata?.author ? [`readest-author:${metadata.author}`] : []),
      ...(metadata?.date ? ["date-source:sidecar"] : []),
    ];
    return {
      ...context,
      software: context.software ?? "Readest",
      ...(title ? { channelOrProject: title } : {}),
      ...(metadata?.date ? { inferredDate: metadata.date } : {}),
      ...(metadata
        ? {
            sidecarMetadata: {
              ...(context.sidecarMetadata ?? {}),
              ...(metadata.title ? { title: metadata.title } : {}),
              ...(metadata.author ? { creators: [metadata.author] } : {}),
              ...(metadata.date ? { date: metadata.date } : {}),
            },
          }
        : {}),
      hints: [...new Set(hints)].slice(0, 24),
    };
  }
}

/** Human-readable default layout for presets, docs and diagnostics. */
export const READEST_DEFAULT_LAYOUT = toPosixPath(
  path.join("<root>", "Readest", "Books", "<32-hex-book-key>", "<book>"),
);
