import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  assertWorkflowPath,
  commitWorkflowOutput,
  WorkflowStore,
  type Ledger,
  type WorkflowJobRow,
  type WorkflowJobSeed,
} from "@pifv/fs-guard";
import { createStructuredExtractor } from "@pifv/pi-bridge";
import {
  sandboxPaths,
  WorkflowResultsSchema,
  WorkflowSchema,
  type LoadedConfig,
  type Workflow,
} from "@pifv/shared";
import type { ExtractorClient } from "./extractor.js";
import {
  archivedInput,
  archiveText,
  extractFields,
  inWorkflowScope,
  matchesArchive,
  summaryData,
  type ArchiveInput,
  type SummaryData,
} from "./workflow-data.js";
import { listWorkflows, validateWorkflow } from "./workflow-registry.js";
import { renderWorkflowOutput } from "./workflow-render.js";
import { latestWorkflowSlot } from "./workflow-schedule.js";

function key(...parts: Array<string | number>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

interface RunOptions {
  sourceTx?: string;
  jobId?: string;
  dryRun?: boolean;
  approve?: string;
  signal?: AbortSignal;
}

function outputTxId(id: string, index: number): string {
  return `tx_workflow_${id}_${index}`;
}

function seedJob(workflow: Workflow, asOf: number, archive?: ArchiveInput, manual = false): WorkflowJobSeed {
  return {
    id: archive
      ? key("archive", archive.txId, archive.sha256, workflow.id)
      : key(manual ? "manual" : "schedule", workflow.id, asOf),
    workflowId: workflow.id,
    definition: JSON.stringify(workflow),
    ...(archive ? { source: { txId: archive.txId, sha256: archive.sha256 } } : {}),
    asOf,
    requiresApproval: manual || workflow.approvalPolicy === "required",
  };
}

export class WorkflowRunner {
  private readonly store: WorkflowStore;
  private readonly workspace: string;
  private readonly model: ReturnType<typeof createStructuredExtractor>;

  constructor(
    private readonly config: LoadedConfig,
    private readonly ledger: Ledger,
    private readonly extractor: ExtractorClient,
  ) {
    this.store = new WorkflowStore(ledger);
    this.workspace = sandboxPaths(config.agent).workspace;
    this.model = createStructuredExtractor(config.agent.router.pi, config.repoRoot, config.configDir);
  }

  jobs() {
    return this.store.list();
  }

  async run(workflowId: string, options: RunOptions = {}) {
    if (options.sourceTx && options.jobId) throw new Error("Choose an archive transaction or a queued job");
    const now = Date.now();
    const issued = options.approve && !options.dryRun ? Number(options.approve.split(".")[0]) : now;
    if (!Number.isSafeInteger(issued) || issued > now || issued < now - 15 * 60_000)
      throw new Error("Approval preview expired. Run a new dry run.");
    const job = options.jobId ? this.store.get(options.jobId) : undefined;
    if (options.jobId && (!job || job.workflow_id !== workflowId))
      throw new Error("Workflow job does not exist for this workflow");
    const workflow = validateWorkflow(this.config.repoRoot, workflowId);
    const archive = this.resolveInput(workflow, job?.source_tx ?? options.sourceTx, job?.source_hash);
    const seed = seedJob(workflow, job?.as_of ?? issued, archive, true);
    const existing = job ?? this.store.get(seed.id);
    if (existing && existing.definition !== seed.definition)
      throw new Error(
        "Queued workflow differs from its saved definition. Restore that definition before retrying.",
      );
    const targetJobId = existing?.id ?? seed.id;
    const targets = workflow.outputs.map((output) => this.outputPath(output.path, archive));
    const approval = `${issued}.${key("approve", this.config.agent.sandbox.root, targetJobId, seed.definition, archive?.file ?? "", existing?.as_of ?? seed.asOf, issued)}`;
    const preview = {
      status: "preview" as const,
      workflowId,
      jobId: targetJobId,
      enabled: workflow.enabled,
      approvalPolicy: workflow.approvalPolicy,
      dryRunMode: this.config.agent.dryRun,
      asOf: new Date(existing?.as_of ?? seed.asOf).toISOString(),
      archive: archive?.file ?? null,
      steps: workflow.steps,
      outputs: targets,
      transactions: this.transactions(targetJobId, workflow.outputs.length),
      ...(workflow.enabled && !this.config.agent.dryRun ? { approval } : {}),
    };
    if (options.dryRun || !options.approve) return preview;
    if (this.config.agent.dryRun || !workflow.enabled)
      throw new Error("Enable the workflow and disable agent dry-run mode before applying it");
    if (options.approve !== approval) throw new Error("Approval does not match the current workflow preview");
    options.signal?.throwIfAborted();
    if (!existing) this.store.enqueue(seed);
    this.store.approve(targetJobId, seed.definition);
    await this.runNext(options.signal, targetJobId);
    const result = this.store.get(targetJobId);
    return {
      status: result?.status ?? "failed",
      workflowId,
      jobId: targetJobId,
      outputs: targets,
      transactions: this.transactions(targetJobId, workflow.outputs.length),
      ...(result?.error ? { error: result.error } : {}),
    };
  }

  async tick(signal?: AbortSignal, now = Date.now()): Promise<string[]> {
    if (this.config.agent.dryRun || signal?.aborted) return [];
    const definitions = await listWorkflows(this.config.repoRoot);
    signal?.throwIfAborted();
    const enabled = definitions.workflows.filter((workflow) => workflow.enabled);
    // Hold pending events while definitions are invalid, so a bad edit cannot discard an event.
    if (definitions.errors.length === 0) {
      for (const event of this.store.pendingArchives()) {
        const archive = archivedInput(this.ledger, this.workspace, event.tx_id);
        const jobs =
          archive && archive.sha256 === event.sha256
            ? enabled
                .filter((workflow) => matchesArchive(workflow, archive))
                .map((workflow) => seedJob(workflow, event.archived_at, archive))
            : [];
        this.store.dispatch(event.tx_id, jobs);
      }
    }
    for (const workflow of enabled) {
      if (workflow.trigger.type === "schedule") {
        this.store.enqueue(seedJob(workflow, latestWorkflowSlot(workflow.trigger.schedule, now)));
      }
    }
    const messages = definitions.errors.map(({ id, message }) => `Invalid workflow ${id}: ${message}`);
    for (let index = 0; index < 4 && !signal?.aborted; index += 1) {
      const result = await this.runNext(signal);
      if (!result) break;
      messages.push(result);
    }
    return messages;
  }

  private transactions(id: string, outputCount: number): string[] {
    return Array.from({ length: outputCount }, (_, index) => outputTxId(id, index)).filter(
      (txId) => this.ledger.getTransaction(txId)?.status === "applied",
    );
  }

  private outputPath(relative: string, archive?: ArchiveInput): string {
    const file = path.join(this.workspace, relative);
    assertWorkflowPath(this.config.agent.sandbox.root, file);
    if (archive && path.relative(archive.file, file) === "")
      throw new Error("A workflow cannot overwrite its archived input");
    return file;
  }

  private resolveInput(workflow: Workflow, txId?: string, sha256?: string | null): ArchiveInput | undefined {
    if (!txId) {
      if (workflow.trigger.type === "archive" || workflow.steps.some((step) => step.type === "extract")) {
        throw new Error("An archived input transaction is required");
      }
      return undefined;
    }
    if (workflow.trigger.type === "schedule")
      throw new Error("Scheduled reports do not accept a single archive transaction");
    const input = archivedInput(this.ledger, this.workspace, txId);
    if (
      !input ||
      (sha256 && input.sha256 !== sha256) ||
      !inWorkflowScope(workflow, input) ||
      (workflow.trigger.type === "archive" && !matchesArchive(workflow, input))
    ) {
      throw new Error(`Transaction ${txId} is not an applied archive in workflow scope`);
    }
    assertWorkflowPath(this.config.agent.sandbox.root, input.file);
    return input;
  }

  private async runNext(signal?: AbortSignal, id?: string): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    const token = randomUUID();
    const job = this.store.claim(token, id);
    if (!job) return undefined;
    const lease = new AbortController();
    const operationSignal = signal ? AbortSignal.any([signal, lease.signal]) : lease.signal;
    let failedLease: unknown;
    const renew = setInterval(() => {
      try {
        if (!this.store.renew(job.id, token)) lease.abort(new Error("Workflow lease expired"));
      } catch (error) {
        failedLease = error;
        lease.abort(new Error("Workflow lease renewal failed"));
      }
    }, 10_000);
    renew.unref();
    try {
      const ids = await this.apply(job, token, operationSignal);
      this.store.finish(job, token);
      return `${job.workflow_id} ${job.id} completed: ${ids.join(", ")}`;
    } catch (error) {
      if (signal?.aborted) {
        this.store.release(job.id, token);
        return undefined;
      }
      const cause = failedLease ?? error;
      const message = cause instanceof Error ? cause.message : String(cause);
      this.store.finish(job, token, message);
      return `${job.workflow_id} ${job.id} attempt ${job.attempts} failed: ${message}`;
    } finally {
      clearInterval(renew);
    }
  }

  private async apply(job: WorkflowJobRow, token: string, signal: AbortSignal): Promise<string[]> {
    const workflow = WorkflowSchema.parse(JSON.parse(job.definition));
    const current = validateWorkflow(this.config.repoRoot, workflow.id);
    if (!current.enabled || JSON.stringify(current) !== job.definition)
      throw new Error("Workflow was disabled or edited after queuing");
    const archive = this.resolveInput(workflow, job.source_tx ?? undefined, job.source_hash);
    const sandbox = this.config.agent.sandbox;
    const guard = {
      ledger: this.ledger,
      sandboxRoot: sandbox.root,
      allowedRoots: sandbox.allowedRoots,
      trashDirName: sandbox.trashDir,
    };
    let data: Record<string, SummaryData>;
    if (job.data) {
      data = WorkflowResultsSchema.parse(JSON.parse(job.data));
    } else {
      data = {};
      let document: string | undefined;
      for (const step of workflow.steps) {
        signal.throwIfAborted();
        if (step.type === "summarize") {
          data[step.id] = summaryData(step, workflow, job.as_of, sandbox.root, this.workspace, this.store);
        } else {
          if (!archive) throw new Error("Extraction requires an archived input");
          document ??= await archiveText(sandbox.root, archive, this.extractor);
          data[step.id] = { fields: await extractFields(step, document, this.model, signal) };
        }
      }
      signal.throwIfAborted();
      this.store.saveData(job.id, token, JSON.stringify(data));
    }
    const assertActive = () => {
      signal.throwIfAborted();
      this.store.assertLease(job.id, token);
      if (archive && this.ledger.getTransaction(archive.txId)?.status !== "applied")
        throw new Error("Archived input was undone");
    };
    return workflow.outputs.map((output, index) => {
      const value = data[output.from];
      if (!value) throw new Error(`Missing workflow step result ${output.from}`);
      return commitWorkflowOutput(guard, {
        txId: outputTxId(job.id, index),
        workflowId: workflow.id,
        workspaceRoot: this.workspace,
        file: this.outputPath(output.path, archive),
        assertActive,
        render: (previous) =>
          renderWorkflowOutput({
            workflowId: workflow.id,
            jobId: job.id,
            asOf: job.as_of,
            output,
            data: value,
            archive,
            previous,
          }),
      });
    });
  }
}
