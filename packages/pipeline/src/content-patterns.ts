import path from "node:path";

import type { DecisionSample } from "@pifv/fs-guard";

const ARCHIVES = new Set([".zip", ".7z", ".rar"]);
const MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "composer.json",
  "pubspec.yaml",
  "cmakelists.txt",
]);
const COMMON_WORDS = new Set([
  "about",
  "above",
  "after",
  "before",
  "below",
  "document",
  "example",
  "first",
  "following",
  "information",
  "project",
  "report",
  "should",
  "these",
  "those",
  "through",
  "which",
  "while",
  "would",
]);

export function archiveEvidence(sample: DecisionSample): string[] {
  if (!ARCHIVES.has(sample.fileExt.toLowerCase())) return [];
  return [...(sample.textPreview ?? "").matchAll(/^--- ([^\r\n]{1,240}) ---\r?$/gm)]
    .map((match) => path.posix.basename((match[1] ?? "").replace(/\\/g, "/")).toLowerCase())
    .filter((name) => MANIFESTS.has(name));
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Signal = { key: string; contentPattern: string } | { key: string; archiveEntries: string[] };

function signals(sample: DecisionSample): Signal[] {
  if (ARCHIVES.has(sample.fileExt.toLowerCase())) {
    return archiveEvidence(sample).map((name) => ({ key: `archive:${name}`, archiveEntries: [name] }));
  }
  const words =
    (sample.textPreview ?? "")
      .slice(0, 1000)
      .toLowerCase()
      .match(/[\p{L}]+/gu) ?? [];
  return [...new Set(words)]
    .filter((word) => word.length >= 5 && word.length <= 24 && !COMMON_WORDS.has(word))
    .map((word) => ({
      key: `content:${word}`,
      contentPattern: `(?<![A-Za-z0-9_\\u00c0-\\uffff])${escapeRegExp(word)}(?![A-Za-z0-9_\\u00c0-\\uffff])`,
    }));
}

/** A signal has to recur across distinct filenames and agree on one destination. */
export function mineContentPatterns(
  samples: readonly DecisionSample[],
  groupKey: (sample: DecisionSample) => string,
  scopeKey: (sample: DecisionSample) => string,
  minSamples: number,
): Map<string, Array<{ signal: Signal; samples: DecisionSample[] }>> {
  const observed = new Map<string, { signal: Signal; groups: Map<string, Map<string, DecisionSample>> }>();
  for (const sample of samples) {
    for (const signal of signals(sample)) {
      const key = `${scopeKey(sample)}|${signal.key}`;
      const bucket = observed.get(key) ?? {
        signal,
        groups: new Map<string, Map<string, DecisionSample>>(),
      };
      const group = groupKey(sample);
      const distinct = bucket.groups.get(group) ?? new Map<string, DecisionSample>();
      if (!distinct.has(sample.fileName.toLowerCase())) distinct.set(sample.fileName.toLowerCase(), sample);
      bucket.groups.set(group, distinct);
      observed.set(key, bucket);
    }
  }
  const candidates = new Map<string, Array<{ signal: Signal; samples: DecisionSample[] }>>();
  for (const { signal, groups } of observed.values()) {
    if (groups.size !== 1) continue;
    for (const [group, matches] of groups) {
      if (matches.size < Math.max(2, minSamples)) continue;
      const list = candidates.get(group) ?? [];
      list.push({ signal, samples: [...matches.values()] });
      candidates.set(group, list);
    }
  }
  for (const list of candidates.values()) {
    list.sort((a, b) => b.samples.length - a.samples.length || a.signal.key.localeCompare(b.signal.key));
    list.splice(1);
  }
  return candidates;
}

/**
 * Formats whose meaning lives in the content, not the container. An
 * extension-only Tier-1 rule for these would hijack every PDF/DOCX/photo, so
 * analysis emits them as broad candidates unless a name pattern or source
 * scope narrows them.
 */
const AMBIGUOUS_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".odt",
  ".rtf",
  ".xls",
  ".xlsx",
  ".ods",
  ".csv",
  ".ppt",
  ".pptx",
  ".odp",
  ".txt",
  ".md",
  ".markdown",
  ".rst",
  ".log",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".webp",
  ".tif",
  ".tiff",
  ".heic",
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".mp4",
  ".mkv",
  ".mov",
  ".avi",
  ".webm",
  ".wmv",
  ".flv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
]);

export function isBroadCandidate(
  fileExt: string,
  namePattern: string | undefined,
  sourceIds: string[] | undefined,
): boolean {
  if (namePattern || sourceIds?.length) return false;
  if (!fileExt) return true;
  return AMBIGUOUS_EXTENSIONS.has(fileExt.toLowerCase());
}
