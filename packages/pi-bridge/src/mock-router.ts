import path from "node:path";

import {
  categoryFromTargetDir,
  isLowInformationFileName,
  isWorkspaceTargetDir,
  meaningfulFileNameTokens,
  type ActionPlan,
  type SourceContext,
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
    targetDir: "Workspace/Documents/Contracts",
    category: "Documents/Contracts",
    confidence: 0.88,
    keywords: ["contract", "agreement", "non-disclosure", "nda", "合同", "协议", "甲方", "乙方"],
    tags: ["contract", "legal"],
  },
  {
    targetDir: "Workspace/Documents/Manuals",
    category: "Documents/Manuals",
    confidence: 0.88,
    keywords: ["manual", "handbook", "user guide", "说明书", "手册", "教程"],
    tags: ["manual"],
  },
  {
    targetDir: "Workspace/Documents/Papers",
    category: "Documents/Papers",
    confidence: 0.86,
    keywords: ["abstract", "arxiv", "doi:", "references", "et al.", "论文", "摘要", "参考文献"],
    tags: ["paper", "research"],
  },
  {
    targetDir: "Workspace/Media/Screenshots",
    category: "Media/Screenshots",
    confidence: 0.88,
    keywords: ["screenshot", "screencap", "screen shot", "截图", "截屏"],
    tags: ["screenshot"],
  },
];

const EXISTING_DIR_SYNONYMS: Record<string, string[]> = {
  invoices: ["invoice", "receipt", "billing", "发票", "收据", "报销"],
  receipts: ["receipt", "invoice", "收据", "账单"],
  contracts: ["contract", "agreement", "nda", "合同", "协议"],
  agreements: ["contract", "agreement", "nda", "合同", "协议"],
  papers: ["paper", "arxiv", "abstract", "thesis", "论文", "期刊"],
  manuals: ["manual", "handbook", "guide", "说明书", "手册", "教程"],
  notes: ["note", "memo", "minutes", "笔记", "备忘", "纪要"],
  memos: ["note", "memo", "minutes", "备忘", "纪要"],
  screenshots: ["screenshot", "screencap", "截图", "截屏"],
  books: ["book", "ebook", "textbook", "书籍", "电子书", "教材"],
  ebooks: ["book", "ebook", "textbook", "书籍", "电子书"],
  tax: ["tax", "税务", "税单", "个税"],
  reports: ["report", "summary", "quarterly", "annual", "报告", "汇报", "年报", "季报"],
  resumes: ["resume", "cv", "curriculum vitae", "简历"],
  images: ["image", "photo", "picture", "jpg", "png", "照片", "图片"],
};

function findMatchingExistingSubdir(
  input: RouterInput,
  haystack: string,
  profile: RouterInput["profile"],
): string | undefined {
  const candidates = input.existingDirs.filter((dir) => dir.path.split("/").filter(Boolean).length >= 3);
  if (candidates.length === 0) return undefined;

  const fileTokens = new Set([
    ...meaningfulFileNameTokens(profile.name).map((t) => t.toLowerCase()),
    ...meaningfulFileNameTokens(profile.textPreview.slice(0, 800)).map((t) => t.toLowerCase()),
  ]);
  const ext = profile.ext.toLowerCase();

  let bestPath: string | undefined;
  let bestScore = 0;

  for (const dir of candidates) {
    const leaf = (dir.path.split("/").at(-1) ?? "").toLowerCase();
    const leafTokens = meaningfulFileNameTokens(leaf).map((t) => t.toLowerCase());
    let score = 0;

    for (const token of leafTokens) {
      if (token.length >= 2 && (haystack.includes(token) || fileTokens.has(token))) {
        score += 10;
      }
      const synonyms = EXISTING_DIR_SYNONYMS[token] ?? [];
      for (const syn of synonyms) {
        if (haystack.includes(syn)) {
          score += 8;
          break;
        }
      }
    }

    // Require strong semantic token match; sample extension similarity is only a tiebreaker.
    if (score >= 8) {
      if (ext && dir.sampleFiles.some((sample) => sample.toLowerCase().endsWith(ext))) {
        score += 2;
      }
      for (const sample of dir.sampleFiles) {
        for (const st of meaningfulFileNameTokens(sample)) {
          if (st.length >= 3 && fileTokens.has(st.toLowerCase())) {
            score += 3;
          }
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestPath = dir.path;
      }
    }
  }

  return bestPath;
}

const CODE_MANIFESTS =
  /(^|\/)(package\.json|pyproject\.toml|cargo\.toml|go\.mod|requirements\.txt|pom\.xml|build\.gradle)$/i;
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
      .filter(
        ([key]) =>
          key !== "imagePreview" &&
          key !== "pagePreview" &&
          key !== "contentSniff" &&
          key !== "companionPaths",
      )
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

/** Flattens adapter evidence into the same lowercase haystack as metadata. */
function sourceContextEvidence(context: SourceContext | undefined): string[] {
  if (!context) return [];
  return [
    context.software,
    context.relativePath,
    context.inferredDate,
    context.channelOrProject,
    context.classificationReason,
    ...(context.hints ?? []),
    ...metadataEvidence(context.sidecarMetadata),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function sidecarString(context: SourceContext | undefined, keys: readonly string[]): string | undefined {
  if (!context?.sidecarMetadata) return undefined;
  for (const key of keys) {
    const value = context.sidecarMetadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function safeNamePart(value: string, max = 80): string {
  return value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._\s-]+|[._\s-]+$/g, "")
    .slice(0, max);
}

/**
 * Deterministic offline semantic rename. Only low-information names are
 * touched, and only when the adapter supplied a stable subject or project.
 */
function contextTargetName(profile: {
  name: string;
  ext: string;
  sourceContext?: SourceContext;
}): string | undefined {
  const context = profile.sourceContext;
  if (!context || !isLowInformationFileName(profile.name)) return undefined;
  const extension = profile.ext || "";
  const title = sidecarString(context, ["title", "subject", "documentTitle", "name", "fileName"]);
  const parts: string[] = [];
  if (title) {
    const withoutExtension = title.replace(/\.[A-Za-z0-9]{1,8}$/, "");
    const safe = safeNamePart(withoutExtension);
    if (safe) parts.push(safe);
  } else {
    const subject = context.channelOrProject ?? context.software;
    if (!subject) return undefined;
    const safe = safeNamePart(subject);
    if (safe) parts.push(safe);
    if (context.inferredDate) parts.push(context.inferredDate);
  }
  if (parts.length === 0) return undefined;
  return `${parts.join("_")}${extension}`.slice(0, 160);
}

/**
 * Offline router used by tests, dry runs and users without model credentials.
 * It is intentionally deterministic: no network, no API key, no model calls.
 */
export class MockRouter implements SemanticRouter {
  readonly id = "mock" as const;

  classify(input: RouterInput): Promise<ActionPlan> {
    return Promise.resolve(this.classifySync(input));
  }

  private classifySync(input: RouterInput): ActionPlan {
    const { profile } = input;
    const targetName = contextTargetName(profile);
    const learned = this.learnedPlan(input);
    if (learned) {
      return {
        ...learned,
        ...(targetName ? { targetName } : {}),
        ...(targetName
          ? { reasons: [...learned.reasons, "source context supplied a stable targetName"] }
          : {}),
      };
    }

    const evidence =
      `${profile.name} ${profile.textPreview} ${metadataEvidence(profile.metadata).join(" ")} ${sourceContextEvidence(profile.sourceContext).join(" ")}`.toLowerCase();
    const haystack = evidence;

    const existingSubdir = findMatchingExistingSubdir(input, haystack, profile);
    if (existingSubdir) {
      return this.plan(
        profile.path,
        existingSubdir,
        categoryFromTargetDir(existingSubdir),
        0.89,
        [`Reused existing directory "${existingSubdir}" matching file evidence`],
        [],
        targetName,
      );
    }

    for (const rule of KEYWORD_RULES) {
      const keyword = rule.keywords.find((entry) => haystack.includes(entry.toLowerCase()));
      if (keyword) {
        // When the target top-level or subdir exists vs doesn't, keep top-level allowlisted targets
        // immediately usable on fresh workspaces while allowing confirmed subdir growth.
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
          targetName,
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
      return this.plan(
        profile.path,
        "Workspace/Code",
        "Code",
        0.86,
        [
          `archive contents look like a code project (${codeEntries.slice(0, 3).join(", ") || "manifest found"})`,
        ],
        ["code"],
        targetName,
      );
    }

    const extension = profile.ext.toLowerCase();
    if (profile.entryType === "directory") {
      const markers = Array.isArray(profile.metadata.projectMarkers)
        ? profile.metadata.projectMarkers.filter((entry): entry is string => typeof entry === "string")
        : [];
      if (
        markers.length > 0 ||
        /\b(src|tsconfig|package\.json|pyproject\.toml|cargo\.toml)\b/i.test(haystack)
      ) {
        return this.plan(
          profile.path,
          "Workspace/Code",
          "Code",
          0.85,
          [`Directory looks like a code project (${markers.slice(0, 3).join(", ") || "project structure"})`],
          ["code", "folder"],
          targetName,
        );
      }
      const exts =
        profile.metadata.extensions && typeof profile.metadata.extensions === "object"
          ? (profile.metadata.extensions as Record<string, unknown>)
          : {};
      if (Number(exts[".exe"] ?? 0) > 0 || Number(exts[".msi"] ?? 0) > 0 || Number(exts[".dll"] ?? 0) > 0) {
        return this.plan(
          profile.path,
          "Workspace/Software/Portable",
          "Software/Portable",
          0.84,
          ["Directory contains desktop application binaries (.exe/.dll)"],
          ["software", "portable", "folder"],
          targetName,
        );
      }
      if (
        Number(exts[".jpg"] ?? 0) +
          Number(exts[".png"] ?? 0) +
          Number(exts[".mp4"] ?? 0) +
          Number(exts[".mp3"] ?? 0) >
        0
      ) {
        return this.plan(
          profile.path,
          "Workspace/Media",
          "Media",
          0.8,
          ["Directory contains media assets"],
          ["media", "folder"],
          targetName,
        );
      }
      if (
        Number(exts[".pdf"] ?? 0) +
          Number(exts[".docx"] ?? 0) +
          Number(exts[".xlsx"] ?? 0) +
          Number(exts[".md"] ?? 0) >
        0
      ) {
        return this.plan(
          profile.path,
          "Workspace/Documents",
          "Documents",
          0.8,
          ["Directory contains document files"],
          ["documents", "folder"],
          targetName,
        );
      }
    }
    if (CODE_EXTENSIONS.has(extension)) {
      return this.plan(
        profile.path,
        "Workspace/Code",
        "Code",
        0.84,
        ["Source code extension"],
        ["code"],
        targetName,
      );
    }

    const group = extensionGroup(extension);
    if (group) {
      return this.plan(
        profile.path,
        group.targetDir,
        group.category,
        group.confidence,
        [group.reason],
        [],
        targetName,
      );
    }

    if (extension === ".exe") {
      return this.plan(
        profile.path,
        "Workspace/Software/Portable",
        "Software/Portable",
        0.78,
        [
          "Executable without an installer or portable name",
          "Treating it as portable software; the semantic router should confirm",
        ],
        [],
        targetName,
      );
    }

    const mimePrefix = profile.mime.split("/")[0];
    if (mimePrefix === "text") {
      return this.plan(
        profile.path,
        "Workspace/Documents/Text",
        "Documents/Text",
        0.72,
        [`Text MIME type ${profile.mime}`, "No stronger extension or keyword signal"],
        [],
        targetName,
      );
    }

    return this.plan(
      profile.path,
      "Workspace/Unsorted",
      "Unsorted",
      0.3,
      [
        `Unknown extension "${profile.ext || "<none>"}" and no keyword match`,
        "Low confidence routes to _Review in the pipeline",
      ],
      [],
      targetName,
    );
  }

  /**
   * Short-term preference cache for offline mode. Matches meaningful filename
   * tokens OR extracted content/summary/tag tokens; an undo is a negative signal,
   * never a destination.
   */
  private learnedPlan(input: RouterInput): ActionPlan | undefined {
    const { profile } = input;
    const positive = (input.feedback ?? []).filter(
      (entry) => entry.kind !== "undo" && entry.correctedDir && isWorkspaceTargetDir(entry.correctedDir),
    );
    if (positive.length === 0) return undefined;

    const nameTokens = new Set(meaningfulFileNameTokens(profile.name));
    const contentTokens = new Set(
      profile.textPreview ? meaningfulFileNameTokens(profile.textPreview.slice(0, 800)) : [],
    );
    const relevant = positive.filter((entry) => {
      const entryTokens = meaningfulFileNameTokens(
        `${entry.fileName} ${entry.reason ?? ""} ${entry.summary ?? ""} ${(entry.tags ?? []).join(" ")}`,
      );
      return entryTokens.some((token) => nameTokens.has(token) || contentTokens.has(token));
    });
    if (relevant.length === 0) return undefined;

    const extension = profile.ext.toLowerCase();
    const chosen =
      relevant.find((entry) => entry.fileExt.toLowerCase() === extension) ??
      relevant.find((entry) => entry.mime.toLowerCase() === profile.mime.toLowerCase()) ??
      relevant[0];
    if (!chosen?.correctedDir) return undefined;

    return {
      sourcePath: profile.path,
      targetDir: chosen.correctedDir,
      category: chosen.category ?? categoryFromTargetDir(chosen.correctedDir),
      confidence: 0.82,
      strategy: "move",
      reasons: [`Matched a recent ${chosen.kind} correction${chosen.reason ? `: ${chosen.reason}` : ""}`],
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
    targetName?: string,
  ): ActionPlan {
    return {
      sourcePath,
      targetDir,
      ...(targetName ? { targetName } : {}),
      category,
      confidence,
      strategy: "move",
      reasons: targetName ? [...reasons, "source context supplied a stable targetName"] : reasons,
      tags,
      review: false,
      router: "mock",
    };
  }
}

export function relativeCategory(targetDir: string): string {
  return path.posix.normalize(targetDir.replace(/\\/g, "/"));
}
