import type { RouterInput } from "./types.js";

export interface KeywordRule {
  targetDir: string;
  category: string;
  confidence: number;
  keywords: string[];
  tags: string[];
}

export const KEYWORD_RULES: KeywordRule[] = [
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

export const EXISTING_DIR_SYNONYMS: Record<string, string[]> = {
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

/**
 * Leaf names that describe a file format or container rather than a subject.
 * They must not win just because the file carries that extension: an invoice
 * PDF belongs in Finance, not in Documents/PDF.
 */
export const NON_SEMANTIC_SUBDIR_TOKENS = new Set([
  "pdf",
  "pdfs",
  "office",
  "offices",
  "text",
  "texts",
  "video",
  "videos",
  "audio",
  "audios",
  "subtitle",
  "subtitles",
  "installer",
  "installers",
  "portable",
  "portables",
  "font",
  "fonts",
]);

/**
 * Keyword matching must not fire on a short token inside another word: "nda"
 * appears in "standards", "agenda" and "candidate". Latin terms get alphanumeric
 * boundaries on the sides that start or end with a word character, and a
 * trailing "s"/"es" is tolerated so "invoices" still matches "invoice".
 * Punctuation-ending terms such as "doi:" keep a left boundary only. CJK terms
 * keep plain substring matching.
 */
export function containsTerm(haystack: string, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return false;
  if (!/^[a-z0-9][a-z0-9 ._:+-]*$/i.test(needle)) return haystack.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const prefix = /^[a-z0-9]/i.test(needle) ? "(^|[^a-z0-9])" : "";
  const suffix = /[a-z0-9]$/i.test(needle) ? "(?:s|es)?($|[^a-z0-9])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "i").test(haystack);
}

export function directoryExists(input: RouterInput, targetDir: string): boolean {
  const normalized = targetDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return input.existingDirs.some(
    (directory) => directory.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === normalized,
  );
}
