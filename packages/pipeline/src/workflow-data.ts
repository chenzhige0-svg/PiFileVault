import path from "node:path";
import {
  assertWorkflowPath,
  readWorkflowText,
  sha256File,
  type Ledger,
  type WorkflowStore,
} from "@pifv/fs-guard";
import {
  isInsideRoot,
  toPosixPath,
  type TransactionRecord,
  type Workflow,
  type WorkflowFields,
  type WorkflowStep,
  type WorkflowValue,
} from "@pifv/shared";
import type { createStructuredExtractor } from "@pifv/pi-bridge";
import type { ExtractorClient } from "./extractor.js";
import { WORKFLOW_DAY_MS } from "./workflow-schedule.js";

export interface ArchiveInput {
  txId: string;
  sha256: string;
  file: string;
  relative: string;
  record: TransactionRecord;
}

export function archivedInput(ledger: Ledger, workspace: string, txId: string): ArchiveInput | undefined {
  const record = ledger.getTransaction(txId);
  const operation = record?.operations[0];
  const file = operation?.dstPath;
  const sha256 = operation?.hashAfter;
  if (
    !record ||
    record.status !== "applied" ||
    record.dryRun ||
    record.review ||
    !operation ||
    !file ||
    !sha256 ||
    !["copy", "move", "hardlink"].includes(operation.type) ||
    !isInsideRoot(workspace, file) ||
    !path.relative(workspace, file)
  )
    return undefined;
  return { txId, sha256, file, relative: toPosixPath(path.relative(workspace, file)), record };
}

function under(prefix: string, file: string): boolean {
  const root = prefix.toLowerCase();
  const full = file.toLowerCase();
  return full === root || full.startsWith(`${root}/`);
}

export function inWorkflowScope(workflow: Workflow, input: ArchiveInput): boolean {
  const { inputDir, sourceIds } = workflow.scope;
  return (
    (!inputDir || under(inputDir, path.posix.dirname(input.relative))) &&
    (!sourceIds || sourceIds.includes(input.record.sourceId ?? ""))
  );
}

export function matchesArchive(workflow: Workflow, input: ArchiveInput): boolean {
  if (workflow.trigger.type !== "archive" || !inWorkflowScope(workflow, input)) return false;
  const { match } = workflow.trigger;
  const has = (options: string[] | undefined, value: string | undefined) =>
    !options || options.some((option) => option.toLowerCase() === value?.toLowerCase());
  return (
    has(match.category, input.record.category) &&
    has(match.ruleId, input.record.ruleId) &&
    has(match.ext, path.extname(input.relative)) &&
    (!match.targetDir ||
      match.targetDir.some((directory) => under(directory, path.posix.dirname(input.relative)))) &&
    (!match.tags ||
      match.tags.every((tag) =>
        input.record.tags?.some((actual) => actual.toLowerCase() === tag.toLowerCase()),
      ))
  );
}

type ExtractStep = Extract<WorkflowStep, { type: "extract" }>;
type SummaryStep = Extract<WorkflowStep, { type: "summarize" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkflowValue(value: unknown): value is WorkflowValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function fieldValue(value: unknown, spec: ExtractStep["fields"][string], name: string): WorkflowValue {
  if (spec.optional && (value === null || value === undefined)) return null;
  if (spec.type === "number" && typeof value === "number" && Number.isFinite(value)) return value;
  if (spec.type === "boolean" && typeof value === "boolean") return value;
  if (spec.type === "text" && typeof value === "string" && value.trim() && value.length <= 4_000)
    return value.trim();
  if (spec.type === "date" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  throw new Error(`Expected ${spec.type} evidence for workflow field ${name}`);
}

export function extractPatternFields(step: ExtractStep, document: string): WorkflowFields {
  const values = Object.entries(step.fields).map(([name, spec]) => {
    const match = spec.pattern ? new RegExp(spec.pattern, "iu").exec(document)?.[1]?.trim() : undefined;
    if (match === undefined) return [name, fieldValue(undefined, spec, name)] as const;
    const value =
      spec.type === "number" && /^[-+]?\d+(?:\.\d+)?$/.test(match)
        ? Number(match)
        : spec.type === "boolean" && /^(true|false)$/i.test(match)
          ? match.toLowerCase() === "true"
          : match;
    return [name, fieldValue(value, spec, name)] as const;
  });
  return Object.fromEntries(values);
}

export async function extractFields(
  step: ExtractStep,
  document: string,
  model: ReturnType<typeof createStructuredExtractor>,
  signal?: AbortSignal,
): Promise<WorkflowFields> {
  if (!document.trim()) throw new Error("The extractor returned no document text or OCR preview");
  if (step.method === "pattern") return extractPatternFields(step, document);
  const output = await model(document, step.fields, signal);
  if (!isRecord(output) || Object.keys(output).some((key) => !Object.hasOwn(step.fields, key))) {
    throw new Error("Structured extraction returned a field outside the declared contract");
  }
  return Object.fromEntries(
    Object.entries(step.fields).map(([name, spec]) => [name, fieldValue(output[name], spec, name)]),
  );
}

export async function archiveText(
  sandbox: string,
  input: ArchiveInput,
  extractor: ExtractorClient,
): Promise<string> {
  assertWorkflowPath(sandbox, input.file);
  if ((await sha256File(input.file)) !== input.sha256)
    throw new Error(`Archived input changed: ${input.relative}`);
  const profile = await extractor.extract(input.file, input.sha256);
  assertWorkflowPath(sandbox, input.file);
  if ((await sha256File(input.file)) !== input.sha256)
    throw new Error(`Archived input changed during extraction: ${input.relative}`);
  return profile.textPreview.slice(0, 12_000);
}

export interface LedgerEntry {
  workflow: string;
  key: string;
  timestamp: number;
  source: { path: string; id: string | null } | null;
  fields: WorkflowFields;
}

export function parseLedger(text: string | null): LedgerEntry[] {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, index) => {
      const row: unknown = JSON.parse(line);
      const invalid = () => new Error(`Invalid managed JSONL ledger row ${index + 1}`);
      if (
        !isRecord(row) ||
        typeof row.workflow !== "string" ||
        typeof row.key !== "string" ||
        typeof row.timestamp !== "number" ||
        !Number.isSafeInteger(row.timestamp) ||
        Object.keys(row).length !== 5 ||
        !isRecord(row.fields)
      )
        throw invalid();
      const fields: WorkflowFields = {};
      for (const [key, value] of Object.entries(row.fields)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,67}$/.test(key) || !isWorkflowValue(value)) throw invalid();
        Object.defineProperty(fields, key, { value, enumerable: true });
      }
      if (row.source === null)
        return { workflow: row.workflow, key: row.key, timestamp: row.timestamp, source: null, fields };
      if (
        !isRecord(row.source) ||
        Object.keys(row.source).length !== 2 ||
        typeof row.source.path !== "string" ||
        (row.source.id !== null && typeof row.source.id !== "string")
      )
        throw invalid();
      return {
        workflow: row.workflow,
        key: row.key,
        timestamp: row.timestamp,
        source: { path: row.source.path, id: row.source.id },
        fields,
      };
    });
}

export interface SummaryData {
  fields: WorkflowFields;
  items?: { path: string; title: string; summary: string }[] | undefined;
}

function summaryWindow(step: SummaryStep, asOf: number): { start: number; end: number } {
  if (step.windowDays) return { start: asOf - step.windowDays * WORKFLOW_DAY_MS, end: asOf + 1 };
  const date = new Date(asOf);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return { start: Date.UTC(year, month - 1, 1), end: Date.UTC(year, month, 1) };
}

function ledgerDate(row: LedgerEntry, field: string | undefined): number {
  if (!field) return row.timestamp;
  const value = row.fields[field];
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return date.getTime();
  }
  throw new Error(`Ledger entry ${row.key} requires an ISO date in ${field}`);
}

export function summaryData(
  step: SummaryStep,
  workflow: Workflow,
  asOf: number,
  sandbox: string,
  workspace: string,
  store: WorkflowStore,
): SummaryData {
  const { inputDir, sourceIds } = workflow.scope;
  const { start, end } = summaryWindow(step, asOf);
  const fields: WorkflowFields = {
    from: new Date(start).toISOString(),
    through: new Date(end - 1).toISOString(),
    count: 0,
  };
  if (step.ledgerPath) {
    const file = path.join(workspace, step.ledgerPath);
    const rows = parseLedger(readWorkflowText(sandbox, file)).filter((row) => {
      if (inputDir && (!row.source || !under(inputDir, path.posix.dirname(row.source.path)))) return false;
      if (sourceIds && !sourceIds.includes(row.source?.id ?? "")) return false;
      const timestamp = ledgerDate(row, step.dateField);
      return row.timestamp <= asOf && timestamp >= start && timestamp < end;
    });
    fields.count = rows.length;
    for (const field of step.sumFields) {
      let total = 0;
      for (const row of rows) {
        const value = row.fields[field];
        if (typeof value !== "number") throw new Error(`Ledger entry ${row.key} requires a numeric ${field}`);
        total += value;
      }
      if (!Number.isFinite(total)) throw new Error(`Ledger total overflow for ${field}`);
      fields[`sum_${field}`] = total;
    }
    return { fields };
  }
  const scope = toPosixPath(path.relative(sandbox, workspace));
  const records = store.archivesBetween(
    start,
    end,
    inputDir ? `${scope}/${inputDir}` : scope,
    sourceIds ?? [],
  );
  if (records.length > 1_000)
    throw new Error("Archive report exceeds 1000 entries. Narrow its input scope or time window.");
  fields.count = records.length;
  const items = records.map((entry) => ({
    path: toPosixPath(path.relative(workspace, entry.path)),
    title: entry.title ?? path.basename(entry.path),
    summary: entry.summary ?? "",
  }));
  return { fields, items };
}
