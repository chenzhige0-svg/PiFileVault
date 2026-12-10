import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import type {
  ProjectLibraryCandidate,
  ProjectLibraryDiscoveryResponse,
  ProjectLibraryExtensionCount,
  ProjectLibraryTargetState,
} from "@pifv/api-contract";
import { resolveDirectPath } from "@pifv/fs-guard";
import { isInsideRoot, toPosixPath } from "@pifv/shared";

import { isIgnoredSegment } from "./project-library-rules.js";

export interface ProjectLibrarySource {
  id: string;
  root: string;
  enabled: boolean;
}

export interface ProjectScanFile {
  relativePath: string;
  name: string;
  size: number;
  mtimeMs: number;
  extension: string;
}

export interface ProjectScan {
  files: ProjectScanFile[];
  fileCount: number;
  directoryCount: number;
  totalBytes: number;
  truncated: boolean;
  markers: string[];
  extensions: ProjectLibraryExtensionCount[];
  samplePaths: string[];
}

export interface ProjectScanOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxEntries?: number;
  sampleLimit?: number;
}

const MARKER_WEIGHTS: ReadonlyArray<{ name: string; weight: number; label: string }> = [
  { name: "package.json", weight: 6, label: "Node package manifest" },
  { name: "pnpm-workspace.yaml", weight: 6, label: "pnpm workspace manifest" },
  { name: "pyproject.toml", weight: 5, label: "Python project manifest" },
  { name: "Cargo.toml", weight: 5, label: "Rust crate manifest" },
  { name: "go.mod", weight: 5, label: "Go module manifest" },
  { name: "pom.xml", weight: 5, label: "Maven project manifest" },
  { name: "build.gradle", weight: 4, label: "Gradle build script" },
  { name: "CMakeLists.txt", weight: 4, label: "CMake project" },
  { name: "requirements.txt", weight: 3, label: "Python requirements" },
  { name: "Makefile", weight: 2, label: "Make build script" },
  { name: "Dockerfile", weight: 2, label: "Container definition" },
  { name: "README.md", weight: 3, label: "README" },
  { name: "README.txt", weight: 2, label: "README" },
  { name: ".git", weight: 5, label: "Git repository" },
  { name: "src", weight: 3, label: "source directory" },
  { name: "docs", weight: 2, label: "documentation directory" },
  { name: "data", weight: 2, label: "data directory" },
  { name: "assets", weight: 2, label: "assets directory" },
];

function extensionOf(name: string): string {
  const extension = path.extname(name).toLowerCase();
  return extension || "(none)";
}

export function candidateIdFor(sourceId: string, projectPath: string): string {
  return `cand_${createHash("sha256").update(`${sourceId}\0${projectPath}`).digest("hex").slice(0, 12)}`;
}

export function libraryIdFor(sourceId: string, projectPath: string, targetDir: string): string {
  return `lib_${createHash("sha256")
    .update(`${sourceId}\0${projectPath}\0${targetDir}`)
    .digest("hex")
    .slice(0, 12)}`;
}

export function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "project";
}

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Read-only bounded walk. Symlinks and junctions are never followed. */
export async function scanProjectFiles(
  projectRoot: string,
  options: ProjectScanOptions = {},
): Promise<ProjectScan> {
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 5, 12));
  const maxFiles = Math.max(1, Math.min(options.maxFiles ?? 5_000, 20_000));
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? 20_000, 100_000));
  const sampleLimit = Math.max(1, Math.min(options.sampleLimit ?? 24, 200));

  const files: ProjectScanFile[] = [];
  const extensions = new Map<string, number>();
  const samplePaths: string[] = [];
  const markers: string[] = [];
  let directoryCount = 0;
  let totalBytes = 0;
  let visited = 0;
  let truncated = false;

  for (const marker of MARKER_WEIGHTS) {
    const info = await safeLstat(path.join(projectRoot, marker.name));
    if (info) markers.push(marker.name);
  }

  const pending: Array<{ absolute: string; relative: string; depth: number }> = [
    { absolute: projectRoot, relative: "", depth: 0 },
  ];
  while (pending.length > 0) {
    const current = pending.pop();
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
      if (visited > maxEntries) {
        truncated = true;
        break;
      }
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isIgnoredSegment(entry.name)) continue;
        const absolute = path.join(current.absolute, entry.name);
        const info = await safeLstat(absolute);
        if (!info?.isDirectory() || info.isSymbolicLink()) continue;
        directoryCount += 1;
        if (current.depth + 1 < maxDepth) {
          pending.push({ absolute, relative, depth: current.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const absolute = path.join(current.absolute, entry.name);
      const info = await safeLstat(absolute);
      if (!info?.isFile() || info.isSymbolicLink()) continue;
      const extension = extensionOf(entry.name);
      files.push({
        relativePath: relative,
        name: entry.name,
        size: info.size,
        mtimeMs: info.mtimeMs,
        extension,
      });
      extensions.set(extension, (extensions.get(extension) ?? 0) + 1);
      totalBytes += info.size;
      if (samplePaths.length < sampleLimit) samplePaths.push(relative);
    }
    if (truncated) break;
  }

  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    files,
    fileCount: files.length,
    directoryCount,
    totalBytes,
    truncated,
    markers,
    extensions: [...extensions.entries()]
      .map(([extension, count]) => ({ extension, count }))
      .sort((left, right) => right.count - left.count || left.extension.localeCompare(right.extension))
      .slice(0, 16),
    samplePaths,
  };
}

function scoreFor(scan: ProjectScan): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  for (const marker of MARKER_WEIGHTS) {
    if (!scan.markers.includes(marker.name)) continue;
    score += marker.weight;
    reasons.push(`Found ${marker.label} (${marker.name})`);
  }
  score += Math.min(scan.fileCount / 10, 5);
  score += Math.min(scan.extensions.length, 5);
  reasons.push(
    `${scan.fileCount} file(s) across ${scan.directoryCount} director${scan.directoryCount === 1 ? "y" : "ies"}`,
  );
  if (scan.extensions.length > 0) {
    reasons.push(
      `Top types: ${scan.extensions
        .slice(0, 5)
        .map((entry) => `${entry.extension} (${entry.count})`)
        .join(", ")}`,
    );
  }
  if (scan.truncated) reasons.push("Scan hit its bounded entry budget; evidence is partial");
  return { score, reasons };
}

function confidenceFor(score: number): number {
  return Math.max(0.2, Math.min(0.98, 0.3 + score / 25));
}

export interface DiscoverOptions {
  sources: readonly ProjectLibrarySource[];
  maxCandidates: number;
  inspectTarget: (targetDir: string) => Promise<ProjectLibraryTargetState>;
  now?: () => number;
}

function proposedTarget(name: string): string {
  return `Projects/${slugify(name)}`;
}

async function candidateFor(
  source: ProjectLibrarySource,
  projectRoot: string,
  projectPath: string,
  name: string,
  inspectTarget: DiscoverOptions["inspectTarget"],
): Promise<ProjectLibraryCandidate | undefined> {
  const resolved = await resolveDirectPath(projectRoot, [source.root]).catch(() => undefined);
  if (!resolved) return undefined;
  const info = await safeLstat(resolved);
  if (!info?.isDirectory()) return undefined;
  const scan = await scanProjectFiles(resolved, { maxDepth: 4, maxFiles: 1_200, maxEntries: 8_000 });
  const { score, reasons } = scoreFor(scan);
  if (score < 2 && scan.fileCount < 5) return undefined;
  const targetDir = proposedTarget(name);
  return {
    candidateId: candidateIdFor(source.id, projectPath),
    sourceId: source.id,
    sourceRoot: source.root,
    projectPath,
    name,
    proposedTargetDir: targetDir,
    score,
    confidence: confidenceFor(score),
    fileCount: scan.fileCount,
    directoryCount: scan.directoryCount,
    totalBytes: scan.totalBytes,
    truncated: scan.truncated,
    markers: scan.markers,
    extensions: scan.extensions,
    samplePaths: scan.samplePaths,
    reasons,
    target: await inspectTarget(targetDir),
  };
}

/** Discovery only reads metadata; it never creates a preview, library or target. */
export async function discoverProjectCandidates(
  options: DiscoverOptions,
): Promise<ProjectLibraryDiscoveryResponse> {
  const scannedRoots: ProjectLibraryDiscoveryResponse["scannedRoots"] = [];
  const candidates: ProjectLibraryCandidate[] = [];
  let truncated = false;

  for (const source of options.sources) {
    if (!source.enabled) continue;
    let info;
    try {
      info = await lstat(source.root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      scannedRoots.push({
        sourceId: source.id,
        root: source.root,
        status: code === "ENOENT" ? "missing" : "error",
        ...(code === "ENOENT" ? {} : { error: error instanceof Error ? error.message : String(error) }),
      });
      continue;
    }
    if (!info.isDirectory()) {
      scannedRoots.push({ sourceId: source.id, root: source.root, status: "not-directory" });
      continue;
    }
    scannedRoots.push({ sourceId: source.id, root: source.root, status: "scanned" });

    const rootCandidate = await candidateFor(
      source,
      source.root,
      ".",
      path.basename(source.root) || source.id,
      options.inspectTarget,
    );
    if (rootCandidate) candidates.push(rootCandidate);

    let entries;
    try {
      entries = await readdir(source.root, { withFileTypes: true });
    } catch (error) {
      const target = scannedRoots[scannedRoots.length - 1];
      if (target) {
        target.status = "error";
        target.error = error instanceof Error ? error.message : String(error);
      }
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (isIgnoredSegment(entry.name)) continue;
      const absolute = path.join(source.root, entry.name);
      if (!isInsideRoot(source.root, absolute)) continue;
      const candidate = await candidateFor(
        source,
        absolute,
        toPosixPath(path.relative(source.root, absolute)),
        entry.name,
        options.inspectTarget,
      );
      if (candidate) {
        candidates.push(candidate);
        if (candidate.truncated) truncated = true;
      }
    }
  }

  candidates.sort(
    (left, right) =>
      right.score - left.score ||
      left.name.localeCompare(right.name) ||
      left.sourceId.localeCompare(right.sourceId),
  );
  if (candidates.length > options.maxCandidates) truncated = true;
  return {
    scannedAt: (options.now ?? Date.now)(),
    candidates: candidates.slice(0, options.maxCandidates),
    scannedRoots,
    truncated,
  };
}
