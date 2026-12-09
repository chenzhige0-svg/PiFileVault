import { createHash } from "node:crypto";
import { parseLedger, type ArchiveInput, type LedgerEntry, type SummaryData } from "./workflow-data.js";
import type { WorkflowOutput, WorkflowValue } from "@pifv/shared";

function safeMarkdown(value: string): string {
  return value
    .replace(/[&<>\\[\]`*_!#|~$]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/\r?\n/g, " ");
}

function formatValue(value: WorkflowValue): string {
  return value === null ? "" : safeMarkdown(String(value));
}

function archiveLink(relative: string, display: string): string {
  if (/[\u0000-\u001f[\]#|^<>%]/u.test(relative) || relative.startsWith("../")) return safeMarkdown(display);
  return `[[${relative}|${safeMarkdown(display)}]]`;
}

interface RenderInput {
  workflowId: string;
  jobId: string;
  asOf: number;
  output: WorkflowOutput;
  data: SummaryData;
  archive: ArchiveInput | undefined;
  previous: string | null;
}

export function renderWorkflowOutput({
  workflowId,
  jobId,
  asOf,
  output,
  data,
  archive,
  previous,
}: RenderInput): string {
  if (output.format === "jsonl") {
    const rows = parseLedger(previous);
    const key = output.keyField ? JSON.stringify(data.fields[output.keyField]) : jobId;
    if (key === undefined || key === "null") throw new Error("Ledger key field has no value");
    const entry: LedgerEntry = {
      workflow: workflowId,
      key,
      timestamp: asOf,
      source: archive ? { path: archive.relative, id: archive.record.sourceId ?? null } : null,
      fields: data.fields,
    };
    const index = rows.findIndex((row) => row.workflow === workflowId && row.key === key);
    if (index === -1) rows.push(entry);
    else if ((rows[index]?.timestamp ?? 0) <= asOf) rows[index] = entry;
    return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  }

  const header = `---\npifv_workflow: ${workflowId}\n---\n`;
  if (previous !== null && !previous.startsWith(header))
    throw new Error(`Refusing to overwrite an unmanaged note at ${output.path}`);
  const fields = Object.entries(data.fields)
    .map(([key, value]) => `- ${safeMarkdown(key)}: ${formatValue(value)}`)
    .join("\n");
  if (output.format === "obsidian") {
    if (!archive) throw new Error("Obsidian indexing requires an archived input");
    const id = createHash("sha256").update(archive.relative.toLowerCase()).digest("hex");
    const marker = `<!-- pifv-entry:${id} -->`;
    const entry = `${marker}\n\n## ${archiveLink(archive.relative, archive.record.displayTitle ?? archive.record.originalName ?? archive.relative)}\n\n${fields}\n\n`;
    const base = previous ?? `${header}\n# ${workflowId}\n\n`;
    const from = base.indexOf(marker);
    if (from === -1) return `${base}${entry}`;
    const end = base.indexOf("<!-- pifv-entry:", from + marker.length);
    return `${base.slice(0, from)}${entry}${end === -1 ? "" : base.slice(end)}`;
  }

  const timestamp = `pifv_as_of: ${new Date(asOf).toISOString()}`;
  const oldAsOf = previous?.match(/^pifv_as_of: (.+)$/m)?.[1];
  if (oldAsOf && Date.parse(oldAsOf) > asOf && previous) return previous;
  const items = data.items
    ?.map(
      (item) =>
        `- ${archiveLink(item.path, item.title)}${item.summary ? ` · ${safeMarkdown(item.summary)}` : ""}`,
    )
    .join("\n");
  return `${header}\n# ${workflowId}\n\n<!--\n${timestamp}\n-->\n\n${fields}\n${items ? `\n${items}\n` : ""}`;
}
