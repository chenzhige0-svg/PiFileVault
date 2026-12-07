#!/usr/bin/env node
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import type { RouterMode } from "@pifv/shared";
import {
  defaultSkillsRoot,
  discoverSkills,
  isInsideRoot,
  loadProjectConfig,
  mapConcurrent,
  sandboxPaths,
  scaffoldSkill,
  validateSkillDirectory,
  type LoadedConfig,
  type SkillValidationResult,
} from "@pifv/shared";
import { FsGuardError, Ledger, initSandbox, testFileLocked } from "@pifv/fs-guard";
import type { RouterStats } from "@pifv/pi-bridge";
import {
  createRuntime,
  type PatternAnalysis,
  type PipelineResult,
  type RuleReplayReport,
} from "@pifv/pipeline";
import { createAdapter, startWatcher, waitForStable } from "@pifv/watcher";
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
  return command.optsWithGlobals() as GlobalOptions;
}

function routerMode(value: string | undefined, config: LoadedConfig): RouterMode {
  if (!value) return config.agent.router.mode;
  if (value === "mock" || value === "pi") return value;
  throw new Error(`Unknown router "${value}". Use mock or pi.`);
}

function scanConcurrency(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value)) return fallback;
  return Math.max(1, Math.min(8, value));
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
  console.log(`${label}  tier=${result.tier === 1 ? "rule" : "semantic"}  strategy=${result.plan.strategy}`);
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

function printPromoted(promoted: Array<{ ruleId: string; file: string; targetDir: string; sampleCount: number }>): void {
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
    console.log(
      `  [${candidate.source}] ${candidate.sampleCount}x -> ${candidate.targetDir}${candidate.broad ? "  [BROAD]" : ""}`,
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
        `    matched=${proposal.matchedSamples} new=${proposal.newHits} redundant=${proposal.redundant} shadowed=${proposal.shadowed} expected-match=${proposal.expectedMatches} expected-miss=${proposal.expectedMismatches}`,
      );
      for (const conflict of proposal.conflicts.slice(0, 5)) {
        console.log(
          `    CONFLICT ${conflict.sampleName}: active ${conflict.activeRuleId} -> ${conflict.activeTargetDir}, proposal -> ${conflict.proposedTargetDir}, expected ${conflict.expectedDir}`,
        );
      }
    }
  }
  for (const warning of report.warnings) console.log(`! ${warning}`);
}

function printSkillValidation(result: SkillValidationResult): void {
  console.log(`${result.valid ? "VALID" : "INVALID"} ${result.skillDir} (${result.filesChecked} file(s) scanned)`);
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
      const result = await runtime.pipeline.process(path.resolve(file), {
        dryRun: local.dryRun || config.agent.dryRun,
      });
      const stats = runtime.router.stats?.();
      output(
        stats ? { ...result, routerStats: stats } : result,
        options.json ?? false,
        () => {
          printPipelineResult(result);
          printRouterStats(stats);
        },
      );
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
        ];
        console.log(`[reload] ${changed.join(" + ")} updated`);
      },
    });
    const sources = config.sources.sources.filter((source) => source.enabled);
    if (sources.length === 0) {
      await runtime.close();
      throw new Error("No enabled sources. Edit config/sources.yaml first.");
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
          dryRun: local.dryRun || config.agent.dryRun,
          signal: abort.signal,
        });
        printPipelineResult(result);
      },
      onError: (error, context) => {
        console.error(`[watch] ${context}: ${error.message}`);
      },
    });

    console.log(`Watching ${handle.watchedRoots.length} source(s) with router=${options.router ?? config.agent.router.mode}:`);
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

    await handle.close();
    const stats = runtime.router.stats?.();
    await runtime.close();
    printRouterStats(stats);
    console.log("Watcher stopped.");
  });

program
  .command("scan <dir>")
  .description("process existing top-level files in a source directory (for downloads that predate the watcher)")
  .option("--dry-run", "plan only; no filesystem changes and no ledger writes", false)
  .option("--concurrency <n>", "files processed in parallel (1-8; defaults to watcher.concurrency)", (value: string) =>
    Number.parseInt(value, 10),
  )
  .action(async (dir: string, local: { dryRun: boolean; concurrency?: number }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const targetDir = path.resolve(dir);

    let info;
    try {
      info = await stat(targetDir);
    } catch (error) {
      throw new Error(`Cannot scan ${targetDir}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!info.isDirectory()) throw new Error(`Not a directory: ${targetDir}`);

    const source = config.sources.sources
      .filter((entry) => entry.enabled && isInsideRoot(entry.root, targetDir))
      .sort((a, b) => path.resolve(b.root).length - path.resolve(a.root).length)[0];
    if (!source) {
      throw new Error(`scan only accepts a directory inside an enabled source root: ${targetDir}`);
    }
    const relative = path.relative(path.resolve(source.root), targetDir);
    const scanDepth = relative ? relative.split(path.sep).filter(Boolean).length : 0;
    if (scanDepth > source.maxDepth) {
      throw new Error(
        `scan directory is ${scanDepth} level(s) below ${source.id}, but its maxDepth is ${source.maxDepth}; point the source root at that folder or raise maxDepth on a copy-only source`,
      );
    }

    const adapter = createAdapter(source);
    const entries = await readdir(targetDir, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(targetDir, entry.name))
      .sort();
    const concurrency = scanConcurrency(local.concurrency, config.agent.watcher.concurrency);

    interface ScanOutcome {
      file: string;
      status: "applied" | "planned" | "skipped" | "failed" | "ignored";
      reason?: string;
      result?: PipelineResult;
      error?: string;
    }

    const runtime = await createRuntime(config, { routerMode: routerMode(options.router, config) });
    const outcomes: ScanOutcome[] = [];
    let completed = 0;
    try {
      if (!options.json) {
        console.log(`Scanning ${files.length} top-level file(s) in ${targetDir}`);
        console.log(`  source: ${source.id} (${adapter.id})  concurrency: ${concurrency}`);
      }

      const results = await mapConcurrent(files, concurrency, async (file): Promise<ScanOutcome> => {
        let outcome: ScanOutcome;
        if (adapter.shouldIgnore(file)) {
          outcome = { file, status: "ignored", reason: "adapter filter" };
        } else {
          try {
            const stable = await waitForStable(file, {
              stabilityMs: config.agent.watcher.stabilityMs,
              pollIntervalMs: config.agent.watcher.pollIntervalMs,
              timeoutMs: config.agent.watcher.stabilityTimeoutMs,
              ...(process.platform === "win32" ? { checkLocked: testFileLocked } : {}),
            });
            const result = await runtime.pipeline.process(stable.path, {
              sourceId: source.id,
              adapterId: adapter.id,
              dryRun: local.dryRun || config.agent.dryRun,
            });
            outcome = {
              file,
              status:
                result.status === "skipped"
                  ? "skipped"
                  : result.status === "planned"
                    ? "planned"
                    : "applied",
              ...(result.status === "skipped" ? { reason: result.reason } : {}),
              result,
            };
          } catch (error) {
            outcome = {
              file,
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }

        completed += 1;
        if (!options.json) {
          console.log(`\n[${completed}/${files.length}] ${file}`);
          if (outcome.result) printPipelineResult(outcome.result);
          else if (outcome.status === "failed") console.log(`FAIL  ${outcome.error}`);
          else console.log(`SKIP  ${outcome.reason ?? outcome.status}`);
        }
        return outcome;
      });

      outcomes.push(...results);
    } finally {
      await runtime.close();
    }

    const counts = {
      applied: outcomes.filter((entry) => entry.status === "applied").length,
      planned: outcomes.filter((entry) => entry.status === "planned").length,
      skipped: outcomes.filter((entry) => entry.status === "skipped" || entry.status === "ignored").length,
      failed: outcomes.filter((entry) => entry.status === "failed").length,
    };

    output(
      { dir: targetDir, sourceId: source.id, total: files.length, counts, results: outcomes },
      options.json ?? false,
      () => {
        console.log(
          `\nSummary: ${counts.applied} applied, ${counts.planned} planned, ${counts.skipped} skipped, ${counts.failed} failed.`,
        );
      },
    );
    if (counts.failed > 0) process.exitCode = 1;
  });

program
  .command("copilot [piArgs...]")
  .description("launch pi in the PiFileVault repo with the L3 extension and skills preloaded")
  .option("--print <prompt>", "run one prompt in pi print mode instead of an interactive session")
  .option("--no-approve", "do not trust project-local .pi resources for this run")
  .option("--skill <path>", "extra skill file or directory (repeatable)", (value: string, previous: string[]) => [
    ...previous,
    value,
  ], [])
  .option("--dry-run", "print the launch command without starting pi", false)
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(
    async (
      piArgs: string[],
      local: { print?: string; approve: boolean; skill: string[]; dryRun: boolean },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const launch = buildCopilotLaunch({
        config,
        approve: local.approve,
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
            },
          },
          options.json ?? false,
          () => {
            console.log(`cwd: ${launch.cwd}`);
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
  .action(
    async (txId: string | undefined, local: { last: boolean; reason?: string }, command: Command) => {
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
          if (!result.restored.length && !result.trashed.length) console.log("  no filesystem changes were required");
          console.log(`  recorded ${result.feedback.length} negative feedback event(s)`);
          if (local.reason) console.log(`  reason: ${local.reason}`);
          printPromoted(promoted);
        });
      } finally {
        await runtime.close();
      }
    },
  );

const review = program
  .command("review")
  .description("inspect and resolve files parked in _Review");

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
        for (const item of items) {
          const confidence = item.confidence !== undefined ? ` confidence=${item.confidence.toFixed(2)}` : "";
          console.log(`  ${item.txId}  ${formatTime(item.createdAt)}${confidence}`);
          console.log(`    file: ${item.currentPath}${item.exists ? "" : "  (missing!)"}`);
          if (item.suggestedDir) console.log(`    suggested: ${item.suggestedDir}`);
          if (item.notes) console.log(`    reasons: ${item.notes}`);
        }
      });
    } finally {
      await runtime.close();
    }
  });

review
  .command("approve <txId>")
  .description("accept the router's suggested destination and move the file out of _Review")
  .option("--reason <text>", "optional note stored with the feedback event")
  .action(async (txId: string, local: { reason?: string }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const result = await runtime.review.resolve(txId, {
        approve: true,
        ...(local.reason ? { reason: local.reason } : {}),
      });
      output(result, options.json ?? false, () => {
        console.log(`Resolved ${result.originalTxId} (${result.resolution})`);
        console.log(`  target: ${result.targetPath}`);
        if (result.txId) console.log(`  transaction: ${result.txId}`);
        if (result.promotionError) console.log(`  ! rule promotion failed: ${result.promotionError}`);
        printPromoted(result.promoted);
      });
    } finally {
      await runtime.close();
    }
  });

review
  .command("move <txId>")
  .description("move a review file to a Workspace/... directory and learn from the correction")
  .requiredOption("--to <dir>", "relative destination directory, for example Workspace/Finance")
  .option("--reason <text>", "why this destination is correct; stored with the feedback event")
  .action(async (txId: string, local: { to: string; reason?: string }, command: Command) => {
    const options = asGlobal(command);
    const config = await loadConfig(options);
    const runtime = await createRuntime(config, { routerMode: "mock" });
    try {
      const result = await runtime.review.resolve(txId, {
        toDir: local.to,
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
  });

const rules = program
  .command("rules")
  .description("mine, replay and promote Tier-1 rule proposals");

rules
  .command("analyze")
  .description("find repeated corrections and Tier-2 decisions worth a Tier-1 rule")
  .option("--threshold <n>", "minimum samples", (value: string) => Number.parseInt(value, 10))
  .option("--limit <n>", "historical samples to inspect", (value: string) => Number.parseInt(value, 10), 2_000)
  .option("--write", "append safe candidates to rules.proposed.yaml", false)
  .option("--include-broad", "also propose extension-only candidates for ambiguous formats", false)
  .action(async (local: { threshold?: number; limit: number; write: boolean; includeBroad: boolean }, command: Command) => {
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
  });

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
  .option("--dry-run", "validate and replay without writing", false)
  .option("--limit <n>", "historical samples to replay", (value: string) => Number.parseInt(value, 10), 1_000)
  .action(
    async (
      local: { id?: string[]; allowConflicts: boolean; dryRun: boolean; limit: number },
      command: Command,
    ) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, { routerMode: "mock" });
      try {
        const result = await runtime.evolution.promote({
          ...(local.id ? { ids: local.id } : {}),
          ...(local.allowConflicts ? { allowConflicts: true } : {}),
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
        console.log(`Queue: ${snapshot.queue.pending} pending, ${snapshot.queue.done} done, ${snapshot.queue.failed} failed`);
        console.log("Sources:");
        for (const source of snapshot.sources) {
          console.log(
            `  ${source.enabled ? "[on] " : "[off]"} ${source.id} (${source.kind}/${source.adapter}, ${source.strategy}) -> ${source.root}`,
          );
        }
        console.log("Recent transactions:");
        if (snapshot.recentTransactions.length === 0) console.log("  (none)");
        for (const record of snapshot.recentTransactions) {
          const target = record.operations.find((operation) => operation.dstPath)?.dstPath ?? record.operations[0]?.srcPath;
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

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(`pifv: ${describeError(error)}`);
  if (process.env.PIFV_DEBUG) console.error(error);
  process.exitCode = 1;
});
