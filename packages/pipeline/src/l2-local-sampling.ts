import { lstat, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { copyReadOnlyFile, sha256File } from "@pifv/fs-guard";
import { type L2BatchProfile } from "./l2-batch-profiles.js";
import { L2_BATCH_PROFILES } from "./l2-batch-fixture-shared.js";
import { L2_EVAL_PROFILE_DEFINITIONS } from "./l2-eval-config.js";
import { type L2EvalClassCounts, type L2EvalProfileReport } from "./l2-eval-report.js";
import { collectSourceFiles } from "@pifv/watcher";

export const L2_LOCAL_SOURCE_ENV: Record<L2BatchProfile, string> = {
  wechat: "PIFV_WECHAT_ROOT",
  wps: "PIFV_WPS_ROOT",
  readest: "PIFV_READEST_ROOT",
  screenshots: "PIFV_SCREENSHOTS_ROOT",
  "media-downloader": "PIFV_MEDIA_DOWNLOAD_ROOT",
  "cache-store": "PIFV_BROWSER_CACHE_ROOT",
  "cloud-drive": "PIFV_ONEDRIVE_ROOT",
};

const PROFILE_ALIASES: Record<string, L2BatchProfile> = {
  wechat: "wechat",
  wps: "wps",
  kingsoft: "wps",
  readest: "readest",
  screenshots: "screenshots",
  screenshot: "screenshots",
  "media-downloader": "media-downloader",
  media: "media-downloader",
  "media-downloads": "media-downloader",
  "yt-dlp": "media-downloader",
  stacher: "media-downloader",
  "cache-store": "cache-store",
  "browser-cache": "cache-store",
  cache: "cache-store",
  "cloud-drive": "cloud-drive",
  onedrive: "cloud-drive",
};

const PROTECTED_EXTENSIONS = new Set([
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite-shm",
  ".sqlite-wal",
  ".sqlite3",
  ".mmkv",
  ".kvdb",
  ".cookies",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".crc",
  ".material",
  ".lock",
  ".tmp",
  ".ini",
  ".part",
  ".ytdl",
  ".aria2",
  ".ldb",
  ".sst",
  ".lnk",
]);

const PROTECTED_DIR_NAMES = new Set([
  "db_storage",
  "all_users",
  "apm_record",
  "business",
  "login",
  "sqlite",
  "migrate",
  "kaccountsdk",
  "kdynsdk",
  "nse",
  "config",
  "userdata",
  "ebwebview",
  "cookies",
  "scripts",
  ".archive",
  ".tmp",
]);

const PROTECTED_NAME_PATTERNS = [
  /^cookies?(?:[._-]|$)/i,
  /^\.849c/i,
  /^personal vault.*\.lnk$/i,
  /^desktop\.ini$/i,
  /^thumbs\.db$/i,
  /^\.persisted-scope$/i,
  /^config\./i,
  /^secrets?\./i,
];

export interface LocalCandidate {
  path: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
}

export interface LocalSourceInput {
  profile: L2BatchProfile;
  root?: string;
  status: "ready" | "missing-env" | "missing-directory";
}

export interface MirroredFile {
  candidate: LocalCandidate;
  mirrorFile: string;
}

export interface MirroredProfile {
  report: L2EvalProfileReport;
  mirrorRoot?: string;
  mirroredFiles: MirroredFile[];
  sourceHashes: Map<string, string>;
}

export function emptyCounts(): L2EvalClassCounts {
  return { asset: 0, cache: 0, protected: 0 };
}

export function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function normalizeProfile(value: string): L2BatchProfile | undefined {
  return PROFILE_ALIASES[value.trim().toLowerCase()];
}

export async function parseSourceMap(
  sourceMap: string | Record<string, string> | undefined,
): Promise<Map<L2BatchProfile, string>> {
  if (!sourceMap) return new Map();
  let text: string;
  if (typeof sourceMap === "string") {
    const trimmed = sourceMap.trim();
    text = trimmed.startsWith("{") ? trimmed : await readFile(trimmed, "utf8");
  } else {
    text = JSON.stringify(sourceMap);
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--source-map must be a JSON object of profile -> directory");
  }
  const result = new Map<L2BatchProfile, string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`--source-map entry ${key} must be a non-empty directory string`);
    }
    const profile = normalizeProfile(key);
    if (!profile) throw new Error(`Unknown --source-map profile: ${key}`);
    result.set(profile, value.trim());
  }
  return result;
}

export function resolveLocalSources(sourceMap: Map<L2BatchProfile, string>): LocalSourceInput[] {
  return L2_BATCH_PROFILES.map((profile) => {
    const mapped = sourceMap.get(profile);
    const root = mapped ?? process.env[L2_LOCAL_SOURCE_ENV[profile]];
    if (!root) return { profile, status: "missing-env" };
    return { profile, root, status: "ready" };
  });
}

function classifySkip(relativePath: string, size: number, maxBytes: number): string | undefined {
  const segments = relativePath.toLowerCase().split("/");
  const fileName = segments.at(-1) ?? "";
  const dirSegments = segments.slice(0, -1);
  if (dirSegments.some((segment) => PROTECTED_DIR_NAMES.has(segment))) return "protected-directory";
  const extension = path.extname(fileName).toLowerCase();
  if (PROTECTED_EXTENSIONS.has(extension)) return "protected-extension";
  if (PROTECTED_NAME_PATTERNS.some((pattern) => pattern.test(fileName))) return "protected-name";
  if (size > maxBytes) return "too-large";
  if (size === 0) return "empty";
  return undefined;
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

export async function collectLocalCandidates(
  root: string,
  maxBytes: number,
  skipReasons: Record<string, number>,
): Promise<{ candidates: LocalCandidate[]; total: number; symlinks: number; truncated: boolean }> {
  const scan = await collectSourceFiles({
    root,
    maxDepth: 10,
    maxEntries: 200_000,
    maxDirectories: 20_000,
  });
  const candidates: LocalCandidate[] = [];
  for (const entry of scan.files) {
    const pathOnlyReason = classifySkip(entry.relativePath, -1, maxBytes);
    if (pathOnlyReason) {
      increment(skipReasons, pathOnlyReason);
      continue;
    }
    let info;
    try {
      info = await lstat(entry.path);
    } catch {
      increment(skipReasons, "unreadable");
      continue;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      increment(skipReasons, "not-regular-file");
      continue;
    }
    const reason = classifySkip(entry.relativePath, info.size, maxBytes);
    if (reason) {
      increment(skipReasons, reason);
      continue;
    }
    candidates.push({
      path: entry.path,
      relativePath: entry.relativePath,
      size: info.size,
      mtimeMs: info.mtimeMs,
    });
  }
  return {
    candidates,
    total: scan.files.length + scan.skippedSymlinks,
    symlinks: scan.skippedSymlinks,
    truncated: scan.truncated,
  };
}

export function stratifiedSample(candidates: readonly LocalCandidate[], limit: number): LocalCandidate[] {
  const groups = new Map<string, LocalCandidate[]>();
  for (const candidate of candidates) {
    const top = candidate.relativePath.split("/")[0] ?? "(root)";
    const bucket = groups.get(top) ?? [];
    bucket.push(candidate);
    groups.set(top, bucket);
  }
  const ordered = [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, bucket]) => bucket.sort((left, right) => left.relativePath.localeCompare(right.relativePath)));
  const selected: LocalCandidate[] = [];
  for (let round = 0; selected.length < limit; round += 1) {
    let added = false;
    for (const bucket of ordered) {
      const candidate = bucket[round];
      if (!candidate) continue;
      selected.push(candidate);
      added = true;
      if (selected.length >= limit) break;
    }
    if (!added) break;
  }
  return selected;
}

export async function mirrorProfile(
  input: LocalSourceInput,
  runRoot: string,
  samplePerSource: number,
  maxBytes: number,
  warnings: string[],
): Promise<MirroredProfile> {
  const base: L2EvalProfileReport = {
    profile: input.profile,
    sourceId: L2_EVAL_PROFILE_DEFINITIONS[input.profile].sourceId,
    root: input.root ?? "",
    exists: false,
    files: 0,
    expected: emptyCounts(),
    observed: emptyCounts(),
    mismatches: [],
  };
  if (!input.root) {
    return {
      report: { ...base, error: `${L2_LOCAL_SOURCE_ENV[input.profile]} is not set` },
      mirroredFiles: [],
      sourceHashes: new Map(),
    };
  }
  let info;
  try {
    info = await lstat(input.root);
  } catch {
    return {
      report: { ...base, error: "directory does not exist" },
      mirroredFiles: [],
      sourceHashes: new Map(),
    };
  }
  if (!info.isDirectory()) {
    return {
      report: { ...base, error: "path is not a directory" },
      mirroredFiles: [],
      sourceHashes: new Map(),
    };
  }

  const skipReasons: Record<string, number> = {};
  const collected = await collectLocalCandidates(input.root, maxBytes, skipReasons);
  if (collected.truncated) warnings.push(`${input.profile}: source traversal hit the file cap`);
  if (collected.symlinks > 0) skipReasons.symlink = collected.symlinks;
  const selected = stratifiedSample(collected.candidates, Math.max(1, samplePerSource));
  if (collected.candidates.length > selected.length) {
    skipReasons["sample-limit"] = collected.candidates.length - selected.length;
  }

  const mirrorRoot = path.join(runRoot, "mirror", input.profile);
  await mkdir(mirrorRoot, { recursive: true });
  const sourceHashes = new Map<string, string>();
  const mirroredFiles: MirroredFile[] = [];
  for (const candidate of selected) {
    const sourceHash = await sha256File(candidate.path);
    const copied = await copyReadOnlyFile({
      sandboxRoot: runRoot,
      destinationRoot: mirrorRoot,
      sourcePath: candidate.path,
      relativePath: candidate.relativePath,
    });
    if (copied.sha256 !== sourceHash) {
      throw new Error(`sample copy hash mismatch for ${candidate.relativePath}`);
    }
    sourceHashes.set(candidate.path, sourceHash);
    mirroredFiles.push({ candidate, mirrorFile: copied.destination });
  }

  return {
    report: {
      ...base,
      exists: true,
      files: mirroredFiles.length,
      sourceFiles: collected.total,
      sampled: mirroredFiles.length,
      skipReasons,
    },
    mirrorRoot,
    mirroredFiles,
    sourceHashes,
  };
}
