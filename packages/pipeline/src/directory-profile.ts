import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { computeDirectoryManifestDigest } from "@pifv/fs-guard";
import { FileProfileSchema, ignoreExpectedError, type FileProfile } from "@pifv/shared";

import { ExtractorError } from "./extractor-error.js";

const DIRECTORY_PROJECT_MARKERS = new Set([
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "cmakelists.txt",
  "makefile",
  "tsconfig.json",
  "requirements.txt",
]);

/**
 * Summarizes an atomic top-level directory (e.g. extracted archive, green
 * software bundle, or saved project folder) into a bounded `FileProfile`.
 */
export async function buildDirectoryProfile(dirPath: string): Promise<FileProfile> {
  const resolved = path.resolve(dirPath);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ExtractorError("EXIT", `Only regular directories are supported: ${dirPath}`);
  }
  const manifest = await computeDirectoryManifestDigest(resolved);

  const extCounts = new Map<string, number>();
  const sampleEntries: string[] = [];
  const projectMarkers: string[] = [];
  let readmeSnippet = "";
  let dirCount = 0;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolved, depth: 0 }];
  let current: { dir: string; depth: number } | undefined;
  while (sampleEntries.length < 40 && (current = queue.shift()) !== undefined) {
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.dir, entry.name);
      const rel = path.relative(resolved, full).replace(/\\/g, "/");
      if (sampleEntries.length < 40) sampleEntries.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) {
        dirCount += 1;
        if (current.depth < 2 && !entry.name.startsWith(".")) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        const ext = path.extname(lower) || "(none)";
        extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
        if (DIRECTORY_PROJECT_MARKERS.has(lower)) {
          projectMarkers.push(rel);
        }
        if (!readmeSnippet && (lower === "readme.md" || lower === "readme.txt" || lower === "package.json")) {
          try {
            const raw = await readFile(full, "utf8");
            readmeSnippet = raw.replace(/\0/g, "").slice(0, 1200).trim();
          } catch (snippetError) {
            // ignore unreadable snippet
            ignoreExpectedError(snippetError);
          }
        }
      }
    }
  }

  const topExtensions = [...extCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([ext, count]) => `${ext}(${count})`);

  const previewParts = [
    `Directory bundle (${manifest.fileCount} files, ${dirCount} dirs, ${manifest.totalBytes} bytes)`,
    topExtensions.length ? `Extensions: ${topExtensions.join(", ")}` : "",
    projectMarkers.length ? `Markers: ${projectMarkers.join(", ")}` : "",
    sampleEntries.length ? `Entries: ${sampleEntries.slice(0, 20).join(", ")}` : "",
    readmeSnippet ? `Notes:\n${readmeSnippet}` : "",
  ].filter(Boolean);

  return FileProfileSchema.parse({
    path: resolved,
    name: path.basename(resolved),
    ext: "",
    mime: "inode/directory",
    entryType: "directory",
    size: manifest.totalBytes,
    sha256: manifest.digest,
    textPreview: previewParts.join("\n").slice(0, 4_000),
    metadata: {
      extractor: "directory-profile",
      entryType: "directory",
      mtimeMs: info.mtimeMs,
      fileCount: manifest.fileCount,
      dirCount,
      totalBytes: manifest.totalBytes,
      extensions: Object.fromEntries(extCounts),
      projectMarkers,
      sampleEntries,
    },
    warnings: [],
  });
}
