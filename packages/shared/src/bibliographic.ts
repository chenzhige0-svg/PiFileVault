import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

const MAX_METADATA_BYTES = 512 * 1024;
const MAX_FIELD_VALUE = 240;
const MAX_FIELDS = 24;
const MAX_LIST_ITEMS = 20;

export type BibliographicFormat = "frontmatter" | "opf" | "json";

export interface BibliographicMetadata {
  format: BibliographicFormat;
  metadataFile?: string;
  title?: string;
  creators?: string[];
  date?: string;
  publisher?: string;
  identifiers?: string[];
  subjects?: string[];
  itemType?: string;
  language?: string;
  description?: string;
  fields?: Record<string, string | string[]>;
}

export interface BibliographicReadResult {
  metadata?: BibliographicMetadata;
  warnings: string[];
}

interface MetadataFields {
  title?: string;
  creators?: string[];
  date?: string;
  publisher?: string;
  identifiers?: string[];
  subjects?: string[];
  itemType?: string;
  language?: string;
  description?: string;
  fields?: Record<string, string | string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: string, max = MAX_FIELD_VALUE): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

function uniqueStrings(values: readonly string[], max = MAX_LIST_ITEMS): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const cleaned = cleanText(value);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= max) break;
  }
  return result;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const normalized = new Map(Object.keys(record).map((key) => [key.trim().toLowerCase(), key]));
  for (const key of keys) {
    const actual = normalized.get(key.toLowerCase());
    if (!actual) continue;
    const value = record[actual];
    if (typeof value === "string" && value.trim()) return cleanText(value);
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString().slice(0, 10);
    }
  }
  return undefined;
}

function toNameList(value: unknown): string[] {
  if (typeof value === "string") return [cleanText(value)];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => toNameList(entry)).filter(Boolean);
  }
  if (isRecord(value)) {
    const name = firstString(value, ["name", "displayName", "title"]);
    if (name) return [name];
    const first = typeof value.firstName === "string" ? value.firstName : "";
    const last = typeof value.lastName === "string" ? value.lastName : "";
    const combined = `${first} ${last}`.trim();
    if (combined) return [cleanText(combined)];
  }
  return [];
}

function toStringList(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[;,]/)
      .map((entry) => cleanText(entry))
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (typeof entry === "string") return [cleanText(entry)];
      if (isRecord(entry)) {
        const tag = firstString(entry, ["tag", "name", "label", "title", "value"]);
        return tag ? [tag] : [];
      }
      return [];
    });
  }
  if (isRecord(value)) {
    return Object.values(value).flatMap((entry) => toStringList(entry));
  }
  return [];
}

function addField(fields: Record<string, string | string[]>, key: string, value: unknown): void {
  if (Object.keys(fields).length >= MAX_FIELDS) return;
  if (typeof value === "string" && value.trim()) {
    fields[cleanText(key, 60)] = cleanText(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    fields[cleanText(key, 60)] = String(value);
    return;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    fields[cleanText(key, 60)] = value.toISOString().slice(0, 10);
    return;
  }
  if (Array.isArray(value)) {
    const list = uniqueStrings(value.filter((entry): entry is string => typeof entry === "string"));
    if (list.length > 0) fields[cleanText(key, 60)] = list;
  }
}

function fieldsFromRecord(record: Record<string, unknown>): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(record)) {
    addField(fields, key, value);
  }
  return fields;
}

function metadataFromFields(
  format: BibliographicFormat,
  input: MetadataFields,
  file?: string,
): BibliographicMetadata | undefined {
  const meaningful =
    input.title ||
    input.creators?.length ||
    input.date ||
    input.publisher ||
    input.identifiers?.length ||
    input.subjects?.length ||
    input.itemType ||
    input.language ||
    input.description;
  if (!meaningful) return undefined;
  return {
    format,
    ...(file ? { metadataFile: file } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.creators?.length ? { creators: uniqueStrings(input.creators) } : {}),
    ...(input.date ? { date: cleanText(input.date, 80) } : {}),
    ...(input.publisher ? { publisher: cleanText(input.publisher) } : {}),
    ...(input.identifiers?.length ? { identifiers: uniqueStrings(input.identifiers) } : {}),
    ...(input.subjects?.length ? { subjects: uniqueStrings(input.subjects) } : {}),
    ...(input.itemType ? { itemType: cleanText(input.itemType, 80) } : {}),
    ...(input.language ? { language: cleanText(input.language, 40) } : {}),
    ...(input.description ? { description: cleanText(input.description, 600) } : {}),
    ...(input.fields && Object.keys(input.fields).length > 0 ? { fields: input.fields } : {}),
  };
}

async function readPrefix(file: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return undefined;
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(maxBytes, Math.max(1, info.size)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function readSmallText(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size === 0 || info.size > MAX_METADATA_BYTES) return undefined;
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

function decodeXml(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const point = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }
    if (code.startsWith("#")) {
      const point = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    }
    const named: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    return named[code.toLowerCase()] ?? match;
  });
}

function xmlValues(text: string, tag: string): string[] {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, "gi");
  const values: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const raw = match[1] ?? "";
    const value = decodeXml(raw.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (value) values.push(value);
  }
  return values;
}

function parseAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of tag.matchAll(pattern)) {
    const key = match[1];
    const value = match[2] ?? match[3];
    if (key && value !== undefined) attributes[key.toLowerCase()] = decodeXml(value);
  }
  return attributes;
}

function parseOpf(text: string, file: string): BibliographicMetadata | undefined {
  const metaFields: Record<string, string> = {};
  for (const match of text.matchAll(/<meta\b([^>]*)\/?>/gi)) {
    const attributes = parseAttributes(match[1] ?? "");
    const name = attributes.name ?? attributes.property;
    const content = attributes.content ?? attributes.value;
    if (name && content) metaFields[name.toLowerCase()] = cleanText(content);
  }

  const title = xmlValues(text, "dc:title")[0] ?? xmlValues(text, "title")[0];
  const creators = uniqueStrings([...xmlValues(text, "dc:creator"), ...xmlValues(text, "creator")]);
  const date = xmlValues(text, "dc:date")[0] ?? xmlValues(text, "date")[0] ?? metaFields["dcterms:modified"];
  const publisher = xmlValues(text, "dc:publisher")[0] ?? xmlValues(text, "publisher")[0];
  const identifiers = uniqueStrings([...xmlValues(text, "dc:identifier"), ...xmlValues(text, "identifier")]);
  const subjects = uniqueStrings([...xmlValues(text, "dc:subject"), ...xmlValues(text, "subject")]);
  const itemType = xmlValues(text, "dc:type")[0] ?? xmlValues(text, "type")[0];
  const language = xmlValues(text, "dc:language")[0] ?? xmlValues(text, "language")[0];
  const description = xmlValues(text, "dc:description")[0] ?? xmlValues(text, "description")[0];

  const fields: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(metaFields)) addField(fields, key, value);

  return metadataFromFields(
    "opf",
    {
      ...(title ? { title: cleanText(title) } : {}),
      ...(creators.length ? { creators } : {}),
      ...(date ? { date: cleanText(date, 80) } : {}),
      ...(publisher ? { publisher: cleanText(publisher) } : {}),
      ...(identifiers.length ? { identifiers } : {}),
      ...(subjects.length ? { subjects } : {}),
      ...(itemType ? { itemType: cleanText(itemType, 80) } : {}),
      ...(language ? { language: cleanText(language, 40) } : {}),
      ...(description ? { description: cleanText(description, 600) } : {}),
      ...(Object.keys(fields).length ? { fields } : {}),
    },
    file,
  );
}

function unwrapJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return unwrapJsonRecord(value[0]);
  if (!isRecord(value)) return undefined;
  if (isRecord(value.data)) return value.data;
  if (Array.isArray(value.items)) return unwrapJsonRecord(value.items[0]);
  if (isRecord(value.item)) return value.item;
  return value;
}

function jsonExportItems(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value.map((item: unknown) => item);
  if (isRecord(value) && Array.isArray(value.items)) {
    return value.items.map((item: unknown) => item);
  }
  return undefined;
}

function parseJsonMetadata(text: string, file: string): BibliographicMetadata | undefined {
  const parsed: unknown = JSON.parse(text);
  const record = unwrapJsonRecord(parsed);
  if (!record) return undefined;
  const fields = fieldsFromRecord(record);
  const exportItems = jsonExportItems(parsed);
  if (exportItems && exportItems.length > 0) {
    const titles = uniqueStrings(
      exportItems.flatMap((item) => {
        const recordItem = isRecord(item) ? (isRecord(item.data) ? item.data : item) : undefined;
        const itemTitle = recordItem ? firstString(recordItem, ["title", "name"]) : undefined;
        return itemTitle ? [itemTitle] : [];
      }),
      12,
    );
    if (titles.length > 0) fields.exportedTitles = titles;
    fields.itemCount = String(exportItems.length);
  }

  const title = firstString(record, ["title", "name", "label", "displayName"]);
  const creators = uniqueStrings([
    ...toNameList(record.creators),
    ...toNameList(record.creator),
    ...toNameList(record.authors),
    ...toNameList(record.author),
  ]);
  const date = firstString(record, ["date", "issued", "createdAt", "created", "publicationDate", "year"]);
  const publisher = firstString(record, ["publisher", "journal", "publication"]);
  const identifiers = uniqueStrings([
    ...toStringList(record.identifiers),
    ...toStringList(record.DOI),
    ...toStringList(record.ISBN),
    ...toStringList(record.isbn),
    ...toStringList(record.url),
    ...toStringList(record.URL),
  ]);
  const subjects = uniqueStrings([
    ...toStringList(record.tags),
    ...toStringList(record.subjects),
    ...toStringList(record.keywords),
    ...toStringList(record.categories),
    ...toStringList(record.collections),
  ]);
  const itemType = firstString(record, ["itemType", "type", "kind"]);
  const language = firstString(record, ["language", "lang"]);
  const description = firstString(record, ["abstractNote", "abstract", "description", "summary"]);

  return metadataFromFields(
    "json",
    {
      ...(title ? { title } : {}),
      ...(creators.length ? { creators } : {}),
      ...(date ? { date } : {}),
      ...(publisher ? { publisher } : {}),
      ...(identifiers.length ? { identifiers } : {}),
      ...(subjects.length ? { subjects } : {}),
      ...(itemType ? { itemType } : {}),
      ...(language ? { language } : {}),
      ...(description ? { description } : {}),
      fields,
    },
    file,
  );
}

function parseFrontmatter(text: string, file: string): BibliographicMetadata | undefined {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const title = firstString(parsed, ["title", "name"]);
  const creators = uniqueStrings([
    ...toNameList(parsed.author),
    ...toNameList(parsed.authors),
    ...toNameList(parsed.creator),
    ...toNameList(parsed.creators),
  ]);
  const date = firstString(parsed, ["date", "created", "published", "year"]);
  const publisher = firstString(parsed, ["publisher"]);
  const identifiers = uniqueStrings([
    ...toStringList(parsed.identifiers),
    ...toStringList(parsed.doi),
    ...toStringList(parsed.isbn),
    ...toStringList(parsed.url),
    ...toStringList(parsed.source),
  ]);
  const subjects = uniqueStrings([
    ...toStringList(parsed.tags),
    ...toStringList(parsed.subjects),
    ...toStringList(parsed.keywords),
    ...toStringList(parsed.categories),
  ]);
  const itemType = firstString(parsed, ["type", "itemType"]);
  const language = firstString(parsed, ["language", "lang"]);
  const description = firstString(parsed, ["description", "summary", "abstract"]);

  return metadataFromFields(
    "frontmatter",
    {
      ...(title ? { title } : {}),
      ...(creators.length ? { creators } : {}),
      ...(date ? { date } : {}),
      ...(publisher ? { publisher } : {}),
      ...(identifiers.length ? { identifiers } : {}),
      ...(subjects.length ? { subjects } : {}),
      ...(itemType ? { itemType } : {}),
      ...(language ? { language } : {}),
      ...(description ? { description } : {}),
      fields: fieldsFromRecord(parsed),
    },
    file,
  );
}

/**
 * Reads the bibliographic sidecars used by the common knowledge vaults:
 * Obsidian/Markdown frontmatter, Calibre `metadata.opf`, and Zotero/export
 * JSON. It is read-only, bounded, and never throws: a malformed sidecar must
 * not fail the file itself.
 */
export async function readBibliographicMetadata(filePath: string): Promise<BibliographicReadResult> {
  const resolved = path.resolve(filePath);
  const extension = path.extname(resolved).toLowerCase();
  const warnings: string[] = [];

  if (extension === ".md" || extension === ".markdown" || extension === ".mdx") {
    const text = await readPrefix(resolved, MAX_METADATA_BYTES);
    if (!text) return { warnings: ["frontmatter not readable"] };
    const metadata = parseFrontmatter(text, resolved);
    return metadata ? { metadata, warnings } : { warnings };
  }

  if (extension === ".opf") {
    const text = await readSmallText(resolved);
    if (!text) return { warnings: ["OPF metadata is empty or larger than 512 KiB"] };
    try {
      const metadata = parseOpf(text, resolved);
      return metadata ? { metadata, warnings } : { warnings };
    } catch (error) {
      return { warnings: [`OPF metadata parse failed: ${String(error)}`] };
    }
  }

  if (extension === ".json") {
    const text = await readSmallText(resolved);
    if (!text) return { warnings: ["JSON metadata is empty or larger than 512 KiB"] };
    try {
      const metadata = parseJsonMetadata(text, resolved);
      return metadata ? { metadata, warnings } : { warnings };
    } catch (error) {
      return { warnings: [`JSON metadata parse failed: ${String(error)}`] };
    }
  }

  const stem = path.basename(resolved, extension);
  const directory = path.dirname(resolved);
  const candidates = [path.join(directory, "metadata.opf"), path.join(directory, `${stem}.opf`)];
  for (const candidate of new Set(candidates)) {
    if (path.resolve(candidate) === resolved) continue;
    const text = await readSmallText(candidate);
    if (!text) continue;
    try {
      const metadata = parseOpf(text, candidate);
      if (metadata) return { metadata, warnings };
    } catch (error) {
      warnings.push(`sibling OPF parse failed: ${String(error)}`);
    }
  }

  return { warnings };
}

/** A bounded, prompt-safe projection for SourceContext.sidecarMetadata. */
export function bibliographicToSidecar(metadata: BibliographicMetadata): Record<string, unknown> {
  const subjects = metadata.subjects ?? [];
  return {
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(subjects.length ? { subject: subjects[0] } : {}),
    ...(metadata.creators?.length ? { creators: metadata.creators } : {}),
    ...(metadata.date ? { date: metadata.date } : {}),
    ...(metadata.publisher ? { publisher: metadata.publisher } : {}),
    ...(metadata.identifiers?.length ? { identifiers: metadata.identifiers } : {}),
    ...(subjects.length ? { subjects } : {}),
    ...(metadata.itemType ? { itemType: metadata.itemType } : {}),
    ...(metadata.language ? { language: metadata.language } : {}),
    ...(metadata.description ? { description: metadata.description } : {}),
    ...(metadata.fields && Object.keys(metadata.fields).length > 0
      ? { bibliographicFields: metadata.fields }
      : {}),
    knowledgeFormat: metadata.format,
    ...(metadata.metadataFile ? { knowledgeMetadataFile: path.basename(metadata.metadataFile) } : {}),
  };
}

/** Extracts a YYYY-MM-DD date from a bibliographic string, when possible. */
export function bibliographicDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /(?:19|20)\d{2}[-_./]\d{1,2}[-_./]\d{1,2}/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = match[0].split(/[-_./]/).map((part) => Number.parseInt(part, 10));
  if (!year || !month || !day) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
