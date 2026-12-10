import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import {
  findContainingRoot,
  resolveDirectPath,
  type VaultBatchPlan,
  type VaultBatchRequest,
  type VaultFileAction,
} from "@pifv/fs-guard";
import { evaluateDirectoryTarget, listExistingDirs, type PipelineRuntime } from "@pifv/pipeline";
import { isInsideRoot, toPosixPath, wrapUntrustedText, type SourcePolicy } from "@pifv/shared";
import { Type, type Static } from "typebox";

import type { AnyL3ToolDefinition, L3ToolDeps, L3ToolResult } from "./l3-tools-contract.js";

const InputPath = Type.String({ minLength: 1, maxLength: 4096 });
const Reason = Type.String({ minLength: 1, maxLength: 500 });
const StageCustom = Type.Object({
  actions: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Object({
          action: Type.Union([Type.Literal("move"), Type.Literal("copy"), Type.Literal("rename")]),
          sourcePath: InputPath,
          targetPath: InputPath,
          reason: Reason,
        }),
        Type.Object({ action: Type.Literal("soft-delete"), sourcePath: InputPath, reason: Reason }),
      ]),
      { maxItems: 100 },
    ),
  ),
  merges: Type.Optional(
    Type.Array(
      Type.Object({
        sourceDir: InputPath,
        targetDir: InputPath,
        reason: Reason,
        flatten: Type.Optional(Type.Boolean({ description: "Put files directly in the target directory." })),
      }),
      { maxItems: 20 },
    ),
  ),
  cleanupDirs: Type.Optional(Type.Array(InputPath, { maxItems: 100 })),
});
const StageArtifact = Type.Object({
  targetPath: InputPath,
  content: Type.String({ maxLength: 262144 }),
  reason: Reason,
});

function workspaceRoot(runtime: PipelineRuntime): string {
  const { sandbox } = runtime.config.agent;
  return path.join(sandbox.root, sandbox.workspaceDir);
}

function sourceAllowsMove(source: SourcePolicy): boolean {
  return source.enabled && source.kind === "l1" && (!source.strategy || source.strategy === "move");
}

function sourceRoots(runtime: PipelineRuntime) {
  const sources = runtime.config.sources.sources.filter((source) => source.enabled);
  return {
    readableRoots: sources.map((source) => source.root),
    mutableSourceRoots: sources.filter(sourceAllowsMove).map((source) => source.root),
  };
}

function inputPath(value: string, root: string): string {
  if (value.split(/[\\/]/).includes("..")) throw new Error(`Parent-directory traversal: ${value}`);
  return path.resolve(root, value.replace(/\\/g, "/"));
}

/**
 * Static read-only guard for the TUI path (the Web host also supplies a live
 * registry guard). Every registered library target and the rule store itself
 * are off limits to generic plan tools.
 */
async function managedLibraryRoots(workspace: string): Promise<string[]> {
  const store = path.join(workspace, ".pifv-libraries");
  const roots = [store];
  const entries = await readdir(store, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const raw = await readFile(path.join(store, entry.name, "rule.json"), "utf8").catch(() => undefined);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && "targetDir" in parsed) {
        const targetDir = (parsed as { targetDir?: unknown }).targetDir;
        if (typeof targetDir === "string") roots.push(path.join(workspace, targetDir));
      }
    } catch {
      // A corrupt rule record must not disable the static guard.
      continue;
    }
  }
  return roots;
}

async function governTargets(
  runtime: PipelineRuntime,
  request: VaultBatchRequest,
  guardWorkspaceTargets?: (paths: string[]) => Promise<void>,
): Promise<VaultBatchRequest> {
  const { sandbox, directoryGovernance: policy } = runtime.config.agent;
  const workspace = workspaceRoot(runtime);
  if (request.kind === "files") {
    const sources = runtime.config.sources.sources;
    const configuredRoots = sources.map((source) => source.root);
    for (const item of request.actions) {
      const root = findContainingRoot(item.sourcePath, configuredRoots);
      if (!root) continue;
      const policies = sources.filter((source) => path.relative(source.root, root) === "");
      if (!policies.every(item.action === "copy" ? (source) => source.enabled : sourceAllowsMove)) {
        throw new Error(`The configured source does not permit ${item.action}: ${item.sourcePath}`);
      }
    }
  }
  const artifactList =
    request.kind === "artifact"
      ? [...(request.artifact ? [request.artifact] : []), ...(request.artifacts ?? [])]
      : [];
  const targets =
    request.kind === "artifact"
      ? artifactList.map((artifact) => artifact.targetPath)
      : request.actions.flatMap((item) => (item.action === "soft-delete" ? [] : [item.targetPath]));
  const guardPaths =
    request.kind === "artifact"
      ? targets
      : [
          ...request.actions.flatMap((item) => [
            item.sourcePath,
            ...(item.action === "soft-delete" ? [] : [item.targetPath]),
          ]),
          ...request.cleanupDirs,
        ];
  if (guardPaths.length === 0) return request;
  const libraryRoots = await managedLibraryRoots(workspace);
  for (const guarded of guardPaths) {
    if (libraryRoots.some((root) => isInsideRoot(root, guarded))) {
      throw new Error("Project library files are managed by the library preview flow");
    }
  }
  if (guardWorkspaceTargets) await guardWorkspaceTargets(guardPaths);
  if (targets.length === 0) return request;
  await resolveDirectPath(workspace, [sandbox.root]);
  const existingDirs = await listExistingDirs(sandbox.root, {
    workspaceDir: sandbox.workspaceDir,
    maxDepth: policy.maxDepth,
    maxSamples: 0,
  });
  const approved = new Map<string, string>();
  for (const target of targets) {
    if (!isInsideRoot(workspace, target) || path.relative(workspace, target) === "") {
      throw new Error(`Target must be a file under Workspace: ${target}`);
    }
    const folder = path.dirname(target);
    await resolveDirectPath(folder, [workspace]);
    const targetDir = toPosixPath(path.relative(sandbox.root, folder));
    if (policy.enabled && targetDir.split("/").length > policy.maxDepth) {
      throw new Error(`Target directory exceeds governance maxDepth: ${targetDir}`);
    }
    const result = evaluateDirectoryTarget({
      targetDir,
      workspaceDir: sandbox.workspaceDir,
      existingDirs,
      policy,
      confidence: 1,
      modelClaimedNewDir: true,
    });
    if (!result.allowed && !result.suggestedNewDir) throw new Error(result.reasons.join(". "));
    approved.set(target, path.join(sandbox.root, result.targetDir, path.basename(target)));
    if (result.isNewDir && !existingDirs.some((entry) => entry.path === result.targetDir)) {
      existingDirs.push({ path: result.targetDir, fileCount: 0, sampleFiles: [] });
    }
  }
  if (request.kind === "artifact") {
    const patched = artifactList.map((artifact) => ({
      ...artifact,
      targetPath: approved.get(artifact.targetPath) ?? artifact.targetPath,
    }));
    const single = patched[0];
    if (request.artifact && single) {
      return { ...request, artifact: single };
    }
    return { ...request, artifacts: patched };
  }
  return {
    ...request,
    actions: request.actions.map((item) =>
      item.action === "soft-delete"
        ? item
        : { ...item, targetPath: approved.get(item.targetPath) ?? item.targetPath },
    ),
  };
}

async function expandMerges(
  workspace: string,
  merges: Static<typeof StageCustom>["merges"],
  actions: VaultFileAction[],
  cleanupDirs: string[],
): Promise<void> {
  for (const merge of merges ?? []) {
    const source = await resolveDirectPath(inputPath(merge.sourceDir, workspace), [workspace]);
    const target = await resolveDirectPath(inputPath(merge.targetDir, workspace), [workspace]);
    if (path.relative(workspace, source) === "" || isInsideRoot(source, target)) {
      throw new Error(`Merge source cannot contain the target or be the Workspace root: ${source}`);
    }
    const pending = [source];
    while (pending.length) {
      const current = pending.pop();
      if (!current) break;
      await resolveDirectPath(current, [workspace]);
      cleanupDirs.push(current);
      if (cleanupDirs.length > 100) throw new Error("A plan can clean up at most 100 directories");
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const child = path.join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(child);
        } else if (entry.isFile()) {
          actions.push({
            action: "move",
            sourcePath: child,
            reason: merge.reason,
            targetPath: path.join(target, merge.flatten ? entry.name : path.relative(source, child)),
          });
          if (actions.length > 100) throw new Error("A plan can stage at most 100 files");
        } else {
          throw new Error(`Merge contains a symbolic link or special entry: ${child}`);
        }
      }
    }
  }
}

function formatPreview(plan: VaultBatchPlan): string {
  const operations = plan.record.operations.map((op) => ({
    action: op.type,
    from: op.type === "write-artifact" ? undefined : op.srcPath,
    to: op.dstPath,
    ...(op.type === "write-artifact"
      ? { replacesExisting: Boolean(op.hashBefore), previousVersionBackup: op.srcPath, sha256: op.hashAfter }
      : {}),
  }));
  const artifact = plan.request.kind === "artifact" ? plan.request.artifact : undefined;
  const preview = artifact ? artifact.content.slice(0, 4000) : undefined;
  return JSON.stringify(
    {
      operations,
      reasons: plan.record.notes,
      ...(artifact
        ? { bytes: plan.artifactBytes, preview, previewTruncated: preview !== artifact.content }
        : {}),
    },
    null,
    2,
  );
}

export function createVaultPlanTools(deps: L3ToolDeps) {
  const applying = new Set<string>();
  const guardTargets = (paths: string[]): Promise<void> =>
    deps.guardWorkspaceTargets ? deps.guardWorkspaceTargets(paths) : Promise.resolve();
  async function stage(runtime: PipelineRuntime, request: VaultBatchRequest): Promise<L3ToolResult> {
    const vaultBatch = await runtime.executor.previewVaultBatch(
      await governTargets(runtime, request, guardTargets),
      sourceRoots(runtime),
    );
    const plan = deps.planStore.add({ files: [], skipped: [], routerMode: "mock", vaultBatch });
    return deps.text(
      `Dry run. Plan ${plan.id} is held in memory. Use apply_plan after reviewing the exact paths.\n` +
        wrapUntrustedText(formatPreview(vaultBatch), "VAULT PLAN"),
    );
  }

  const tools: AnyL3ToolDefinition[] = [
    {
      name: "stage_custom_plan",
      label: "Preview custom vault changes",
      description:
        "Stage exact move, copy, rename or soft-delete actions with reasons. Merge a Workspace directory into another using explicit moves and empty-only cleanup. Relative paths start at Workspace. Destinations must pass directory governance. Requires apply_plan.",
      parameters: StageCustom,
      async execute(_id, params: Static<typeof StageCustom>) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const workspace = workspaceRoot(runtime);
          const actions: VaultFileAction[] = (params.actions ?? []).map((item) =>
            item.action === "soft-delete"
              ? { ...item, sourcePath: inputPath(item.sourcePath, workspace) }
              : {
                  ...item,
                  sourcePath: inputPath(item.sourcePath, workspace),
                  targetPath: inputPath(item.targetPath, workspace),
                },
          );
          const cleanupDirs = (params.cleanupDirs ?? []).map((entry) => inputPath(entry, workspace));
          await expandMerges(workspace, params.merges, actions, cleanupDirs);
          return await stage(runtime, { kind: "files", actions, cleanupDirs });
        } catch (error) {
          return deps.text(`Staging failed. ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "stage_artifact",
      label: "Preview a vault report or manifest",
      description:
        "Preview writing UTF-8 Markdown, CSV, TSV, JSON or text under Workspace (up to 256 KiB). If a file exists its prior version will be saved to _Trash. Use apply_plan to confirm.",
      parameters: StageArtifact,
      async execute(_id, params: Static<typeof StageArtifact>) {
        try {
          const runtime = await deps.runtimeFor("mock");
          return await stage(runtime, {
            kind: "artifact",
            artifact: { ...params, targetPath: inputPath(params.targetPath, workspaceRoot(runtime)) },
          });
        } catch (error) {
          return deps.text(`Artifact staging failed. ${deps.errorText(error)}`);
        }
      },
    },
  ];

  const apply = async (
    planId: string,
    confirm: ((title: string, message: string) => Promise<boolean>) | undefined,
    signal?: AbortSignal,
  ): Promise<L3ToolResult> => {
    if (!confirm) return deps.text("Interactive confirmation is required to apply a vault plan.");
    if (applying.has(planId)) return deps.text(`Plan ${planId} already has an active apply request.`);
    const staged = deps.planStore.get(planId)?.vaultBatch;
    if (!staged) return deps.text(`Vault plan ${planId} expired. Stage it again.`);
    applying.add(planId);
    try {
      signal?.throwIfAborted();
      const confirmed = await confirm("Apply this vault transaction?", formatPreview(staged));
      if (!confirmed) return deps.text("Cancelled. No vault files changed.");
      if (deps.planStore.get(planId)?.vaultBatch !== staged)
        return deps.text(`Vault plan ${planId} expired during confirmation.`);
      const commit = async () => {
        signal?.throwIfAborted();
        await deps.config();
        const runtime = await deps.runtimeFor("mock");
        const validated = await governTargets(runtime, staged.request, guardTargets);
        if (JSON.stringify(validated) !== JSON.stringify(staged.request)) {
          throw new Error("Directory governance changed. Stage a fresh plan.");
        }
        signal?.throwIfAborted();
        const record =
          staged.request.kind === "artifact"
            ? await runtime.executor.writeArtifact(staged)
            : await runtime.executor.executeVaultBatch(staged, sourceRoots(runtime));
        deps.planStore.markApplied(planId);
        let refreshError = "";
        try {
          await deps.afterMutation?.({ kind: "plan-applied", planId });
        } catch (error) {
          refreshError = ` Context refresh failed. ${deps.errorText(error)}`;
        }
        return deps.text(
          `Applied transaction ${record.txId} with ${record.operations.length} operations. Use undo_tx with this transaction ID to revert it.${refreshError}`,
        );
      };
      return await (deps.withMutationLock ? deps.withMutationLock(commit) : commit());
    } catch (error) {
      return deps.text(`Apply failed. ${deps.errorText(error)}`);
    } finally {
      applying.delete(planId);
    }
  };
  return { tools, apply };
}
