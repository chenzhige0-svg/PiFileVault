import { open } from "node:fs/promises";
import path from "node:path";

import { toPosixPath, type SourceContext, type SourcePolicy } from "@pifv/shared";

import { ThirdPartyBaseAdapter } from "./third-party-base.js";
import { relativeDirectorySegments } from "./messenger-base.js";

const FRONTMATTER_LIMIT = 16_384;
const READER_GENERIC = new Set([
  "storage",
  "books",
  "book",
  "articles",
  "article",
  "highlights",
  "highlight",
  "tweets",
  "twitter",
  "pods",
  "podcasts",
  "feeds",
  "feed",
  "rss",
  "inbox",
  "archive",
  "library",
  "documents",
  "document",
  "notes",
  "reader",
  "readwise",
  "zotero",
]);

const FRONTMATTER_KEYS = new Set([
  "title",
  "author",
  "authors",
  "creator",
  "created",
  "date",
  "saved",
  "source",
  "feed",
  "site",
  "url",
  "tags",
]);

export interface ReaderPathInfo {
  layout: "zotero-storage" | "zotero-library" | "readwise" | "rss" | "library";
  collection?: string;
  feed?: string;
  zoteroKey?: string;
}

function readerClue(segments: readonly string[], options: { fromEnd: boolean }): string | undefined {
  const ordered = options.fromEnd ? [...segments].reverse() : segments;
  for (const segment of ordered) {
    const trimmed = segment.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || trimmed.startsWith(".")) continue;
    if (READER_GENERIC.has(lower)) continue;
    if (/^(?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/.test(trimmed)) continue;
    if (/^\d+$/.test(trimmed)) continue;
    return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
  }
  return undefined;
}

export function readerPathInfo(root: string, filePath: string): ReaderPathInfo {
  const segments = relativeDirectorySegments(root, filePath);
  const lowerRoot = path.basename(path.resolve(root)).toLowerCase();
  const lower = segments.map((segment) => segment.toLowerCase());
  const storageIndex = lower.indexOf("storage");
  const storageKey = storageIndex >= 0 ? segments[storageIndex + 1] : undefined;
  const zoteroStorage = Boolean(storageKey && /^[A-Z0-9]{8}$/i.test(storageKey));
  const layout = zoteroStorage
    ? "zotero-storage"
    : lowerRoot.includes("readwise")
      ? "readwise"
      : lowerRoot.includes("zotero")
        ? "zotero-library"
        : lower.some((segment) => segment === "feeds" || segment === "rss")
          ? "rss"
          : "library";
  const feedIndex = lower.findIndex((segment) => segment === "feeds" || segment === "feed");
  const collection = readerClue(segments, { fromEnd: true });
  const feed = feedIndex >= 0 ? segments[feedIndex + 1] : undefined;
  return {
    layout,
    ...(collection ? { collection } : {}),
    ...(feed ? { feed } : {}),
    ...(zoteroStorage && storageKey ? { zoteroKey: storageKey } : {}),
  };
}

/** Reads a bounded Markdown/YAML frontmatter block; malformed input is ignored. */
export async function readReaderFrontmatter(filePath: string): Promise<Record<string, string>> {
  const extension = path.extname(filePath).toLowerCase();
  if (![".md", ".markdown", ".txt"].includes(extension)) return {};
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(FRONTMATTER_LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, FRONTMATTER_LIMIT, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (!/^---\r?\n/.test(text)) return {};
    const end = text.indexOf("\n---", 4);
    if (end < 0) return {};
    const result: Record<string, string> = {};
    for (const line of text.slice(4, end).split(/\r?\n/)) {
      const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
      if (!match?.[1] || match[2] === undefined) continue;
      const key = match[1].toLowerCase();
      if (!FRONTMATTER_KEYS.has(key)) continue;
      const value = match[2]
        .trim()
        .replace(/^[["']+|[\]"']+$/g, "")
        .trim();
      if (value) result[key] = value.length > 300 ? `${value.slice(0, 297)}...` : value;
    }
    return result;
  } catch {
    return {};
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function frontmatterDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(?:19|20)\d{2}-\d{2}-\d{2}/.exec(value);
  return match?.[0];
}

/**
 * Zotero (including ZotFile/Attanger libraries), Readwise exports and generic
 * RSS article dumps are reference libraries. They are index-only: attachment
 * files never leave their library, while frontmatter and folder structure
 * become searchable provenance.
 */
export class ReaderAdapter extends ThirdPartyBaseAdapter {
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
          ".ini",
          ".tmp",
          ".lock",
          ".part",
          ".crdownload",
          ".bak",
          ".log",
        ],
        ignoreNamePatterns: [
          "^~\\$",
          "^\\.",
          "^zotero\\.sqlite$",
          "^prefs\\.js$",
          "^preferences$",
          "^metadata_db_prefs_backup\\.json$",
          "^thumbs\\.db$",
          "^desktop\\.ini$",
        ],
        ignoreDirNames: [
          ".obsidian",
          ".trash",
          ".git",
          ".stfolder",
          ".stversions",
          "node_modules",
          "__pycache__",
          "styles",
          "translators",
          "ics",
          "cache",
          "caches",
          "temp",
          "tmp",
          "logs",
          "index",
          "fts",
        ],
        cacheExtensions: [".thumb", ".thumbnail", ".log"],
        cacheDirNames: ["cache", "caches", "temp", "tmp", "logs", "index", "fts"],
        cacheNamePatterns: ["^thumb", "^\\.zotero-ft-cache$"],
      },
    );
  }

  override async extractContext(filePath: string): Promise<SourceContext> {
    const context = await super.extractContext(filePath);
    const info = readerPathInfo(this.policy.root, filePath);
    const frontmatter = await readReaderFrontmatter(filePath);
    const title = frontmatter.title;
    const authors = frontmatter.authors ?? frontmatter.author ?? frontmatter.creator;
    const date = frontmatterDate(frontmatter.created ?? frontmatter.date ?? frontmatter.saved);
    const hints = [
      ...(context.hints ?? []),
      "reader",
      "index-only",
      `reader-layout:${info.layout}`,
      ...(info.feed ? [`reader-feed:${info.feed}`] : []),
      ...(info.zoteroKey ? [`zotero-key:${info.zoteroKey}`] : []),
      ...(title ? [`reader-title:${title}`] : []),
      ...(authors ? [`reader-author:${authors}`] : []),
    ];
    return {
      ...context,
      software: context.software ?? "Reader",
      ...((title ?? info.collection) ? { channelOrProject: title ?? info.collection } : {}),
      ...(date ? { inferredDate: date } : {}),
      ...(title || authors || frontmatter.source || frontmatter.url
        ? {
            sidecarMetadata: {
              ...(context.sidecarMetadata ?? {}),
              ...(title ? { title } : {}),
              ...(authors ? { creators: [authors] } : {}),
              ...(frontmatter.source ? { source: frontmatter.source } : {}),
              ...(frontmatter.url ? { url: frontmatter.url } : {}),
              ...(frontmatter.tags ? { tags: frontmatter.tags } : {}),
            },
          }
        : {}),
      hints: [...new Set(hints)].slice(0, 24),
    };
  }
}

/** Human-readable default layouts for presets, docs and diagnostics. */
export const READER_DEFAULT_LAYOUTS = [
  `${path.join("<root>", "storage", "<8-char-key>", "<attachment>")}`,
  `${path.join("<root>", "<collection>", "<document>.md")}`,
  `${path.join("<root>", "feeds", "<feed>", "YYYY-MM-DD-<slug>.md")}`,
].map(toPosixPath);
