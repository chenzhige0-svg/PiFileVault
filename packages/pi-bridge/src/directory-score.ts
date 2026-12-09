import type { DirectorySnapshot, FileProfile } from "@pifv/shared";
import { meaningfulFileNameTokens } from "@pifv/shared";

const PROMPT_ALIAS_MAP: Record<string, string[]> = {
  合同: ["contract", "agreement"],
  协议: ["contract", "agreement"],
  发票: ["invoice", "receipt", "finance"],
  收据: ["receipt", "invoice", "finance"],
  账单: ["bill", "invoice", "finance"],
  论文: ["paper", "research"],
  截图: ["screenshot", "capture"],
  笔记: ["note", "memo"],
  手册: ["manual", "guide"],
  说明书: ["manual", "guide"],
  书籍: ["book", "ebook"],
  电子书: ["book", "ebook"],
};

export function directoryScore(directory: DirectorySnapshot, profile: FileProfile): number {
  const path = directory.path.toLowerCase();
  let score = directory.path.split("/").filter(Boolean).length <= 2 ? 6 : 0;
  const previewText = profile.textPreview ? ` ${profile.textPreview.slice(0, 600)}` : "";
  const tokens = meaningfulFileNameTokens(`${profile.name}${previewText}`);
  const expanded = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    expanded.add(lower);
    for (const alias of PROMPT_ALIAS_MAP[lower] ?? []) expanded.add(alias);
  }
  // Provenance clues are strong evidence for low-information filenames.
  const context = profile.sourceContext;
  const provenanceTokens = [
    context?.software,
    context?.channelOrProject,
    typeof context?.sidecarMetadata?.title === "string" ? context.sidecarMetadata.title : undefined,
  ]
    .filter((value): value is string => Boolean(value && value.trim()))
    .flatMap((value) => meaningfulFileNameTokens(value.slice(0, 160)));
  for (const token of provenanceTokens) {
    const lower = token.toLowerCase();
    expanded.add(lower);
    for (const alias of PROMPT_ALIAS_MAP[lower] ?? []) expanded.add(alias);
  }
  for (const token of expanded) {
    if (token.length >= 2 && path.includes(token)) score += 6;
  }
  for (const token of new Set(provenanceTokens.map((token) => token.toLowerCase()))) {
    if (token.length >= 2 && path.includes(token)) score += 4;
  }
  const extension = profile.ext.toLowerCase();
  if (extension) {
    for (const sample of directory.sampleFiles) {
      if (sample.toLowerCase().endsWith(extension)) score += 2;
    }
  }
  const mime = profile.mime.toLowerCase();
  const hints = mime.startsWith("image/")
    ? ["image", "photo", "picture", "screenshot"]
    : mime.startsWith("video/")
      ? ["video", "movie"]
      : mime.startsWith("audio/")
        ? ["audio", "music"]
        : mime === "application/pdf"
          ? ["pdf", "document", "manual", "paper", "contract"]
          : mime.includes("officedocument")
            ? ["office", "document", "contract", "report"]
            : [];
  for (const hint of hints) {
    if (path.includes(hint)) score += 3;
  }
  return score;
}
