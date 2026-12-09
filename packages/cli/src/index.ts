#!/usr/bin/env node
import { stat } from "node:fs/promises";
import path from "node:path";

import { CACHE_SUBTYPES, type CacheSubtype, type RouterMode, type SourceContext } from "@pifv/shared";
import {
  defaultSkillsRoot,
  discoverSkills,
  expandUserPath,
  isInsideRoot,
  loadProjectConfig,
  sandboxPaths,
  scaffoldSkill,
  updateSourceConfig,
  upsertSourceConfig,
  validateSkillDirectory,
  type LoadedConfig,
  type SkillValidationResult,
  type SourcePolicy,
} from "@pifv/shared";
import { FsGuardError, Ledger, closeWindowsHelper, initSandbox, testFileLocked } from "@pifv/fs-guard";
import type { RouterStats } from "@pifv/pi-bridge";
import { createServerHost, startServer } from "@pifv/server";
import {
  createL2Fixtures,
  createRuntime,
  scanDirectory,
  type CacheAuditReport,
  type CacheStageResult,
  type CacheStatusReport,
  type PatternAnalysis,
  type PipelineResult,
  type ReviewResolution,
  type RuleReplayReport,
  type ScanDirectoryReport,
} from "@pifv/pipeline";
import {
  createAdapter,
  describeEntry,
  inferSoftware,
  startActivityWatcher,
  startWatcher,
  waitForDirStable,
  waitForStable,
  type WatcherHandle,
} from "@pifv/watcher";
import { Command } from "commander";

import { buildCopilotLaunch, runCopilot } from "./copilot.js";

interface GlobalOptions {
  configDir?: string;
  root?: string;
  db?: string;
  router?: string;
  json?: boolean;
}

function asGlobal(command: Command): GlobalOptions {
  return command.optsWithGlobals<GlobalOptions>();
}

function routerMode(value: string | undefined, config: LoadedConfig): RouterMode {
  if (!value) return config.agent.router.mode;
  if (value === "mock" || value === "pi") return value;
  throw new Error(`Unknown router "${value}". Use mock or pi.`);
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseCacheSubtypes(values: string[] | undefined): CacheSubtype[] | undefined {
  if (!values?.length) return undefined;
  const allowed = new Set<string>(CACHE_SUBTYPES);
  const invalid = values.filter((value) => !allowed.has(value));
  if (invalid.length > 0) {
    throw new Error(`Unknown cache subtype(s): ${invalid.join(", ")}. Valid: ${CACHE_SUBTYPES.join(", ")}`);
  }
  return [...new Set(values)] as CacheSubtype[];
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function formatCacheAudit(report: CacheAuditReport, includeEntries: boolean): void {
  const { policy, summary } = report;
  console.log(`L2 cache audit at ${formatTime(report.generatedAt)}`);
  console.log(
    `Policy: cold>=${policy.coldAfterDays}d hot<=${policy.hotWindowDays}d observe=${policy.observationDays}d threshold=${formatBytes(policy.bloatThresholdBytes)}`,
  );
  console.log(
    `Totals: ${summary.sources} source(s), ${summary.files} file(s), ${formatBytes(summary.bytes)}; releasable ${summary.releasableFiles} file(s), ${formatBytes(summary.releasableBytes)}`,
  );
  console.log(
    `Safety: kept=${summary.keptFiles} protected=${summary.protectedFiles} locked=${summary.lockedFiles} temporary=${summary.temporaryFiles}`,
  );
  if (summary.bloatedSources > 0 || summary.bloatedSubtypes > 0) {
    console.log(
      `Bloat: ${summary.bloatedSources} source(s), ${summary.bloatedSubtypes} subtype(s) over threshold`,
    );
  }
  if (report.software.length > 0) {
    console.log("Software rollups:");
    for (const software of report.software) {
      console.log(
        `  ${software.software}: ${software.files} file(s), ${formatBytes(software.bytes)}; release ${software.releasableFiles}/${formatBytes(software.releasableBytes)}${software.overThreshold ? `  BLOAT +${formatBytes(software.overByBytes)}` : ""}  sources=${software.sourceIds.join(",")}`,
      );
    }
  }
  for (const source of report.sources) {
    const state = source.enabled ? "on" : "off";
    const suffix =
      source.status === "ok" ? "" : `  [${source.status}${source.error ? `: ${source.error}` : ""}]`;
    console.log(
      `\n${source.sourceId} (${source.software}, ${source.adapter}, ${source.strategy}, ${state})${suffix}`,
    );
    console.log(
      `  ${source.files} file(s), ${formatBytes(source.bytes)}${source.overThreshold ? `  BLOAT +${formatBytes(source.overByBytes)}` : ""}${source.truncated ? "  (scan truncated)" : ""}`,
    );
    for (const subtype of source.subtypes) {
      if (subtype.files === 0) continue;
      const bloat = subtype.overThreshold ? `  BLOAT +${formatBytes(subtype.overByBytes)}` : "";
      console.log(
        `    ${subtype.subtype.padEnd(17)} ${String(subtype.files).padStart(6)} file  ${formatBytes(subtype.bytes).padStart(9)}  hot=${subtype.hotFiles} warm=${subtype.warmFiles} cold=${subtype.coldFiles}  release=${subtype.releasableFiles}/${formatBytes(subtype.releasableBytes)}${bloat}`,
      );
    }
  }
  console.log(
    `\nManifest ${report.manifest.manifestId}: ${report.manifest.totals.candidates} candidate(s), ${formatBytes(report.manifest.totals.candidateBytes)}${report.manifest.truncated ? " (truncated)" : ""}`,
  );
  if (includeEntries && report.manifest.candidates.length > 0) {
    console.log("Candidates:");
    for (const entry of report.manifest.candidates.slice(0, 50)) {
      console.log(
        `  ${entry.subtype.padEnd(16)} ${formatBytes(entry.sizeBytes).padStart(9)}  ${entry.ageDays}d  ${entry.path}`,
      );
    }
    if (report.manifest.candidates.length > 50) {
      console.log(`  ... and ${report.manifest.candidates.length - 50} more`);
    }
  }
  for (const warning of report.warnings) console.log(`! ${warning}`);
}

function formatCacheStage(result: CacheStageResult): void {
  const head = result.dryRun ? "DRY RUN" : "STAGED";
  console.log(
    `${head}: ${result.totals.files} file(s), ${formatBytes(result.totals.bytes)}${result.dryRun ? " would be moved" : " moved"}`,
  );
  if (result.txId) console.log(`transaction: ${result.txId}`);
  if (result.observationDir) console.log(`observation: ${result.observationDir}`);
  if (result.manifestPath) console.log(`manifest:    ${result.manifestPath}`);
  if (result.releaseAfter) {
    console.log(`release after: ${formatTime(result.releaseAfter)} (undo with: pifv undo ${result.txId})`);
  }
  if (result.skipped.length > 0) {
    console.log(`skipped: ${result.skipped.length}`);
    for (const entry of result.skipped.slice(0, 10)) console.log(`  SKIP ${entry.path}: ${entry.reason}`);
    if (result.skipped.length > 10) console.log(`  ... and ${result.skipped.length - 10} more`);
  }
  if (result.failures.length > 0) {
    console.log(`failed: ${result.failures.length}`);
    for (const entry of result.failures.slice(0, 10)) console.log(`  FAIL ${entry.path}: ${entry.reason}`);
  }
  for (const warning of result.report.warnings) console.log(`! ${warning}`);
  if (!result.txId && !result.dryRun) {
    console.log("No safe cold candidates matched; nothing was staged.");
  }
  if (result.dryRun)
    console.log("Nothing was changed. Re-run without --dry-run to stage the observation window.");
}

function formatCacheStatus(status: CacheStatusReport): void {
  const summary = status.summary;
  console.log(
    `Cache observations: ${summary.observing} observing (${summary.due} due), ${summary.released} released, ${summary.restored} restored, ${summary.failed} failed`,
  );
  console.log(
    `Bytes: ${formatBytes(summary.observingBytes)} observing, ${formatBytes(summary.dueBytes)} ready for release`,
  );
  if (status.observations.length === 0) {
    console.log("No cache observations yet. Run `pifv cache stage` after an audit.");
    return;
  }
  for (const observation of status.observations) {
    const record = observation.record;
    const state = observation.due && record.status === "observing" ? "DUE" : record.status.toUpperCase();
    const timing =
      record.status === "observing"
        ? observation.due
          ? "ready for explicit release"
          : `${observation.remainingDays}d remaining`
        : record.releasedAt
          ? `released ${formatTime(record.releasedAt)}`
          : record.restoredAt
            ? `restored ${formatTime(record.restoredAt)}`
            : "";
    console.log(
      `  ${record.txId}  ${state.padEnd(9)} ${String(record.fileCount).padStart(5)} file  ${formatBytes(record.totalBytes).padStart(9)}  ${timing}`,
    );
    console.log(`    sources: ${record.sourceIds.join(", ") || "(unknown)"}`);
    if (record.status === "observing") {
      console.log(`    undo:    pifv undo ${record.txId}`);
      if (observation.due) console.log(`    release: pifv cache release ${record.txId} --confirm`);
    }
    if (!observation.observationDirExists && record.status === "observing") {
      console.log("    ! observation directory is missing");
    }
  }
}

async function loadConfig(options: GlobalOptions): Promise<LoadedConfig> {
  const overrides = {
    ...(options.root ? { sandboxRoot: options.root } : {}),
    ...(options.db ? { databasePath: options.db } : {}),
  };
  return loadProjectConfig({
    ...(options.configDir ? { configDir: options.configDir } : {}),
    overrides,
  });
}

function output(value: unknown, asJson: boolean, human: () => void): void {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    human();
  }
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function printPipelineResult(result: PipelineResult): void {
  if (result.status === "skipped") {
    console.log(`SKIP  ${result.reason}`);
    return;
  }

  const label = result.status === "planned" ? "PLAN (dry-run)" : "DONE";
  const target = result.targetPath ?? "(index only, file stays in place)";
  const tierLabel =
    result.tier === 0
      ? "observation"
      : result.tier === 1
        ? "rule"
        : result.tier === 1.5
          ? "content-rule"
          : "semantic";
  console.log(`${label}  tier=${tierLabel}  strategy=${result.plan.strategy}`);
  console.log(`confidence: ${result.plan.confidence.toFixed(2)}${result.plan.review ? "  -> _Review" : ""}`);
  console.log(`target: ${target}`);
  if (result.plan.suggestedNewDir) console.log(`suggested new directory: ${result.plan.suggestedNewDir}`);
  if (result.plan.ruleId) console.log(`rule: ${result.plan.ruleId}`);
  console.log(`transaction: ${result.record.txId}`);
  for (const reason of result.plan.reasons) console.log(`  - ${reason}`);
  const warnings = result.profile.warnings;
  for (const warning of warnings) console.log(`  ! ${warning}`);
}

function printRouterStats(stats: RouterStats | undefined): void {
  if (!stats || stats.completed + stats.failed + stats.aborted + stats.timedOut === 0) return;
  console.log(
    `router: ${stats.completed} completed, ${stats.failed} failed, ${stats.aborted} aborted, ${stats.timedOut} timed out; ` +
      `tokens ${stats.tokens.total} (in ${stats.tokens.input}, out ${stats.tokens.output}, cache ${stats.tokens.cacheRead}), ` +
      `cost $${stats.cost.toFixed(6)}`,
  );
}

function printPromoted(
  promoted: Array<{ ruleId: string; file: string; targetDir: string; sampleCount: number }>,
): void {
  for (const proposal of promoted) {
    console.log(
      `  proposed rule ${proposal.ruleId}: ${proposal.targetDir} (${proposal.sampleCount} correction(s)) -> ${proposal.file}`,
    );
  }
}

function printPatternAnalysis(analysis: PatternAnalysis): void {
  console.log(
    `Examined ${analysis.examined.corrections} correction preference(s) and ${analysis.examined.tier2Decisions} Tier-2 decision(s).`,
  );
  if (analysis.candidates.length === 0) {
    console.log("No recurring pattern reached the threshold.");
    return;
  }
  console.log(`Candidates (${analysis.candidates.length}):`);
  for (const candidate of analysis.candidates) {
    const costNote =
      candidate.totalTokens || candidate.costUsd
        ? ` tokens=${candidate.totalTokens ?? 0} cost=$${(candidate.costUsd ?? 0).toFixed(4)}`
        : "";
    console.log(
      `  [${candidate.source}] ${candidate.sampleCount}x -> ${candidate.targetDir}${candidate.broad ? "  [BROAD]" : ""}${costNote}`,
    );
    console.log(`    rule: ${candidate.ruleId}${candidate.alreadyProposed ? " (already proposed)" : ""}`);
    const matchers: string[] = [];
    if (candidate.fileExt) matchers.push(`ext=${candidate.fileExt}`);
    if (candidate.mime) matchers.push(`mime=${candidate.mime}`);
    if (candidate.namePattern) matchers.push(`name=/${candidate.namePattern}/i`);
    if (candidate.sourceIds) matchers.push(`sources=${candidate.sourceIds.join(",")}`);
    if (matchers.length) console.log(`    match: ${matchers.join(" ")}`);
    for (const reason of candidate.reasons.slice(0, 3)) console.log(`    - ${reason}`);
  }
}

function printRuleReplay(report: RuleReplayReport): void {
  console.log(`Historical samples: ${report.samples}`);
  console.log(
    `Active rules: matched ${report.active.matched}; expected-direction mismatches ${report.active.expectedMismatches}`,
  );
  console.log(`After merge: matched ${report.combined.matched}; new hits ${report.combined.newHits}`);
  if (report.proposals.length === 0) {
    console.log("No proposals to replay.");
  } else {
    console.log(`Proposals (${report.proposals.length}):`);
    for (const proposal of report.proposals) {
      console.log(`  ${proposal.ruleId} -> ${proposal.targetDir}`);
      console.log(
        `    matched=${proposal.matchedSamples} new=${proposal.newHits} redundant=${proposal.redundant} shadowed=${proposal.shadowed} undoConflicts=${proposal.undoConflicts ?? 0} expected-match=${proposal.expectedMatches} expected-miss=${proposal.expectedMismatches}`,
      );
      for (const conflict of proposal.conflicts.slice(0, 5)) {
        const tag = conflict.kind === "undo-regression" ? "UNDO-CONFLICT" : "CONFLICT";
        console.log(
          `    ${tag} ${conflict.sampleName}: active ${conflict.activeRuleId} -> ${conflict.activeTargetDir}, proposal -> ${conflict.proposedTargetDir}, expected ${conflict.expectedDir}`,
        );
      }
    }
  }
  for (const warning of report.warnings) console.log(`! ${warning}`);
}

function printSkillValidation(result: SkillValidationResult): void {
  console.log(
    `${result.valid ? "VALID" : "INVALID"} ${result.skillDir} (${result.filesChecked} file(s) scanned)`,
  );
  if (result.name) console.log(`name: ${result.name}`);
  for (const issue of result.issues) {
    const location = issue.file ? ` ${issue.file}${issue.line ? `:${issue.line}` : ""}` : "";
    console.log(`  ${issue.severity.toUpperCase()} ${issue.code}${location}: ${issue.message}`);
  }
  if (result.issues.length === 0) console.log("No safety or frontmatter issues found.");
}

function describeError(error: unknown): string {
  if (error instanceof FsGuardError) {
    return `[${error.code}] ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const program = new Command();

program
  .name("pifv")
  .description("PiFileVault: a sandboxed, reversible file-management agent built on pi")
  .version("0.1.0")
  .option("--config-dir <dir>", "directory containing agent.yaml / sources.yaml / rules.yaml / taxonomy.md")
  .option("--root <dir>", "override the sandbox root (also narrows allowedRoots to this directory)")
  .option("--db <path>", "override the SQLite ledger path")
  .option("--router <mode>", "mock or pi (defaults to config router.mode)")
  .option("--json", "machine-readable output", false);

program
  .command("init-sandbox")
  .description("create _Inbox_Test, _Review, _Trash and Workspace inside the sandbox")
  .action(async (_local, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const dirs = sandboxPaths(config.agent);
    const result = await initSandbox(config.agent.sandbox.root, {
      inboxDir: "_Inbox_Test",
      reviewDir: config.agent.sandbox.reviewDir,
      trashDir: config.agent.sandbox.trashDir,
      workspaceDir: config.agent.sandbox.workspaceDir,
    });
    const ledger = await Ledger.open(config.paths.database, config.agent.database.driver);
    const driver = ledger.driver;
    ledger.close();

    output(
      { ...result, database: config.paths.database, driver, inbox: dirs.inbox },
      options.json ?? false,
      () => {
        console.log(`Sandbox: ${result.root}`);
        console.log(`  inbox     ${result.inbox}`);
        console.log(`  review    ${result.review}`);
        console.log(`  trash     ${result.trash}`);
        console.log(`  workspace ${result.workspace}`);
        console.log(`Ledger: ${config.paths.database} (${driver})`);
        if (result.created.length) console.log(`Created ${result.created.length} directory/directories.`);
        else console.log("Sandbox already existed; nothing to create.");
      },
    );
  });

program
  .command("process <file>")
  .description("run one file through Tier 0/1/2, optionally without writing")
  .option("--dry-run", "plan only; no filesystem changes and no ledger writes", false)
  .action(async (file: string, local: { dryRun: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: routerMode(options.router, config) });
    try {
      const sourcePath = path.resolve(file);
      const l2Source = config.sources.sources
        .filter((entry) => entry.enabled && entry.kind === "l2" && isInsideRoot(entry.root, sourcePath))
        .sort((a, b) => path.resolve(b.root).length - path.resolve(a.root).length)[0];
      let sourceContext: SourceContext | undefined;
      let adapterId: string | undefined;
      if (l2Source) {
        const adapter = createAdapter(l2Source);
        const info = await stat(sourcePath);
        adapterId = adapter.id;
        if (info.isFile()) {
          sourceContext = await describeEntry(adapter, sourcePath, {
            mtimeMs: info.mtimeMs,
            size: info.size,
          });
        }
      }
      const result = await runtime.pipeline.process(sourcePath, {
        ...(l2Source ? { sourceId: l2Source.id } : {}),
        ...(adapterId ? { adapterId } : {}),
        ...(sourceContext ? { sourceContext } : {}),
        dryRun: local.dryRun || config.agent.dryRun,
      });
      const stats = runtime.router.stats?.();
      output(stats ? { ...result, routerStats: stats } : result, options.json ?? false, () => {
        printPipelineResult(result);
        printRouterStats(stats);
      });
    } finally {
      await runtime.close();
    }
  });

program
  .command("watch")
  .description("watch enabled sources and process files once they become stable")
  .option("--dry-run", "process events without writing", false)
  .action(async (local: { dryRun: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const handleRef: { current?: WatcherHandle } = {};
    const runtime = await createRuntime(config, {
      routerMode: routerMode(options.router, config),
      onReload: (event) => {
        if (event.error) {
          console.error(`[reload] ${event.error}`);
          return;
        }
        const changed = [
          ...(event.rulesChanged ? ["rules.yaml"] : []),
          ...(event.taxonomyChanged ? ["taxonomy.md"] : []),
          ...(event.sourcesChanged ? ["sources.yaml"] : []),
          ...(event.agentChanged ? ["agent.yaml"] : []),
        ];
        console.log(`[reload] ${changed.join(" + ")} updated`);
        const handle = handleRef.current;
        if (handle && (event.sourcesChanged || event.agentChanged)) {
          void handle
            .updateSources(
              runtime.pipeline.currentSources().map((source) => ({ source, adapter: createAdapter(source) })),
            )
            .then(({ added, removed }) => {
              for (const root of added) console.log(`[reload] + watching source ${root}`);
              for (const root of removed) console.log(`[reload] - unwatched source ${root}`);
            })
            .catch((error) => {
              console.error(`[reload] failed to update watched sources: ${describeError(error)}`);
            });
        }
      },
    });
    const sources = config.sources.sources.filter((source) => source.enabled);
    if (sources.length === 0) {
      await runtime.close();
      throw new Error(
        "No enabled sources. Enable one in config/sources.yaml or run `pifv sources enable-downloads`.",
      );
    }

    const abort = new AbortController();
    const handle = await startWatcher({
      sources: sources.map((source) => ({ source, adapter: createAdapter(source) })),
      stabilityMs: config.agent.watcher.stabilityMs,
      pollIntervalMs: config.agent.watcher.pollIntervalMs,
      stabilityTimeoutMs: config.agent.watcher.stabilityTimeoutMs,
      concurrency: config.agent.watcher.concurrency,
      ...(process.platform === "win32" ? { checkLocked: testFileLocked } : {}),
      onEvent: async (event) => {
        const result = await runtime.pipeline.process(event.path, {
          sourceId: event.sourceId,
          adapterId: event.adapterId,
          entryType: event.entryType,
          ...(event.companionPaths?.length ? { companionPaths: event.companionPaths } : {}),
          ...(event.sourceContext ? { sourceContext: event.sourceContext } : {}),
          dryRun: local.dryRun || config.agent.dryRun,
          signal: abort.signal,
        });
        printPipelineResult(result);
      },
      onError: (error, context) => {
        console.error(`[watch] ${context}: ${error.message}`);
      },
    });
    handleRef.current = handle;

    const configActivityWatcher = await startActivityWatcher({
      roots: [config.configDir],
      debounceMs: 300,
      onActivity: async () => {
        await runtime.pipeline.reloadConfig();
      },
      onError: (error) => {
        console.error(`[reload] ${error.message}`);
      },
    });

    const paths = sandboxPaths(config.agent);
    await runtime.reconciler.reconcile({ dryRun: local.dryRun || config.agent.dryRun }).catch((error) => {
      console.error(`[reconcile] ${describeError(error)}`);
    });
    const vaultActivityWatcher = await startActivityWatcher({
      roots: [paths.workspace, paths.review],
      debounceMs: 600,
      onActivity: async (changedPaths) => {
        const rep = await runtime.reconciler.reconcile({
          dryRun: local.dryRun || config.agent.dryRun,
          sourcePaths: changedPaths,
        });
        for (const change of rep.changes) {
          console.log(`[reconcile] ${change.kind}: ${change.from}${change.to ? ` -> ${change.to}` : ""}`);
        }
        printPromoted(rep.promoted);
      },
      onError: (error) => {
        console.error(`[reconcile] ${error.message}`);
      },
    });

    let retryRunning = false;
    const runRetrySweep = async (): Promise<void> => {
      if (retryRunning || abort.signal.aborted) return;
      retryRunning = true;
      try {
        const retried = await runtime.pipeline.retryDueTasks({
          dryRun: local.dryRun || config.agent.dryRun,
          signal: abort.signal,
        });
        for (const item of retried) {
          if (item.status === "retried" && item.result) {
            console.log(`[retry] ${item.path}`);
            printPipelineResult(item.result);
          } else if (item.status === "failed" && item.error) {
            console.error(`[retry] ${item.sourceId}:${item.path}: ${item.error}`);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error(`[retry] ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        retryRunning = false;
      }
    };
    const retryIntervalMs = Math.max(1_000, Math.min(5_000, config.agent.watcher.pollIntervalMs * 4));
    const retryTimer = setInterval(() => {
      void runRetrySweep();
    }, retryIntervalMs);
    retryTimer.unref();
    setTimeout(() => {
      void runRetrySweep();
    }, 500).unref();

    console.log(
      `Watching ${handle.watchedRoots.length} source(s) with router=${options.router ?? config.agent.router.mode}:`,
    );
    for (const root of handle.watchedRoots) console.log(`  - ${root}`);
    console.log("Press Ctrl+C to stop.");

    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        abort.abort(new Error("watcher stopping"));
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

    clearInterval(retryTimer);
    await configActivityWatcher.close();
    await vaultActivityWatcher.close();
    await handle.close();
    closeWindowsHelper();
    const stats = runtime.router.stats?.();
    await runtime.close();
    printRouterStats(stats);
    console.log("Watcher stopped.");
  });

program
  .command("scan <dir>")
  .description(
    "recursively process existing files in a source directory (for downloads that predate the watcher)",
  )
  .option("--dry-run", "plan only; no filesystem changes and no ledger writes", false)
  .option(
    "--concurrency <n>",
    "files processed in parallel (1-8; defaults to watcher.concurrency)",
    (value: string) => Number.parseInt(value, 10),
  )
  .option("--max-files <n>", "stop after this many files (default 50000)", (value: string) =>
    Number.parseInt(value, 10),
  )
  .action(
    async (
      dir: string,
      local: { dryRun: boolean; concurrency?: number; maxFiles?: number },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const targetDir = path.resolve(dir);

      const adapterCache = new Map<string, ReturnType<typeof createAdapter>>();
      const adapterFor = (source: SourcePolicy) => {
        let adapter = adapterCache.get(source.id);
        if (!adapter) {
          adapter = createAdapter(source);
          adapterCache.set(source.id, adapter);
        }
        return adapter;
      };

      const runtime = await createRuntime(config, { routerMode: routerMode(options.router, config) });
      let report: ScanDirectoryReport;
      try {
        report = await scanDirectory(runtime, {
          dir: targetDir,
          dryRun: local.dryRun || config.agent.dryRun,
          ...(local.concurrency !== undefined ? { concurrency: local.concurrency } : {}),
          ...(local.maxFiles !== undefined ? { maxFiles: local.maxFiles } : {}),
          hooks: {
            shouldIgnore: (filePath, source) => adapterFor(source).shouldIgnore(filePath),
            shouldIgnoreDirectory: (dirPath, source) => adapterFor(source).shouldIgnoreDirectory(dirPath),
            waitForEntryStable: (entry, _source, waitOptions) =>
              entry.entryType === "directory"
                ? waitForDirStable(entry.path, {
                    stabilityMs: config.agent.watcher.stabilityMs,
                    pollIntervalMs: config.agent.watcher.pollIntervalMs,
                    timeoutMs: config.agent.watcher.stabilityTimeoutMs,
                    ...(waitOptions.signal ? { signal: waitOptions.signal } : {}),
                    ...(process.platform === "win32" ? { checkLocked: testFileLocked } : {}),
                  })
                : waitForStable(entry.path, {
                    stabilityMs: config.agent.watcher.stabilityMs,
                    pollIntervalMs: config.agent.watcher.pollIntervalMs,
                    timeoutMs: config.agent.watcher.stabilityTimeoutMs,
                    ...(waitOptions.signal ? { signal: waitOptions.signal } : {}),
                    ...(process.platform === "win32" ? { checkLocked: testFileLocked } : {}),
                  }),
            describeEntry: (entry, source, stable) =>
              describeEntry(adapterFor(source), entry.path, {
                mtimeMs: stable.mtimeMs,
                size: stable.size,
              }),
          },
          onDiscovered: (summary) => {
            if (options.json) return;
            const adapter = adapterFor(summary.source);
            console.log(
              `Scanning ${summary.total} entry(s) (${summary.filesCount} file(s), ${summary.directoriesCount} folder(s)) up to ${summary.remainingDepth} level(s) below ${summary.dir}`,
            );
            console.log(
              `  source: ${summary.source.id} (${adapter.id})  concurrency: ${summary.concurrency}`,
            );
            if (summary.truncated) {
              console.log(
                `  ! stopped at --max-files ${summary.maxFiles}; rerun with a higher limit if needed`,
              );
            }
            if (summary.skippedSymlinks > 0) {
              console.log(`  ! skipped ${summary.skippedSymlinks} symlink(s); links are never followed`);
            }
            for (const error of summary.errors.slice(0, 5)) {
              console.log(`  ! unreadable ${error.path}: ${error.message}`);
            }
          },
          onProgress: ({ completed, total, outcome }) => {
            if (options.json) return;
            console.log(`\n[${completed}/${total}] ${outcome.file}`);
            if (outcome.result) printPipelineResult(outcome.result);
            else if (outcome.status === "failed") console.log(`FAIL  ${outcome.error}`);
            else console.log(`SKIP  ${outcome.reason ?? outcome.status}`);
          },
        });
      } finally {
        closeWindowsHelper();
        await runtime.close();
      }

      output(
        {
          dir: report.dir,
          sourceId: report.sourceId,
          total: report.total,
          counts: report.counts,
          results: report.results,
        },
        options.json ?? false,
        () => {
          console.log(
            `\nSummary: ${report.counts.applied} applied, ${report.counts.planned} planned, ${report.counts.skipped} skipped, ${report.counts.failed} failed.`,
          );
        },
      );
      if (report.counts.failed > 0) process.exitCode = 1;
    },
  );

const sources = program.command("sources").description("inspect configured L1/L2 sources");

sources
  .command("list")
  .description("list every configured source, its strategy and whether its root exists")
  .action(async (_local, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const items = await Promise.all(
      config.sources.sources.map(async (source) => {
        let rootStatus: "ok" | "missing" | "not-directory" | "error" = "ok";
        let error: string | undefined;
        try {
          const info = await stat(source.root);
          if (!info.isDirectory()) rootStatus = "not-directory";
        } catch (cause) {
          rootStatus = "missing";
          error = cause instanceof Error ? cause.message : String(cause);
        }
        return {
          id: source.id,
          kind: source.kind,
          adapter: source.adapter,
          software: inferSoftware(source) ?? source.id,
          enabled: source.enabled,
          role: source.role,
          strategy: source.strategy,
          lifecycle: source.lifecycle,
          root: source.root,
          maxDepth: source.maxDepth,
          cacheEligible: source.kind === "l2",
          rootStatus,
          ...(error ? { error } : {}),
        };
      }),
    );
    const enabled = items.filter((item) => item.enabled).length;
    output({ count: items.length, enabled, sources: items }, options.json ?? false, () => {
      console.log(`Sources: ${items.length} configured, ${enabled} enabled`);
      for (const item of items) {
        console.log(
          `  [${item.enabled ? "on" : "off"}] ${item.id}  ${item.kind}/${item.adapter}  role=${item.role}  ${item.strategy}  depth=${item.maxDepth}  ${item.root}  (${item.rootStatus})`,
        );
        if (item.kind === "l2") {
          console.log(
            `       software=${item.software}  cache-audit=yes${item.enabled ? "" : "  (explicit --source still works)"}`,
          );
        }
      }
    });
  });

sources
  .command("enable <sourceId>")
  .description("enable a configured source in config/sources.yaml")
  .action(async (sourceId: string, _local: Record<string, never>, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const updated = await updateSourceConfig(config.configDir, sourceId, { enabled: true });
    const expandedRoot = expandUserPath(updated.source.root);
    output(
      { file: updated.file, sourceId: updated.source.id, enabled: true, root: expandedRoot },
      options.json ?? false,
      () => {
        console.log(`Enabled source ${updated.source.id} -> ${expandedRoot}`);
        console.log("If `pifv watch` is running, it will reload sources.yaml automatically.");
      },
    );
  });

sources
  .command("disable <sourceId>")
  .description("disable a configured source in config/sources.yaml")
  .action(async (sourceId: string, _local: Record<string, never>, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const updated = await updateSourceConfig(config.configDir, sourceId, { enabled: false });
    const expandedRoot = expandUserPath(updated.source.root);
    output(
      { file: updated.file, sourceId: updated.source.id, enabled: false, root: expandedRoot },
      options.json ?? false,
      () => {
        console.log(`Disabled source ${updated.source.id} (${expandedRoot})`);
      },
    );
  });

sources
  .command("enable-downloads")
  .description("enable real ~/Downloads watching (l1-user-downloads) after verifying the folder exists")
  .option("--root <dir>", "override the downloads path instead of ~/Downloads")
  .action(async (local: { root?: string }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const existing = config.sources.sources.find((entry) => entry.id === "l1-user-downloads");
    const targetRaw = local.root ?? existing?.root ?? "~/Downloads";
    const resolvedRoot = expandUserPath(targetRaw);
    const info = await stat(resolvedRoot).catch(() => undefined);
    if (!info || !info.isDirectory()) {
      throw new Error(`Downloads directory does not exist: ${resolvedRoot}`);
    }

    const updated = existing
      ? await updateSourceConfig(config.configDir, "l1-user-downloads", {
          enabled: true,
          ...(local.root ? { root: local.root } : {}),
        })
      : await upsertSourceConfig(config.configDir, {
          id: "l1-user-downloads",
          kind: "l1",
          enabled: true,
          adapter: "generic-download",
          root: targetRaw,
          strategy: "move",
          role: "asset",
          maxDepth: 0,
        });

    output(
      { file: updated.file, sourceId: updated.source.id, enabled: true, root: resolvedRoot },
      options.json ?? false,
      () => {
        console.log(`Enabled l1-user-downloads -> ${resolvedRoot}`);
        console.log("  strategy: move (top-level entries + webpage companion bundles)");
        console.log("  Run `pifv watch` (or keep running `watch`) to start organizing downloads.");
      },
    );
  });

const cache = program
  .command("cache")
  .description("audit, quarantine and stage reversible, observed L2 cache cleanup");

cache
  .command("audit")
  .description("scan enabled L2 caches, aggregate by software/subtype and build a cleanup manifest")
  .option("--source <id>", "audit one configured L2 source (repeatable; may be disabled)", collectOption, [])
  .option("--subtype <name>", "limit manifest candidates to one subtype (repeatable)", collectOption, [])
  .option("--include-entries", "include per-file entries in the JSON output", false)
  .option(
    "--max-manifest <n>",
    "manifest entries returned (default 100)",
    (value: string) => Number.parseInt(value, 10),
    100,
  )
  .option("--threshold-bytes <n>", "override the bloat threshold for this audit", (value: string) =>
    Number.parseInt(value, 10),
  )
  .option("--scan-limit <n>", "override the maximum files scanned", (value: string) =>
    Number.parseInt(value, 10),
  )
  .action(
    async (
      local: {
        source: string[];
        subtype: string[];
        includeEntries: boolean;
        maxManifest: number;
        thresholdBytes?: number;
        scanLimit?: number;
      },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      const subtypes = parseCacheSubtypes(local.subtype);
      try {
        const report = await runtime.cache.audit({
          ...(local.source.length > 0 ? { sourceIds: local.source } : {}),
          ...(subtypes ? { subtypes } : {}),
          ...(local.includeEntries ? { includeEntries: true } : {}),
          ...(Number.isFinite(local.maxManifest) ? { maxManifestEntries: local.maxManifest } : {}),
          ...(local.thresholdBytes !== undefined ? { bloatThresholdBytes: local.thresholdBytes } : {}),
          ...(local.scanLimit !== undefined ? { maxScanFiles: local.scanLimit } : {}),
        });
        output(report, options.json ?? false, () => formatCacheAudit(report, local.includeEntries));
      } finally {
        await runtime.close();
      }
    },
  );

cache
  .command("stage")
  .description("move safe cold candidates into _Trash/cache-observation/<txId>/")
  .option("--dry-run", "show the candidate list without touching files or the ledger", false)
  .option("--source <id>", "stage one configured L2 source (repeatable; may be disabled)", collectOption, [])
  .option("--subtype <name>", "limit staging to one subtype (repeatable)", collectOption, [])
  .option("--max-files <n>", "maximum files in this observation", (value: string) =>
    Number.parseInt(value, 10),
  )
  .option("--max-bytes <n>", "maximum bytes in this observation", (value: string) =>
    Number.parseInt(value, 10),
  )
  .option("--threshold-bytes <n>", "override the bloat threshold used for the report", (value: string) =>
    Number.parseInt(value, 10),
  )
  .action(
    async (
      local: {
        dryRun: boolean;
        source: string[];
        subtype: string[];
        maxFiles?: number;
        maxBytes?: number;
        thresholdBytes?: number;
      },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      const subtypes = parseCacheSubtypes(local.subtype);
      try {
        const result = await runtime.cache.stage({
          dryRun: local.dryRun,
          ...(local.source.length > 0 ? { sourceIds: local.source } : {}),
          ...(subtypes ? { subtypes } : {}),
          ...(local.maxFiles !== undefined ? { maxFiles: local.maxFiles } : {}),
          ...(local.maxBytes !== undefined ? { maxBytes: local.maxBytes } : {}),
          ...(local.thresholdBytes !== undefined ? { bloatThresholdBytes: local.thresholdBytes } : {}),
        });
        output(result, options.json ?? false, () => formatCacheStage(result));
        if (result.failures.length > 0) process.exitCode = 1;
      } finally {
        await runtime.close();
      }
    },
  );

cache
  .command("status")
  .description("list cache observations, due dates and restored/released history")
  .option("--limit <n>", "maximum observations", (value: string) => Number.parseInt(value, 10), 50)
  .action(async (local: { limit: number }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const status = await runtime.cache.status({ limit: local.limit });
      output(status, options.json ?? false, () => formatCacheStatus(status));
    } finally {
      await runtime.close();
    }
  });

cache
  .command("release <txId>")
  .description("permanently release an expired observation after explicit confirmation")
  .option(
    "--confirm",
    "confirm that the host software has been checked and the staged files may be deleted",
    false,
  )
  .action(async (txId: string, local: { confirm: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const result = await runtime.cache.release(txId, { confirm: local.confirm });
      output(result, options.json ?? false, () => {
        console.log(`Released ${result.record.txId}`);
        console.log(`  files: ${result.releasedFiles}, bytes: ${formatBytes(result.releasedBytes)}`);
        console.log(`  removed: ${result.observationDir}`);
        console.log("  ledger: status=released");
      });
    } finally {
      await runtime.close();
    }
  });

cache
  .command("quarantine <file>")
  .description("SHA-256 verify one confirmed cache file and move it into the observation trash")
  .option("--reason <text>", "why this file is being quarantined")
  .option("--dry-run", "show the destination without touching files or the ledger", false)
  .action(async (file: string, local: { reason?: string; dryRun: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const sourcePath = path.resolve(file);
    const source = config.sources.sources
      .filter((entry) => entry.enabled && entry.kind === "l2" && isInsideRoot(entry.root, sourcePath))
      .sort((a, b) => path.resolve(b.root).length - path.resolve(a.root).length)[0];
    if (!source) {
      throw new Error(`cache quarantine only accepts a file inside an enabled L2 source: ${sourcePath}`);
    }
    const adapter = createAdapter(source);
    const classification = adapter.classifyEntry(sourcePath);
    if (classification.kind !== "cache") {
      throw new Error(
        `${sourcePath} is classified as ${classification.kind} (${classification.reason}); cache quarantine is only for cache entries`,
      );
    }
    const info = await stat(sourcePath);
    if (!info.isFile()) throw new Error(`Not a regular file: ${sourcePath}`);
    const sourceContext = await describeEntry(adapter, sourcePath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
    });
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const policy = config.agent.cacheGovernance;
      const observationDays = source.cacheGovernance?.softDeleteObservationDays ?? policy.observationDays;
      const result = await runtime.executor.quarantineCacheFile({
        sourcePath,
        confirmed: true,
        sourceId: source.id,
        adapterId: adapter.id,
        sourceContext,
        reason: local.reason ?? "explicit cache quarantine",
        observationDays,
        observationDirName: policy.observationDir,
        expectedSize: info.size,
        sourceMtimeMs: info.mtimeMs,
        dryRun: local.dryRun,
      });
      output(result, options.json ?? false, () => {
        console.log(`${result.dryRun ? "PLAN (dry-run)" : "QUARANTINED"}  ${sourcePath}`);
        console.log(`  source: ${source.id} (${adapter.id}/${classification.reason})`);
        console.log(`  trash:  ${result.trashPath}`);
        console.log(`  sha256: ${result.hash}`);
        console.log(`  transaction: ${result.record.txId}`);
        console.log(`  restore until: ${new Date(result.releaseAfter).toISOString()}`);
        console.log(`  undo with: pifv undo ${result.record.txId} --reason "..."`);
      });
    } finally {
      await runtime.close();
    }
  });

const l2 = program.command("l2").description("L2 cache rehearsal and diagnostics");

l2.command("init-fixtures")
  .description("create a safe WeChat-shaped cache fixture below <sandbox>/_Fixtures")
  .option("--target <name>", "fixture directory below _Fixtures", "wechat")
  .option("--force", "remove and recreate the fixture directory", false)
  .action(async (local: { target: string; force: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const result = await createL2Fixtures({
      sandboxRoot: config.agent.sandbox.root,
      target: local.target,
      ...(local.force ? { force: true } : {}),
    });
    const match = config.sources.sources.find(
      (source) =>
        source.kind === "l2" &&
        (process.platform === "win32"
          ? path.resolve(source.root).toLowerCase() === path.resolve(result.root).toLowerCase()
          : path.resolve(source.root) === path.resolve(result.root)),
    );
    const auditCommand = match
      ? `pifv cache audit --source ${match.id} --include-entries`
      : "pifv cache audit --include-entries";
    const stageCommand = match
      ? `pifv cache stage --source ${match.id} --dry-run`
      : "pifv cache stage --dry-run";
    output(
      {
        ...result,
        sourceId: match?.id,
        auditCommand,
        stageCommand,
      },
      options.json ?? false,
      () => {
        console.log(`Created ${result.files.length} fixture file(s) in ${result.root}`);
        console.log(
          `  hot=${result.hotFiles.length} cold=${result.coldFiles.length} protected=${result.protectedFiles.length}`,
        );
        console.log("Nothing outside this fixture directory was touched.");
        console.log(`\nAudit the rehearsal tree:\n  ${auditCommand}`);
        console.log(`Dry-run the staged cleanup:\n  ${stageCommand}`);
        if (!match) {
          console.log("No configured L2 source points at this directory; add one in config/sources.yaml.");
        }
      },
    );
  });

program
  .command("copilot [piArgs...]")
  .description("launch pi in the PiFileVault repo with the L3 extension and skills preloaded")
  .option("--print <prompt>", "run one prompt in pi print mode instead of an interactive session")
  .option("--no-approve", "do not trust project-local .pi resources for this run")
  .option("--dev", "unlock repository source editing (sets PIFV_GUARD_STRICT=0)", false)
  .option(
    "--skill <path>",
    "extra skill file or directory (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option("--dry-run", "print the launch command without starting pi", false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(
    async (
      piArgs: string[],
      local: { print?: string; approve: boolean; dev: boolean; skill: string[]; dryRun: boolean },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const launch = buildCopilotLaunch({
        config,
        approve: local.approve,
        ...(local.dev ? { dev: true } : {}),
        ...(local.print ? { print: local.print } : {}),
        ...(piArgs.length > 0 ? { piArgs } : {}),
        ...(local.skill.length > 0 ? { extraSkills: local.skill } : {}),
      });

      if (local.dryRun) {
        output(
          {
            command: launch.command,
            args: launch.args,
            cwd: launch.cwd,
            env: {
              PIFV_CONFIG_DIR: launch.env.PIFV_CONFIG_DIR,
              PIFV_SANDBOX_ROOT: launch.env.PIFV_SANDBOX_ROOT,
              PIFV_DB_PATH: launch.env.PIFV_DB_PATH,
              PIFV_ROUTER: launch.env.PIFV_ROUTER,
              PIFV_GUARD_STRICT: launch.env.PIFV_GUARD_STRICT,
              PIFV_COPILOT_DEV: launch.env.PIFV_COPILOT_DEV,
            },
          },
          options.json ?? false,
          () => {
            console.log(`cwd: ${launch.cwd}`);
            console.log(`mode: ${local.dev ? "dev (PIFV_GUARD_STRICT=0)" : "safe (PIFV_GUARD_STRICT=1)"}`);
            console.log(launch.display);
          },
        );
        return;
      }

      console.log(`Launching pi with the PiFileVault extension (${config.repoRoot})`);
      const code = await runCopilot(launch);
      if (code !== 0) process.exitCode = code;
    },
  );

program
  .command("undo [txId]")
  .description("restore a transaction (or the most recent applied one) and record negative feedback")
  .option("--last", "undo the most recent applied transaction", false)
  .option("--reason <text>", "why the routing decision was wrong; stored with the feedback event")
  .action(async (txId: string | undefined, local: { last: boolean; reason?: string }, command: Command) => {
    const options = asGlobal(command);
    if (Boolean(txId) === local.last) {
      throw new Error("Pass either a transaction id or --last, not both/neither.");
    }
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const result = local.last
        ? await runtime.executor.undoLast({ ...(local.reason ? { reason: local.reason } : {}) })
        : await runtime.executor.undo(txId as string, {
            ...(local.reason ? { reason: local.reason } : {}),
          });
      const promoted = await runtime.learning.promote().catch((error: unknown) => {
        console.error(`[learning] rule promotion failed: ${describeError(error)}`);
        return [];
      });
      output({ ...result, promoted }, options.json ?? false, () => {
        console.log(`Undone: ${result.record.txId}`);
        for (const restored of result.restored) console.log(`  restored ${restored}`);
        for (const trashed of result.trashed) console.log(`  moved copy to trash ${trashed}`);
        if (!result.restored.length && !result.trashed.length)
          console.log("  no filesystem changes were required");
        console.log(`  recorded ${result.feedback.length} negative feedback event(s)`);
        if (local.reason) console.log(`  reason: ${local.reason}`);
        printPromoted(promoted);
      });
    } finally {
      await runtime.close();
    }
  });

const review = program.command("review").description("inspect and resolve files parked in _Review");

review
  .command("list")
  .description("list review transactions that have not been approved, moved or undone")
  .option("--limit <n>", "maximum number of items", (value: string) => Number.parseInt(value, 10), 20)
  .action(async (local: { limit: number }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const items = await runtime.review.list(local.limit);
      output(items, options.json ?? false, () => {
        if (items.length === 0) {
          console.log("Review queue is empty.");
          return;
        }
        console.log(`${items.length} pending review item(s):`);
        const dirCounts = new Map<string, number>();
        for (const item of items) {
          const confidence = item.confidence !== undefined ? ` confidence=${item.confidence.toFixed(2)}` : "";
          console.log(`  ${item.txId}  ${formatTime(item.createdAt)}${confidence}`);
          console.log(`    file: ${item.currentPath}${item.exists ? "" : "  (missing!)"}`);
          console.log(`    original: ${item.originalName}`);
          if (item.suggestedName) console.log(`    suggested-name: ${item.suggestedName}`);
          if (item.suggestedDir) {
            console.log(`    suggested: ${item.suggestedDir}`);
            if (item.exists) {
              dirCounts.set(item.suggestedDir, (dirCounts.get(item.suggestedDir) ?? 0) + 1);
            }
          }
          if (item.notes) console.log(`    reasons: ${item.notes}`);
        }
        const batchGroups = [...dirCounts.entries()].filter(([, count]) => count >= 2);
        if (batchGroups.length > 0) {
          console.log("\nBatch suggestions (approve with `pifv review approve --dir <path>`):");
          for (const [dir, count] of batchGroups) {
            console.log(`  ${count} item(s) -> ${dir}`);
          }
        }
      });
    } finally {
      await runtime.close();
    }
  });

review
  .command("approve [txIds...]")
  .description("accept suggested destinations (one/many txIds or all matching --dir) and move out of _Review")
  .option(
    "--dir <suggestedDir>",
    "batch-approve all pending items sharing this suggested Workspace/... directory",
  )
  .option("--name <fileName>", "set destination filename (keeping original extension for files)")
  .option("--restore-name", "keep/restore originalName instead of any suggestedName", false)
  .option("--reason <text>", "optional note stored with the feedback event")
  .action(
    async (
      txIds: string[] = [],
      local: { dir?: string; name?: string; restoreName: boolean; reason?: string },
      command: Command,
    ) => {
      const options = asGlobal(command);
      if (!local.dir && txIds.length === 0) {
        throw new Error("Pass at least one txId or --dir <suggestedDir>.");
      }
      if (local.dir && txIds.length > 0) {
        throw new Error("Pass either txIds or --dir <suggestedDir>, not both.");
      }
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      try {
        if (local.dir) {
          const batch = await runtime.review.approveBySuggestedDir(local.dir, {
            ...(local.name ? { targetName: local.name } : {}),
            ...(local.restoreName ? { restoreName: true } : {}),
            ...(local.reason ? { reason: local.reason } : {}),
          });
          output(batch, options.json ?? false, () => {
            console.log(
              `Batch approve for ${batch.suggestedDir}: ${batch.resolved.length}/${batch.matched} resolved.`,
            );
            for (const res of batch.resolved) {
              console.log(`  Resolved ${res.originalTxId} -> ${res.targetPath}`);
              printPromoted(res.promoted);
            }
            for (const fail of batch.failures) {
              console.log(`  ! Failed ${fail.txId}: ${fail.error}`);
            }
          });
          if (batch.failures.length > 0) process.exitCode = 1;
          return;
        }

        const [singleTxId] = txIds;
        if (txIds.length === 1 && singleTxId) {
          const result = await runtime.review.resolve(singleTxId, {
            approve: true,
            ...(local.name ? { targetName: local.name } : {}),
            ...(local.restoreName ? { restoreName: true } : {}),
            ...(local.reason ? { reason: local.reason } : {}),
          });
          output(result, options.json ?? false, () => {
            console.log(`Resolved ${result.originalTxId} (${result.resolution})`);
            console.log(`  target: ${result.targetPath}`);
            if (result.txId) console.log(`  transaction: ${result.txId}`);
            if (result.promotionError) console.log(`  ! rule promotion failed: ${result.promotionError}`);
            printPromoted(result.promoted);
          });
          return;
        }

        const resolved: ReviewResolution[] = [];
        const failures: Array<{ txId: string; error: string }> = [];
        for (const txId of txIds) {
          try {
            resolved.push(
              await runtime.review.resolve(txId, {
                approve: true,
                ...(local.name ? { targetName: local.name } : {}),
                ...(local.restoreName ? { restoreName: true } : {}),
                ...(local.reason ? { reason: local.reason } : {}),
              }),
            );
          } catch (error) {
            failures.push({ txId, error: error instanceof Error ? error.message : String(error) });
          }
        }
        output({ resolved, failures }, options.json ?? false, () => {
          for (const res of resolved) {
            console.log(`Resolved ${res.originalTxId} -> ${res.targetPath}`);
            printPromoted(res.promoted);
          }
          for (const fail of failures) {
            console.log(`! Failed ${fail.txId}: ${fail.error}`);
          }
        });
        if (failures.length > 0) process.exitCode = 1;
      } finally {
        await runtime.close();
      }
    },
  );

review
  .command("move <txId>")
  .description("move a review file to a Workspace/... directory and learn from the correction")
  .requiredOption("--to <dir>", "relative destination directory, for example Workspace/Finance")
  .option("--name <fileName>", "set destination filename (keeping original extension for files)")
  .option("--restore-name", "keep/restore originalName when moving out of _Review", false)
  .option("--reason <text>", "why this destination is correct; stored with the feedback event")
  .action(
    async (
      txId: string,
      local: { to: string; name?: string; restoreName: boolean; reason?: string },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      try {
        const result = await runtime.review.resolve(txId, {
          toDir: local.to,
          ...(local.name ? { targetName: local.name } : {}),
          ...(local.restoreName ? { restoreName: true } : {}),
          ...(local.reason ? { reason: local.reason } : {}),
        });
        output(result, options.json ?? false, () => {
          console.log(`Resolved ${result.originalTxId} (${result.resolution})`);
          console.log(`  target: ${result.targetPath}`);
          if (result.txId) console.log(`  transaction: ${result.txId}`);
          if (local.reason) console.log(`  reason: ${local.reason}`);
          if (result.promotionError) console.log(`  ! rule promotion failed: ${result.promotionError}`);
          printPromoted(result.promoted);
        });
      } finally {
        await runtime.close();
      }
    },
  );

program
  .command("reconcile")
  .description(
    "reconcile manual Explorer moves from _Review or inside Workspace with the ledger and feedback log",
  )
  .option("--dry-run", "report manual moves without updating the ledger or promoting rules", false)
  .action(async (local: { dryRun: boolean }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const report = await runtime.reconciler.reconcile({
        dryRun: local.dryRun || config.agent.dryRun,
      });
      output(report, options.json ?? false, () => {
        if (report.changes.length === 0) {
          console.log("Workspace and _Review are in sync with the ledger.");
          return;
        }
        console.log(`Reconciled ${report.changes.length} change(s):`);
        for (const change of report.changes) {
          console.log(`  [${change.kind}] ${change.from}${change.to ? ` -> ${change.to}` : ""}`);
        }
        printPromoted(report.promoted);
      });
    } finally {
      await runtime.close();
    }
  });

const rules = program.command("rules").description("mine, replay and promote Tier-1 rule proposals");

rules
  .command("analyze")
  .description("find repeated corrections and Tier-2 decisions worth a Tier-1 rule")
  .option("--threshold <n>", "minimum samples", (value: string) => Number.parseInt(value, 10))
  .option(
    "--limit <n>",
    "historical samples to inspect",
    (value: string) => Number.parseInt(value, 10),
    2_000,
  )
  .option("--write", "append safe candidates to rules.proposed.yaml", false)
  .option("--include-broad", "also propose extension-only candidates for ambiguous formats", false)
  .action(
    async (
      local: { threshold?: number; limit: number; write: boolean; includeBroad: boolean },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      try {
        const analysis = await runtime.evolution.analyze({
          ...(local.threshold !== undefined ? { minSamples: local.threshold } : {}),
          sampleLimit: local.limit,
        });
        const written = local.write
          ? await runtime.evolution.writeCandidates(analysis.candidates, {
              includeBroad: local.includeBroad,
            })
          : undefined;
        output({ analysis, written }, options.json ?? false, () => {
          printPatternAnalysis(analysis);
          if (written) {
            console.log(`\nWrote ${written.written.length} proposal(s) to rules.proposed.yaml.`);
            for (const entry of written.written) console.log(`  ${entry.ruleId}`);
            for (const skipped of written.skipped) console.log(`  SKIP ${skipped.ruleId}: ${skipped.reason}`);
          } else {
            console.log("\nRead-only analysis. Pass --write to append safe proposals.");
          }
        });
      } finally {
        await runtime.close();
      }
    },
  );

rules
  .command("test")
  .description("replay active rules + rules.proposed.yaml against historical ledger decisions")
  .option("--limit <n>", "historical samples to replay", (value: string) => Number.parseInt(value, 10), 1_000)
  .action(async (local: { limit: number }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const report = await runtime.evolution.replay({ sampleLimit: local.limit });
      output(report, options.json ?? false, () => printRuleReplay(report));
    } finally {
      await runtime.close();
    }
  });

rules
  .command("promote")
  .description("validate and atomically merge rules.proposed.yaml into rules.yaml")
  .option("--id <id...>", "only promote the given proposal id(s)")
  .option("--allow-conflicts", "merge even when replay shows an active rule shadowing a proposal", false)
  .option("--prepend", "insert promoted rules at the start of rules.yaml", false)
  .option("--before <ruleId>", "insert promoted rules immediately before the given rule id")
  .option("--dry-run", "validate and replay without writing", false)
  .option("--limit <n>", "historical samples to replay", (value: string) => Number.parseInt(value, 10), 1_000)
  .action(
    async (
      local: {
        id?: string[];
        allowConflicts: boolean;
        prepend: boolean;
        before?: string;
        dryRun: boolean;
        limit: number;
      },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      try {
        const result = await runtime.evolution.promote({
          ...(local.id ? { ids: local.id } : {}),
          ...(local.allowConflicts ? { allowConflicts: true } : {}),
          ...(local.prepend ? { position: "prepend" as const } : {}),
          ...(local.before ? { beforeRuleId: local.before } : {}),
          ...(local.dryRun ? { dryRun: true } : {}),
          sampleLimit: local.limit,
        });
        output(result, options.json ?? false, () => {
          printRuleReplay(result.replay);
          console.log(
            `\n${result.merge.dryRun ? "Would promote" : "Promoted"} ${result.merge.promoted.length} rule(s) into ${result.merge.file}.`,
          );
          console.log(`${result.merge.remaining.length} proposal(s) remain.`);
          if (result.merge.alreadyActive.length) {
            console.log(`Already active and cleaned up: ${result.merge.alreadyActive.join(", ")}`);
          }
        });
      } finally {
        await runtime.close();
      }
    },
  );

const skills = program
  .command("skills")
  .description("discover, validate and scaffold L3 skills under extensions/skills");

skills
  .command("list")
  .description("list skills pi can auto-discover from extensions/skills")
  .action(async (_local, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const root = defaultSkillsRoot(config.repoRoot);
    const found = await discoverSkills(root);
    output({ root, skills: found }, options.json ?? false, () => {
      console.log(`Skills root: ${root}`);
      if (found.length === 0) {
        console.log("(no skills yet)");
        return;
      }
      for (const skill of found) console.log(`  ${skill.id}  ${skill.skillFile}`);
    });
  });

skills
  .command("validate <dir>")
  .description("check frontmatter and the fs-guard safety contract of one skill")
  .action(async (dir: string, _local: Record<string, never>, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const target = path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(process.cwd(), dir);
    const root = defaultSkillsRoot(config.repoRoot);
    if (!isInsideRoot(root, target)) {
      throw new Error(`Skills live under ${root}; refused to validate ${target}`);
    }
    const result = await validateSkillDirectory(target);
    output(result, options.json ?? false, () => printSkillValidation(result));
    if (!result.valid) process.exitCode = 1;
  });

skills
  .command("scaffold <id>")
  .description("create extensions/skills/<id>/SKILL.md with the safety contract")
  .requiredOption("--description <text>", "what the skill does and when it applies")
  .option("--title <text>", "Markdown heading")
  .action(async (id: string, local: { description: string; title?: string }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const result = await scaffoldSkill(defaultSkillsRoot(config.repoRoot), id, {
      description: local.description,
      ...(local.title ? { title: local.title } : {}),
    });
    output(result, options.json ?? false, () => {
      console.log(`Created skill ${id} at ${result.skillDir}`);
      for (const entry of result.created) console.log(`  ${entry}`);
      console.log("Run /reload inside pi to load it.");
    });
  });

program
  .command("status")
  .description("show configuration, enabled sources and recent ledger activity")
  .action(async (_local, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const ledger = await Ledger.open(config.paths.database, config.agent.database.driver);
    try {
      const snapshot = {
        repoRoot: config.repoRoot,
        configDir: config.configDir,
        sandboxRoot: config.agent.sandbox.root,
        allowedRoots: config.agent.sandbox.allowedRoots,
        dryRun: config.agent.dryRun,
        confidenceThreshold: config.agent.confidenceThreshold,
        directoryGovernance: config.agent.directoryGovernance,
        router: config.agent.router.mode,
        learning: config.agent.learning,
        database: config.paths.database,
        driver: ledger.driver,
        stats: ledger.stats(),
        observability: ledger.observabilityStats(),
        queue: ledger.queueStats(),
        sources: config.sources.sources.map((source) => ({
          id: source.id,
          kind: source.kind,
          adapter: source.adapter,
          enabled: source.enabled,
          strategy: source.strategy,
          root: source.root,
        })),
        recentTransactions: ledger.listRecentTransactions(5),
        recentFiles: ledger.searchFiles({ limit: 5 }),
      };

      output(snapshot, options.json ?? false, () => {
        console.log(`Repo:      ${snapshot.repoRoot}`);
        console.log(`Sandbox:   ${snapshot.sandboxRoot}`);
        console.log(`Dry run:   ${snapshot.dryRun}`);
        console.log(`Threshold: ${snapshot.confidenceThreshold}`);
        console.log(`Router:    ${snapshot.router}`);
        console.log(
          `New dirs:  ${
            snapshot.directoryGovernance.requireConfirmationForNewDirs
              ? "confirm in _Review"
              : `auto >= ${snapshot.directoryGovernance.newDirConfidenceThreshold}`
          }  maxDepth=${snapshot.directoryGovernance.maxDepth}`,
        );
        console.log(
          `Learning:  ${snapshot.learning.enabled ? "on" : "off"}  recall=${snapshot.learning.feedbackRecallLimit}  promotionThreshold=${snapshot.learning.promotionThreshold}`,
        );
        console.log(`Ledger:    ${snapshot.database} (${snapshot.driver})`);
        console.log(
          `Files: ${snapshot.stats.files}  transactions: ${snapshot.stats.appliedTransactions} applied, ${snapshot.stats.undoneTransactions} undone`,
        );
        console.log(
          `Feedback: ${snapshot.stats.feedback} event(s), ${snapshot.stats.preferences} learned preference(s)`,
        );
        const obs = snapshot.observability;
        console.log(
          `Tiers:     tier0=${obs.tierCounts.tier0} tier1=${obs.tierCounts.tier1} tier1.5=${obs.tierCounts.tier1_5} tier2=${obs.tierCounts.tier2}  interception=${(obs.tier1InterceptionRate * 100).toFixed(1)}%`,
        );
        console.log(
          `LLM Cost:  $${obs.totalCostUsd.toFixed(4)}  tokens=${obs.totalTokens.input + obs.totalTokens.output} (in=${obs.totalTokens.input}, out=${obs.totalTokens.output}, cacheRead=${obs.totalTokens.cacheRead})  avgLatency=${obs.avgLatencyMs.toFixed(0)}ms`,
        );
        if (obs.topCostBuckets.length > 0) {
          console.log("Top Tier-2 cost targets:");
          for (const bucket of obs.topCostBuckets.slice(0, 5)) {
            console.log(
              `  ${bucket.targetDir || "(unassigned)"}  tx=${bucket.count}  tokens=${bucket.totalTokens}  cost=$${bucket.costUsd.toFixed(4)}`,
            );
          }
        }
        console.log(
          `Queue: ${snapshot.queue.pending} pending, ${snapshot.queue.done} done, ${snapshot.queue.failed} failed`,
        );
        console.log("Sources:");
        for (const source of snapshot.sources) {
          console.log(
            `  ${source.enabled ? "[on] " : "[off]"} ${source.id} (${source.kind}/${source.adapter}, ${source.strategy}) -> ${source.root}`,
          );
        }
        console.log("Recent transactions:");
        if (snapshot.recentTransactions.length === 0) console.log("  (none)");
        for (const record of snapshot.recentTransactions) {
          const target =
            record.operations.find((operation) => operation.dstPath)?.dstPath ??
            record.operations[0]?.srcPath;
          console.log(
            `  ${record.txId}  ${record.status.padEnd(8)} ${formatTime(record.createdAt)}  ${target ?? ""}`,
          );
        }
        console.log("Recent files:");
        if (snapshot.recentFiles.length === 0) console.log("  (none)");
        for (const file of snapshot.recentFiles) {
          console.log(`  ${file.ext.padEnd(10)} ${file.path}`);
        }
      });
    } finally {
      ledger.close();
    }
  });

program
  .command("serve")
  .description("start the local HTTP + SSE API for an independent web frontend")
  .option("--host <addr>", "bind address (default loopback)")
  .option("--port <n>", "HTTP port", "4317")
  .option("--token <secret>", "bearer token (defaults to PIFV_API_TOKEN or a generated token)")
  .option("--no-auth", "disable bearer auth for local debugging only")
  .option("--allow-non-loopback", "allow binding and Host headers outside loopback", false)
  .option("--cors-origin <origin>", "allowed CORS origin (repeatable)", collectOption, [])
  .option("--watch", "start the file watcher immediately", false)
  .option("--dry-run", "run watcher/scans without writing", false)
  .action(
    async (
      local: {
        host?: string;
        port: string;
        token?: string;
        auth: boolean;
        allowNonLoopback: boolean;
        corsOrigin: string[];
        watch: boolean;
        dryRun: boolean;
      },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const token = local.token ?? process.env.PIFV_API_TOKEN;
      const host = await createServerHost({
        config,
        routerMode: routerMode(options.router, config),
        ...(token ? { token } : {}),
        noAuth: !local.auth,
        overrides: {
          ...(options.root ? { sandboxRoot: options.root } : {}),
          ...(options.db ? { databasePath: options.db } : {}),
          ...(options.router ? { routerMode: routerMode(options.router, config) } : {}),
        },
      });
      const running = await startServer({
        host,
        hostname: local.host ?? "127.0.0.1",
        port: Number.parseInt(local.port, 10),
        allowNonLoopback: local.allowNonLoopback,
        ...(local.corsOrigin.length > 0 ? { corsOrigins: local.corsOrigin } : {}),
      });

      const address = `http://${running.hostname}:${running.port}`;
      console.log(`PiFileVault API: ${address}`);
      console.log(`OpenAPI:         ${address}/api/v1/openapi.json`);
      console.log(`Health:          ${address}/api/v1/health`);
      if (!local.auth) {
        console.log("Auth:            DISABLED (--no-auth)");
      } else if (token) {
        console.log("Auth:            bearer token configured");
      } else {
        console.log(`Auth:            bearer token ${host.auth.token}`);
      }
      if (local.watch) {
        const status = await host.watcher.start({ dryRun: local.dryRun });
        console.log(`Watcher:         on (${status.watchedRoots.join(", ") || "no roots"})`);
      }

      let closing = false;
      const shutdown = async (signal: string): Promise<void> => {
        if (closing) return;
        closing = true;
        console.log(`\n[serve] ${signal} received; shutting down`);
        await new Promise<void>((resolve) => running.server.close(() => resolve()));
        await host.close();
        process.exitCode = 0;
      };
      process.once("SIGINT", () => void shutdown("SIGINT"));
      process.once("SIGTERM", () => void shutdown("SIGTERM"));
    },
  );

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(`pifv: ${describeError(error)}`);
  if (process.env.PIFV_DEBUG) console.error(error);
  process.exitCode = 1;
});
