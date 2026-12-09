import path from "node:path";

import {
  createL2BatchFixtures,
  createL2Fixtures,
  L2_BATCH_PROFILES,
  resolveL2BatchProfiles,
  runL2BatchEval,
  runL2LocalSampleEval,
  type L2BatchProfile,
  type L2EvalRunResult,
} from "@pifv/pipeline";
import type { LoadedConfig, RouterMode } from "@pifv/shared";
import type { Command } from "commander";

export interface L2CommandDeps {
  configFor: (command: Command) => Promise<LoadedConfig>;
  globals: (command: Command) => { json?: boolean; router?: string };
  routerMode: (value: string | undefined, config: LoadedConfig) => RouterMode;
  print: (value: unknown, asJson: boolean, human: () => void) => void;
}

interface InitFixtureFlags {
  profile?: string;
  scale: number;
  target?: string;
  force: boolean;
}

interface EvalFlags {
  mode: string;
  profile: string;
  scale: number;
  concurrency: number;
  maxFiles: number;
  fetchPublic: boolean;
  router?: string;
  sourceMap?: string;
  samplePerSource: number;
  maxFileMb: number;
  out?: string;
}

function parseInteger(value: string): number {
  return Number.parseInt(value, 10);
}

function resolveOutputDir(value: string | undefined): string | undefined {
  return value ? path.resolve(value) : undefined;
}

function formatEvalSummary(result: L2EvalRunResult): void {
  const { report } = result;
  console.log(`${report.mode} evaluation: ${report.totalFiles} file(s), ${report.durationMs} ms`);
  console.log(
    `  throughput: ${report.throughput.filesPerSecond.toFixed(2)} files/sec  latency P50=${report.throughput.p50Ms}ms P95=${report.throughput.p95Ms}ms`,
  );
  console.log(
    `  checks: protectedLeaks=${report.checks.protectedLeaks} shaUnchanged=${report.checks.originalSha256Unchanged} indexOnlyUnchanged=${report.checks.indexOnlySha256Unchanged} failures=${report.checks.failures}`,
  );
  for (const profile of report.profiles) {
    const state = profile.exists ? "ok" : "missing";
    console.log(
      `  ${profile.profile.padEnd(17)} ${state.padEnd(7)} files=${profile.files} expected=${profile.expected.asset}/${profile.expected.cache}/${profile.expected.protected} observed=${profile.observed.asset}/${profile.observed.cache}/${profile.observed.protected} applied=${profile.scan?.applied ?? 0} cache=${profile.cache?.files ?? 0}`,
    );
  }
  for (const warning of report.warnings.slice(0, 5)) console.log(`  ! ${warning}`);
  console.log(`  report: ${result.markdownPath}`);
  console.log(`  json:   ${result.jsonPath}`);
}

function hasFailedChecks(result: L2EvalRunResult): boolean {
  const checks = result.report.checks;
  return (
    checks.protectedLeaks > 0 ||
    !checks.originalSha256Unchanged ||
    !checks.indexOnlySha256Unchanged ||
    checks.sourceSha256Unchanged === false ||
    checks.failures > 0 ||
    !checks.ledgerIndexConsistent
  );
}

export function registerL2Commands(program: Command, deps: L2CommandDeps): void {
  const l2 = program.command("l2").description("L2 cache rehearsal, batch evaluation and real-data sampling");

  l2.command("init-fixtures")
    .description("create safe L2 fixture trees below <sandbox>/_Fixtures")
    .option("--profile <name>", `fixture profile: all|${L2_BATCH_PROFILES.join("|")}`)
    .option("--scale <n>", "target files per profile for batch fixtures", parseInteger, 40)
    .option("--target <name>", "legacy single fixture directory below _Fixtures")
    .option("--force", "remove and recreate the fixture directory", false)
    .action(async (local: InitFixtureFlags, command: Command) => {
      const options = deps.globals(command);
      const config = await deps.configFor(command);
      if (!local.profile) {
        const result = await createL2Fixtures({
          sandboxRoot: config.agent.sandbox.root,
          target: local.target ?? "wechat",
          ...(local.force ? { force: true } : {}),
        });
        const match = config.sources.sources.find(
          (source) =>
            source.kind === "l2" &&
            (process.platform === "win32"
              ? path.resolve(source.root).toLowerCase() === path.resolve(result.root).toLowerCase()
              : path.resolve(source.root) === path.resolve(result.root)),
        );
        deps.print(
          {
            ...result,
            sourceId: match?.id,
            auditCommand: match
              ? `pifv cache audit --source ${match.id} --include-entries`
              : "pifv cache audit --include-entries",
            stageCommand: match
              ? `pifv cache stage --source ${match.id} --dry-run`
              : "pifv cache stage --dry-run",
          },
          options.json ?? false,
          () => {
            console.log(`Created ${result.files.length} fixture file(s) in ${result.root}`);
            console.log(
              `  hot=${result.hotFiles.length} cold=${result.coldFiles.length} protected=${result.protectedFiles.length}`,
            );
            console.log("Nothing outside this fixture directory was touched.");
          },
        );
        return;
      }

      const profile = local.profile as L2BatchProfile | "all";
      const result = await createL2BatchFixtures({
        sandboxRoot: config.agent.sandbox.root,
        profile,
        scale: local.scale,
        ...(local.force ? { force: true } : {}),
      });
      deps.print(result, options.json ?? false, () => {
        console.log(`Created ${result.totalFiles} fixture file(s) in ${result.fixturesRoot}`);
        for (const entry of result.profiles) {
          console.log(
            `  ${entry.profile.padEnd(17)} files=${entry.files.length} asset/cache/protected=${entry.counts.asset}/${entry.counts.cache}/${entry.counts.protected}  ${entry.root}`,
          );
        }
        console.log("Nothing outside this fixture directory was touched.");
      });
    });

  l2.command("eval")
    .description("run the high-volume batch rehearsal or a read-only local-data sample")
    .option("--mode <mode>", "batch or local-sample", "batch")
    .option("--profile <name>", "batch profile or all", "all")
    .option("--scale <n>", "target files per profile for batch mode", parseInteger, 150)
    .option("--concurrency <n>", "per-scan pipeline concurrency (1-8)", parseInteger, 8)
    .option("--max-files <n>", "maximum files scanned per source", parseInteger, 50_000)
    .option("--fetch-public", "fetch small public text samples before the batch run", false)
    .option("--router <mode>", "override the configured router (mock or pi)")
    .option("--source-map <json>", "inline JSON or path mapping profile -> local directory")
    .option("--sample-per-source <n>", "local-sample files per software", parseInteger, 30)
    .option("--max-file-mb <n>", "local-sample maximum file size in MB", parseInteger, 10)
    .option("--out <dir>", "report output directory")
    .action(async (local: EvalFlags, command: Command) => {
      const options = deps.globals(command);
      const config = await deps.configFor(command);
      const router = deps.routerMode(local.router ?? options.router, config);
      const outputDir = resolveOutputDir(local.out);
      const mode = local.mode.trim().toLowerCase();
      if (mode === "batch") {
        const profiles = resolveL2BatchProfiles(local.profile as L2BatchProfile | "all");
        const result = await runL2BatchEval({
          baseConfig: config,
          profiles,
          scale: local.scale,
          concurrency: local.concurrency,
          maxFiles: local.maxFiles,
          fetchPublic: local.fetchPublic,
          routerMode: router,
          ...(outputDir ? { outputDir } : {}),
        });
        deps.print(result, options.json ?? false, () => formatEvalSummary(result));
        if (hasFailedChecks(result)) process.exitCode = 1;
        return;
      }
      if (mode === "local-sample") {
        const result = await runL2LocalSampleEval({
          baseConfig: config,
          samplePerSource: local.samplePerSource,
          maxFileMB: local.maxFileMb,
          concurrency: local.concurrency,
          maxFiles: local.maxFiles,
          routerMode: router,
          ...(local.sourceMap ? { sourceMap: local.sourceMap } : {}),
          ...(outputDir ? { outputDir } : {}),
        });
        deps.print(result, options.json ?? false, () => formatEvalSummary(result));
        if (hasFailedChecks(result)) process.exitCode = 1;
        return;
      }
      throw new Error(`Unknown l2 eval mode "${local.mode}". Use batch or local-sample.`);
    });
}
