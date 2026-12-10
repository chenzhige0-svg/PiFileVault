import { lstat } from "node:fs/promises";
import path from "node:path";

import type {
  ProjectLibraryCreatePreviewRequest,
  ProjectLibraryImpact,
  ProjectLibraryImportPreviewRequest,
  ProjectLibraryPreview,
  ProjectLibraryPreviewItem,
  ProjectLibraryPreviewSummary,
  ProjectLibraryRecord,
  ProjectLibraryRulesPreviewRequest,
  ProjectLibraryTargetState,
} from "@pifv/api-contract";
import type { VaultBatchPlan } from "@pifv/fs-guard";
import { resolveDirectPath } from "@pifv/fs-guard";
import type { PipelineRuntime } from "@pifv/pipeline";
import { isSafeRelativePath, toPosixPath, type SourcePolicy } from "@pifv/shared";

import { ServerError } from "./errors.js";
import { acceptsFor, confirmationsFor, contractExamples, contractTree } from "./project-library-contract.js";
import { assertSafeTargetDir, evaluateFile, finalizeRules } from "./project-library-rules.js";
import { libraryIdFor, scanProjectFiles } from "./project-library-scan.js";
import type { ProjectLibraryStore, StoredLibrary } from "./project-library-store.js";

export interface InternalPreview {
  public: ProjectLibraryPreview;
  plan?: VaultBatchPlan;
  record?: ProjectLibraryRecord;
  baseVersion?: number;
  baseSha256?: string;
  sessionId?: string;
  /** Sources copied by an intake preview; fingerprints are recorded after apply. */
  intake?: Array<{
    sourceId: string;
    sourcePath: string;
    size: number;
    mtimeMs: number;
    sha256?: string;
  }>;
}

export interface PreviewBuilderDeps {
  store: ProjectLibraryStore;
  runtime(): PipelineRuntime;
  now(): number;
  ttlMs: number;
  maxBatchFiles: number;
}

function newPreviewId(): string {
  return `prv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export { newPreviewId };

function workspaceRoot(runtime: PipelineRuntime): string {
  const { sandbox } = runtime.config.agent;
  return path.join(sandbox.root, sandbox.workspaceDir);
}

function summaryFor(items: ProjectLibraryPreviewItem[]): ProjectLibraryPreviewSummary {
  const excludedByRule: Record<string, number> = {};
  let included = 0;
  let excluded = 0;
  let needsConfirmation = 0;
  let bytes = 0;
  let conflicts = 0;
  for (const item of items) {
    if (item.verdict === "included") {
      included += 1;
      bytes += item.size;
    } else if (item.verdict === "excluded") {
      excluded += 1;
    } else {
      needsConfirmation += 1;
    }
    if (item.conflict) conflicts += 1;
    if (item.verdict === "excluded") {
      const rule = item.matchedRules[0] ?? "selection";
      excludedByRule[rule] = (excludedByRule[rule] ?? 0) + 1;
    }
  }
  return { total: items.length, included, excluded, needsConfirmation, bytes, conflicts, excludedByRule };
}

function normalizeRelativeSelection(values: readonly string[] | undefined): Set<string> | undefined {
  if (!values?.length) return undefined;
  const set = new Set<string>();
  for (const raw of values) {
    const value = toPosixPath(raw.trim()).replace(/^\.\//, "");
    if (!isSafeRelativePath(value)) {
      throw new ServerError(400, "LIBRARY_SCOPE_INVALID", `Invalid project-relative selection: ${raw}`);
    }
    set.add(value);
  }
  return set;
}

function previewPublic(
  deps: PreviewBuilderDeps,
  input: {
    kind: ProjectLibraryPreview["kind"];
    libraryId?: string;
    sessionId?: string;
    sourceId?: string;
    sourceRoot?: string;
    projectPath?: string;
    targetDir?: string;
    targetState?: ProjectLibraryTargetState;
    ruleVersion: number;
    baseRuleVersion?: number;
    rules: ProjectLibraryRecord["rules"];
    items?: ProjectLibraryPreviewItem[];
    summary?: ProjectLibraryPreviewSummary;
    directoryTree?: ProjectLibraryPreview["directoryTree"];
    accepts?: ProjectLibraryPreview["accepts"];
    sources?: ProjectLibraryPreview["sources"];
    confirmations?: ProjectLibraryPreview["confirmations"];
    examples?: ProjectLibraryPreview["examples"];
    conflictCodes?: string[];
    derivedFrom?: ProjectLibraryPreview["derivedFrom"];
    impact?: ProjectLibraryPreview["impact"];
    groups?: ProjectLibraryPreview["groups"];
    conflicts: string[];
    approvable: boolean;
  },
): ProjectLibraryPreview {
  const now = deps.now();
  const summary = input.summary ?? (input.items ? summaryFor(input.items) : undefined);
  return {
    previewId: newPreviewId(),
    kind: input.kind,
    status: "pending",
    approvable: input.approvable,
    conflicts: input.conflicts,
    createdAt: now,
    expiresAt: now + deps.ttlMs,
    ...(input.libraryId ? { libraryId: input.libraryId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    ...(input.sourceRoot ? { sourceRoot: input.sourceRoot } : {}),
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    ...(input.targetDir ? { targetDir: input.targetDir } : {}),
    ...(input.targetState ? { targetState: input.targetState } : {}),
    ruleVersion: input.ruleVersion,
    ...(input.baseRuleVersion !== undefined ? { baseRuleVersion: input.baseRuleVersion } : {}),
    rules: input.rules,
    ...(input.directoryTree ? { directoryTree: input.directoryTree } : {}),
    ...(input.accepts ? { accepts: input.accepts } : {}),
    ...(input.sources ? { sources: input.sources } : {}),
    ...(input.confirmations ? { confirmations: input.confirmations } : {}),
    ...(input.examples ? { examples: input.examples } : {}),
    ...(input.conflictCodes ? { conflictCodes: input.conflictCodes } : {}),
    ...(input.derivedFrom ? { derivedFrom: input.derivedFrom } : {}),
    ...(input.impact ? { impact: input.impact } : {}),
    ...(input.groups ? { groups: input.groups } : {}),
    ...(input.items ? { items: input.items } : {}),
    ...(summary ? { summary } : {}),
    execution: { state: "pending" },
  };
}

export { previewPublic };

export async function buildCreatePreview(
  deps: PreviewBuilderDeps,
  input: {
    source: SourcePolicy;
    projectRoot: string;
    projectPath: string;
    existing: ProjectLibraryRecord[];
    request: ProjectLibraryCreatePreviewRequest;
  },
): Promise<InternalPreview> {
  const targetDir = assertSafeTargetDir(input.request.targetDir);
  const libraryId = libraryIdFor(input.source.id, input.projectPath, targetDir);
  if (input.existing.some((record) => record.id === libraryId)) {
    throw new ServerError(409, "LIBRARY_EXISTS", `Library ${libraryId} already exists`);
  }
  const now = deps.now();
  const record: ProjectLibraryRecord = {
    id: libraryId,
    kind: "source",
    name: path.basename(input.projectRoot) || input.source.id,
    status: "active",
    sourceId: input.source.id,
    sourceRoot: input.source.root,
    projectPath: input.projectPath,
    targetDir,
    createdAt: now,
    updatedAt: now,
    ...(input.request.note ? { note: input.request.note } : {}),
    directories: [],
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
    reason: `Create project library ${libraryId} for ${input.source.id}/${input.projectPath}`,
  });
  const conflicts = [...targetState.conflicts];
  const preview: ProjectLibraryPreview = previewPublic(deps, {
    kind: "create",
    libraryId,
    ...(input.request.sessionId ? { sessionId: input.request.sessionId } : {}),
    sourceId: input.source.id,
    sourceRoot: input.source.root,
    projectPath: input.projectPath,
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
    ...(conflicts.length > 0 ? { conflictCodes: ["LIBRARY_TARGET_NOT_EMPTY"] } : {}),
    conflicts,
    approvable: conflicts.length === 0,
  });
  // previewPublic mints its own id; keep the contract and approval on one id.
  preview.previewId = previewId;
  return { public: preview, plan, record: staged, sessionId: input.request.sessionId };
}

export async function buildRulesPreview(
  deps: PreviewBuilderDeps,
  stored: StoredLibrary,
  request: ProjectLibraryRulesPreviewRequest,
): Promise<InternalPreview> {
  const now = deps.now();
  const current = stored.record;
  const nextVersion = current.rules.version + 1;
  const rules = finalizeRules(request.rules, nextVersion, now);
  const record: ProjectLibraryRecord = {
    ...current,
    updatedAt: now,
    ...(request.note ? { note: request.note } : {}),
    rules,
  };
  const previewId = newPreviewId();
  const { plan, record: staged } = await deps.store.stageContract({
    record,
    operation: "rules",
    previewId,
    txId: deps.store.newContractTxId(),
    reason: `Update project contract ${current.id} to version ${nextVersion}`,
  });
  const impact = request.derivedFrom
    ? ruleImpact(current, record, request.derivedFrom.sampleFileNames)
    : undefined;
  const preview = previewPublic(deps, {
    kind: "rules",
    libraryId: current.id,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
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
    ...(request.derivedFrom ? { derivedFrom: request.derivedFrom } : {}),
    ...(impact ? { impact } : {}),
    conflicts: [],
    approvable: true,
  });
  preview.previewId = previewId;
  return {
    public: preview,
    plan,
    record: staged,
    baseVersion: current.rules.version,
    baseSha256: stored.sha256,
    sessionId: request.sessionId,
  };
}

/** Replays sample paths against old and new rules; used before approving a learned proposal. */
export function ruleImpact(
  before: ProjectLibraryRecord,
  after: ProjectLibraryRecord,
  sampleFileNames: readonly string[],
): ProjectLibraryImpact {
  const changed: ProjectLibraryImpact["changed"] = [];
  for (const file of sampleFileNames) {
    const relativePath = toPosixPath(file).replace(/^\.\//, "");
    const name = path.posix.basename(relativePath);
    const oldResult = evaluateFile({
      relativePath,
      name,
      rules: before.rules,
      libraryTargetDir: before.targetDir,
    });
    const newResult = evaluateFile({
      relativePath,
      name,
      rules: after.rules,
      libraryTargetDir: after.targetDir,
    });
    const same =
      oldResult.verdict === newResult.verdict &&
      oldResult.targetPath === newResult.targetPath &&
      oldResult.matchedRules.join("\u0000") === newResult.matchedRules.join("\u0000");
    if (same) continue;
    changed.push({
      file: relativePath,
      oldVerdict: oldResult.verdict,
      newVerdict: newResult.verdict,
      ...(oldResult.targetPath ? { oldTargetPath: oldResult.targetPath } : {}),
      ...(newResult.targetPath ? { newTargetPath: newResult.targetPath } : {}),
      oldMatchedRules: oldResult.matchedRules,
      newMatchedRules: newResult.matchedRules,
    });
  }
  return {
    changed,
    stats: {
      total: sampleFileNames.length,
      changed: changed.length,
      unchanged: sampleFileNames.length - changed.length,
    },
  };
}

async function targetExists(root: string, targetPath: string): Promise<boolean> {
  const absolute = path.join(root, ...targetPath.split("/"));
  const resolved = await resolveDirectPath(absolute, [root]).catch(() => undefined);
  if (!resolved) return true;
  const info = await lstat(resolved).catch(() => undefined);
  return Boolean(info);
}

export async function buildImportPreview(
  deps: PreviewBuilderDeps,
  stored: StoredLibrary,
  source: SourcePolicy,
  projectRoot: string,
  request: ProjectLibraryImportPreviewRequest,
): Promise<InternalPreview> {
  const workspace = workspaceRoot(deps.runtime());
  const scan = await scanProjectFiles(projectRoot);
  const byPath = new Map(scan.files.map((file) => [file.relativePath, file]));
  const include = normalizeRelativeSelection(request.includePaths);
  const exclude = normalizeRelativeSelection(request.excludePaths) ?? new Set<string>();
  for (const selected of [...(include ?? []), ...exclude]) {
    if (!byPath.has(selected)) {
      throw new ServerError(
        400,
        "LIBRARY_SCOPE_INVALID",
        `Selection is not in the project scan: ${selected}`,
        {
          path: selected,
        },
      );
    }
  }

  const items: ProjectLibraryPreviewItem[] = [];
  const targets = new Map<string, string>();
  const includedFiles: Array<{ item: ProjectLibraryPreviewItem; file: (typeof scan.files)[number] }> = [];
  for (const file of scan.files) {
    const evaluation = evaluateFile({
      relativePath: file.relativePath,
      name: file.name,
      rules: stored.record.rules,
      libraryTargetDir: stored.record.targetDir,
    });
    let item: ProjectLibraryPreviewItem = {
      path: file.relativePath,
      name: file.name,
      size: file.size,
      mtimeMs: file.mtimeMs,
      verdict: evaluation.verdict,
      action: evaluation.verdict === "included" ? "copy" : "none",
      matchedRules: evaluation.matchedRules,
      ...(evaluation.categoryId ? { category: evaluation.categoryId } : {}),
      ...(evaluation.targetDir ? { targetDir: evaluation.targetDir } : {}),
      ...(evaluation.targetPath ? { targetPath: evaluation.targetPath } : {}),
      reason: evaluation.reason,
    };
    if (item.verdict === "excluded" && exclude.has(file.relativePath)) {
      item = { ...item, verdict: "excluded", matchedRules: [], reason: "Excluded by this batch selection" };
    } else if (include && !include.has(file.relativePath)) {
      item = { ...item, verdict: "excluded", matchedRules: [], reason: "Not selected for this batch" };
    }
    if (item.verdict === "included" && item.targetPath) {
      const targetPath = item.targetPath;
      const duplicate = targets.get(targetPath);
      if (duplicate) {
        item = {
          ...item,
          verdict: "needs_confirmation",
          conflict: `Another selected file maps to the same target: ${duplicate}`,
          reason: `${item.reason}; duplicate destination`,
        };
      } else if (await targetExists(workspace, targetPath)) {
        item = {
          ...item,
          verdict: "needs_confirmation",
          conflict: "Destination already exists in the library",
          reason: `${item.reason}; destination conflict`,
        };
      } else {
        targets.set(targetPath, file.relativePath);
        includedFiles.push({ item, file });
      }
    }
    item = { ...item, action: item.verdict === "included" ? "copy" : "none" };
    items.push(item);
  }

  const conflicts: string[] = [];
  if (includedFiles.length === 0) conflicts.push("No file is currently included");
  if (includedFiles.length > deps.maxBatchFiles) {
    conflicts.push(
      `${includedFiles.length} files are included; select at most ${deps.maxBatchFiles} with includePaths`,
    );
  }
  let plan: VaultBatchPlan | undefined;
  if (includedFiles.length > 0 && includedFiles.length <= deps.maxBatchFiles) {
    plan = await deps.runtime().executor.previewVaultBatch(
      {
        kind: "files",
        actions: includedFiles.map(({ item }) => ({
          action: "copy",
          sourcePath: path.join(projectRoot, ...item.path.split("/")),
          targetPath: path.join(workspace, ...(item.targetPath ?? item.path).split("/")),
          reason: item.reason,
        })),
        cleanupDirs: [],
        meta: {
          sourceId: `library:${stored.record.id}`,
          project: stored.record.projectPath,
          notes: `pifv-library:${stored.record.id}:import`,
        },
      },
      { readableRoots: [source.root], mutableSourceRoots: [] },
    );
    const hashes = new Map<string, string>();
    for (const operation of plan.record.operations) {
      if (operation.srcPath && operation.hashBefore) {
        hashes.set(fileKey(operation.srcPath), operation.hashBefore);
      }
    }
    for (const entry of includedFiles) {
      const sourcePath = path.join(projectRoot, ...entry.item.path.split("/"));
      const hash = hashes.get(fileKey(sourcePath));
      if (hash) entry.item.sha256 = hash;
    }
  }

  const summary = summaryFor(items);
  const preview = previewPublic(deps, {
    kind: "import",
    libraryId: stored.record.id,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(stored.record.sourceId ? { sourceId: stored.record.sourceId } : {}),
    ...(stored.record.sourceRoot ? { sourceRoot: stored.record.sourceRoot } : {}),
    ...(stored.record.projectPath ? { projectPath: stored.record.projectPath } : {}),
    targetDir: stored.record.targetDir,
    ruleVersion: stored.record.rules.version,
    baseRuleVersion: stored.record.rules.version,
    rules: stored.record.rules,
    items,
    summary,
    conflicts: [...conflicts, ...items.flatMap((item) => (item.conflict ? [item.conflict] : []))].slice(
      0,
      50,
    ),
    approvable: conflicts.length === 0 && summary.included > 0,
  });
  return {
    public: preview,
    ...(plan ? { plan } : {}),
    baseVersion: stored.record.rules.version,
    baseSha256: stored.sha256,
    sessionId: request.sessionId,
  };
}

function fileKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
