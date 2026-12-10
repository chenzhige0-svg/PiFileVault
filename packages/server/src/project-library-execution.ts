import { lstat } from "node:fs/promises";
import path from "node:path";

import type {
  ProjectLibraryApprovalResponse,
  ProjectLibraryPreview,
  TransactionRecord,
} from "@pifv/api-contract";
import { resolveDirectPath } from "@pifv/fs-guard";
import type { PipelineRuntime } from "@pifv/pipeline";

import { ServerError } from "./errors.js";
import type { InternalPreview } from "./project-library-preview-builder.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

export interface PreviewExecutionDeps {
  store: ProjectLibraryStore;
  runtime(): PipelineRuntime;
  now(): number;
  publish(preview: ProjectLibraryPreview): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const value = (error as { code?: unknown }).code;
  return typeof value === "string" ? value : undefined;
}

export async function previewResponse(
  deps: PreviewExecutionDeps,
  internal: InternalPreview,
): Promise<ProjectLibraryApprovalResponse> {
  const libraryId = internal.public.libraryId;
  const stored = libraryId ? await deps.store.read(libraryId) : undefined;
  const txId = internal.public.execution.txId;
  const transaction = txId ? deps.runtime().ledger.getTransaction(txId) : undefined;
  return {
    preview: structuredClone(internal.public),
    ...(stored ? { library: stored.record } : {}),
    ...(transaction ? { transaction } : {}),
  };
}

export async function executeApprovedPreview(
  deps: PreviewExecutionDeps,
  internal: InternalPreview,
): Promise<ProjectLibraryApprovalResponse> {
  const runtime = deps.runtime();
  const plan = internal.plan;
  if (!plan) throw new ServerError(409, "LIBRARY_PREVIEW_STALE", "Preview has no executable plan");
  try {
    if (internal.public.kind === "create" || internal.public.kind === "idea") {
      const record = internal.record;
      if (!record) throw new ServerError(409, "LIBRARY_PREVIEW_STALE", "Preview has no library record");
      if (await deps.store.read(record.id)) {
        throw new ServerError(409, "LIBRARY_EXISTS", `Library ${record.id} already exists`);
      }
      await deps.store.assertTargetUsable(record.targetDir, await deps.store.readAll());
      await assertSourceAuthorized(deps, record.sourceId, record.sourceRoot, record.projectPath);
      return finishApplied(deps, internal, await runtime.executor.executeVaultBatch(plan));
    }
    if (internal.public.kind === "rules" || internal.public.kind === "binding") {
      const record = internal.record;
      if (!record) throw new ServerError(409, "LIBRARY_PREVIEW_STALE", "Preview has no library record");
      const current = await deps.store.readExisting(record.id);
      if (current.record.rules.version !== internal.baseVersion || current.sha256 !== internal.baseSha256) {
        throw new ServerError(
          409,
          "LIBRARY_PREVIEW_STALE",
          "Library contract changed after this preview; create a new preview",
        );
      }
      await assertSourceAuthorized(
        deps,
        current.record.sourceId,
        current.record.sourceRoot,
        current.record.projectPath,
      );
      return finishApplied(deps, internal, await runtime.executor.executeVaultBatch(plan));
    }
    const libraryId = internal.public.libraryId;
    if (!libraryId) throw new ServerError(409, "LIBRARY_PREVIEW_STALE", "Intake preview has no library");
    const current = await deps.store.readExisting(libraryId);
    if (current.record.rules.version !== internal.baseVersion || current.sha256 !== internal.baseSha256) {
      throw new ServerError(
        409,
        "LIBRARY_PREVIEW_STALE",
        "Library contract changed after this preview; create a new preview",
      );
    }
    await assertSourceAuthorized(
      deps,
      current.record.sourceId,
      current.record.sourceRoot,
      current.record.projectPath,
    );
    if (internal.public.kind === "intake") {
      const boundRoots = current.record.bindings
        .map((binding) => runtime.config.sources.sources.find((source) => source.id === binding.sourceId))
        .filter((source): source is NonNullable<typeof source> => Boolean(source?.enabled))
        .map((source) => source.root);
      const response = await finishApplied(
        deps,
        internal,
        await runtime.executor.executeVaultBatch(plan, {
          readableRoots: [...new Set(boundRoots)],
          mutableSourceRoots: [],
        }),
      );
      const txId = response.transaction?.txId;
      for (const file of internal.intake ?? []) {
        runtime.ledger.recordSourceFingerprint({
          sourceId: file.sourceId,
          sourcePath: file.sourcePath,
          size: file.size,
          mtimeMs: file.mtimeMs,
          status: "ingested",
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(txId ? { txId } : {}),
        });
      }
      return response;
    }
    return finishApplied(
      deps,
      internal,
      await runtime.executor.executeVaultBatch(plan, {
        readableRoots: current.record.sourceRoot ? [current.record.sourceRoot] : [],
        mutableSourceRoots: [],
      }),
    );
  } catch (error) {
    const failedTx = plan.record.txId ? deps.runtime().ledger.getTransaction(plan.record.txId) : undefined;
    internal.public.status = "failed";
    internal.public.execution = {
      state: "failed",
      ...(errorCode(error) ? { code: errorCode(error) } : {}),
      ...(failedTx ? { txId: failedTx.txId } : {}),
      error: errorMessage(error),
      finishedAt: deps.now(),
    };
    internal.plan = undefined;
    deps.publish(internal.public);
    return previewResponse(deps, internal);
  }
}

async function finishApplied(
  deps: PreviewExecutionDeps,
  internal: InternalPreview,
  transaction: TransactionRecord,
): Promise<ProjectLibraryApprovalResponse> {
  internal.public.status = "applied";
  internal.public.execution = {
    state: "applied",
    txId: transaction.txId,
    startedAt: internal.public.execution.startedAt,
    finishedAt: deps.now(),
  };
  internal.plan = undefined;
  deps.publish(internal.public);
  return previewResponse(deps, internal);
}

async function assertSourceAuthorized(
  deps: PreviewExecutionDeps,
  sourceId: string | undefined,
  sourceRoot: string | undefined,
  projectPath: string | undefined,
): Promise<void> {
  if (!sourceId || !sourceRoot || !projectPath) return;
  const source = deps.runtime().config.sources.sources.find((entry) => entry.id === sourceId);
  if (!source) throw new ServerError(404, "LIBRARY_SOURCE_NOT_FOUND", `Unknown source ${sourceId}`);
  if (!source.enabled) {
    throw new ServerError(403, "LIBRARY_SOURCE_UNAUTHORIZED", `Source ${sourceId} is disabled`);
  }
  if (path.resolve(sourceRoot) !== path.resolve(source.root)) {
    throw new ServerError(403, "LIBRARY_SOURCE_UNAUTHORIZED", "Source root changed; create a new library");
  }
  const target = projectPath === "." ? source.root : path.join(source.root, projectPath);
  const resolved = await resolveDirectPath(target, [source.root]).catch(() => undefined);
  const info = resolved ? await lstat(resolved).catch(() => undefined) : undefined;
  if (!info?.isDirectory()) {
    throw new ServerError(404, "LIBRARY_PROJECT_NOT_FOUND", `Project is not a directory: ${target}`);
  }
}
