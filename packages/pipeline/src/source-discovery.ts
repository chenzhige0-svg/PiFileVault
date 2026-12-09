import { lstat } from "node:fs/promises";
import path from "node:path";

import { resolveDirectPath } from "@pifv/fs-guard";
import { isInsideRoot, sandboxPaths, type LoadedConfig, type SourcePolicy } from "@pifv/shared";
import { collectSourceFiles, createAdapter, type SourceFileEntry } from "@pifv/watcher";

const DATABASE = /\.(?:db|sqlite3?|ldb)(?:[-.](?:wal|shm|journal))?$/i;
const CACHE = /^(?:cache|caches|thumbnails?|logs?|temp|tmp|avatars?)$/i;
const DATE = /^\d{4}[-_]\d{2}(?:[-_]\d{2})?$/;
const PROJECT = /^(?:projects?|workspaces?)$/i;
const SOFTWARE: [RegExp, string][] = [
  [/wechat|weixin|xwechat|微信/i, "WeChat"],
  [/dingtalk|钉钉/i, "DingTalk"],
  [/feishu|飞书|\blark\b/i, "Feishu"],
  [/^(?:qq|nt_qq)(?:$|[ ._-])/i, "QQ"],
  [/\bwps\b|kingsoft|office6/i, "WPS Office"],
  [/readest|bilingify/i, "Readest"],
  [/yt-dlp|stacher|media-download/i, "Media Downloader"],
];

export async function checkSourceDirectory(config: LoadedConfig, root: string, id?: string): Promise<string> {
  const resolved = path.resolve(root);
  const driveRoot = path.parse(resolved).root;
  const sandbox = sandboxPaths(config.agent);
  const overlaps = (candidate: string) =>
    isInsideRoot(resolved, candidate) || isInsideRoot(candidate, resolved);
  if (
    resolved === driveRoot ||
    [config.repoRoot, config.configDir, sandbox.workspace, sandbox.trash, sandbox.review].some(overlaps)
  ) {
    throw new Error("Select a specific software directory outside protected project and vault directories");
  }
  if (
    id &&
    config.sources.sources.some((source) =>
      source.id === id ? source.kind !== "l2" : source.enabled && overlaps(source.root),
    )
  ) {
    throw new Error("The source would replace an L1 source or overlap another enabled source");
  }
  await resolveDirectPath(resolved, [driveRoot]);
  if (!(await lstat(resolved)).isDirectory()) throw new Error(`Source root is not a directory: ${resolved}`);
  return resolved;
}

function summarize(entry: SourceFileEntry) {
  const parts = entry.relativePath.split("/");
  const name = parts.pop() ?? "";
  const cacheDir = parts.find((part) => CACHE.test(part));
  const projectIndex = parts.findIndex((part) => PROJECT.test(part));
  return {
    path: entry.relativePath,
    kind: DATABASE.test(name) ? "database" : cacheDir ? "cache" : "asset",
    cacheDir,
    dateFolder: parts.find((part) => DATE.test(part)),
    project: projectIndex >= 0 ? parts[projectIndex + 1] : undefined,
  };
}

export async function inspectSourceDirectory(
  config: LoadedConfig,
  root: string,
  limit: number,
  signal?: AbortSignal,
) {
  const directory = await checkSourceDirectory(config, root);
  const scan = await collectSourceFiles({
    root: directory,
    maxDepth: 3,
    maxEntries: limit,
    maxDirectories: 250,
    ...(signal ? { signal } : {}),
  });
  const sample = scan.files.map(summarize);
  const softwareHints = SOFTWARE.flatMap(([pattern, name]) =>
    [path.basename(directory), ...sample.map((entry) => entry.path)].some((entry) => pattern.test(entry))
      ? [name]
      : [],
  );
  return {
    root: directory,
    sample,
    softwareHints,
    truncated: scan.truncated,
    skippedSymlinks: scan.skippedSymlinks,
    errors: scan.errors.slice(0, 10),
  };
}

export async function previewSourceProposal(
  config: LoadedConfig,
  source: SourcePolicy,
  limit: number,
  signal?: AbortSignal,
) {
  const root = await checkSourceDirectory(config, source.root, source.id);
  const adapter = createAdapter(source);
  const scan = await collectSourceFiles({
    root,
    maxDepth: source.maxDepth,
    maxEntries: limit,
    maxDirectories: 250,
    ...(signal ? { signal } : {}),
  });
  const entries = await Promise.all(
    scan.files.map(async (entry) => {
      const classification = adapter.classifyEntry(entry.path);
      const parentParts = entry.relativePath.split("/").slice(0, -1);
      const bypassed =
        adapter.shouldIgnore(entry.path) ||
        parentParts.some((_, index) =>
          adapter.shouldIgnoreDirectory(path.join(root, ...parentParts.slice(0, index + 1))),
        );
      return {
        path: entry.relativePath,
        ...classification,
        ...(!bypassed && source.customAdapter ? { context: await adapter.extractContext(entry.path) } : {}),
        queued: source.enabled && !bypassed,
      };
    }),
  );
  return {
    source: source.id,
    root,
    entries,
    truncated: scan.truncated,
    skippedSymlinks: scan.skippedSymlinks,
    errors: scan.errors.slice(0, 10),
  };
}
