import { lstat } from "node:fs/promises";
import path from "node:path";

import type {
  ProjectLibraryBindingPreviewRequest,
  ProjectLibraryDirectory,
  ProjectLibraryIdeaPreviewRequest,
  ProjectLibraryPreview,
  ProjectLibraryRecord,
} from "@pifv/api-contract";
import { resolveDirectPath } from "@pifv/fs-guard";
import { isSafeRelativePath, toPosixPath, type SourcePolicy } from "@pifv/shared";

import { ServerError } from "./errors.js";
import { acceptsFor, confirmationsFor, contractExamples, contractTree } from "./project-library-contract.js";
import {
  newPreviewId,
  previewPublic,
  type InternalPreview,
  type PreviewBuilderDeps,
} from "./project-library-preview-builder.js";
import { assertSafeTargetDir, finalizeRules } from "./project-library-rules.js";
import { libraryIdFor } from "./project-library-scan.js";
import { LIBRARY_RULE_STORE } from "./project-library-rules.js";

export function normalizeDeclaredDirectories(
  targetDir: string,
  directories: readonly ProjectLibraryDirectory[] | undefined,
): ProjectLibraryDirectory[] {
  const seen = new Set<string>();
  const result: ProjectLibraryDirectory[] = [];
  for (const directory of directories ?? []) {
    const relative = toPosixPath(directory.path.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
    if (relative.split("/")[0] === LIBRARY_RULE_STORE) {
      throw new ServerError(400, "LIBRARY_TARGET_INVALID", `Reserved directory: ${directory.path}`);
    }
    assertSafeTargetDir(path.posix.join(targetDir, relative));
    const key = relative.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ path: relative, purpose: directory.purpose.trim() });
  }
  return result;
}

function conflictCode(targetState: { exists: boolean; empty: boolean }): string {
  if (targetState.exists && !targetState.empty) return "LIBRARY_TARGET_NOT_EMPTY";
  return "LIBRARY_TARGET_CONFLICT";
}

/** Flow A: a complete project contract from one line of intent, no source. */
export async function buildIdeaPreview(
  deps: PreviewBuilderDeps,
  input: {
    request: ProjectLibraryIdeaPreviewRequest;
    existing: ProjectLibraryRecord[];
  },
): Promise<InternalPreview> {
  const targetDir = assertSafeTargetDir(input.request.targetDir);
  const libraryId = libraryIdFor("idea-project", input.request.name.trim(), targetDir);
  if (input.existing.some((record) => record.id === libraryId)) {
    throw new ServerError(409, "LIBRARY_EXISTS", `Library ${libraryId} already exists`);
  }
  const directories = normalizeDeclaredDirectories(targetDir, input.request.directories);
  const now = deps.now();
  const record: ProjectLibraryRecord = {
    id: libraryId,
    kind: "idea",
    name: input.request.name.trim(),
    ...(input.request.purpose ? { purpose: input.request.purpose.trim() } : {}),
    status: "active",
    targetDir,
    createdAt: now,
    updatedAt: now,
    ...(input.request.note ? { note: input.request.note } : {}),
    directories,
    bindings: [],
    conflictPolicy: { duplicateTarget: "ask", ambiguousBinding: "ask", protectedSource: "refuse" },
    rules: finalizeRules(input.request.rules, 1, now),
  };
  const targetState = await deps.store.inspectTarget(targetDir, input.existing);
  const previewId = newPreviewId();
  const { plan, record: staged } = await deps.store.stageContract({
    record,
    operation: "create",
    previewId,
    txId: deps.store.newContractTxId(),
    reason: `Create idea project ${input.request.name}`,
  });
  const preview: ProjectLibraryPreview = previewPublic(deps, {
    kind: "idea",
    libraryId,
    ...(input.request.sessionId ? { sessionId: input.request.sessionId } : {}),
    targetDir,
    targetState,
    ruleVersion: 1,
    baseRuleVersion: 0,
    rules: staged.rules,
    directoryTree: contractTree(staged),
    accepts: acceptsFor(staged),
    sources: staged.bindings,
    confirmations: confirmationsFor(staged),
    examples: contractExamples(staged),
    ...(targetState.conflicts.length > 0 ? { conflictCodes: [conflictCode(targetState)] } : {}),
    conflicts: targetState.conflicts,
    approvable: targetState.conflicts.length === 0,
  });
  preview.previewId = previewId;
  return { public: preview, plan, record: staged, sessionId: input.request.sessionId };
}

export function normalizeBindingSubdir(raw: string): string {
  const value = toPosixPath(raw.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!value || value === ".") return ".";
  if (!isSafeRelativePath(value) || value.split("/").includes("..")) {
    throw new ServerError(400, "LIBRARY_SCOPE_INVALID", `Invalid binding subdir: ${raw}`);
  }
  return value;
}

export async function bindingRoot(source: SourcePolicy, subdir: string): Promise<string> {
  const raw = subdir === "." ? source.root : path.join(source.root, ...subdir.split("/"));
  const resolved = await resolveDirectPath(raw, [source.root]).catch(() => {
    throw new ServerError(404, "LIBRARY_PROJECT_NOT_FOUND", `Binding subdir does not exist: ${raw}`);
  });
  const info = await lstat(resolved).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw new ServerError(404, "LIBRARY_PROJECT_NOT_FOUND", `Binding subdir is not a directory: ${resolved}`);
  }
  return resolved;
}

function overlaps(left: string, right: string): boolean {
  if (left === "." || right === ".") return true;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function bindingOverlaps(record: ProjectLibraryRecord, sourceId: string, subdir: string): string[] {
  if (record.status !== "active") return [];
  return record.bindings
    .filter((binding) => binding.sourceId === sourceId && overlaps(binding.subdir, subdir))
    .map((binding) => `LIBRARY_BINDING_OVERLAP: ${binding.sourceId}/${binding.subdir}`);
}

/** Flow B: bind one source subdirectory as the only ownership authorization. */
export async function buildBindingPreview(
  deps: PreviewBuilderDeps,
  input: {
    stored: { record: ProjectLibraryRecord; sha256: string };
    effectiveVersion: number;
    request: ProjectLibraryBindingPreviewRequest;
    source?: SourcePolicy;
    existing: ProjectLibraryRecord[];
  },
): Promise<InternalPreview> {
  const current = input.stored.record;
  const subdir = normalizeBindingSubdir(input.request.subdir);
  const conflicts: string[] = [];
  const conflictCodes: string[] = [];
  if (!input.source) {
    throw new ServerError(404, "LIBRARY_SOURCE_NOT_FOUND", `Unknown source ${input.request.sourceId}`);
  }
  if (input.source.enabled) {
    await bindingRoot(input.source, subdir);
  } else {
    conflicts.push("SOURCE_DISABLED: enable the source in its configuration before binding it");
    conflictCodes.push("SOURCE_DISABLED");
  }
  if (
    current.bindings.some(
      (binding) => binding.sourceId === input.request.sourceId && binding.subdir === subdir,
    )
  ) {
    conflicts.push(`LIBRARY_BINDING_EXISTS: ${input.request.sourceId}/${subdir}`);
    conflictCodes.push("LIBRARY_BINDING_EXISTS");
  }
  for (const other of input.existing) {
    if (other.id === current.id) continue;
    const overlap = bindingOverlaps(other, input.request.sourceId, subdir);
    if (overlap.length > 0) {
      conflicts.push(...overlap);
      conflictCodes.push("LIBRARY_BINDING_OVERLAP");
    }
  }

  const nextVersion = Math.max(current.rules.version, input.effectiveVersion) + 1;
  const now = deps.now();
  const previewId = newPreviewId();
  const txId = deps.store.newContractTxId();
  const record: ProjectLibraryRecord = {
    ...current,
    updatedAt: now,
    rules: { ...current.rules, version: nextVersion, updatedAt: now },
    bindings: [
      ...current.bindings,
      {
        sourceId: input.request.sourceId,
        subdir,
        mode: "copy",
        contractVersion: nextVersion,
        txId,
        approvedAt: now,
      },
    ],
  };
  const { plan, record: staged } = await deps.store.stageContract({
    record,
    operation: "bind",
    previewId,
    txId,
    reason: `Bind ${input.request.sourceId}/${subdir} to ${current.id}`,
  });
  const preview = previewPublic(deps, {
    kind: "binding",
    libraryId: current.id,
    ...(input.request.sessionId ? { sessionId: input.request.sessionId } : {}),
    ...(current.sourceId ? { sourceId: current.sourceId } : {}),
    ...(current.sourceRoot ? { sourceRoot: current.sourceRoot } : {}),
    ...(current.projectPath ? { projectPath: current.projectPath } : {}),
    targetDir: current.targetDir,
    ruleVersion: nextVersion,
    baseRuleVersion: current.rules.version,
    rules: staged.rules,
    directoryTree: contractTree(staged),
    accepts: acceptsFor(staged),
    sources: staged.bindings,
    confirmations: confirmationsFor(staged),
    examples: contractExamples(staged),
    ...(conflictCodes.length > 0 ? { conflictCodes: [...new Set(conflictCodes)] } : {}),
    conflicts,
    approvable: conflicts.length === 0,
  });
  preview.previewId = previewId;
  return {
    public: preview,
    plan,
    record: staged,
    baseVersion: current.rules.version,
    baseSha256: input.stored.sha256,
    sessionId: input.request.sessionId,
  };
}
