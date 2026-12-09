import { readdir } from "node:fs/promises";
import path from "node:path";

import { ensureDirectory, resolveDirectPath, type FileIndexRow } from "@pifv/fs-guard";
import { areDirectoryNamesEquivalent, type PipelineRuntime } from "@pifv/pipeline";
import { isInsideRoot } from "@pifv/shared";

export async function auditVaultStructure(runtime: PipelineRuntime, root: string, limit: number) {
  const sandbox = runtime.config.agent.sandbox;
  const policy = runtime.config.agent.directoryGovernance;
  const workspace = path.join(sandbox.root, sandbox.workspaceDir);
  const start = await resolveDirectPath(root, [workspace]);
  await ensureDirectory(start);
  const pending = [start];
  const issues: Array<{ path: string; issue: string; depth?: number; similarTo?: string }> = [];
  const maxScans = 2_000;
  let scanned = 0;
  let unreadable = 0;
  let skippedLinks = 0;
  let omitted = 0;
  const report = (issue: (typeof issues)[number]): void => {
    if (issues.length < limit) issues.push(issue);
    else omitted += 1;
  };

  let truncated = false;
  while (pending.length && scanned < maxScans) {
    const directory = pending.pop();
    if (!directory) break;
    scanned += 1;
    const depth = path.relative(sandbox.root, directory).split(path.sep).length;
    if (depth > policy.maxDepth) report({ path: directory, depth, issue: "over-depth" });
    try {
      await resolveDirectPath(directory, [workspace]);
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.length === 0 && directory !== workspace) report({ path: directory, issue: "empty" });
      if (
        directory !== workspace &&
        entries.length > 0 &&
        entries.length <= 2 &&
        entries.every((entry) => entry.isFile())
      )
        report({ path: directory, issue: "small leaf (1–2 files)" });

      const siblings: string[] = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) skippedLinks += 1;
        if (!entry.isDirectory()) continue;
        if (pending.length + scanned >= maxScans) {
          truncated = true;
          continue;
        }
        const similar = siblings
          .slice(0, 100)
          .find((name) => areDirectoryNamesEquivalent(name, entry.name, policy.synonymGroups));
        const child = path.join(directory, entry.name);
        if (similar)
          report({ path: child, issue: "similar sibling", similarTo: path.join(directory, similar) });
        siblings.push(entry.name);
        pending.push(child);
      }
    } catch {
      unreadable += 1;
      report({ path: directory, issue: "unreadable" });
    }
  }
  return {
    root: start,
    scanned,
    unreadable,
    skippedLinks,
    truncated: truncated || pending.length > 0,
    omitted,
    issues,
  };
}

function versionStem(file: FileIndexRow): string {
  const name = file.originalName ?? path.basename(file.path);
  return path
    .basename(name, path.extname(name))
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /(?:[\s_.-]*(?:\((?:\d+)\)|(?:v(?:er(?:sion)?)?|rev)[ ._-]*\d+(?:\.\d+)*|20\d{2}[-_.](?:0?[1-9]|1[0-2])[-_.](?:0?[1-9]|[12]\d|3[01])|final|draft|copy|修订版|定稿|终稿|初稿|副本))+$/iu,
      "",
    )
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function versionCandidates(files: FileIndexRow[], workspace: string) {
  const owners = new Map<string, Array<{ stem: string; files: FileIndexRow[] }>>();
  for (const file of files) {
    const stem = versionStem(file);
    if (stem.length < 3 || file.mime === "inode/directory") continue;
    const owner =
      file.project ??
      file.sourceContext?.channelOrProject ??
      (isInsideRoot(workspace, file.path)
        ? path.dirname(file.path)
        : (file.sourceId ?? path.dirname(file.path)));
    const key = JSON.stringify([owner.toLowerCase(), file.ext]);
    const groups = owners.get(key) ?? [];
    const group = groups.find((candidate) => similarStem(candidate.stem, stem));
    if (group) group.files.push(file);
    else groups.push({ stem, files: [file] });
    owners.set(key, groups);
  }
  return [...owners.values()]
    .flatMap((groups) => groups.map((group) => group.files))
    .filter((group) => new Set(group.map((file) => file.sha256)).size > 1);
}

function similarStem(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.min(left.length, right.length) < 8 || Math.abs(left.length - right.length) > 2) return false;
  const leftPairs = new Set(Array.from({ length: left.length - 1 }, (_, i) => left.slice(i, i + 2)));
  const rightPairs = new Set(Array.from({ length: right.length - 1 }, (_, i) => right.slice(i, i + 2)));
  const matches = [...leftPairs].filter((pair) => rightPairs.has(pair)).length;
  return (2 * matches) / (leftPairs.size + rightPairs.size) >= 0.85;
}
