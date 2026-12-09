const TEMPLATE_TOKEN = /\{([^{}]+)\}/g;
const VALID_TOKENS = new Set([
  "name",
  "stem",
  "ext",
  "date",
  "year",
  "month",
  "day",
  "category",
  "software",
  "project",
  "title",
]);

const UNSAFE_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

export interface RenameTemplateContext {
  /** Original file name, including its extension. */
  name: string;
  /** Original extension, including the dot. */
  ext: string;
  /** Source mtime; falls back to `now` when absent. */
  mtimeMs?: number;
  now?: number;
  category?: string;
  /** Adapter-derived software label, e.g. WeChat. */
  software?: string;
  /** Adapter-derived channel/project clue. */
  project?: string;
  /** Semantic title from sidecar metadata. */
  title?: string;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function dateParts(mtimeMs: number): { date: string; year: string; month: string; day: string } {
  const date = new Date(mtimeMs);
  const year = String(date.getFullYear());
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  return { date: `${year}-${month}-${day}`, year, month, day };
}

function sanitizePart(value: string): string {
  return value
    .replace(UNSAFE_FILENAME_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
}

/** Problems with a rename template; empty means valid. */
export function renameTemplateIssues(template: string): string[] {
  const issues: string[] = [];
  const trimmed = template.trim();
  if (!trimmed) {
    issues.push("renameTemplate is empty");
    return issues;
  }
  if (trimmed.length > 200) issues.push("renameTemplate exceeds 200 characters");
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(trimmed)) {
    issues.push(
      "renameTemplate must not contain path separators, drive letters or Windows-invalid characters",
    );
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) {
    issues.push("renameTemplate must not contain '..' path segments");
  }

  const withoutTokens = trimmed.replace(TEMPLATE_TOKEN, (_match, token: string) => {
    if (!VALID_TOKENS.has(token)) {
      issues.push(
        `renameTemplate uses unknown token {${token}}; supported tokens are ${[...VALID_TOKENS].map((entry) => `{${entry}}`).join(", ")}`,
      );
    }
    return "";
  });
  if (withoutTokens.includes("{") || withoutTokens.includes("}")) {
    issues.push("renameTemplate has an unmatched brace");
  }
  return issues;
}

export function assertRenameTemplate(template: string): void {
  const issues = renameTemplateIssues(template);
  if (issues.length > 0) throw new Error(issues.join("; "));
}

/**
 * Renders a deterministic filename template. `{name}` is the original stem,
 * `{ext}` keeps the dot, and `{date}` uses the file's mtime (local date).
 */
export function renderRenameTemplate(template: string, context: RenameTemplateContext): string {
  assertRenameTemplate(template);
  const stem = context.name.replace(/\.[^./\\]+$/, "");
  const extension = context.ext || context.name.slice(stem.length);
  const parts = dateParts(context.mtimeMs ?? context.now ?? Date.now());
  const values: Record<string, string> = {
    name: stem,
    stem,
    ext: extension,
    date: parts.date,
    year: parts.year,
    month: parts.month,
    day: parts.day,
    category: context.category ?? "",
    software: context.software ?? "",
    project: context.project ?? "",
    title: context.title ?? "",
  };

  const rendered = template.replace(TEMPLATE_TOKEN, (_match, token: string) =>
    sanitizePart(values[token] ?? ""),
  );
  return rendered.replace(/[. ]+$/g, "").trim();
}
