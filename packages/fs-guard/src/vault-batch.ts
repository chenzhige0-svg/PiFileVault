import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";

import {
  ignoreExpectedError,
  isInsideRoot,
  type OperationRecord,
  type TransactionRecord,
} from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import type { UndoOptions, UndoResult } from "./executor-types.js";
import { ensureFile, moveFileVerified } from "./fs-ops.js";
import { sha256File } from "./hash.js";
import type { Ledger } from "./ledger/ledger.js";
import type { VaultIndexChange } from "./ledger/vault-index.js";
import { resolveDirectPath } from "./paths.js";
import {
  artifactContentFor,
  batchSource,
  prepareVaultBatch,
  statIfPresent,
  VAULT_BATCH_ADAPTER,
  type VaultBatchPlan,
  type VaultBatchScope,
} from "./vault-batch-plan.js";

function required(value: string | undefined): string {
  if (!value) throw new FsGuardError("OP_FAILED", "Vault batch operation is missing a path or hash");
  return value;
}

/**
 * mkdir operations are a property of the current workspace, not of the user's
 * approved action set: a sibling fs-guard transaction may already have created
 * a shared parent between preview and approval. Compare the executable actions
 * and allow the current plan to omit now-satisfied mkdir steps.
 */
function batchSignature(record: TransactionRecord): string {
  return JSON.stringify({
    txId: record.txId,
    createdAt: record.createdAt,
    dryRun: record.dryRun,
    status: record.status,
    adapterId: record.adapterId,
    sourceId: record.sourceId,
    project: record.project,
    notes: record.notes,
    operations: record.operations
      .filter((operation) => operation.type !== "mkdir")
      .map((operation) => ({
        type: operation.type,
        strategy: operation.strategy,
        srcPath: operation.srcPath,
        dstPath: operation.dstPath,
        hashBefore: operation.hashBefore,
        hashAfter: operation.hashAfter,
      })),
  });
}

async function checkHash(file: string, expected: string): Promise<void> {
  await ensureFile(file);
  if ((await sha256File(file)) !== expected) {
    throw new FsGuardError("SOURCE_CHANGED", `File changed since the preview or transaction: ${file}`);
  }
}

async function publish(
  target: string,
  populate: (temporary: string) => Promise<void>,
  before?: string,
): Promise<void> {
  const temporary = path.join(path.dirname(target), `.pifv-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    await handle.close();
    await populate(temporary);
    if (before) {
      await checkHash(target, before);
      await rename(temporary, target);
    } else {
      await link(temporary, target);
    }
  } finally {
    if (created) await rm(temporary, { force: true }).catch(ignoreExpectedError);
  }
}

async function publishText(target: string, content: string, before?: string): Promise<void> {
  await publish(
    target,
    async (temporary) => {
      const handle = await open(temporary, "r+");
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    before,
  );
}

async function publishCopy(source: string, target: string, hash: string, before?: string): Promise<void> {
  await publish(
    target,
    async (temporary) => {
      await copyFile(source, temporary);
      await checkHash(temporary, hash);
    },
    before,
  );
}

type Rollback = () => Promise<unknown>;

async function rollbackAll(rollbacks: Rollback[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const rollback of rollbacks.reverse()) {
    try {
      await rollback();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

export class VaultBatchExecutor {
  constructor(
    private readonly ledger: Ledger,
    private readonly scope: VaultBatchScope,
    private readonly recordMutation: (file: string) => void,
  ) {}

  private assertNoActiveBatch(): void {
    const active = this.ledger.connection
      .prepare("SELECT tx_id FROM transactions WHERE adapter_id = ? AND status = 'pending'")
      .get(VAULT_BATCH_ADAPTER) as { tx_id: string } | undefined;
    if (active) {
      throw new FsGuardError(
        "OP_FAILED",
        `Vault batch ${active.tx_id} is still pending. Inspect that transaction before applying another batch.`,
      );
    }
  }

  private async path(file: string, source: boolean, copy = false): Promise<string> {
    if (source && !isInsideRoot(this.scope.sandboxRoot, file)) return batchSource(this.scope, file, copy);
    return resolveDirectPath(file, [this.scope.sandboxRoot]);
  }

  private async move(from: string, to: string, hash: string, source = false): Promise<void> {
    await this.path(from, source);
    await this.path(to, !source);
    await checkHash(from, hash);
    await moveFileVerified(from, to, hash, { allowCollisionSuffix: false });
    this.recordMutation(from);
    this.recordMutation(to);
  }

  private async trashPath(record: TransactionRecord, op: OperationRecord, phase: string): Promise<string> {
    const target = required(op.dstPath);
    return this.path(
      path.join(this.scope.trashRoot, record.txId, phase, String(op.seq), path.basename(target)),
      false,
    );
  }

  private async applyOperation(plan: VaultBatchPlan, op: OperationRecord): Promise<Rollback> {
    if (op.type === "mkdir") {
      const dir = await this.path(required(op.dstPath), false);
      const info = await statIfPresent(dir);
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw new FsGuardError("DEST_EXISTS", `Expected a directory but found another entry: ${dir}`);
        }
        return () => Promise.resolve();
      }
      await mkdir(dir);
      return () => rmdir(dir);
    }
    if (op.type === "remove-empty-dir") {
      const dir = await this.path(required(op.srcPath), false);
      const info = await lstatRegularDirectory(dir);
      await rmdir(dir);
      return () => mkdir(dir, { mode: info.mode });
    }

    const target = await this.path(required(op.dstPath), false);
    const hash = required(op.hashAfter);
    if (op.type === "write-artifact" && plan.request.kind === "artifact") {
      const content = artifactContentFor(plan.request, target);
      if (content === undefined) {
        throw new FsGuardError("OP_FAILED", `Artifact payload is missing for ${target}`);
      }
      const backup = op.srcPath ? await this.path(op.srcPath, false) : undefined;
      if (backup && op.hashBefore) {
        await checkHash(target, op.hashBefore);
        await mkdir(path.dirname(backup), { recursive: true });
        await publishCopy(target, backup, op.hashBefore);
      }
      await publishText(target, content, op.hashBefore);
      this.recordMutation(target);
      return async () => {
        await this.reverseOutput(plan.record, op, "rollback");
      };
    }

    const source = await batchSource(this.scope, required(op.srcPath), op.type === "copy");
    if (op.type === "copy") {
      await checkHash(source, hash);
      await publishCopy(source, target, hash);
      this.recordMutation(target);
      return async () => {
        await this.reverseOutput(plan.record, op, "rollback");
      };
    }
    if (op.type !== "move" && op.type !== "soft-delete")
      throw new Error(`Unsupported batch operation: ${op.type}`);
    await this.move(source, target, hash, true);
    return () => this.move(target, source, hash);
  }

  private async reverseOutput(
    record: TransactionRecord,
    op: OperationRecord,
    phase: string,
  ): Promise<{
    trash: string;
    rollback: Rollback;
  }> {
    const target = await this.path(required(op.dstPath), false);
    const hash = required(op.hashAfter);
    const trash = await this.trashPath(record, op, `${phase}-${randomUUID()}`);
    if (op.type === "write-artifact" && op.srcPath && op.hashBefore) {
      const backup = await this.path(op.srcPath, false);
      const previous = op.hashBefore;
      await checkHash(backup, previous);
      await checkHash(target, hash);
      await mkdir(path.dirname(trash), { recursive: true });
      await publishCopy(target, trash, hash);
      await publishCopy(backup, target, previous, hash);
      this.recordMutation(target);
      return {
        trash,
        rollback: async () => {
          await publishCopy(trash, target, hash, previous);
        },
      };
    }
    await this.move(target, trash, hash);
    return { trash, rollback: () => this.move(trash, target, hash) };
  }

  private async indexChanges(plan: VaultBatchPlan): Promise<VaultIndexChange[]> {
    const changes: VaultIndexChange[] = [];
    for (const op of plan.record.operations) {
      if (op.type === "mkdir" || op.type === "remove-empty-dir") continue;
      const source = op.type === "write-artifact" ? op.dstPath : op.srcPath;
      const indexed = source ? this.ledger.findByPath(source) : undefined;
      const sourceId =
        indexed?.sourceId ??
        (indexed?.lastTxId ? this.ledger.getTransaction(indexed.lastTxId)?.sourceId : undefined);
      if (source && (op.type === "move" || op.type === "soft-delete")) changes.push({ path: source });
      if (op.type === "soft-delete") continue;
      const target = required(op.dstPath);
      const ext = path.extname(target).toLowerCase();
      const { size } = await ensureFile(target);
      changes.push({
        path: target,
        replace: {
          ...indexed,
          path: target,
          size,
          ext,
          sha256: required(op.hashAfter),
          txId: plan.record.txId,
          mime: indexed?.mime ?? (op.type === "write-artifact" ? "text/plain" : "application/octet-stream"),
          ...(sourceId ? { sourceId } : {}),
          ...(source
            ? {
                sourcePath: indexed?.sourcePath ?? source,
                originalName: indexed?.originalName ?? path.basename(source),
              }
            : {}),
        },
      });
    }
    return changes;
  }

  async apply(plan: VaultBatchPlan): Promise<TransactionRecord> {
    const { txId, createdAt } = plan.record;
    const previous = this.ledger.getTransaction(txId);
    if (previous?.adapterId === VAULT_BATCH_ADAPTER && previous.status === "applied") return previous;
    if (previous) throw new Error(`Batch ${txId} is ${previous.status}; stage a fresh plan`);
    const current = await prepareVaultBatch(plan.request, this.scope, txId, createdAt);
    if (batchSignature(current.record) !== batchSignature(plan.record)) {
      throw new FsGuardError(
        "SOURCE_CHANGED",
        "A source, target or cleanup directory changed. Stage a fresh plan.",
      );
    }
    const record = current.record;
    this.ledger.transaction(() => {
      this.assertNoActiveBatch();
      this.ledger.createTransaction(record);
    });
    const rollbacks: Rollback[] = [];
    let active: OperationRecord | undefined;
    try {
      for (const op of record.operations) {
        active = op;
        const rollback = await this.applyOperation(current, op);
        rollbacks.push(async () => {
          await rollback();
          this.ledger.updateOperation(txId, op.seq, { status: "undone" });
        });
        this.ledger.updateOperation(txId, op.seq, { status: "done" });
      }
      const changes = await this.indexChanges(current);
      this.ledger.commitVaultBatch(record, changes);
    } catch (error) {
      const failures = await rollbackAll(rollbacks);
      const message = error instanceof Error ? error.message : String(error);
      this.ledger.transaction(() => {
        if (active && active.seq >= rollbacks.length) {
          this.ledger.updateOperation(txId, active.seq, { status: "failed", error: message });
        }
        this.ledger.setTransactionStatus(txId, failures.length ? "pending" : "failed", {
          notes: `${record.notes ?? ""}\nApply failed: ${message}\n${failures.map(String).join("\n")}`,
        });
      });
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          `Batch ${txId} rollback was incomplete: ${failures.map(String).join("; ")}`,
        );
      throw error;
    }
    return this.ledger.requireTransaction(txId);
  }

  async undo(record: TransactionRecord, options: UndoOptions): Promise<UndoResult> {
    const txId = record.txId;
    this.ledger.transaction(() => {
      this.assertNoActiveBatch();
      if (this.ledger.requireTransaction(txId).status !== "applied") {
        throw new FsGuardError("TX_NOT_UNDOABLE", `Batch ${txId} is already being undone`);
      }
      this.ledger.setTransactionStatus(txId, "pending");
    });
    const rollbacks: Rollback[] = [];
    const restored: string[] = [];
    const trashed: string[] = [];
    try {
      for (const op of [...record.operations].reverse()) {
        if (op.type === "remove-empty-dir" || op.type === "mkdir") {
          const dir = await this.path(required(op.srcPath ?? op.dstPath), false);
          if (op.type === "remove-empty-dir") {
            if (!(await statIfPresent(dir))) {
              await mkdir(dir);
              rollbacks.push(() => rmdir(dir));
              restored.push(dir);
            }
          } else {
            const info = await statIfPresent(dir);
            if (!info) continue;
            if (!info.isDirectory()) {
              throw new FsGuardError("INVALID_PATH", `Expected a directory during undo: ${dir}`);
            }
            const children = await readdir(dir);
            // A later batch or the user may have added files below this
            // directory. Leave it in place instead of deleting their data.
            if (children.length > 0) continue;
            await rmdir(dir);
            rollbacks.push(() => mkdir(dir));
          }
          continue;
        }
        if (op.type === "copy" || op.type === "write-artifact") {
          const outcome = await this.reverseOutput(record, op, "undo");
          rollbacks.push(outcome.rollback);
          trashed.push(outcome.trash);
          if (op.type === "write-artifact" && op.hashBefore) restored.push(required(op.dstPath));
          continue;
        }
        const original = required(op.srcPath);
        const target = required(op.dstPath);
        const hash = required(op.hashAfter);
        await this.move(target, original, hash);
        restored.push(original);
        rollbacks.push(() => this.move(original, target, hash, true));
      }
      this.ledger.commitVaultUndo(record, { restored, trashed, ...options });
    } catch (error) {
      const failures = await rollbackAll(rollbacks);
      this.ledger.setTransactionStatus(
        txId,
        failures.length ? "pending" : "applied",
        failures.length
          ? { notes: `${record.notes ?? ""}\nUndo rollback failed: ${failures.map(String).join("; ")}` }
          : {},
      );
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          `Batch ${txId} undo rollback was incomplete: ${failures.map(String).join("; ")}`,
        );
      throw error;
    }
    return { record: this.ledger.requireTransaction(txId), restored, trashed, feedback: [] };
  }
}

async function lstatRegularDirectory(directory: string) {
  const info = await statIfPresent(directory);
  if (!info?.isDirectory())
    throw new FsGuardError("INVALID_PATH", `Expected a regular directory: ${directory}`);
  return info;
}
