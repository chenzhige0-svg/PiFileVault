import path from "node:path";
import type { Ledger } from "./ledger/ledger.js";

export const WORKFLOW_STORAGE = `
CREATE TABLE IF NOT EXISTS workflow_archive_events (
  tx_id TEXT PRIMARY KEY REFERENCES transactions(tx_id),
  sha256 TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  dispatched INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS workflow_archive_pending ON workflow_archive_events(dispatched, archived_at);
CREATE TABLE IF NOT EXISTS workflow_jobs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  definition TEXT NOT NULL,
  source_tx TEXT,
  source_hash TEXT,
  as_of INTEGER NOT NULL,
  status TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER,
  data TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS workflow_jobs_due ON workflow_jobs(status, due_at);
CREATE TABLE IF NOT EXISTS workflow_writes (
  tx_id TEXT PRIMARY KEY REFERENCES transactions(tx_id),
  path_key TEXT NOT NULL,
  before_text TEXT,
  after_text TEXT,
  pending INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS workflow_writes_pending ON workflow_writes(path_key) WHERE pending = 1;
CREATE INDEX IF NOT EXISTS workflow_writes_path ON workflow_writes(path_key);
`;

export function workflowPathKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export interface WorkflowArchiveEvent {
  tx_id: string;
  sha256: string;
  archived_at: number;
}

export interface WorkflowJobSeed {
  id: string;
  workflowId: string;
  definition: string;
  source?: { txId: string; sha256: string };
  asOf: number;
  requiresApproval: boolean;
}

export interface WorkflowJobRow {
  id: string;
  workflow_id: string;
  definition: string;
  source_tx: string | null;
  source_hash: string | null;
  as_of: number;
  status: "awaiting-approval" | "queued" | "running" | "completed" | "failed";
  attempts: number;
  lease_token: string | null;
  data: string | null;
  error: string | null;
}

interface ReportArchive {
  path: string;
  title: string | null;
  category: string | null;
  summary: string | null;
  source_id: string | null;
  archived_at: number;
}

const MAX_ATTEMPTS = 5;
const LEASE_MS = 60_000;

export class WorkflowStore {
  constructor(private readonly ledger: Ledger) {}

  ownsOutput(file: string): boolean {
    return Boolean(
      this.ledger.connection
        .prepare(
          `SELECT 1 FROM workflow_writes w JOIN transactions t ON t.tx_id = w.tx_id
       WHERE w.path_key = ? AND t.status IN ('pending', 'applied') LIMIT 1`,
        )
        .get(workflowPathKey(file)),
    );
  }

  recordArchive(txId: string, sha256: string): void {
    this.ledger.connection
      .prepare("INSERT INTO workflow_archive_events (tx_id, sha256, archived_at) VALUES (?, ?, ?)")
      .run(txId, sha256, Date.now());
  }

  pendingArchives(): WorkflowArchiveEvent[] {
    return this.ledger.connection
      .prepare(
        "SELECT tx_id, sha256, archived_at FROM workflow_archive_events WHERE dispatched = 0 ORDER BY archived_at, tx_id LIMIT 50",
      )
      .all() as WorkflowArchiveEvent[];
  }

  archivesBetween(start: number, end: number, inputDir: string, sourceIds: string[]): ReportArchive[] {
    return this.ledger.connection
      .prepare(
        `SELECT o.dst_path AS path, COALESCE(t.display_title, t.original_name) AS title, t.category, t.summary,
              t.source_id, COALESCE(e.archived_at, t.created_at) AS archived_at
       FROM transactions t LEFT JOIN workflow_archive_events e ON e.tx_id = t.tx_id
       JOIN operations_log o ON o.tx_id = t.tx_id AND o.seq = 0 AND o.dst_path IS NOT NULL
       WHERE t.status = 'applied' AND t.dry_run = 0 AND t.review = 0
         AND o.status = 'done' AND o.op_type IN ('copy', 'move', 'hardlink')
         AND COALESCE(e.archived_at, t.created_at) >= ? AND COALESCE(e.archived_at, t.created_at) < ?
         AND instr(lower(t.target_dir) || '/', lower(?) || '/') = 1
         AND (? = '[]' OR t.source_id IN (SELECT value FROM json_each(?)))
       ORDER BY archived_at DESC, t.tx_id LIMIT 1001`,
      )
      .all(start, end, inputDir, JSON.stringify(sourceIds), JSON.stringify(sourceIds)) as ReportArchive[];
  }

  dispatch(txId: string, jobs: WorkflowJobSeed[]): void {
    this.ledger.transaction(() => {
      const claimed = this.ledger.connection
        .prepare("UPDATE workflow_archive_events SET dispatched = 1 WHERE tx_id = ? AND dispatched = 0")
        .run(txId);
      if (claimed.changes === 1) for (const job of jobs) this.enqueue(job);
    });
  }

  enqueue(seed: WorkflowJobSeed): void {
    this.ledger.connection
      .prepare(
        `INSERT INTO workflow_jobs (id, workflow_id, definition, source_tx, source_hash, as_of, status, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        seed.id,
        seed.workflowId,
        seed.definition,
        seed.source?.txId ?? null,
        seed.source?.sha256 ?? null,
        seed.asOf,
        seed.requiresApproval ? "awaiting-approval" : "queued",
        Date.now(),
      );
  }

  get(id: string): WorkflowJobRow | undefined {
    return this.ledger.connection.prepare("SELECT * FROM workflow_jobs WHERE id = ?").get(id) as
      WorkflowJobRow | undefined;
  }

  list(): Array<
    Pick<WorkflowJobRow, "id" | "workflow_id" | "source_tx" | "as_of" | "status" | "attempts" | "error">
  > {
    return this.ledger.connection
      .prepare(
        "SELECT id, workflow_id, source_tx, as_of, status, attempts, error FROM workflow_jobs ORDER BY rowid DESC LIMIT 100",
      )
      .all() as ReturnType<WorkflowStore["list"]>;
  }

  approve(id: string, definition: string): void {
    this.ledger.connection
      .prepare(
        `UPDATE workflow_jobs SET status = 'queued', attempts = 0, due_at = ?, error = NULL
       WHERE id = ? AND definition = ? AND status IN ('awaiting-approval', 'failed')`,
      )
      .run(Date.now(), id, definition);
  }

  claim(token: string, id?: string): WorkflowJobRow | undefined {
    const now = Date.now();
    this.ledger.connection
      .prepare(
        `UPDATE workflow_jobs SET status = 'failed', lease_token = NULL, lease_until = NULL, error = ?
       WHERE status = 'running' AND lease_until <= ? AND attempts >= ?`,
      )
      .run("Worker stopped before finalizing the run", now, MAX_ATTEMPTS);
    return this.ledger.connection
      .prepare(
        `UPDATE workflow_jobs SET status = 'running', attempts = attempts + 1, lease_token = ?, lease_until = ?
       WHERE id = (SELECT id FROM workflow_jobs WHERE (? IS NULL OR id = ?) AND attempts < ?
         AND ((status = 'queued' AND due_at <= ?) OR (status = 'running' AND lease_until <= ?))
         ORDER BY due_at, rowid LIMIT 1) RETURNING *`,
      )
      .get(token, now + LEASE_MS, id ?? null, id ?? null, MAX_ATTEMPTS, now, now) as
      WorkflowJobRow | undefined;
  }

  renew(id: string, token: string): boolean {
    const now = Date.now();
    return (
      this.ledger.connection
        .prepare(
          "UPDATE workflow_jobs SET lease_until = ? WHERE id = ? AND lease_token = ? AND lease_until > ?",
        )
        .run(now + LEASE_MS, id, token, now).changes === 1
    );
  }

  assertLease(id: string, token: string): void {
    const lease = this.ledger.connection
      .prepare("SELECT 1 FROM workflow_jobs WHERE id = ? AND lease_token = ? AND lease_until > ?")
      .get(id, token, Date.now());
    if (!lease) throw new Error(`Workflow job ${id} lost its worker lease`);
  }

  saveData(id: string, token: string, data: string): void {
    this.ledger.transaction(() => {
      this.assertLease(id, token);
      this.ledger.connection.prepare("UPDATE workflow_jobs SET data = ? WHERE id = ?").run(data, id);
    });
  }

  release(id: string, token: string): void {
    this.ledger.connection
      .prepare(
        `UPDATE workflow_jobs SET status = 'queued', attempts = attempts - 1, lease_token = NULL, lease_until = NULL
       WHERE id = ? AND lease_token = ?`,
      )
      .run(id, token);
  }

  finish(job: WorkflowJobRow, token: string, error?: string): void {
    const status = error === undefined ? "completed" : job.attempts >= MAX_ATTEMPTS ? "failed" : "queued";
    const delay = Math.min(60_000, 2_000 * 2 ** (job.attempts - 1));
    this.ledger.connection
      .prepare(
        `UPDATE workflow_jobs SET status = ?, due_at = ?, error = ?, lease_token = NULL, lease_until = NULL
       WHERE id = ? AND lease_token = ?`,
      )
      .run(status, Date.now() + delay, error?.slice(0, 1_000) ?? null, job.id, token);
  }
}
