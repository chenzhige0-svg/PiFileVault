import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import type { ProjectLibraryRecord, ProjectLibraryTargetState, TransactionRecord } from "@pifv/api-contract";
import { ProjectLibraryRecordSchema } from "@pifv/api-contract";
import { resolveDirectPath, type FileExecutor, type VaultBatchPlan } from "@pifv/fs-guard";
import { isInsideRoot, toPosixPath } from "@pifv/shared";

import {
  appliedContractVersion,
  contractDriftReasons,
  parseLibraryTransaction,
  type AppliedContractVersion,
  type LibraryContractOperation,
} from "./project-library-contract-state.js";
import {
  contractArtifacts,
  contractDirectoriesFor,
  contractPaths,
  unexpectedContractEntries,
} from "./project-library-contract-files.js";
import { contractDigest, LIBRARY_CONTRACT_FILE } from "./project-library-contract.js";
import { ServerError } from "./errors.js";
import { LIBRARY_RULE_STORE } from "./project-library-rules.js";

export interface StoredLibrary {
  record: ProjectLibraryRecord;
  bytes: Buffer;
  sha256: string;
}

export interface LibraryContractState {
  stored: StoredLibrary;
  effective?: AppliedContractVersion;
  drift: string[];
}

export interface ProjectLibraryStoreOptions {
  workspaceRoot: string;
  executor: () => Pick<FileExecutor, "previewVaultBatch">;
  ledger: () => {
    getTransaction(txId: string): TransactionRecord | undefined;
    listTransactionsPaged(options: {
      sourceId?: string;
      status?: TransactionRecord["status"];
      limit?: number;
      offset?: number;
    }): {
      items: TransactionRecord[];
      total: number;
    };
  };
  now?: () => number;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseRecord(raw: string, file: string): ProjectLibraryRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ServerError(409, "LIBRARY_STORE_INVALID", `Rule record is not valid JSON: ${file}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const result = ProjectLibraryRecordSchema.safeParse(parsed);
  if (!result.success) {
    throw new ServerError(409, "LIBRARY_STORE_INVALID", `Rule record failed validation: ${file}`, {
      issues: result.error.issues.map((issue) => issue.message),
    });
  }
  return result.data;
}

/**
 * Durable library metadata lives under Workspace/.pifv-libraries/<id>/rule.json.
 * Reads are plain; every write is staged and executed through fs-guard so the
 * ledger can undo it and the generic vault tools can never reach this area.
 */
export class ProjectLibraryStore {
  private readonly workspaceRoot: string;
  private readonly getExecutor: ProjectLibraryStoreOptions["executor"];
  private readonly getLedger: ProjectLibraryStoreOptions["ledger"];
  private readonly now: () => number;

  constructor(options: ProjectLibraryStoreOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.getExecutor = options.executor;
    this.getLedger = options.ledger;
    this.now = options.now ?? (() => Date.now());
  }

  get librariesRoot(): string {
    return path.join(this.workspaceRoot, LIBRARY_RULE_STORE);
  }

  get root(): string {
    return this.workspaceRoot;
  }

  rulePath(libraryId: string): string {
    return path.join(this.librariesRoot, libraryId, "rule.json");
  }

  ruleRelativePath(libraryId: string): string {
    return toPosixPath(path.join(LIBRARY_RULE_STORE, libraryId, "rule.json"));
  }

  contractRelativePath(targetDir: string): string {
    return toPosixPath(path.join(targetDir, "契约.json"));
  }

  readmeRelativePath(targetDir: string): string {
    return toPosixPath(path.join(targetDir, "README.md"));
  }

  async readAll(): Promise<ProjectLibraryRecord[]> {
    return (await this.readAllStates()).map((state) => state.stored.record);
  }

  /**
   * Restart recovery: the directory gives the mirror, the ledger decides
   * whether a create version is actually applied. Failed or pending creates
   * never appear as projects.
   */
  async readAllStates(): Promise<LibraryContractState[]> {
    let entries;
    try {
      entries = await readdir(this.librariesRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const states: LibraryContractState[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!/^lib_[a-f0-9]{12}$/.test(entry.name)) continue;
      const state = await this.contractState(entry.name).catch(() => undefined);
      if (state?.effective) states.push(state);
    }
    return states.sort((left, right) => right.stored.record.createdAt - left.stored.record.createdAt);
  }

  /**
   * Effective contract = highest applied write transaction. Mirrors are only
   * mirrors; a mismatch marks the project as drifted and pauses intake.
   */
  async contractState(libraryId: string): Promise<LibraryContractState | undefined> {
    const stored = await this.read(libraryId);
    if (!stored) return undefined;
    const transactions = this.getLedger().listTransactionsPaged({
      sourceId: `library:${libraryId}`,
      status: "applied",
      limit: 200,
    }).items;
    const effective = appliedContractVersion(transactions, stored.record.rules.version);
    const paths = contractPaths(
      this.workspaceRoot,
      libraryId,
      stored.record.targetDir,
      stored.record.rules.version,
    );
    const contractBytes = await readFile(paths.contract).catch(() => undefined);
    const drift = contractDriftReasons({
      mirrorVersion: stored.record.rules.version,
      mirrorSha256: contractDigest(stored.record),
      contractMirrorMatches: contractBytes ? sha256(contractBytes) === stored.sha256 : false,
      ...(stored.record.provenance ? { recordTxId: stored.record.provenance.txId } : {}),
      effective,
    });
    if (!contractBytes && effective && !effective.legacy) drift.push("契约.json mirror is missing");
    return { stored, ...(effective ? { effective } : {}), drift };
  }

  async read(libraryId: string): Promise<StoredLibrary | undefined> {
    if (!/^lib_[a-f0-9]{12}$/.test(libraryId)) return undefined;
    const file = this.rulePath(libraryId);
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ServerError(409, "LIBRARY_STORE_INVALID", `Rule record is not a regular file: ${file}`);
    }
    const bytes = await readFile(file);
    return { record: parseRecord(bytes.toString("utf8"), file), bytes, sha256: sha256(bytes) };
  }

  async readExisting(libraryId: string): Promise<StoredLibrary> {
    const stored = await this.read(libraryId);
    if (!stored) {
      throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    }
    return stored;
  }

  /** Read-only target inspection used by discovery, preview and approval. */
  async inspectTarget(
    targetDir: string,
    existing: readonly ProjectLibraryRecord[] = [],
  ): Promise<ProjectLibraryTargetState> {
    const conflicts: string[] = [];
    const entries: string[] = [];
    const targetAbsolute = path.join(this.workspaceRoot, targetDir);
    const normalizedTarget = toPosixPath(targetDir);
    if (normalizedTarget === LIBRARY_RULE_STORE || normalizedTarget.startsWith(`${LIBRARY_RULE_STORE}/`)) {
      conflicts.push(`${LIBRARY_RULE_STORE} is reserved for library rule records`);
    }
    if (path.relative(this.workspaceRoot, targetAbsolute) === "") {
      conflicts.push("The Workspace root cannot be a library target");
    }
    let resolved = targetAbsolute;
    try {
      resolved = await resolveDirectPath(targetAbsolute, [this.workspaceRoot]);
    } catch (error) {
      conflicts.push(error instanceof Error ? error.message : String(error));
    }
    for (const record of existing) {
      const other = path.join(this.workspaceRoot, record.targetDir);
      if (isInsideRoot(other, resolved) || isInsideRoot(resolved, other)) {
        conflicts.push(`Overlaps existing library ${record.id} at ${record.targetDir}`);
      }
    }

    let info;
    try {
      info = await lstat(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        conflicts.push(error instanceof Error ? error.message : String(error));
      }
      return { targetDir: normalizedTarget, exists: false, empty: true, entries, conflicts };
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      conflicts.push("Target exists but is not a regular directory");
      return { targetDir: normalizedTarget, exists: true, empty: false, entries, conflicts };
    }
    const children = await readdir(resolved, { withFileTypes: true }).catch(() => []);
    for (const child of children.slice(0, 10)) entries.push(child.name);
    const empty = children.length === 0;
    if (!empty) {
      conflicts.push(
        `Target already contains ${children.length} entr${children.length === 1 ? "y" : "ies"}: ${entries.join(", ")}`,
      );
    }
    return { targetDir: normalizedTarget, exists: true, empty, entries, conflicts };
  }

  async assertTargetUsable(
    targetDir: string,
    existing: readonly ProjectLibraryRecord[] = [],
  ): Promise<ProjectLibraryTargetState> {
    const state = await this.inspectTarget(targetDir, existing);
    if (state.conflicts.length > 0) {
      const code = state.exists && !state.empty ? "LIBRARY_TARGET_NOT_EMPTY" : "LIBRARY_TARGET_CONFLICT";
      throw new ServerError(409, code, state.conflicts.join("; "), { target: state });
    }
    return state;
  }

  /**
   * Stages one whole contract version through fs-guard: project directories,
   * 契约.json, README.md, rules/vN.json and the rule.json compatibility mirror.
   * The approving txId is part of the contract, so the caller supplies it.
   */
  async stageContract(input: {
    record: ProjectLibraryRecord;
    operation: LibraryContractOperation;
    previewId: string;
    txId: string;
    reason: string;
  }): Promise<{ plan: VaultBatchPlan; record: ProjectLibraryRecord }> {
    const approvedAt = this.nowMs();
    const provenance = {
      previewId: input.previewId,
      txId: input.txId,
      approvedAt,
      contractSha256: "0".repeat(64),
    };
    const provisional: ProjectLibraryRecord = { ...input.record, provenance };
    const digest = contractDigest(provisional);
    const record: ProjectLibraryRecord = {
      ...provisional,
      provenance: { ...provenance, contractSha256: digest },
    };
    const artifacts = contractArtifacts(this.workspaceRoot, record).map((artifact) => ({
      ...artifact,
      reason: artifact.reason.slice(0, 500),
    }));
    const directories = contractDirectoriesFor(this.workspaceRoot, record);
    if (directories.length > 32) {
      throw new ServerError(
        400,
        "LIBRARY_TARGET_INVALID",
        `A contract version may declare at most 32 directories; got ${directories.length}`,
      );
    }
    const plan = await this.getExecutor().previewVaultBatch(
      {
        kind: "artifact",
        artifacts,
        directories,
        meta: {
          sourceId: `library:${record.id}`,
          ...(record.projectPath ? { project: record.projectPath } : {}),
          notes: `pifv-library:${record.id}:${input.operation}\npreviewId=${input.previewId}`,
          contractVersion: record.rules.version,
          contractSha256: digest,
        },
      },
      undefined,
      input.txId,
    );
    return { plan, record };
  }

  newContractTxId(): string {
    return `vault_${randomUUID()}`;
  }

  listTransactions(libraryId: string, limit = 20): { items: TransactionRecord[]; total: number } {
    return this.getLedger().listTransactionsPaged({
      sourceId: `library:${libraryId}`,
      limit,
      offset: 0,
    });
  }

  /** Blocks generic plan/tool writes into a registered library or the rule store. */
  async assertManagedTargets(paths: readonly string[]): Promise<void> {
    const roots = [this.librariesRoot];
    for (const record of await this.readAll()) {
      roots.push(path.join(this.workspaceRoot, record.targetDir));
    }
    for (const target of paths) {
      const resolved = path.resolve(target);
      const managed = roots.find((root) => isInsideRoot(root, resolved));
      if (managed) {
        throw new ServerError(
          403,
          "LIBRARY_MANAGED_PATH",
          `Path is managed by a project library and must use the library preview/approval flow: ${resolved}`,
          { managedRoot: managed },
        );
      }
    }
  }

  /**
   * Undo protection: later library transactions depend on this contract
   * version, and undoing a create may not delete files the transaction did not
   * write. The entry list is returned so the user can see what blocks undo.
   */
  async assertUndoAllowed(tx: TransactionRecord): Promise<void> {
    const marker = parseLibraryTransaction(tx);
    if (!marker) return;
    const later = this.getLedger()
      .listTransactionsPaged({ sourceId: `library:${marker.libraryId}`, limit: 200, offset: 0 })
      .items.filter(
        (entry) =>
          entry.txId !== tx.txId &&
          entry.createdAt >= tx.createdAt &&
          (entry.status === "applied" || entry.status === "pending"),
      );
    if (later.length > 0) {
      throw new ServerError(
        409,
        "LIBRARY_TX_DEPENDENCY",
        `Library ${marker.libraryId} has ${later.length} later transaction(s); undo them first`,
        { laterTxIds: later.map((entry) => entry.txId) },
      );
    }
    if (marker.operation !== "create") return;

    const created = new Set<string>();
    for (const operation of tx.operations) {
      if (operation.dstPath) created.add(pathKey(operation.dstPath));
    }
    const stored = await this.read(marker.libraryId).catch(() => undefined);
    const roots = [path.join(this.librariesRoot, marker.libraryId)];
    if (stored) {
      roots.push(path.join(this.workspaceRoot, ...stored.record.targetDir.split("/")));
    } else {
      const contract = tx.operations.find(
        (operation) =>
          operation.type === "write-artifact" &&
          operation.dstPath &&
          path.basename(operation.dstPath) === LIBRARY_CONTRACT_FILE,
      );
      if (contract?.dstPath) roots.push(path.dirname(contract.dstPath));
    }
    const unexpected = await unexpectedContractEntries({
      created,
      roots,
      workspaceRoot: this.workspaceRoot,
    });
    if (unexpected.length > 0) {
      throw new ServerError(
        409,
        "LIBRARY_TX_DEPENDENCY",
        `Library ${marker.libraryId} contains files this transaction did not create`,
        { entries: unexpected },
      );
    }
  }

  nowMs(): number {
    return this.now();
  }
}
