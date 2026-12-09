import { stat } from "node:fs/promises";
import path from "node:path";

import { isInsideRoot } from "@pifv/shared";
import type {
  ApplyPlanResponse,
  CreatePlanRequest,
  PlannedFile,
  SkippedFile,
  StoredPlan,
} from "@pifv/api-contract";
import {
  buildExecuteRequest,
  scanDirectory,
  type PipelineRuntime,
  type PlanStore,
} from "@pifv/pipeline";
import {
  createAdapter,
  describeEntry,
  waitForDirStable,
  waitForStable,
  type SourceAdapter,
} from "@pifv/watcher";
import type { z } from "zod";

import { ServerError } from "./errors.js";

type CreatePlanInput = z.infer<typeof CreatePlanRequest>;

function adapterFor(runtime: PipelineRuntime, sourceId: string): SourceAdapter | undefined {
  const source = runtime.config.sources.sources.find((entry) => entry.id === sourceId);
  return source ? createAdapter(source) : undefined;
}

async function planOnePath(
  runtime: PipelineRuntime,
  rawPath: string,
  sourceId: string | undefined,
): Promise<{ entry?: PlannedFile; skipped?: SkippedFile }> {
  const resolved = path.resolve(rawPath);
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    return {
      skipped: {
        sourcePath: resolved,
        reason: `Cannot stat source: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }

  const entryType = info.isDirectory() ? "directory" : "file";
  const matchingSource = runtime.config.sources.sources
    .filter((entry) => entry.enabled && isInsideRoot(entry.root, resolved))
    .sort((left, right) => path.resolve(right.root).length - path.resolve(left.root).length)[0];
  const effectiveSourceId = sourceId ?? matchingSource?.id;
  const adapter = effectiveSourceId ? adapterFor(runtime, effectiveSourceId) : undefined;

  if (adapter && entryType === "file" && adapter.shouldIgnore(resolved)) {
    return { skipped: { sourcePath: resolved, reason: "adapter filter" } };
  }

  try {
    const stable =
      entryType === "directory"
        ? await waitForDirStable(resolved, {
            stabilityMs: runtime.config.agent.watcher.stabilityMs,
            pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
            stabilityTimeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
          })
        : await waitForStable(resolved, {
            stabilityMs: runtime.config.agent.watcher.stabilityMs,
            pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
            stabilityTimeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
          });
    const sourceContext = adapter
      ? await describeEntry(adapter, resolved, { mtimeMs: stable.mtimeMs, size: stable.size })
      : undefined;
    const result = await runtime.pipeline.process(resolved, {
      dryRun: true,
      ...(effectiveSourceId ? { sourceId: effectiveSourceId } : {}),
      ...(adapter ? { adapterId: adapter.id } : {}),
      entryType,
      ...(sourceContext ? { sourceContext } : {}),
    });

    if (result.status === "skipped") {
      return { skipped: { sourcePath: resolved, reason: result.reason } };
    }
    if (!result.targetPath) {
      return { skipped: { sourcePath: resolved, reason: "plan has no destination" } };
    }
    return {
      entry: {
        sourcePath: resolved,
        profile: result.profile,
        plan: result.plan,
        policy: result.policy,
        targetPath: result.targetPath,
        sourceSize: stable.size,
        sourceMtimeMs: stable.mtimeMs,
      },
    };
  } catch (error) {
    return {
      skipped: {
        sourcePath: resolved,
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function scanHooks(runtime: PipelineRuntime): Parameters<typeof scanDirectory>[1]["hooks"] {
  const cache = new Map<string, SourceAdapter>();
  const adapterForSource = (source: { id: string; adapter: string }) => {
    const key = source.id;
    let adapter = cache.get(key);
    if (!adapter) {
      const policy = runtime.config.sources.sources.find((entry) => entry.id === source.id);
      if (policy) adapter = createAdapter(policy);
      if (!adapter) throw new Error(`Unknown source adapter for ${source.id}`);
      cache.set(key, adapter);
    }
    return adapter;
  };

  return {
    shouldIgnore: (filePath, source) => adapterForSource(source).shouldIgnore(filePath),
    shouldIgnoreDirectory: (dirPath, source) => adapterForSource(source).shouldIgnoreDirectory(dirPath),
    waitForEntryStable: async (entry, _source, options) => {
      const stable =
        entry.entryType === "directory"
          ? await waitForDirStable(entry.path, {
              stabilityMs: runtime.config.agent.watcher.stabilityMs,
              pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
              stabilityTimeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
              ...(options.signal ? { signal: options.signal } : {}),
            })
          : await waitForStable(entry.path, {
              stabilityMs: runtime.config.agent.watcher.stabilityMs,
              pollIntervalMs: runtime.config.agent.watcher.pollIntervalMs,
              stabilityTimeoutMs: runtime.config.agent.watcher.stabilityTimeoutMs,
              ...(options.signal ? { signal: options.signal } : {}),
            });
      return { path: stable.path, size: stable.size, mtimeMs: stable.mtimeMs };
    },
    describeEntry: (entry, source, stable) =>
      describeEntry(adapterForSource(source), entry.path, {
        mtimeMs: stable.mtimeMs,
        size: stable.size,
      }),
  };
}

/** Dry-run a set of paths or a source directory and stage the result. */
export async function collectPlan(
  runtime: PipelineRuntime,
  input: CreatePlanInput,
): Promise<{ files: PlannedFile[]; skipped: SkippedFile[] }> {
  const files: PlannedFile[] = [];
  const skipped: SkippedFile[] = [];

  if (input.dir) {
    const report = await scanDirectory(runtime, {
      dir: input.dir,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      dryRun: true,
      hooks: scanHooks(runtime),
    });
    for (const outcome of report.results) {
      if (outcome.status === "planned" || outcome.status === "applied") {
        const result = outcome.result;
        if (result && result.status !== "skipped" && result.targetPath) {
          const info = await stat(result.profile.path).catch(() => undefined);
          files.push({
            sourcePath: result.profile.path,
            profile: result.profile,
            plan: result.plan,
            policy: result.policy,
            targetPath: result.targetPath,
            sourceSize: info?.size ?? 0,
            sourceMtimeMs: info?.mtimeMs ?? 0,
          });
        } else {
          skipped.push({ sourcePath: outcome.file, reason: "plan has no destination" });
        }
      } else if (outcome.status === "skipped" || outcome.status === "ignored") {
        skipped.push({
          sourcePath: outcome.file,
          reason: outcome.reason ?? (outcome.status === "ignored" ? "adapter filter" : "skipped"),
        });
      } else {
        skipped.push({
          sourcePath: outcome.file,
          reason: outcome.error ?? "failed to plan",
        });
      }
    }
  } else {
    for (const rawPath of input.paths ?? []) {
      const planned = await planOnePath(runtime, rawPath, input.sourceId);
      if (planned.entry) files.push(planned.entry);
      if (planned.skipped) skipped.push(planned.skipped);
    }
  }

  return { files, skipped };
}

export async function createPlan(
  runtime: PipelineRuntime,
  planStore: PlanStore,
  input: CreatePlanInput,
): Promise<StoredPlan> {
  const { files, skipped } = await collectPlan(runtime, input);
  return planStore.add({
    routerMode: input.routerMode ?? (runtime.router.id === "pi" ? "pi" : "mock"),
    files,
    skipped,
  });
}

/** Execute staged entries through fs-guard; every move remains undoable. */
export async function applyStoredPlan(
  runtime: PipelineRuntime,
  planStore: PlanStore,
  planId: string,
  sourcePaths?: string[],
): Promise<ApplyPlanResponse> {
  const plan = planStore.get(planId);
  if (!plan) throw new ServerError(404, "PLAN_NOT_FOUND", `Unknown or expired plan ${planId}`);
  if (plan.applied) {
    throw new ServerError(409, "PLAN_ALREADY_APPLIED", `Plan ${planId} was already applied`);
  }

  const selected = sourcePaths?.length
    ? new Set(sourcePaths.map((entry) => path.resolve(entry).toLowerCase()))
    : undefined;
  const applied: ApplyPlanResponse["applied"] = [];
  const failed: ApplyPlanResponse["failed"] = [];
  const skipped: ApplyPlanResponse["skipped"] = [];

  for (const entry of plan.files) {
    if (selected && !selected.has(path.resolve(entry.sourcePath).toLowerCase())) {
      continue;
    }
    if (entry.appliedTxId) {
      skipped.push({ sourcePath: entry.sourcePath, reason: "already applied" });
      continue;
    }
    try {
      const result = await runtime.executor.execute(
        buildExecuteRequest({
          profile: entry.profile,
          plan: entry.plan,
          policy: entry.policy,
          targetPath: entry.targetPath,
          targetDir: entry.plan.targetDir,
          ...(entry.plan.suggestedNewDir ? { suggestedDir: entry.plan.suggestedNewDir } : {}),
          sourceSha256: entry.profile.sha256,
          sourceSize: entry.sourceSize,
          sourceMtimeMs: entry.sourceMtimeMs,
          dryRun: false,
        }),
      );
      entry.appliedTxId = result.record.txId;
      entry.failure = undefined;
      if (result.targetPath) entry.targetPath = result.targetPath;
      applied.push({
        sourcePath: entry.sourcePath,
        txId: result.record.txId,
        targetPath: result.targetPath ?? entry.targetPath,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.failure = message;
      failed.push({ sourcePath: entry.sourcePath, error: message });
    }
  }

  if (plan.files.length > 0 && plan.files.every((entry) => entry.appliedTxId)) {
    planStore.markApplied(plan.id);
  } else {
    planStore.save();
  }

  return { plan, applied, failed, skipped };
}
