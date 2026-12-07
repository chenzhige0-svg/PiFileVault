import path from "node:path";

import {
  categoryFromTargetDir,
  isWorkspaceTargetDir,
  meaningfulFileNameTokens,
  type ActionPlan,
} from "@pifv/shared";

import type { RouterInput, SemanticRouter } from "./types.js";

interface KeywordRule {
  targetDir: string;
  category: string;
  confidence: number;
  keywords: string[];
  tags: string[];
}

const KEYWORD_RULES: KeywordRule[] = [
  {
    targetDir: "Workspace/Finance",
    category: "Finance",
    confidence: 0.94,
    keywords: ["invoice", "receipt", "statement", "发票", "账单", "报销", "收据"],
    tags: ["finance"],
  },
  {
    targetDir: "Workspace/Career",
    category: "Career",
    confidence: 0.9,
    keywords: ["resume", "curriculum vitae", "portfolio", "简历", "求职", "作品集"],
    tags: ["career"],
  },
  {
    targetDir: "Workspace/Personal",
    category: "Personal",
    confidence: 0.86,
    keywords: ["passport", "id card", "medical record", "身份证", "护照", "病历", "户口"],
    tags: ["personal", "sensitive"],
  },
  {
    targetDir: "Workspace/Documents/Manuals",
    category: "Documents/Manuals",
    confidence: 0.88,
    keywords: ["manual", "handbook", "user guide", "说明书", "手册", "教程"],
    tags: ["manual"],
  },
];

const CODE_MANIFESTS = /(^|\/)(package\.json|pyproject\.toml|cargo\.toml|go\.mod|requirements\.txt|pom\.xml|build\.gradle)$/i;
const CODE_SOURCE = /\.(ts|tsx|js|jsx|py|rs|go|java|kt|c|cpp|cs|rb|php)$/i;

/**
 * Flattens small metadata values into text the keyword matcher can see. Binary
 * previews are skipped and strings are clamped so one huge EXIF blob cannot
 * dominate the haystack.
 */
function metadataEvidence(value: unknown, depth = 0): string[] {
  if (depth > 4 || value === null || value === undefined) return [];
  if (typeof value === "string") return [value.slice(0, 500)];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) {
    return value.slice(0, 100).flatMap((entry) => metadataEvidence(entry, depth + 1));
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "imagePreview" && key !== "pagePreview")
      .slice(0, 50)
      .flatMap(([, entry]) => metadataEvidence(entry, depth + 1));
  }
  return [];
}

interface ExtensionGroup {
  extensions: Set<string>;
  targetDir: string;
  category: string;
  confidence: number;
  reason: string;
}

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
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
  ".sql",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".html",
  ".css",
]);

const EXTENSION_GROUPS: ExtensionGroup[] = [
  {
    extensions: new Set([".pdf"]),
    targetDir: "Workspace/Documents/PDF",
    category: "Documents/PDF",
    confidence: 0.88,
    reason: "PDF extension",
  },
  {
    extensions: new Set([".doc", ".docx", ".odt", ".rtf"]),
    targetDir: "Workspace/Documents/Office",
    category: "Documents/Office",
    confidence: 0.86,
    reason: "Word processing document extension",
  },
  {
    extensions: new Set([".xls", ".xlsx", ".ods", ".csv"]),
    targetDir: "Workspace/Documents/Office",
    category: "Documents/Office",
    confidence: 0.84,
    reason: "Spreadsheet extension",
  },
  {
    extensions: new Set([".ppt", ".pptx", ".odp"]),
    targetDir: "Workspace/Documents/Office",
    category: "Documents/Office",
    confidence: 0.84,
    reason: "Presentation extension",
  },
  {
    extensions: new Set([".txt", ".md", ".markdown", ".rst", ".log", ".org"]),
    targetDir: "Workspace/Documents/Text",
    category: "Documents/Text",
    confidence: 0.82,
    reason: "Plain text extension",
  },
  {
    extensions: new Set([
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
    ]),
    targetDir: "Workspace/Media/Images",
    category: "Media/Images",
    confidence: 0.9,
    reason: "Image extension",
  },
  {
    extensions: new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".wmv", ".flv"]),
    targetDir: "Workspace/Media/Video",
    category: "Media/Video",
    confidence: 0.88,
    reason: "Video extension",
  },
  {
    extensions: new Set([".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".opus"]),
    targetDir: "Workspace/Media/Audio",
    category: "Media/Audio",
    confidence: 0.88,
    reason: "Audio extension",
  },
  {
    extensions: new Set([".srt", ".ass", ".ssa", ".vtt", ".sub", ".sbv"]),
    targetDir: "Workspace/Media/Subtitles",
    category: "Media/Subtitles",
    confidence: 0.9,
    reason: "Subtitle extension",
  },
  {
    extensions: new Set([".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz", ".iso"]),
    targetDir: "Workspace/Archives",
    category: "Archives",
    confidence: 0.82,
    reason: "Archive extension",
  },
  {
    extensions: new Set([
      ".msi",
      ".msix",
      ".msixbundle",
      ".appx",
      ".appxbundle",
      ".pkg",
      ".dmg",
      ".deb",
      ".rpm",
    ]),
    targetDir: "Workspace/Software/Installers",
    category: "Software/Installers",
    confidence: 0.92,
    reason: "Installer package extension",
  },
  {
    extensions: new Set([".appimage"]),
    targetDir: "Workspace/Software/Portable",
    category: "Software/Portable",
    confidence: 0.9,
    reason: "AppImage portable application",
  },
  {
    extensions: new Set([".ttf", ".otf", ".ttc", ".woff", ".woff2", ".eot"]),
    targetDir: "Workspace/Design/Fonts",
    category: "Design/Fonts",
    confidence: 0.9,
    reason: "Font extension",
  },
];

function extensionGroup(extension: string): ExtensionGroup | undefined {
  return EXTENSION_GROUPS.find((group) => group.extensions.has(extension));
}

/**
 * Offline router used by tests, dry runs and users without model credentials.
 * It is intentionally deterministic: no network, no API key, no model calls.
 */
export class MockRouter implements SemanticRouter {
  readonly id = "mock" as const;

  async classify(input: RouterInput): Promise<ActionPlan> {
    const learned = this.learnedPlan(input);
    if (learned) return learned;

    const { profile } = input;
    const evidence = `${profile.name} ${profile.textPreview} ${metadataEvidence(profile.metadata).join(" ")}`.toLowerCase();
    const haystack = evidence;

    for (const rule of KEYWORD_RULES) {
      const keyword = rule.keywords.find((entry) => haystack.includes(entry.toLowerCase()));
      if (keyword) {
        return this.plan(
          profile.path,
          rule.targetDir,
          rule.category,
          rule.confidence,
          [
            `Matched keyword "${keyword}"`,
            ...(rule.tags.includes("sensitive") ? ["Potentially sensitive personal document"] : []),
          ],
          rule.tags,
        );
      }
    }

    // A code project inside an archive is a stronger signal than the .zip
    // extension itself. Only manifest/source entries count; a PDF invoice in a
    // ZIP must stay financial.
    const entries = Array.isArray(profile.metadata.entries)
      ? profile.metadata.entries.filter((entry): entry is string => typeof entry === "string")
      : [];
    const codeEntries = entries.filter((entry) => CODE_MANIFESTS.test(entry) || CODE_SOURCE.test(entry));
    if (codeEntries.length >= 2 || entries.some((entry) => CODE_MANIFESTS.test(entry))) {
      return this.plan(profile.path, "Workspace/Code", "Code", 0.86, [
        `archive contents look like a code project (${codeEntries.slice(0, 3).join(", ") || "manifest found"})`,
      ], ["code"]);
    }

    const extension = profile.ext.toLowerCase();
    if (CODE_EXTENSIONS.has(extension)) {
      return this.plan(profile.path, "Workspace/Code", "Code", 0.84, ["Source code extension"], ["code"]);
    }

    const group = extensionGroup(extension);
    if (group) {
      return this.plan(profile.path, group.targetDir, group.category, group.confidence, [group.reason]);
    }

    if (extension === ".exe") {
      return this.plan(profile.path, "Workspace/Software/Portable", "Software/Portable", 0.78, [
        "Executable without an installer or portable name",
        "Treating it as portable software; the semantic router should confirm",
      ]);
    }

    const mimePrefix = profile.mime.split("/")[0];
    if (mimePrefix === "text") {
      return this.plan(profile.path, "Workspace/Documents/Text", "Documents/Text", 0.72, [
        `Text MIME type ${profile.mime}`,
        "No stronger extension or keyword signal",
      ]);
    }

    return this.plan(profile.path, "Workspace/Unsorted", "Unsorted", 0.3, [
      `Unknown extension "${profile.ext || "<none>"}" and no keyword match`,
      "Low confidence routes to _Review in the pipeline",
    ]);
  }

  /**
   * Short-term preference cache for offline mode. Only a positive correction
   * sharing a filename token is trusted; an undo is a negative signal, never a
   * destination.
   */
  private learnedPlan(input: RouterInput): ActionPlan | undefined {
    const { profile } = input;
    const positive = (input.feedback ?? []).filter(
      (entry) => entry.kind !== "undo" && entry.correctedDir && isWorkspaceTargetDir(entry.correctedDir),
    );
    if (positive.length === 0) return undefined;

    const currentTokens = new Set(meaningfulFileNameTokens(profile.name));
    const relevant = positive.filter((entry) => {
      const tokens = meaningfulFileNameTokens(entry.fileName);
      return tokens.some((token) => currentTokens.has(token));
    });
    if (relevant.length === 0) return undefined;

    const extension = profile.ext.toLowerCase();
    const chosen =
      relevant.find((entry) => entry.fileExt.toLowerCase() === extension) ??
      relevant.find((entry) => entry.mime.toLowerCase() === profile.mime.toLowerCase());
    if (!chosen?.correctedDir) return undefined;

    return {
      sourcePath: profile.path,
      targetDir: chosen.correctedDir,
      category: chosen.category ?? categoryFromTargetDir(chosen.correctedDir),
      confidence: 0.82,
      strategy: "move",
      reasons: [
        `Matched a recent ${chosen.kind} correction${chosen.reason ? `: ${chosen.reason}` : ""}`,
      ],
      tags: chosen.tags ?? [],
      review: false,
      router: "mock",
    };
  }

  private plan(
    sourcePath: string,
    targetDir: string,
    category: string,
    confidence: number,
    reasons: string[],
    tags: string[] = [],
  ): ActionPlan {
    return {
      sourcePath,
      targetDir,
      category,
      confidence,
      strategy: "move",
      reasons,
      tags,
      review: false,
      router: "mock",
    };
  }
}

export function relativeCategory(targetDir: string): string {
  return path.posix.normalize(targetDir.replace(/\\/g, "/"));
}
