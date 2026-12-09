export type L2BatchProfile =
  "wechat" | "wps" | "readest" | "screenshots" | "media-downloader" | "cache-store" | "cloud-drive";

export type L2BatchEntryClass = "asset" | "cache" | "protected";

export const L2_BATCH_PROFILES: readonly L2BatchProfile[] = [
  "wechat",
  "wps",
  "readest",
  "screenshots",
  "media-downloader",
  "cache-store",
  "cloud-drive",
];

export interface L2BatchFixtureSpec {
  relativePath: string;
  content: string;
  ageDays: number;
  expected: L2BatchEntryClass;
}

export const DATE_BUCKET = "2025-08";
export const HOT_BUCKET = "2026-08";

export function pdf(index: number, title: string): string {
  return `%PDF-1.4\n% fixture ${index} ${title}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
}

export function docx(index: number, title: string): string {
  return `PK\u0003\u0004 fixture docx ${index}\n# ${title}\n\n生成的高仿真文档内容，用于大批量扫描与分类演练。\n`;
}

export function xlsx(index: number, title: string): string {
  return `PK\u0003\u0004 fixture xlsx ${index}\n${title}\t金额\t日期\n服务费\t1280.00\t2025-08-12\n`;
}

export function text(index: number, kind: string): string {
  return `# ${kind} ${index}\n\n这是用于 L2 大批量压测的高仿真文本样本，不包含真实用户数据。\n`;
}

export function bookKey(index: number): string {
  return index.toString(16).padStart(32, "0").slice(-32);
}

export function meta(
  title: string,
  author: string,
  date: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ title, author, createdAt: date, ...extra });
}

export function fill(
  specs: L2BatchFixtureSpec[],
  target: number,
  make: (index: number) => L2BatchFixtureSpec,
): L2BatchFixtureSpec[] {
  const size = Math.max(target, specs.length);
  for (let index = 0; specs.length < size; index += 1) specs.push(make(index));
  return specs;
}
