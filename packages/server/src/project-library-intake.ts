import path from "node:path";

import type {
  ProjectLibraryPreview,
  ProjectLibraryPreviewItem,
  ProjectLibraryRecord,
} from "@pifv/api-contract";
import type { VaultBatchPlan } from "@pifv/fs-guard";

import { ServerError } from "./errors.js";
import { bindingRoot } from "./project-library-idea.js";
import {
  newPreviewId,
  previewPublic,
  type InternalPreview,
  type PreviewBuilderDeps,
} from "./project-library-preview-builder.js";
import {
  attachPairing,
  finishedOnly,
  itemForEvaluation,
  markDestinationConflicts,
  propagatePairConflicts,
  subtitlePairs,
  summaryFor,
  walkGroup,
  type IntakeScanInput,
  type ScanFile,
  type ScannedGroup,
} from "./project-library-intake-scan.js";

export interface IntakeInput extends IntakeScanInput {
  baseSha256?: string;
  maxFiles: number;
}

export function intakeSignature(
  record: ProjectLibraryRecord,
  version: number,
  items: readonly ProjectLibraryPreviewItem[],
): string {
  return `${record.id}:${version}:${items
    .map(
      (item) =>
        `${item.group?.sourceId ?? ""}/${item.path}:${item.size}:${item.mtimeMs}:${item.verdict}:${item.conflict ?? ""}:${item.targetPath ?? ""}`,
    )
    .sort()
    .join("|")}`;
}

/** Flow C: scan every binding, evaluate under the active contract, stage copy-only intake. */
export async function buildIntakePreview(
  deps: PreviewBuilderDeps,
  input: IntakeInput & { previewId?: string; sessionId?: string },
): Promise<InternalPreview> {
  const groups: ScannedGroup[] = [];
  const conflicts: string[] = [];
  const conflictCodes: string[] = [];
  for (const binding of input.record.bindings) {
    const source = input.sources.find((entry) => entry.id === binding.sourceId);
    if (!source || !source.enabled) {
      conflicts.push(`SOURCE_DISABLED: ${binding.sourceId} is not enabled`);
      conflictCodes.push("SOURCE_DISABLED");
      continue;
    }
    const root = await bindingRoot(source, binding.subdir).catch(() => undefined);
    if (!root) {
      conflicts.push(`LIBRARY_SOURCE_MISSING: ${binding.sourceId}/${binding.subdir}`);
      conflictCodes.push("LIBRARY_SOURCE_MISSING");
      continue;
    }
    groups.push(await walkGroup(input, source, binding.subdir, root));
  }

  const byAbsoluteFile = new Map<string, ScanFile>();
  for (const group of groups) {
    for (const file of group.files) {
      const existing = byAbsoluteFile.get(file.absolute);
      if (!existing || file.subdir.length > existing.subdir.length) byAbsoluteFile.set(file.absolute, file);
    }
  }
  const scanned = [...byAbsoluteFile.values()].sort((left, right) =>
    left.absolute.localeCompare(right.absolute),
  );
  const finished = await finishedOnly(input, scanned);
  const truncated = finished.length > input.maxFiles;
  const files = finished.slice(0, input.maxFiles);
  const pairs = subtitlePairs(files);
  const byAbsolute = new Map<string, ProjectLibraryPreviewItem>();
  for (const file of files) {
    byAbsolute.set(file.absolute, itemForEvaluation(file, input.record));
  }
  attachPairing(files, byAbsolute, pairs);
  const items = [...byAbsolute.values()];
  await markDestinationConflicts(items, deps.store.root);
  propagatePairConflicts(items);

  const duplicateTargets = new Map<string, number>();
  for (const item of items) {
    if (item.verdict !== "included" || !item.targetPath) continue;
    duplicateTargets.set(item.targetPath, (duplicateTargets.get(item.targetPath) ?? 0) + 1);
  }
  let blocked = false;
  for (const item of items) {
    if (item.verdict !== "included" || !item.targetPath) continue;
    if ((duplicateTargets.get(item.targetPath) ?? 0) < 2) continue;
    blocked = true;
    item.verdict = "needs_confirmation";
    item.action = "none";
    item.conflict = "DEST_DUPLICATE_TARGET";
    item.reason = `${item.reason}; two files map to ${item.targetPath}`;
  }
  if (blocked) conflictCodes.push("DEST_DUPLICATE_TARGET");

  const included = items.filter((item) => item.verdict === "included" && item.targetPath);
  const ruleIds = [...new Set(included.flatMap((item) => item.matchedRules))].join(",");
  const summary = summaryFor(items);
  const workspace = deps.store.root;
  const boundSourceRoots = [
    ...new Set(
      groups
        .map((group) => input.sources.find((source) => source.id === group.sourceId)?.root)
        .filter((root): root is string => Boolean(root)),
    ),
  ];
  let plan: VaultBatchPlan | undefined;
  if (included.length > 0 && included.length <= deps.maxBatchFiles) {
    const byPath = new Map(
      files.map((file) => [`${file.sourceId}\u0000${file.subdir}\u0000${file.relative}`, file]),
    );
    plan = await deps.runtime().executor.previewVaultBatch(
      {
        kind: "files",
        actions: included.map((item) => {
          const group = item.group;
          const file = group
            ? byPath.get(`${group.sourceId}\u0000${group.bindingSubdir}\u0000${item.path}`)
            : undefined;
          if (!file) throw new ServerError(409, "LIBRARY_PREVIEW_STALE", `Missing scanned file ${item.path}`);
          return {
            action: "copy" as const,
            sourcePath: file.absolute,
            targetPath: path.join(workspace, ...(item.targetPath ?? item.path).split("/")),
            reason: `${item.pairedWith ? `${item.reason}; pairedWith=${item.pairedWith}` : item.reason}; ruleIds=${item.matchedRules.join(",")}`,
          };
        }),
        cleanupDirs: [],
        meta: {
          sourceId: `library:${input.record.id}`,
          ...(input.record.projectPath ? { project: input.record.projectPath } : {}),
          notes: `pifv-library:${input.record.id}:import\npreviewId=${input.previewId ?? "pending"}\ncontractVersion=${input.contractVersion}\nruleIds=${ruleIds}`,
        },
      },
      { readableRoots: boundSourceRoots, mutableSourceRoots: [] },
    );
    const hashes = new Map<string, string>();
    for (const operation of plan.record.operations) {
      if (operation.srcPath && operation.hashBefore) hashes.set(operation.srcPath, operation.hashBefore);
    }
    for (const item of included) {
      const group = item.group;
      const file = group
        ? byPath.get(`${group.sourceId}\u0000${group.bindingSubdir}\u0000${item.path}`)
        : undefined;
      if (!file) continue;
      const hash = hashes.get(file.absolute);
      if (hash) item.sha256 = hash;
    }
  }

  const previewId = input.previewId ?? newPreviewId();
  const preview: ProjectLibraryPreview = previewPublic(deps, {
    kind: "intake",
    libraryId: input.record.id,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.record.sourceId ? { sourceId: input.record.sourceId } : {}),
    targetDir: input.record.targetDir,
    ruleVersion: input.contractVersion,
    baseRuleVersion: input.contractVersion,
    rules: input.record.rules,
    items,
    summary,
    groups: [...new Map(groups.map((group) => [`${group.sourceId}/${group.subdir}`, group])).values()].map(
      (group) => ({
        libraryId: input.record.id,
        contractVersion: input.contractVersion,
        sourceIds: [group.sourceId],
      }),
    ),
    ...(truncated
      ? { conflictCodes: [...conflictCodes, "INTAKE_TRUNCATED"] }
      : conflictCodes.length
        ? { conflictCodes }
        : {}),
    conflicts: [
      ...conflicts,
      ...(truncated ? [`Scanned more than ${input.maxFiles} finished files; preview is capped`] : []),
      ...(included.length === 0 ? ["No finished file is currently included"] : []),
    ],
    approvable: !blocked && conflictCodes.length === 0 && included.length > 0,
  });
  preview.previewId = previewId;
  const intake = included.map((item) => {
    const group = item.group;
    const file = group
      ? files.find(
          (entry) =>
            entry.sourceId === group.sourceId &&
            entry.subdir === group.bindingSubdir &&
            entry.relative === item.path,
        )
      : undefined;
    return {
      sourceId: file?.sourceId ?? "",
      sourcePath: file?.absolute ?? "",
      size: item.size,
      mtimeMs: item.mtimeMs,
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
    };
  });
  return {
    public: preview,
    ...(plan ? { plan } : {}),
    baseVersion: input.contractVersion,
    ...(input.baseSha256 ? { baseSha256: input.baseSha256 } : {}),
    sessionId: input.sessionId,
    intake,
  };
}
