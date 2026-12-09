import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isInsideRoot } from "@pifv/shared";

import { FsGuardError } from "./errors.js";
import type { UndoOptions, UndoResult } from "./executor-types.js";
import type { Ledger } from "./ledger/ledger.js";
import { assertInsideRoots } from "./paths.js";
import { workflowPathKey } from "./workflow-store.js";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function statIfPresent(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function assertWorkflowPath(root: string, file: string): void {
  const relative = path.relative(root, assertInsideRoots(file, [root], "Workflow path"));
  let cursor = path.resolve(root);
  if (!statIfPresent(cursor)?.isDirectory())
    throw new Error(`Workflow root must be a regular directory: ${root}`);
  const parts = relative ? relative.split(path.sep) : [];
  if (process.platform === "win32" && parts.some((part) => /[:]|[. ]$/u.test(part))) {
    throw new Error(`Workflow path uses a Windows path alias: ${file}`);
  }
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const info = statIfPresent(cursor);
    if (!info) break;
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory())) {
      throw new Error(`Workflow path crosses a link or non-directory: ${cursor}`);
    }
  }
}

export function readWorkflowText(root: string, file: string, maxBytes = MAX_OUTPUT_BYTES): string | null {
  assertWorkflowPath(root, file);
  const info = statIfPresent(file);
  if (!info) return null;
  if (!info.isFile() || info.size > maxBytes)
    throw new Error(`Workflow input must be a regular file within ${maxBytes} bytes: ${file}`);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes)
      throw new Error(`Workflow file exceeds ${maxBytes} bytes: ${file}`);
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== opened.size || after.mtimeMs !== opened.mtimeMs || after.size !== opened.size) {
      throw new Error(`Workflow file changed during read: ${file}`);
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

function digest(text: string | null): string | undefined {
  return text === null ? undefined : createHash("sha256").update(text).digest("hex");
}

function replaceText(root: string, file: string, before: string | null, after: string): void {
  if (readWorkflowText(root, file) !== before)
    throw new Error(`Workflow output changed during the write: ${file}`);
  mkdirSync(path.dirname(file), { recursive: true });
  assertWorkflowPath(root, file);
  const temporary = path.join(path.dirname(file), `.pifv-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", statIfPresent(file)?.mode ?? 0o600);
  try {
    try {
      writeFileSync(fd, after, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (before === null) linkSync(temporary, file);
    else {
      if (readWorkflowText(root, file) !== before)
        throw new Error(`Workflow output changed during the write: ${file}`);
      renameSync(temporary, file);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function scaffoldWorkflowFile(repoRoot: string, file: string, content: string): void {
  replaceText(repoRoot, file, null, content);
}

interface WriteRow {
  before_text: string | null;
  after_text: string | null;
}

interface WriteRequest {
  txId: string;
  workflowId: string;
  workspaceRoot: string;
  file: string;
  assertActive: () => void;
  render: (previous: string | null) => string;
}

interface OutputGuard {
  ledger: Ledger;
  sandboxRoot: string;
  allowedRoots: string[];
  trashDirName: string;
}

export function commitWorkflowOutput(guard: OutputGuard, request: WriteRequest): string {
  const { ledger, sandboxRoot, allowedRoots } = guard;
  const { txId, file, workspaceRoot, workflowId, assertActive, render } = request;
  assertInsideRoots(file, allowedRoots, "Workflow output");
  if (
    !isInsideRoot(sandboxRoot, workspaceRoot) ||
    !isInsideRoot(workspaceRoot, file) ||
    path.relative(sandboxRoot, workspaceRoot) === "" ||
    path.relative(workspaceRoot, file) === ""
  ) {
    throw new Error("Workflow outputs require a file under the sandbox workspace");
  }
  assertWorkflowPath(sandboxRoot, file);
  const pathKey = workflowPathKey(file);
  ledger.transaction(() => {
    assertActive();
    if (ledger.getTransaction(txId)) return;
    const pending = ledger.connection
      .prepare("SELECT tx_id FROM workflow_writes WHERE path_key = ? AND pending = 1")
      .get(pathKey);
    if (pending) throw new Error(`Workflow output is awaiting recovery from another write: ${file}`);
    const before = readWorkflowText(workspaceRoot, file);
    const after = render(before);
    if (Buffer.byteLength(after) > MAX_OUTPUT_BYTES)
      throw new Error(`Workflow output exceeds ${MAX_OUTPUT_BYTES} bytes: ${file}`);
    const createdAt = Date.now();
    const hashBefore = digest(before);
    const hashAfter = digest(after);
    ledger.createTransaction({
      txId,
      createdAt,
      status: "pending",
      dryRun: false,
      adapterId: "user-workflow",
      notes: workflowId,
      operations: [
        {
          seq: 0,
          type: "write",
          strategy: "copy",
          status: "pending",
          dstPath: file,
          createdAt,
          ...(hashBefore ? { hashBefore } : {}),
          ...(hashAfter ? { hashAfter } : {}),
        },
      ],
    });
    ledger.connection
      .prepare("INSERT INTO workflow_writes (tx_id, path_key, before_text, after_text) VALUES (?, ?, ?, ?)")
      .run(txId, pathKey, before, after);
  });

  const outcome = ledger.transaction(() => {
    assertActive();
    const record = ledger.requireTransaction(txId);
    if (record.operations[0]?.dstPath !== file || record.adapterId !== "user-workflow")
      throw new Error("Workflow output transaction identity mismatch");
    if (record.status === "applied") return "applied";
    if (record.status === "undone") return "undone";
    if (record.status !== "pending") return "conflict";
    const row = loadWrite(ledger, txId);
    if (row.after_text === null) throw new Error(`Missing staged output for ${txId}`);
    assertWorkflowPath(sandboxRoot, file);
    const current = readWorkflowText(workspaceRoot, file);
    if (current !== row.before_text && current !== row.after_text) {
      const error = "Output changed after the write was prepared";
      ledger.updateOperation(txId, 0, { status: "failed", error });
      ledger.setTransactionStatus(txId, "failed", { notes: error });
      releaseWrite(ledger, txId);
      return "conflict";
    }
    if (current !== row.after_text) replaceText(workspaceRoot, file, current, row.after_text);
    ledger.updateOperation(txId, 0, { status: "done" });
    ledger.setTransactionStatus(txId, "applied");
    releaseWrite(ledger, txId);
    return "applied";
  });
  if (outcome !== "applied") throw new Error(`Workflow output ${txId} is ${outcome}: ${file}`);
  return txId;
}

function loadWrite(ledger: Ledger, txId: string): WriteRow {
  const row = ledger.connection
    .prepare("SELECT before_text, after_text FROM workflow_writes WHERE tx_id = ?")
    .get(txId) as WriteRow | undefined;
  if (!row) throw new Error(`Missing workflow write journal for ${txId}`);
  return row;
}

function releaseWrite(ledger: Ledger, txId: string): void {
  ledger.connection
    .prepare("UPDATE workflow_writes SET pending = 0, after_text = NULL WHERE tx_id = ?")
    .run(txId);
}

export function undoWorkflowOutput(guard: OutputGuard, txId: string, options: UndoOptions): UndoResult {
  const { ledger, sandboxRoot, allowedRoots, trashDirName } = guard;
  return ledger.transaction(() => {
    const record = ledger.requireTransaction(txId);
    const op = record.operations[0];
    if (record.status !== "applied" || op?.type !== "write" || !op.dstPath || !op.hashAfter) {
      throw new FsGuardError("TX_NOT_UNDOABLE", `Workflow write ${txId} has no applied output`);
    }
    const file = assertInsideRoots(op.dstPath, allowedRoots, "Workflow output");
    assertWorkflowPath(sandboxRoot, file);
    const blocked = ledger.connection
      .prepare(
        "SELECT pending.tx_id FROM workflow_writes pending JOIN workflow_writes original ON original.path_key = pending.path_key WHERE original.tx_id = ? AND pending.pending = 1",
      )
      .get(txId);
    if (blocked) throw new Error(`Workflow output is awaiting another write: ${file}`);
    const { before_text: before } = loadWrite(ledger, txId);
    const current = readWorkflowText(sandboxRoot, file);
    const trash = path.join(sandboxRoot, trashDirName, txId, "workflow-output", path.basename(file));
    const alreadyRestored =
      before !== null
        ? before === current
        : current === null && digest(readWorkflowText(sandboxRoot, trash)) === op.hashAfter;
    if (!alreadyRestored) {
      if (digest(current) !== op.hashAfter)
        throw new FsGuardError("HASH_MISMATCH", `Cannot undo modified workflow output: ${file}`);
      if (before === null) {
        assertWorkflowPath(sandboxRoot, trash);
        if (statIfPresent(trash))
          throw new FsGuardError("DEST_EXISTS", `Undo trash path is occupied: ${trash}`);
        mkdirSync(path.dirname(trash), { recursive: true });
        renameSync(file, trash);
      } else replaceText(sandboxRoot, file, current, before);
    }
    ledger.updateOperation(txId, 0, { status: "undone" });
    ledger.setTransactionStatus(txId, "undone", {
      undoneAt: Date.now(),
      ...(options.reason ? { notes: options.reason } : {}),
    });
    return {
      record: ledger.requireTransaction(txId),
      restored: before === null ? [] : [file],
      trashed: before === null ? [trash] : [],
      feedback: [],
    };
  });
}
