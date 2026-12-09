import { open } from "node:fs/promises";
import path from "node:path";

export type ContentKind =
  | "pdf"
  | "zip"
  | "ole"
  | "rar"
  | "7z"
  | "gzip"
  | "bzip2"
  | "xz"
  | "ar"
  | "iso"
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "tiff"
  | "mp4"
  | "riff"
  | "mp3"
  | "ogg"
  | "flac"
  | "pe"
  | "elf"
  | "macho"
  | "html"
  | "text"
  | "binary"
  | "unknown";

export interface ContentSniff {
  kind: ContentKind;
  /** True when the extension claims a different container than the bytes. */
  mismatch: boolean;
  /** A dangerous payload hiding behind a document/media extension. */
  dangerous: boolean;
}

const HEADER_BYTES = 8_192;

const ZIP_EXTENSIONS = new Set([
  ".zip",
  ".jar",
  ".xpi",
  ".epub",
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".apk",
  ".whl",
  ".vsix",
  ".crx",
]);

const OLE_EXTENSIONS = new Set([".doc", ".xls", ".ppt", ".msi", ".msg", ".pub", ".vsd"]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".rst",
  ".log",
  ".org",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".gitignore",
  ".dockerfile",
  ".gradle",
  ".srt",
  ".vtt",
  ".ass",
  ".ssa",
  ".sub",
  ".sbv",
]);

const EXPECTED_BY_KIND: Partial<Record<ContentKind, Set<string>>> = {
  pdf: new Set([".pdf"]),
  zip: ZIP_EXTENSIONS,
  ole: OLE_EXTENSIONS,
  rar: new Set([".rar"]),
  "7z": new Set([".7z"]),
  gzip: new Set([".gz", ".tgz"]),
  bzip2: new Set([".bz2", ".tbz2"]),
  xz: new Set([".xz", ".txz"]),
  ar: new Set([".deb", ".a", ".lib"]),
  iso: new Set([".iso"]),
  png: new Set([".png"]),
  jpeg: new Set([".jpg", ".jpeg", ".jpe"]),
  gif: new Set([".gif"]),
  webp: new Set([".webp"]),
  bmp: new Set([".bmp"]),
  tiff: new Set([".tif", ".tiff"]),
  mp4: new Set([".mp4", ".m4a", ".m4v", ".mov", ".3gp", ".heic", ".avif"]),
  riff: new Set([".wav", ".avi"]),
  mp3: new Set([".mp3"]),
  ogg: new Set([".ogg", ".opus", ".oga"]),
  flac: new Set([".flac"]),
  pe: new Set([".exe", ".dll", ".sys", ".scr", ".cpl", ".ocx"]),
  elf: new Set([".elf", ".so", ".o", ".appimage"]),
  macho: new Set([".dylib", ".macho", ".app"]),
  html: new Set([".html", ".htm", ".xhtml"]),
  text: TEXT_EXTENSIONS,
};

const DANGEROUS_KINDS = new Set<ContentKind>(["pe", "elf", "macho", "html"]);

function startsWith(buffer: Buffer, bytes: readonly number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

function asciiAt(buffer: Buffer, text: string, offset = 0): boolean {
  return buffer.subarray(offset, offset + text.length).toString("latin1") === text;
}

function detectKind(buffer: Buffer): ContentKind {
  if (startsWith(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"; // %PDF-
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buffer, [0x50, 0x4b, 0x05, 0x06])) {
    return "zip";
  }
  if (startsWith(buffer, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return "rar";
  if (startsWith(buffer, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z";
  if (startsWith(buffer, [0x1f, 0x8b])) return "gzip";
  if (startsWith(buffer, [0x42, 0x5a, 0x68])) return "bzip2";
  if (startsWith(buffer, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return "xz";
  if (startsWith(buffer, [0x21, 0x3c, 0x61, 0x72, 0x63, 0x68, 0x3e])) return "ar";
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return "jpeg";
  if (asciiAt(buffer, "GIF87a") || asciiAt(buffer, "GIF89a")) return "gif";
  if (asciiAt(buffer, "RIFF") && asciiAt(buffer, "WEBP", 8)) return "webp";
  if (asciiAt(buffer, "RIFF") && (asciiAt(buffer, "WAVE", 8) || asciiAt(buffer, "AVI ", 8))) return "riff";
  if (startsWith(buffer, [0x42, 0x4d])) return "bmp";
  if (startsWith(buffer, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buffer, [0x4d, 0x4d, 0x00, 0x2a]))
    return "tiff";
  if (asciiAt(buffer, "ftyp", 4)) return "mp4";
  if (asciiAt(buffer, "ID3")) return "mp3";
  if (asciiAt(buffer, "OggS")) return "ogg";
  if (asciiAt(buffer, "fLaC")) return "flac";
  if (startsWith(buffer, [0x7f, 0x45, 0x4c, 0x46])) return "elf";
  if (startsWith(buffer, [0x4d, 0x5a])) return "pe";
  if (
    startsWith(buffer, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWith(buffer, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWith(buffer, [0xcf, 0xfa, 0xed, 0xfe]) ||
    startsWith(buffer, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return "macho";
  }
  if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  if (buffer.length > 0x8005 && asciiAt(buffer, "CD001", 0x8001)) return "iso";

  // UTF-16 BOMs are text even though they contain zero bytes.
  if (startsWith(buffer, [0xff, 0xfe]) || startsWith(buffer, [0xfe, 0xff])) return "text";

  const sample = buffer.subarray(0, Math.min(buffer.length, 4_096));
  if (sample.includes(0)) return "binary";

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(sample);
  } catch {
    return "binary";
  }
  const control = decoded.replace(/[\n\r\t]/g, "").match(/[\u0001-\u001f\u007f]/g)?.length ?? 0;
  if (decoded.length > 0 && control / decoded.length > 0.05) return "binary";
  const leading = decoded.trimStart().slice(0, 512).toLowerCase();
  if (leading.startsWith("<!doctype html") || leading.startsWith("<html") || leading.startsWith("<script")) {
    return "html";
  }
  if (leading.startsWith("#!")) return "text";
  return "text";
}

export async function sniffFileContent(filePath: string): Promise<ContentSniff> {
  const extension = path.extname(filePath).toLowerCase();
  let buffer: Buffer;
  try {
    const handle = await open(filePath, "r");
    try {
      const allocated = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await handle.read(allocated, 0, allocated.length, 0);
      buffer = allocated.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return { kind: "unknown", mismatch: false, dangerous: false };
  }

  const kind = detectKind(buffer);
  const expected = EXPECTED_BY_KIND[kind];
  const mismatch = Boolean(expected && expected.size > 0 && !expected.has(extension));
  const dangerous =
    mismatch && DANGEROUS_KINDS.has(kind) && !TEXT_EXTENSIONS.has(extension) && !expected?.has(extension);
  return { kind, mismatch, dangerous };
}

export function contentSniffFromMetadata(metadata: Record<string, unknown>): ContentSniff | undefined {
  const value = metadata.contentSniff;
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ContentSniff>;
  if (typeof candidate.kind !== "string") return undefined;
  return {
    kind: candidate.kind,
    mismatch: candidate.mismatch === true,
    dangerous: candidate.dangerous === true,
  };
}
