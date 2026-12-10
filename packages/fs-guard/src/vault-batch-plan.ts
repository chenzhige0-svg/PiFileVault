import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import { isInsideRoot, type OperationRecord, type TransactionRecord } from "@pifv/shared";

import { errorCode, FsGuardError } from "./errors.js";
import { ensureFile } from "./fs-ops.js";
import { sha256File } from "./hash.js";
import { resolveDirectPath } from "./paths.js";

export const VAULT_BATCH_ADAPTER = "l3-vault-batch";
export const VAULT_BATCH_MAX_FILES = 100;
export const VAULT_ARTIFACT_MAX_BYTES = 256 * 1024;
export const VAULT_BATCH_MAX_ARTIFACTS = 8;
export const VAULT_BATCH_MAX_DIRECTORIES = 32;
const ARTIFACT_TYPES = new Set([".csv", ".tsv", ".md", ".txt", ".json"]);
const RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
const LIBRARY_STORE_SEGMENT = ".pifv-libraries";

export type VaultFileAction =
  | { action: "move" | "copy" | "rename"; sourcePath: string; targetPath: string; reason: string }
  | { action: "soft-delete"; sourcePath: string; reason: string };

export interface VaultArtifactRequest {
  targetPath: string;
  content: string;
  reason: string;
}

/** Caller-owned provenance carried into the transaction record. */
export interface VaultBatchMeta {
  sourceId?: string;
  project?: string;
  notes?: string;
  contractVersion?: number;
  contractSha256?: string;
}

export type VaultBatchRequest =
  | { kind: "files"; actions: VaultFileAction[]; cleanupDirs: string[]; meta?: VaultBatchMeta }
  | {
      kind: "artifact";
      /** Single-artifact form kept for older callers. */
      artifact?: VaultArtifactRequest;
      artifacts?: VaultArtifactRequest[];
      directories?: string[];
      meta?: VaultBatchMeta;
    };

export interface VaultBatchScope {
  sandboxRoot: string;
  workspaceRoot: string;
  trashRoot: string;
  allowedRoots: string[];
  readableRoots: string[];
  mutableSourceRoots: string[];
  protectedRoots: string[];
}

export interface VaultBatchPlan {
  request: VaultBatchRequest;
  record: TransactionRecord;
  artifactBytes?: number;
}

export function pathKey(value: string): string {
  return process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
}

export async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

function isProtected(scope: VaultBatchScope, file: string): boolean {
  return (
    /^\.env(?:\.|$)/i.test(path.basename(file)) ||
    isInsideRoot(scope.trashRoot, file) ||
    scope.protectedRoots.some(
      (root) => isInsideRoot(root, file) || pathKey(file).startsWith(pathKey(root) + "-"),
    )
  );
}

export async function batchSource(scope: VaultBatchScope, file: string, copy: boolean): Promise<string> {
  const roots = [scope.workspaceRoot, ...(copy ? scope.readableRoots : scope.mutableSourceRoots)];
  const resolved = await resolveDirectPath(file, roots);
  if (isProtected(scope, resolved) || roots.some((root) => pathKey(root) === pathKey(resolved))) {
    throw new FsGuardError("INVALID_PATH", `Protected file or source root: ${resolved}`);
  }
  return resolved;
}

async function workspaceTarget(scope: VaultBatchScope, file: string): Promise<string> {
  const relative = path.relative(scope.workspaceRoot, file);
  if (
    !relative ||
    file.endsWith("/") ||
    file.endsWith("\\") ||
    relative.split(path.sep).some((part) => /[<>:"|?*\p{Cc}]|[. ]$/u.test(part) || RESERVED_NAME.test(part))
  ) {
    throw new FsGuardError("INVALID_PATH", `Invalid destination filename: ${file}`);
  }
  const resolved = await resolveDirectPath(file, [scope.workspaceRoot]);
  if (!scope.allowedRoots.some((root) => isInsideRoot(root, resolved)) || isProtected(scope, resolved)) {
    throw new FsGuardError("PATH_OUTSIDE_SANDBOX", `Protected or disallowed destination: ${resolved}`);
  }
  return resolved;
}

/**
 * Directory destinations use the same workspace gate as files, plus two
 * library-specific rules: they may never enter the rule store, and a declared
 * directory must not already exist as a non-directory.
 */
async function workspaceDirectory(scope: VaultBatchScope, directory: string): Promise<string> {
  const resolved = await workspaceTarget(scope, directory);
  const relative = path.relative(scope.workspaceRoot, resolved);
  if (
    !relative ||
    relative === "." ||
    relative.split(path.sep).includes(LIBRARY_STORE_SEGMENT) ||
    path.isAbsolute(relative) ||
    relative.startsWith("..")
  ) {
    throw new FsGuardError("INVALID_PATH", `Invalid destination directory: ${directory}`);
  }
  const info = await statIfPresent(resolved);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) {
    throw new FsGuardError("DEST_EXISTS", `Destination directory is occupied: ${resolved}`);
  }
  return resolved;
}

export function artifactRequests(request: VaultBatchRequest): VaultArtifactRequest[] {
  if (request.kind !== "artifact") return [];
  return [...(request.artifact ? [request.artifact] : []), ...(request.artifacts ?? [])];
}

/** Artifact payloads are addressed by destination path, never by request order. */
export function artifactContentFor(request: VaultBatchRequest, destination: string): string | undefined {
  const key = pathKey(destination);
  return artifactRequests(request).find((entry) => pathKey(entry.targetPath) === key)?.content;
}

function reasonText(reason: string): string {
  if (!reason.trim() || reason.length > 500)
    throw new Error("Each action requires a reason of 1–500 characters");
  return reason.trim();
}

async function includeMissingParents(
  target: string,
  scope: VaultBatchScope,
  missing: Map<string, string>,
): Promise<void> {
  if (isInsideRoot(scope.trashRoot, target)) return;
  for (
    let parent = path.dirname(target);
    pathKey(parent) !== pathKey(scope.workspaceRoot);
    parent = path.dirname(parent)
  ) {
    const info = await statIfPresent(parent);
    if (info?.isDirectory()) break;
    if (info) throw new FsGuardError("DEST_EXISTS", `Target parent is not a directory: ${parent}`);
    missing.set(pathKey(parent), parent);
  }
}

async function cleanupOperations(
  cleanupDirs: string[],
  scope: VaultBatchScope,
  fileOps: Array<Omit<OperationRecord, "seq" | "createdAt" | "status">>,
) {
  const resolved = new Map<string, string>();
  for (const entry of cleanupDirs) {
    const dir = await workspaceTarget(scope, entry);
    if (!(await statIfPresent(dir))?.isDirectory())
      throw new Error(`Cleanup requires a regular directory: ${dir}`);
    resolved.set(pathKey(dir), dir);
  }
  const vacated = new Set(
    fileOps.flatMap((op) => (op.srcPath && op.type !== "copy" ? [pathKey(op.srcPath)] : [])),
  );
  const destinations = fileOps.flatMap((op) => (op.dstPath ? [op.dstPath] : []));
  for (const dir of resolved.values()) {
    if (destinations.some((target) => isInsideRoot(dir, target))) {
      throw new Error(`Cleanup directory contains a planned destination: ${dir}`);
    }
    const children = await readdir(dir);
    for (const child of children) {
      const key = pathKey(path.join(dir, child));
      if (!resolved.has(key) && !vacated.has(key))
        throw new Error(`Cleanup would leave an entry behind: ${path.join(dir, child)}`);
    }
  }
  return [...resolved.values()].sort((a, b) => b.length - a.length);
}

export async function prepareVaultBatch(
  request: VaultBatchRequest,
  scope: VaultBatchScope,
  txId = `vault_${randomUUID()}`,
  createdAt = Date.now(),
): Promise<VaultBatchPlan> {
  if (!/^vault_[0-9a-f-]{36}$/.test(txId)) throw new Error("Invalid vault transaction id");
  const workspace = await resolveDirectPath(scope.workspaceRoot, [scope.sandboxRoot]);
  if (!(await statIfPresent(workspace))?.isDirectory())
    throw new Error(`Workspace is not a regular directory: ${workspace}`);
  const operations: Array<Omit<OperationRecord, "seq" | "createdAt" | "status">> = [];
  const reasons: string[] = [];
  const missing = new Map<string, string>();
  let artifactBytes: number | undefined;
  let cleanup: string[] = [];
  const trashTarget = async (file: string, seq: number): Promise<string> => {
    const target = path.join(scope.trashRoot, txId, String(seq), path.basename(file));
    await resolveDirectPath(target, [scope.sandboxRoot]);
    if (await statIfPresent(target))
      throw new FsGuardError("DEST_EXISTS", `Trash path is occupied: ${target}`);
    return target;
  };

  if (request.kind === "artifact") {
    const artifacts = artifactRequests(request);
    const directories = request.directories ?? [];
    if (artifacts.length < 1 || artifacts.length > VAULT_BATCH_MAX_ARTIFACTS) {
      throw new Error(`Provide 1–${VAULT_BATCH_MAX_ARTIFACTS} artifact files`);
    }
    if (directories.length > VAULT_BATCH_MAX_DIRECTORIES) {
      throw new Error(`Provide at most ${VAULT_BATCH_MAX_DIRECTORIES} directories`);
    }
    if (artifacts.length + directories.length > VAULT_BATCH_MAX_FILES) {
      throw new Error(`A project contract batch may not exceed ${VAULT_BATCH_MAX_FILES} operations`);
    }

    const declared: string[] = [];
    const declaredKeys = new Set<string>();
    for (const directory of directories) {
      const resolved = await workspaceDirectory(scope, directory);
      const key = pathKey(resolved);
      if (declaredKeys.has(key)) continue;
      declaredKeys.add(key);
      declared.push(resolved);
      missing.set(key, resolved);
    }

    let bytes = 0;
    const artifactTargets = new Set<string>();
    for (const artifact of artifacts) {
      const target = await workspaceTarget(scope, artifact.targetPath);
      const key = pathKey(target);
      if (artifactTargets.has(key)) throw new Error(`Artifact target is listed more than once: ${target}`);
      artifactTargets.add(key);
      const size = Buffer.byteLength(artifact.content);
      bytes += size;
      if (
        !ARTIFACT_TYPES.has(path.extname(target).toLowerCase()) ||
        size > VAULT_ARTIFACT_MAX_BYTES ||
        artifact.content.includes("\0")
      ) {
        throw new Error("Artifacts require UTF-8 .md, .csv, .tsv, .txt or .json content within 256 KiB");
      }
      let previous: { srcPath: string; hashBefore: string } | undefined;
      if (await statIfPresent(target)) {
        await ensureFile(target);
        previous = {
          srcPath: await trashTarget(target, operations.length),
          hashBefore: await sha256File(target),
        };
      }
      const hashAfter = createHash("sha256").update(artifact.content).digest("hex");
      operations.push({ type: "write-artifact", strategy: "copy", dstPath: target, hashAfter, ...previous });
      reasons.push(`write-artifact ${target} | ${reasonText(artifact.reason)}`);
      await includeMissingParents(target, scope, missing);
    }
    artifactBytes = bytes;
  } else {
    if (
      request.actions.length > VAULT_BATCH_MAX_FILES ||
      request.cleanupDirs.length > VAULT_BATCH_MAX_FILES ||
      request.actions.length + request.cleanupDirs.length === 0
    ) {
      throw new Error("Provide 1–100 file actions and/or up to 100 empty directory cleanups");
    }
    const sources = new Set<string>();
    const destinations = new Set<string>();
    for (const item of request.actions) {
      const source = await batchSource(scope, item.sourcePath, item.action === "copy");
      await ensureFile(source);
      if (sources.has(pathKey(source))) throw new Error(`Source is listed more than once: ${source}`);
      sources.add(pathKey(source));
      const target =
        item.action === "soft-delete"
          ? await trashTarget(source, operations.length)
          : await workspaceTarget(scope, item.targetPath);
      if (item.action === "rename" && pathKey(path.dirname(target)) !== pathKey(path.dirname(source))) {
        throw new Error(`Rename must stay in the same directory: ${source}`);
      }
      if (destinations.has(pathKey(target)) || (await statIfPresent(target))) {
        throw new FsGuardError("DEST_EXISTS", `Destination is occupied: ${target}`);
      }
      destinations.add(pathKey(target));
      const hash = await sha256File(source);
      operations.push({
        type: item.action === "rename" ? "move" : item.action,
        strategy: item.action === "copy" ? "copy" : "move",
        srcPath: source,
        dstPath: target,
        hashBefore: hash,
        hashAfter: hash,
      });
      reasons.push(`${item.action} ${source} -> ${target} | ${reasonText(item.reason)}`);
      await includeMissingParents(target, scope, missing);
    }
    for (const [key, value] of missing) {
      if (destinations.has(key))
        throw new Error(`A destination is also required to be a directory: ${value}`);
    }
    cleanup = await cleanupOperations(request.cleanupDirs, scope, operations);
  }

  const ordered = [
    ...[...missing.values()]
      .sort(
        (a, b) =>
          a.split(path.sep).length - b.split(path.sep).length || a.length - b.length || a.localeCompare(b),
      )
      .map((dstPath) => ({ type: "mkdir", strategy: "move", dstPath }) as const),
    ...operations,
    ...cleanup.map((srcPath) => ({ type: "remove-empty-dir", strategy: "move", srcPath }) as const),
  ];
  const meta = request.meta;
  const provenance = [
    meta?.contractVersion !== undefined ? `contractVersion=${meta.contractVersion}` : "",
    meta?.contractSha256 ? `contractSha256=${meta.contractSha256}` : "",
  ].filter((entry) => Boolean(entry));
  const notes = [meta?.notes, ...provenance, reasons.join("\n")].filter((entry) => Boolean(entry)).join("\n");
  return {
    request,
    ...(artifactBytes !== undefined ? { artifactBytes } : {}),
    record: {
      txId,
      createdAt,
      dryRun: false,
      status: "pending",
      adapterId: VAULT_BATCH_ADAPTER,
      ...(meta?.sourceId ? { sourceId: meta.sourceId } : {}),
      ...(meta?.project ? { project: meta.project } : {}),
      ...(notes ? { notes } : {}),
      operations: ordered.map((op, seq) => ({ ...op, seq, createdAt, status: "pending" })),
    },
  };
}
