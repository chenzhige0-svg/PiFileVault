import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  PythonSidecarPool,
  SidecarPoolError,
  ignoreExpectedError,
  meaningfulFileNameTokens,
  type ExtractionConfig,
  type FileProfile,
} from "@pifv/shared";
import { FileProfileSchema } from "@pifv/shared";
import { listZipEntries } from "@pifv/pi-bridge";

import { isTextLike, mimeFromFileName } from "./mime.js";
import { contentSniffFromMetadata, sniffFileContent } from "./sniff.js";

export class ExtractorError extends Error {
  readonly code: "SPAWN" | "TIMEOUT" | "EXIT" | "PARSE";

  constructor(code: ExtractorError["code"], message: string) {
    super(message);
    this.name = "ExtractorError";
    this.code = code;
  }
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

const GENERIC_FILENAME_MARKERS =
  /^(?:未命名|unnamed|untitled|document|doc|scan|scanned|image|img|dsc|dscn|photo|screenshot|截图|微信图片|新建|download|file|archive|attachment|\d{6,}|[0-9a-f]{16,})(?:[\s_()-]*\d+)*$/i;

const CLEAR_DOMAIN_KEYWORDS = [
  "invoice",
  "receipt",
  "statement",
  "发票",
  "账单",
  "报销",
  "收据",
  "resume",
  "cv",
  "简历",
  "manual",
  "handbook",
  "guide",
  "说明书",
  "手册",
  "教程",
  "setup",
  "installer",
  "portable",
  "绿色版",
  "passport",
  "身份证",
  "护照",
  "病历",
];

const ARCHIVE_EXTENSIONS = new Set([".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz"]);

/**
 * Formats where content extraction (page-1 text, thumbnail, manifest, media
 * tags) must run even when the filename looks semantically descriptive, so we
 * can verify contents, extract real titles, and supply round-1 vision thumbnails.
 */
export const RICH_CONTENT_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".xlsm",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".epub",
  ".jar",
  ".xpi",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tif",
  ".tiff",
  ".heic",
  ".avif",
  ".mp3",
  ".wav",
  ".flac",
  ".aac",
  ".ogg",
  ".opus",
  ".m4a",
  ".wma",
  ".aiff",
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".flv",
  ".wmv",
  ".ts",
  ".html",
  ".htm",
  ".xhtml",
]);

/**
 * True ONLY when filename, extension, and magic sniff already give clear domain
 * signal AND the file is not a rich-content document/archive/image/media format
 * requiring pre-extraction.
 */
export function isClearFromLightProfile(profile: FileProfile): boolean {
  const sniff = contentSniffFromMetadata(profile.metadata);
  if (sniff?.mismatch || sniff?.dangerous) return false;
  const ext = profile.ext.toLowerCase();
  if (ARCHIVE_EXTENSIONS.has(ext) || RICH_CONTENT_EXTENSIONS.has(ext)) return false;

  const stem = profile.name.replace(/\.[^./\\]+$/, "").trim();
  if (!stem || GENERIC_FILENAME_MARKERS.test(stem)) return false;

  const lower = stem.toLowerCase();
  if (CLEAR_DOMAIN_KEYWORDS.some((keyword) => lower.includes(keyword))) {
    return true;
  }

  return meaningfulFileNameTokens(profile.name).length >= 2;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    killer.on("error", () => undefined);
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (killError) {
    // already gone
    ignoreExpectedError(killError);
  }
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(new ExtractorError("SPAWN", `Could not start ${command}: ${String(error)}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree(child.pid);
      reject(new ExtractorError("TIMEOUT", `${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 20_000_000) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2_000_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ExtractorError("SPAWN", `Could not run ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new ExtractorError(
            "EXIT",
            `${command} exited with code ${String(code)}: ${stderr.trim().split(/\r?\n/).slice(-3).join(" | ")}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

function parseProfileOutput(stdout: string): FileProfile {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  let lastError: unknown;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return FileProfileSchema.parse(JSON.parse(candidate));
    } catch (error) {
      lastError = error;
    }
  }
  throw new ExtractorError("PARSE", `Extractor returned invalid FileProfile JSON: ${String(lastError)}`);
}

export interface ExtractOptions {
  light?: boolean;
}

export class ExtractorClient {
  private readonly config: ExtractionConfig;
  private readonly pool: PythonSidecarPool;
  private readonly ownsPool: boolean;

  constructor(config: ExtractionConfig, pool?: PythonSidecarPool) {
    this.config = config;
    if (pool) {
      this.pool = pool;
      this.ownsPool = false;
    } else {
      this.pool = new PythonSidecarPool(config);
      this.ownsPool = true;
    }
  }

  /**
   * Python sidecar pool first, one-shot CLI fallback second, TypeScript fallback
   * third. A missing uv, a timeout, a nonzero exit or malformed JSON all degrade
   * instead of failing the file processing run.
   */
  async extract(filePath: string, knownSha256?: string, options: ExtractOptions = {}): Promise<FileProfile> {
    const resolved = path.resolve(filePath);
    let sidecarError: unknown;

    if (this.config.enabled) {
      try {
        return await this.extractWithPython(resolved, knownSha256, options.light);
      } catch (error) {
        sidecarError = error;
      }
    }

    return this.extractWithTypeScript(resolved, sidecarError, knownSha256);
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.close();
    }
  }

  private async extractWithPython(
    filePath: string,
    knownSha256?: string,
    light?: boolean,
  ): Promise<FileProfile> {
    const projectDir = this.config.projectDir;
    const pyproject = path.join(projectDir, "pyproject.toml");
    if (!existsSync(pyproject)) {
      throw new ExtractorError("SPAWN", `Python project not found at ${pyproject}`);
    }

    let parsed: FileProfile;
    try {
      const raw = await this.pool.request({
        op: "extract",
        path: filePath,
        maxPreviewChars: this.config.maxPreviewChars,
        ...(knownSha256 ? { sha256: knownSha256 } : {}),
        ...(light ? { light: true } : {}),
      });
      parsed = FileProfileSchema.parse(raw);
    } catch (error) {
      if (error instanceof SidecarPoolError && error.code === "TIMEOUT") {
        throw new ExtractorError("TIMEOUT", error.message);
      }
      const hashArgs = [...(knownSha256 ? ["--sha256", knownSha256] : []), ...(light ? ["--light"] : [])];
      const result = await this.runPythonDirectly(filePath, hashArgs);
      parsed = parseProfileOutput(result.stdout);
    }

    return {
      ...parsed,
      path: filePath,
      ...(knownSha256 ? { sha256: knownSha256 } : {}),
      textPreview: parsed.textPreview.slice(0, this.config.maxPreviewChars),
      metadata: { ...parsed.metadata, extractor: "python-sidecar" },
    };
  }

  private async runPythonDirectly(filePath: string, extraArgs: string[] = []): Promise<CommandResult> {
    const cli = path.join(this.config.projectDir, "src", "extractor", "cli.py");
    if (!existsSync(cli)) {
      throw new ExtractorError("SPAWN", `Extractor CLI not found at ${cli}`);
    }
    return runCommand(this.config.pythonCommand, [cli, filePath, ...extraArgs], this.config.timeoutMs);
  }

  /**
   * Lightweight in-process extraction for text previews and ZIP central
   * directories without spawning Python.
   */
  async extractWithTypeScript(
    filePath: string,
    sidecarError?: unknown,
    knownSha256?: string,
  ): Promise<FileProfile> {
    const reason =
      sidecarError instanceof Error
        ? sidecarError.message
        : typeof sidecarError === "string" || typeof sidecarError === "number"
          ? String(sidecarError)
          : "";
    const warnings = reason ? [`Python extractor unavailable: ${reason.slice(0, 500)}`] : [];

    let info;
    try {
      info = await stat(filePath);
    } catch (error) {
      throw new ExtractorError("EXIT", `Cannot read ${filePath}: ${String(error)}`);
    }
    if (!info.isFile()) {
      throw new ExtractorError("EXIT", `Only regular files are supported: ${filePath}`);
    }

    const { sha256File } = await import("@pifv/fs-guard");
    const sha256 = knownSha256 ?? (await sha256File(filePath));
    const ext = path.extname(filePath).toLowerCase();
    const mime = mimeFromFileName(filePath);
    const text = isTextLike(filePath, mime);
    let textPreview = "";
    const extraMetadata: Record<string, unknown> = {};

    if (text && this.config.maxPreviewChars > 0) {
      try {
        const handle = await open(filePath, "r");
        try {
          const buffer = Buffer.alloc(this.config.maxPreviewChars * 4);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const slice = buffer.subarray(0, bytesRead);
          const decoded =
            slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe
              ? slice.subarray(2).toString("utf16le")
              : slice.toString("utf8");
          textPreview = decoded.replace(/\0/g, "").slice(0, this.config.maxPreviewChars);
        } finally {
          await handle.close();
        }
      } catch (error) {
        warnings.push(`Preview read failed: ${String(error)}`);
      }
    } else if (
      (ext === ".zip" || ext === ".jar" || ext === ".xpi" || ext === ".epub") &&
      info.size <= 32 * 1024 * 1024
    ) {
      try {
        const handle = await open(filePath, "r");
        try {
          const buffer = Buffer.alloc(Number(info.size));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const entries = listZipEntries(buffer.subarray(0, bytesRead));
          extraMetadata.archive = "zip";
          extraMetadata.entryCount = entries.length;
          extraMetadata.entries = entries.slice(0, 60).map((entry) => entry.name);
        } finally {
          await handle.close();
        }
      } catch (zipError) {
        // Ignore malformed zip in fallback
        ignoreExpectedError(zipError);
      }
    }

    return FileProfileSchema.parse({
      path: filePath,
      name: path.basename(filePath),
      ext,
      mime,
      size: info.size,
      sha256,
      textPreview,
      metadata: {
        extractor: "typescript-fallback",
        mtimeMs: info.mtimeMs,
        ...extraMetadata,
      },
      warnings,
    });
  }
}

/** Cheap profile for Tier 0/1. No sidecar, no preview, no model call. */
export async function buildBasicProfile(filePath: string): Promise<FileProfile> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new ExtractorError("EXIT", `Only regular files are supported: ${filePath}`);
  }
  const { sha256File } = await import("@pifv/fs-guard");
  const [sha256, contentSniff] = await Promise.all([sha256File(resolved), sniffFileContent(resolved)]);
  const warnings = contentSniff.mismatch
    ? [
        `Content does not match extension ${path.extname(resolved) || "(none)"}: bytes look like ${contentSniff.kind}.`,
      ]
    : [];
  return FileProfileSchema.parse({
    path: resolved,
    name: path.basename(resolved),
    ext: path.extname(resolved).toLowerCase(),
    mime: mimeFromFileName(resolved),
    entryType: "file",
    size: info.size,
    sha256,
    textPreview: "",
    metadata: { extractor: "basic", mtimeMs: info.mtimeMs, contentSniff },
    warnings,
  });
}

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
  const { computeDirectoryManifestDigest } = await import("@pifv/fs-guard");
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
