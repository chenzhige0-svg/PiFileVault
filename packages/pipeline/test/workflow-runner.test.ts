import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { WorkflowStore } from "@pifv/fs-guard";
import {
  createRuntime,
  scaffoldWorkflow,
  validateWorkflow,
  workflowPath,
  type PipelineRuntime,
} from "@pifv/pipeline";
import type { RuleConfig } from "@pifv/shared";
import { createTestEnvironment, type TestEnvironment } from "./helpers.js";

const rule: RuleConfig = {
  id: "archive-invoices",
  description: "Test invoice route",
  enabled: true,
  match: { extensions: [".txt"] },
  action: { category: "Finance", targetDir: "Workspace/Finance", confidence: 1 },
};

const definition = `version: 1
id: invoices
enabled: true
approvalPolicy: required
trigger:
  type: archive
  match:
    category: [Finance]
    targetDir: [Finance]
    ruleId: [archive-invoices]
    ext: [.txt]
scope:
  inputDir: Finance
  sourceIds: [test-source]
steps:
  - id: invoice
    type: extract
    method: pattern
    fields:
      invoice: { type: text, description: Invoice number, pattern: 'Number: ([0-9]+)' }
      amount: { type: number, description: Total in cents, pattern: 'Amount: ([0-9]+)' }
      date: { type: date, description: Invoice date, pattern: 'Date: ([0-9-]+)' }
outputs:
  - { from: invoice, format: jsonl, path: Finance/invoices.jsonl, keyField: invoice }
  - { from: invoice, format: obsidian, path: Finance/index.md }
`;

const report = `version: 1
id: weekly
enabled: true
approvalPolicy: automatic
trigger:
  type: schedule
  schedule: { frequency: weekly, day: 1, at: '01:00' }
scope: { inputDir: Finance }
steps:
  - id: aggregate
    type: summarize
    windowDays: 7
    ledgerPath: Finance/invoices.jsonl
    sumFields: [amount]
outputs:
  - { from: aggregate, format: markdown, path: Reports/weekly.md }
`;

describe("domain workflow runtime", () => {
  let temp: string;
  let env: TestEnvironment;
  let runtime: PipelineRuntime;

  beforeEach(async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "pifv-workflows-"));
    env = await createTestEnvironment(temp, { rules: [rule] });
    runtime = await createRuntime(env.config);
  });

  afterEach(async () => {
    await runtime.close();
    env.close();
    await rm(temp, { recursive: true, force: true });
  });

  async function setWorkflow(id: string, content: string) {
    const file = workflowPath(temp, id);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }

  async function archive(name: string, amount: number, dryRun = false) {
    const file = path.join(env.sourceRoot, name);
    await writeFile(file, `Number: 583\nAmount: ${amount}\nDate: 2026-12-01\n`, "utf8");
    const result = await runtime.pipeline.process(file, { dryRun });
    if (result.status === "skipped") throw new Error(result.reason);
    return result.record.txId;
  }

  async function approve(sourceTx: string) {
    const preview = await runtime.workflows.run("invoices", { sourceTx, dryRun: true });
    if (!("approval" in preview) || !preview.approval) throw new Error("Preview has no approval token");
    return runtime.workflows.run("invoices", { sourceTx, approve: preview.approval });
  }

  it("queues committed archives, previews without writes, upserts JSONL, indexes and undoes updates", async () => {
    await setWorkflow("invoices", definition);
    await archive("preview.txt", 1200, true);
    expect(new WorkflowStore(runtime.ledger).pendingArchives()).toHaveLength(0);
    const txId = await archive("invoice.txt", 1234);
    expect(new WorkflowStore(runtime.ledger).pendingArchives()).toHaveLength(1);
    await runtime.workflows.tick();
    await runtime.workflows.tick();
    expect(runtime.workflows.jobs()).toMatchObject([
      { source_tx: txId, status: "awaiting-approval", attempts: 0 },
    ]);
    const ledger = path.join(env.sandboxRoot, "Workspace", "Finance", "invoices.jsonl");
    const note = path.join(env.sandboxRoot, "Workspace", "Finance", "index.md");
    await expect(stat(ledger)).rejects.toThrow();
    const first = await approve(txId);
    expect(first.status).toBe("completed");
    const original = await readFile(ledger, "utf8");
    expect(JSON.parse(original)).toMatchObject({
      fields: { invoice: "583", amount: 1234, date: "2026-12-01" },
    });
    expect(await readFile(note, "utf8")).toContain("[[Finance/invoice.txt|invoice.txt]]");
    expect((await approve(txId)).status).toBe("completed");
    expect(await readFile(ledger, "utf8")).toBe(original);

    const second = await approve(await archive("corrected.txt", 2240));
    expect(second.status, JSON.stringify(second)).toBe("completed");
    expect(JSON.parse(await readFile(ledger, "utf8"))).toMatchObject({ fields: { amount: 2240 } });
    const updateTx = "transactions" in second ? second.transactions?.[0] : undefined;
    if (!updateTx) throw new Error("Missing ledger transaction");
    await runtime.executor.undo(updateTx);
    expect(await readFile(ledger, "utf8")).toBe(original);
    const noteTx = "transactions" in first ? first.transactions?.[1] : undefined;
    if (!noteTx) throw new Error("Missing note transaction");
    await expect(runtime.executor.undo(noteTx)).rejects.toThrow(/modified workflow output/);
  });

  it("captures L2 copies, persists UTC slots and sums a ledger once across workers", async () => {
    await setWorkflow(
      "invoices",
      definition.replace("approvalPolicy: required", "approvalPolicy: automatic"),
    );
    await setWorkflow("weekly", report);
    const l2 = await createTestEnvironment(path.join(temp, "l2"), {
      kind: "l2",
      strategy: "copy",
      rules: [rule],
      source: { adapter: "app-export", role: "asset" },
    });
    const l2Runtime = await createRuntime(l2.config);
    try {
      const file = path.join(l2.sourceRoot, "l2-invoice.txt");
      await writeFile(file, "l2 copy source", "utf8");
      const result = await l2Runtime.pipeline.process(file, { sourceId: "test-source" });
      if (result.status !== "applied")
        throw new Error(result.status === "skipped" ? result.reason : "Unexpected dry run");
      const txId = result.record.txId;
      expect(new WorkflowStore(l2Runtime.ledger).pendingArchives().map((event) => event.tx_id)).toEqual([
        txId,
      ]);
    } finally {
      await l2Runtime.close();
      l2.close();
    }
    await archive("invoice.txt", 3400);
    await runtime.workflows.tick(undefined, Date.now());
    const monday = new Date(Date.now() + 86_400_000);
    monday.setUTCHours(1, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7));
    await runtime.workflows.tick(undefined, monday.getTime());
    const otherWorker = await createRuntime(env.config);
    try {
      await otherWorker.workflows.tick(undefined, monday.getTime());
      expect(
        otherWorker.workflows
          .jobs()
          .filter((job) => job.workflow_id === "weekly" && job.as_of === monday.getTime()),
      ).toMatchObject([{ status: "completed", attempts: 1 }]);
    } finally {
      await otherWorker.close();
    }
    const output = await readFile(path.join(env.sandboxRoot, "Workspace", "Reports", "weekly.md"), "utf8");
    expect(output).toContain("sum&#95;amount: 3400");
  });

  it("retries a failed output without applying the preceding output twice", async () => {
    await setWorkflow(
      "invoices",
      definition.replace("approvalPolicy: required", "approvalPolicy: automatic"),
    );
    const note = path.join(env.sandboxRoot, "Workspace", "Finance", "index.md");
    await writeFile(note, "unmanaged user note", "utf8");
    await archive("invoice.txt", 1234);
    await runtime.workflows.tick();
    const job = runtime.workflows.jobs()[0];
    expect(job).toMatchObject({
      status: "queued",
      attempts: 1,
    });
    expect(job?.error).toContain("unmanaged note");
    expect(await readFile(note, "utf8")).toBe("unmanaged user note");
    if (!job) throw new Error("No workflow job");
    await writeFile(note, "---\npifv_workflow: invoices\n---\n", "utf8");
    runtime.ledger.connection.prepare("UPDATE workflow_jobs SET due_at = 0 WHERE id = ?").run(job.id);
    await runtime.workflows.tick();
    expect(runtime.workflows.jobs()[0]).toMatchObject({ status: "completed", attempts: 2 });
    const ledger = await readFile(
      path.join(env.sandboxRoot, "Workspace", "Finance", "invoices.jsonl"),
      "utf8",
    );
    expect(ledger.trim().split("\n")).toHaveLength(1);
  });

  it("scaffolds disabled definitions and rejects overwrites and traversal", async () => {
    const file = scaffoldWorkflow(temp, "summary");
    expect(validateWorkflow(temp, "summary")).toMatchObject({ enabled: false, approvalPolicy: "required" });
    expect(() => scaffoldWorkflow(temp, "summary")).toThrow();
    expect(() => scaffoldWorkflow(temp, "../summary")).toThrow();
    expect(await readFile(file, "utf8")).toContain("enabled: false");
    await setWorkflow("invoices", definition.replace("Finance/index.md", "../index.md"));
    expect(() => validateWorkflow(temp, "invoices")).toThrow(/Workspace-relative/);
  });

  it("totals invoices by the previous UTC calendar month and the configured invoice date", async () => {
    await setWorkflow(
      "weekly",
      report
        .replace("frequency: weekly, day: 1", "frequency: monthly, day: 1")
        .replace("windowDays: 7", "period: previous-month\n    dateField: date"),
    );
    const rows = ["2026-01-31", "2026-02-01"].map((date) =>
      JSON.stringify({
        workflow: "invoices",
        key: date,
        timestamp: Date.UTC(2026, 1, 1),
        source: { path: "Finance/invoice.txt", id: "test-source" },
        fields: { date, amount: 1700 },
      }),
    );
    await writeFile(
      path.join(env.sandboxRoot, "Workspace", "Finance", "invoices.jsonl"),
      rows.join("\n"),
      "utf8",
    );
    await runtime.workflows.tick(undefined, Date.UTC(2026, 1, 3));
    const output = await readFile(path.join(env.sandboxRoot, "Workspace", "Reports", "weekly.md"), "utf8");
    expect(output).toContain("count: 1");
    expect(output).toContain("sum&#95;amount: 1700");
  });

  it("includes historical archive transactions in reports without triggering new archive jobs", async () => {
    await setWorkflow("weekly", report.replace(/    (?:ledgerPath|sumFields):[^\n]*\n/g, ""));
    await setWorkflow("invoices", definition);
    const source = path.join(env.sourceRoot, "historical.txt");
    const target = path.join(env.sandboxRoot, "Workspace", "Finance", "historical.txt");
    await writeFile(source, "A file archived before domain workflows", "utf8");
    await runtime.executor.execute({
      sourcePath: source,
      targetPath: target,
      strategy: "copy",
      targetDir: "Workspace/Finance",
    });
    const preview = await runtime.workflows.run("weekly", { dryRun: true });
    if (!("approval" in preview) || !preview.approval) throw new Error("Preview has no approval token");
    const result = await runtime.workflows.run("weekly", { approve: preview.approval });
    expect(result.status, JSON.stringify(result)).toBe("completed");
    expect(runtime.workflows.jobs().map((job) => job.workflow_id)).toEqual(["weekly"]);
    expect(await readFile(path.join(env.sandboxRoot, "Workspace", "Reports", "weekly.md"), "utf8")).toContain(
      "[[Finance/historical.txt|historical.txt]]",
    );
  });
});
