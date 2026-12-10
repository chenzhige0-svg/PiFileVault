import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import type {
  ProjectLibraryPreviewItem,
  ProjectLibraryPreviewSummary,
  ProjectLibraryRecord,
} from "@pifv/api-contract";
import { MediaDownloaderAdapter, subtitleMatchesStem } from "@pifv/watcher";
import { isInsideRoot, toPosixPath, type SourcePolicy } from "@pifv/shared";

import { evaluateFile } from "./project-library-rules.js";

export const FINISHED_AFTER_MS = 60_000;
const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_ENTRIES = 20_000;
const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mkv",
  ".webm",
  ".mov",
  ".m4v",
  ".avi",
  ".flv",
  ".wmv",
  ".mp3",
  ".m4a",
  ".flac",
  ".wav",
  ".opus",
]);

export interface ScanFile {
  absolute: string;
  relative: string;
  name: string;
  size: number;
  mtimeMs: number;
  sourceId: string;
  subdir: string;
  group: NonNullable<ProjectLibraryPreviewItem["group"]>;
}

export interface ScannedGroup {
  sourceId: string;
  subdir: string;
  root: string;
  files: ScanFile[];
}

export interface IntakeScanInput {
  record: ProjectLibraryRecord;
  contractVersion: number;
  sources: readonly SourcePolicy[];
  now(): number;
  fingerprint(
    sourceId: string,
    sourcePath: string,
  ): { status: string; size: number; mtimeMs: number } | undefined;
}

function fingerprintMatches(
  input: IntakeScanInput,
  file: { absolute: string; size: number; mtimeMs: number; sourceId: string },
): boolean {
  const known = input.fingerprint(file.sourceId, file.absolute);
  return Boolean(
    known && known.status !== "missing" && known.size === file.size && known.mtimeMs === file.mtimeMs,
  );
}

export async function walkGroup(
  input: IntakeScanInput,
  source: SourcePolicy,
  subdir: string,
  root: string,
): Promise<ScannedGroup> {
  const adapter = new MediaDownloaderAdapter(source);
  const group: NonNullable<ProjectLibraryPreviewItem["group"]> = {
    libraryId: input.record.id,
    contractVersion: input.contractVersion,
    sourceId: source.id,
    bindingSubdir: subdir,
  };
  const files: ScanFile[] = [];
  const pending: Array<{ absolute: string; relative: string; depth: number }> = [
    { absolute: root, relative: "", depth: 0 },
  ];
  let visited = 0;
  while (pending.length > 0 && visited < MAX_SCAN_ENTRIES) {
    const current = pending.shift();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SCAN_ENTRIES) break;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const absolute = path.join(current.absolute, entry.name);
      if (!isInsideRoot(root, absolute)) continue;
      if (entry.isDirectory()) {
        if (adapter.shouldIgnoreDirectory(absolute)) continue;
        if (current.depth + 1 <= MAX_SCAN_DEPTH) {
          pending.push({
            absolute,
            relative: current.relative ? `${current.relative}/${entry.name}` : entry.name,
            depth: current.depth + 1,
          });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (adapter.shouldIgnore(absolute)) continue;
      const info = await lstat(absolute).catch(() => undefined);
      if (!info?.isFile() || info.isSymbolicLink()) continue;
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      files.push({
        absolute,
        relative,
        name: entry.name,
        size: info.size,
        mtimeMs: info.mtimeMs,
        sourceId: source.id,
        subdir,
        group,
      });
    }
  }
  return { sourceId: source.id, subdir, root, files };
}

/** Two samples must agree and the file must have been quiet for a minute. */
export async function finishedOnly(input: IntakeScanInput, files: ScanFile[]): Promise<ScanFile[]> {
  const cutoff = input.now() - FINISHED_AFTER_MS;
  const finished: ScanFile[] = [];
  for (const file of files) {
    if (file.mtimeMs > cutoff) continue;
    if (fingerprintMatches(input, file)) continue;
    const again = await lstat(file.absolute).catch(() => undefined);
    if (!again?.isFile() || again.size !== file.size || again.mtimeMs !== file.mtimeMs) continue;
    finished.push({ ...file, size: again.size, mtimeMs: again.mtimeMs });
  }
  return finished;
}

function isVideo(file: ScanFile): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase());
}

function isSubtitle(file: ScanFile): boolean {
  const extension = path.extname(file.name).toLowerCase();
  return extension === ".srt" || extension === ".vtt";
}

function groupKey(file: ScanFile): string {
  return `${file.sourceId}\u0000${file.subdir}\u0000${toPosixPath(path.dirname(file.absolute))}`;
}

export function subtitlePairs(files: ScanFile[]): Map<string, { video?: ScanFile; matches: ScanFile[] }> {
  const videosByDirectory = new Map<string, ScanFile[]>();
  for (const file of files) {
    if (!isVideo(file) || isSubtitle(file)) continue;
    const key = groupKey(file);
    const list = videosByDirectory.get(key) ?? [];
    list.push(file);
    videosByDirectory.set(key, list);
  }
  const pairs = new Map<string, { video?: ScanFile; matches: ScanFile[] }>();
  for (const file of files) {
    if (!isSubtitle(file)) continue;
    const matches = (videosByDirectory.get(groupKey(file)) ?? []).filter((video) => {
      const videoStem = path.basename(video.name, path.extname(video.name));
      return subtitleMatchesStem(videoStem, file.name);
    });
    pairs.set(file.absolute, { ...(matches.length === 1 ? { video: matches[0] } : {}), matches });
  }
  return pairs;
}

export function itemForEvaluation(file: ScanFile, record: ProjectLibraryRecord): ProjectLibraryPreviewItem {
  const evaluation = evaluateFile({
    relativePath: file.relative,
    name: file.name,
    rules: record.rules,
    libraryTargetDir: record.targetDir,
  });
  return {
    path: file.relative,
    name: file.name,
    size: file.size,
    mtimeMs: file.mtimeMs,
    verdict: evaluation.verdict,
    action: evaluation.verdict === "included" ? "copy" : "none",
    matchedRules: evaluation.matchedRules,
    ...(evaluation.categoryId ? { category: evaluation.categoryId } : {}),
    ...(evaluation.targetDir ? { targetDir: evaluation.targetDir } : {}),
    ...(evaluation.targetPath ? { targetPath: evaluation.targetPath } : {}),
    reason: evaluation.reason,
    group: file.group,
  };
}

export function attachPairing(
  files: ScanFile[],
  items: Map<string, ProjectLibraryPreviewItem>,
  pairs: Map<string, { video?: ScanFile; matches: ScanFile[] }>,
): void {
  for (const file of files) {
    if (!isSubtitle(file)) continue;
    const pair = pairs.get(file.absolute);
    const item = items.get(file.absolute);
    if (!item || !pair) continue;
    if (pair.matches.length > 1) {
      items.set(file.absolute, {
        ...item,
        verdict: "needs_confirmation",
        action: "none",
        conflict: "SUBTITLE_AMBIGUOUS",
        reason: `Subtitle stem matches ${pair.matches.length} videos: ${pair.matches.map((entry) => entry.name).join(", ")}`,
        ...(item.targetPath ? { targetPath: item.targetPath } : {}),
      });
      continue;
    }
    const video = pair.video;
    if (!video) {
      items.set(file.absolute, {
        ...item,
        verdict: "needs_confirmation",
        action: "none",
        conflict: "SUBTITLE_UNPAIRED",
        reason: "No video shares this subtitle stem",
      });
      continue;
    }
    const videoItem = items.get(video.absolute);
    if (videoItem?.verdict === "included" && videoItem.targetDir) {
      items.set(file.absolute, {
        ...item,
        verdict: "included",
        action: "copy",
        matchedRules: item.matchedRules.length > 0 ? item.matchedRules : videoItem.matchedRules,
        targetDir: videoItem.targetDir,
        targetPath: path.posix.join(videoItem.targetDir, file.name),
        reason: `${item.reason}; paired with ${video.relative}`,
        pairedWith: video.relative,
      });
    } else if (videoItem) {
      items.set(file.absolute, {
        ...item,
        verdict: "needs_confirmation",
        action: "none",
        conflict: "SUBTITLE_UNPAIRED",
        reason: `Video ${video.relative} is ${videoItem.verdict}; subtitle is not copied alone`,
        pairedWith: video.relative,
      });
    }
  }
}

export async function markDestinationConflicts(
  items: ProjectLibraryPreviewItem[],
  workspaceRoot: string,
): Promise<void> {
  for (const item of items) {
    if (item.verdict !== "included" || !item.targetPath) continue;
    const absolute = path.join(workspaceRoot, ...item.targetPath.split("/"));
    const info = await lstat(absolute).catch(() => undefined);
    if (!info) continue;
    item.verdict = "needs_confirmation";
    item.action = "none";
    item.conflict = "DEST_EXISTS";
    item.reason = `${item.reason}; destination already exists and stays untouched`;
  }
}

/** A subtitle never becomes the only copy when its paired video needs confirmation. */
export function propagatePairConflicts(items: ProjectLibraryPreviewItem[]): void {
  for (const item of items) {
    if (!item.pairedWith || item.verdict !== "included") continue;
    const video = items.find(
      (entry) =>
        entry.path === item.pairedWith &&
        entry.group?.sourceId === item.group?.sourceId &&
        entry.group?.bindingSubdir === item.group?.bindingSubdir,
    );
    if (video && video.verdict !== "included") {
      item.verdict = "needs_confirmation";
      item.action = "none";
      item.conflict = "SUBTITLE_UNPAIRED";
      item.reason = `Video ${item.pairedWith} is ${video.verdict}; subtitle is not copied alone`;
    }
  }
}

export function summaryFor(items: ProjectLibraryPreviewItem[]): ProjectLibraryPreviewSummary {
  const excludedByRule: Record<string, number> = {};
  let included = 0;
  let needsConfirmation = 0;
  let bytes = 0;
  let conflicts = 0;
  for (const item of items) {
    if (item.verdict === "included") {
      included += 1;
      bytes += item.size;
    } else if (item.verdict === "needs_confirmation") {
      needsConfirmation += 1;
    }
    if (item.conflict) conflicts += 1;
  }
  return {
    total: items.length,
    included,
    excluded: 0,
    needsConfirmation,
    bytes,
    conflicts,
    excludedByRule,
  };
}
