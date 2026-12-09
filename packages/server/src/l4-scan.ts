import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import type { L4FileKind } from "@pifv/api-contract";
import { sha256File, type FileIndexRow, type Ledger } from "@pifv/fs-guard";
import { isInsideRoot, toPosixPath } from "@pifv/shared";

export class L4ScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "L4ScanError";
  }
}

export interface L4ScannedFile {
  absolutePath: string;
  relativePath: string;
  size: number;
  modifiedAt: number;
  kind: L4FileKind;
  mime: string;
  version: string;
  title: string;
  project?: string;
  category?: string;
  tags: string[];
  ledgerId?: number;
}

export interface L4ScanOptions {
  workspaceRoot: string;
  authorizedSubdirs: readonly string[];
  ledger: Ledger;
  /** Reuse versions for paths whose size and mtime have not changed. */
  previousVersions?: ReadonlyMap<string, { size: number; modifiedAt: number; version: string }>;
  maxFiles?: number;
  maxHashBytes?: number;
}

const FILE_KINDS: Record<string, { kind: L4FileKind; mime: string }> = {
  ".md": { kind: "markdown", mime: "text/markdown" },
  ".markdown": { kind: "markdown", mime: "text/markdown" },
  ".txt": { kind: "text", mime: "text/plain" },
  ".pdf": { kind: "pdf", mime: "application/pdf" },
  ".docx": {
    kind: "docx",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
};

const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  "$recycle.bin",
  "system volume information",
  "recovery",
]);

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExcludedDirectory(name: string): boolean {
  const lower = name.toLowerCase();
  return name.startsWith(".") || name.startsWith("_") || EXCLUDED_DIRECTORIES.has(lower);
}

function isExcludedFile(name: string): boolean {
  return name.startsWith(".") || name.startsWith("~$");
}

function fileKind(name: string): { kind: L4FileKind; mime: string } | undefined {
  return FILE_KINDS[path.extname(name).toLowerCase()];
}

function cleanMetadata(value: string | undefined, maxLength = 300): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function titleFor(fileName: string, displayTitle: string | undefined): string {
  const branded = cleanMetadata(displayTitle, 500);
  if (branded) return branded;
  const extension = path.extname(fileName);
  const base = extension ? fileName.slice(0, -extension.length) : fileName;
  return (base.trim() || fileName).slice(0, 500);
}

function metadataFor(
  ledgerRow: FileIndexRow | undefined,
  fileName: string,
): Pick<L4ScannedFile, "title" | "project" | "category" | "tags" | "ledgerId"> {
  if (!ledgerRow) return { title: titleFor(fileName, undefined), tags: [] };
  return {
    title: titleFor(fileName, ledgerRow.displayTitle),
    ...(cleanMetadata(ledgerRow.project) ? { project: cleanMetadata(ledgerRow.project) } : {}),
    ...(cleanMetadata(ledgerRow.category) ? { category: cleanMetadata(ledgerRow.category) } : {}),
    tags: ledgerRow.tags
      .map((tag) => cleanMetadata(tag, 120))
      .filter((tag): tag is string => tag !== undefined)
      .slice(0, 20),
    ledgerId: ledgerRow.id,
  };
}

async function versionFor(
  absolutePath: string,
  size: number,
  modifiedAt: number,
  ledgerRow: FileIndexRow | undefined,
  previous: L4ScanOptions["previousVersions"],
  maxHashBytes: number,
): Promise<string> {
  const cached = previous?.get(absolutePath);
  if (cached && cached.size === size && cached.modifiedAt === modifiedAt) return cached.version;
  if (ledgerRow?.sha256 && ledgerRow.size === size && ledgerRow.lastSeenAt >= modifiedAt) {
    return `sha256:${ledgerRow.sha256}`;
  }
  if (size <= maxHashBytes) return `sha256:${await sha256File(absolutePath)}`;
  return `stat:${size}:${modifiedAt}`;
}

async function assertAuthorizedRoot(
  workspaceRoot: string,
  realWorkspaceRoot: string,
  relative: string,
): Promise<string> {
  const absolute = path.resolve(workspaceRoot, relative.replace(/\//g, path.sep));
  if (!isInsideRoot(workspaceRoot, absolute) || absolute === path.resolve(workspaceRoot)) {
    throw new L4ScanError(`Authorized directory escapes the Workspace: ${relative}`);
  }
  let info;
  try {
    info = await lstat(absolute);
  } catch (error) {
    throw new L4ScanError(`Authorized directory is not readable: ${relative} (${describeError(error)})`);
  }
  if (info.isSymbolicLink()) {
    throw new L4ScanError(`Authorized directory is a link and is not allowed: ${relative}`);
  }
  if (!info.isDirectory()) {
    throw new L4ScanError(`Authorized directory is not a directory: ${relative}`);
  }
  let real: string;
  try {
    real = await realpath(absolute);
  } catch (error) {
    throw new L4ScanError(`Authorized directory cannot be resolved: ${relative} (${describeError(error)})`);
  }
  if (!isInsideRoot(realWorkspaceRoot, real)) {
    throw new L4ScanError(`Authorized directory resolves outside the Workspace: ${relative}`);
  }
  return absolute;
}

/**
 * Walks only explicitly authorized Workspace subdirectories. Any unreadable
 * directory aborts the whole scan so a partial snapshot can never make a plugin
 * delete entries that still exist.
 */
export async function scanAuthorizedDirs(options: L4ScanOptions): Promise<L4ScannedFile[]> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const maxFiles = Math.max(1, options.maxFiles ?? 50_000);
  const maxHashBytes = Math.max(1, options.maxHashBytes ?? 128 * 1024 * 1024);
  let realWorkspaceRoot: string;
  try {
    const info = await lstat(workspaceRoot);
    if (!info.isDirectory()) throw new L4ScanError("Workspace is not a directory");
    realWorkspaceRoot = await realpath(workspaceRoot);
  } catch (error) {
    if (error instanceof L4ScanError) throw error;
    throw new L4ScanError(`Workspace is not readable: ${describeError(error)}`);
  }

  const roots = [...new Set(options.authorizedSubdirs)].sort((left, right) => left.localeCompare(right));
  const files: L4ScannedFile[] = [];
  const seen = new Set<string>();

  async function walk(directory: string, relativeDirectory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new L4ScanError(`Cannot read directory ${relativeDirectory || "."}: ${describeError(error)}`);
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = toPosixPath(path.relative(workspaceRoot, absolutePath));
      let info;
      try {
        info = await lstat(absolutePath);
      } catch (error) {
        throw new L4ScanError(`Cannot inspect ${relativePath}: ${describeError(error)}`);
      }
      // Junctions are reported as symbolic links on Windows; both are excluded.
      if (info.isSymbolicLink()) continue;

      if (info.isDirectory()) {
        if (isExcludedDirectory(entry.name)) continue;
        let realDirectory: string;
        try {
          realDirectory = await realpath(absolutePath);
        } catch (error) {
          throw new L4ScanError(`Cannot resolve ${relativePath}: ${describeError(error)}`);
        }
        if (!isInsideRoot(realWorkspaceRoot, realDirectory)) continue;
        await walk(absolutePath, `${relativeDirectory}/${entry.name}`);
        continue;
      }
      if (!info.isFile() || isExcludedFile(entry.name)) continue;

      const kind = fileKind(entry.name);
      if (!kind) continue;

      if (!relativePath || relativePath.startsWith("..") || seen.has(relativePath)) continue;
      seen.add(relativePath);
      const ledgerRow = options.ledger.findByPath(absolutePath);
      const metadata = metadataFor(ledgerRow, entry.name);
      files.push({
        absolutePath,
        relativePath,
        size: info.size,
        modifiedAt: Math.trunc(info.mtimeMs),
        kind: kind.kind,
        mime: kind.mime,
        version: await versionFor(
          absolutePath,
          info.size,
          Math.trunc(info.mtimeMs),
          ledgerRow,
          options.previousVersions,
          maxHashBytes,
        ),
        ...metadata,
      });
      if (files.length > maxFiles) {
        throw new L4ScanError(`Authorized library exceeds the ${maxFiles} file scan limit`);
      }
    }
  }

  for (const relative of roots) {
    const absolute = await assertAuthorizedRoot(workspaceRoot, realWorkspaceRoot, relative);
    await walk(absolute, toPosixPath(relative).replace(/\/+$/, ""));
  }

  files.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath, undefined, { numeric: true }),
  );
  return files;
}
