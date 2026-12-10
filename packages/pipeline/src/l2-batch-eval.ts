import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { sha256File } from "@pifv/fs-guard";
import { mapConcurrent, writeFileAtomic, type LoadedConfig, type RouterMode } from "@pifv/shared";
import { createAdapter, describeEntry, type SourceAdapter } from "@pifv/watcher";

import { createL2BatchFixtures, type L2BatchProfileFixture } from "./l2-batch-fixtures.js";
import { L2_BATCH_PROFILES, type L2BatchProfile } from "./l2-batch-profiles.js";
import { buildL2EvalConfig, L2_EVAL_PROFILE_DEFINITIONS } from "./l2-eval-config.js";
import {
  percentilePair,
  renderL2EvalMarkdown,
  type L2EvalClassCounts,
  type L2EvalDetailRow,
  type L2EvalProfileReport,
  type L2EvalReport,
  type L2EvalRunResult,
  type L2EvalScanSummary,
} from "./l2-eval-report.js";
import { fetchPublicTextSamples, publicSampleSpecs } from "./l2-public-samples.js";
import { createRuntime, type PipelineRuntime } from "./runtime.js";
import { scanDirectory, type ScanDirectoryReport } from "./scan.js";

export interface L2BatchEvalOptions {
  baseConfig?: LoadedConfig;
  profiles?: L2BatchProfile[] | "all";
  /** Files per software profile; default 150 (>= 900 across seven profiles). */
  scale?: number;
  /** Per-scan pipeline concurrency; default 8. */
  concurrency?: number;
  maxFiles?: number;
  fetchPublic?: boolean;
  routerMode?: RouterMode;
  /** Defaults to `<runRoot>/reports`. */
  outputDir?: string;
  /** Existing directory for the isolated run; tests pass a temp dir. */
  runRoot?: string;
  now?: number;
}

function selectedProfiles(value: L2BatchEvalOptions["profiles"]): L2BatchProfile[] {
  if (!value || value === "all") return [...L2_BATCH_PROFILES];
  return [...new Set(value)];
}

function emptyCounts(): L2EvalClassCounts {
  return { asset: 0, cache: 0, protected: 0 };
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

async function hashFixtureFiles(profiles: readonly L2BatchProfileFixture[]): Promise<Map<string, string>> {
  const files = profiles.flatMap((profile) => profile.files);
  const pairs = await mapConcurrent(files, 16, async (file) => [file, await sha256File(file)] as const);
  return new Map(pairs);
}

function hashesUnchanged(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  files: readonly string[],
): boolean {
  return files.every((file) => before.get(file) !== undefined && before.get(file) === after.get(file));
}

function classifyFixture(adapter: SourceAdapter, fixture: L2BatchProfileFixture): L2EvalProfileReport {
  const expected = emptyCounts();
  const observed = emptyCounts();
  const mismatches: L2EvalProfileReport["mismatches"] = [];
  for (const [index, spec] of fixture.specs.entries()) {
    const file = fixture.files[index];
    if (!file) continue;
    const classification = adapter.classifyEntry(file);
    expected[spec.expected] += 1;
    observed[classification.kind] += 1;
    if (classification.kind !== spec.expected && mismatches.length < 100) {
      mismatches.push({
        path: path.relative(fixture.root, file).replace(/\\/g, "/"),
        expected: spec.expected,
        actual: classification.kind,
        reason: classification.reason,
      });
    }
  }
  return {
    profile: fixture.profile,
    sourceId: L2_EVAL_PROFILE_DEFINITIONS[fixture.profile].sourceId,
    root: fixture.root,
    exists: true,
    files: fixture.files.length,
    expected,
    observed,
    mismatches,
  };
}

function scanSummary(report: ScanDirectoryReport): L2EvalScanSummary {
  return {
    total: report.total,
    processed: report.processed,
    applied: report.counts.applied,
    planned: report.counts.planned,
    skipped: report.counts.skipped,
    failed: report.counts.failed,
    truncated: report.truncated,
    durationMs: 0,
  };
}

function detailsFrom(scan: ScanDirectoryReport, adapter: SourceAdapter): L2EvalDetailRow[] {
  return scan.results.slice(0, 50).map((outcome) => {
    const result = outcome.result;
    const processed = result && result.status !== "skipped" ? result : undefined;
    return {
      path: path.basename(outcome.file),
      entryClass: adapter.classifyEntry(outcome.file).kind,
      ...(processed ? { tier: processed.tier } : {}),
      ...(processed ? { targetDir: processed.plan.targetDir } : {}),
      renamed: Boolean(
        processed?.plan.targetName && processed.plan.targetName !== path.basename(outcome.file),
      ),
      ...(processed ? { confidence: processed.plan.confidence } : {}),
      durationMs: outcome.durationMs ?? 0,
    };
  });
}

async function evaluateOneProfile(
  runtime: PipelineRuntime,
  fixture: L2BatchProfileFixture,
  concurrency: number,
  maxFiles: number,
): Promise<{ report: L2EvalProfileReport; durations: number[]; failures: number }> {
  const definition = L2_EVAL_PROFILE_DEFINITIONS[fixture.profile];
  const adapter = createAdapter(
    runtime.config.sources.sources.find((source) => source.id === definition.sourceId) ?? {
      id: definition.sourceId,
      kind: "l2",
      adapter: definition.adapter,
      root: fixture.root,
      strategy: definition.strategy,
      role: definition.role,
      maxDepth: definition.maxDepth,
      enabled: true,
      initialScan: "catch-up",
      ignoreExtensions: [],
      ignoreNamePatterns: [],
      hardlinkFallback: "fail",
    },
  );
  const report = classifyFixture(adapter, fixture);
  const startedAt = Date.now();
  const scan = await scanDirectory(runtime, {
    sourceId: definition.sourceId,
    concurrency,
    maxFiles,
    hooks: {
      shouldIgnore: (filePath) => adapter.shouldIgnore(filePath),
      shouldIgnoreDirectory: (dirPath) => adapter.shouldIgnoreDirectory(dirPath),
      describeEntry: (entry, _source, stable) =>
        describeEntry(adapter, entry.path, { mtimeMs: stable.mtimeMs, size: stable.size }),
    },
  });
  const scanDuration = Date.now() - startedAt;
  report.scan = { ...scanSummary(scan), durationMs: scanDuration };
  report.details = detailsFrom(scan, adapter);
  const durations = scan.results.map((outcome) => outcome.durationMs ?? 0);
  let failures = scan.counts.failed;

  if (definition.cacheAudit) {
    const cacheStarted = Date.now();
    const audit = await runtime.cache.audit({
      sourceIds: [definition.sourceId],
      maxManifestEntries: 50,
    });
    const stage = await runtime.cache.stage({
      sourceIds: [definition.sourceId],
      dryRun: true,
    });
    report.cache = {
      files: audit.summary.files,
      bytes: audit.summary.bytes,
      protectedFiles: audit.summary.protectedFiles,
      releasableFiles: audit.summary.releasableFiles,
      stagedDryRunFiles: stage.totals.files,
      durationMs: Date.now() - cacheStarted,
    };
    failures += stage.failures.length;
  }
  return { report, durations, failures };
}

function protectedLeakCount(
  rows: ReadonlyArray<{ path: string; sourcePath?: string }>,
  protectedPaths: ReadonlySet<string>,
  classificationMismatches: number,
): number {
  let leaks = 0;
  for (const row of rows) {
    if (protectedPaths.has(pathKey(row.path))) leaks += 1;
    if (row.sourcePath && protectedPaths.has(pathKey(row.sourcePath))) leaks += 1;
  }
  return leaks + classificationMismatches;
}

function buildReport(input: {
  mode: L2EvalReport["mode"];
  runRoot: string;
  sandboxRoot: string;
  router: RouterMode;
  generatedAt: number;
  durationMs: number;
  totalFiles: number;
  profiles: L2EvalProfileReport[];
  durations: number[];
  scanMs: number;
  checks: L2EvalReport["checks"];
  warnings: string[];
}): L2EvalReport {
  const processed = input.profiles.reduce((sum, profile) => sum + (profile.scan?.processed ?? 0), 0);
  return {
    mode: input.mode,
    generatedAt: input.generatedAt,
    runRoot: input.runRoot,
    sandboxRoot: input.sandboxRoot,
    router: input.router,
    durationMs: input.durationMs,
    totalFiles: input.totalFiles,
    profiles: input.profiles,
    throughput: {
      filesPerSecond: input.scanMs > 0 ? Number(((processed * 1000) / input.scanMs).toFixed(2)) : 0,
      ...percentilePair(input.durations),
      scanMs: input.scanMs,
    },
    checks: input.checks,
    warnings: input.warnings,
  };
}

async function writeReportFiles(report: L2EvalReport, outputDir: string): Promise<L2EvalRunResult> {
  await mkdir(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, "report.json");
  const markdownPath = path.join(outputDir, "report.md");
  await writeFileAtomic(jsonPath, JSON.stringify(report, null, 2));
  await writeFileAtomic(markdownPath, renderL2EvalMarkdown(report));
  return { report, jsonPath, markdownPath };
}

/** High-volume multi-software pull/scan rehearsal with hermetic temp sandbox. */
export async function runL2BatchEval(options: L2BatchEvalOptions = {}): Promise<L2EvalRunResult> {
  const startedAt = Date.now();
  const profiles = selectedProfiles(options.profiles);
  const router = options.routerMode ?? "mock";
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 8));
  const maxFiles = Math.max(1, options.maxFiles ?? 50_000);
  const scale = Math.max(1, options.scale ?? 150);
  const warnings: string[] = [];
  const runRoot = options.runRoot ?? (await mkdtemp(path.join(os.tmpdir(), `pifv-l2-batch-${Date.now()}-`)));
  const sandboxRoot = path.join(runRoot, "sandbox");
  const databasePath = path.join(runRoot, "ledger.db");
  await mkdir(sandboxRoot, { recursive: true });

  const publicSamples = options.fetchPublic ? await fetchPublicTextSamples(warnings) : [];
  const extraSpecs =
    publicSamples.length > 0
      ? Object.fromEntries(profiles.map((profile) => [profile, publicSampleSpecs(profile, publicSamples)]))
      : undefined;

  const fixtures: L2BatchProfileFixture[] = [];
  for (const profile of profiles) {
    const generated = await createL2BatchFixtures({
      sandboxRoot,
      profile,
      scale,
      force: true,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(extraSpecs ? { extraSpecs } : {}),
    });
    fixtures.push(...generated.profiles);
  }

  const before = await hashFixtureFiles(fixtures);
  const config = buildL2EvalConfig({
    ...(options.baseConfig ? { baseConfig: options.baseConfig } : {}),
    runRoot,
    sandboxRoot,
    databasePath,
    profiles: fixtures.map((fixture) => ({ profile: fixture.profile, root: fixture.root })),
    routerMode: router,
    concurrency,
  });
  const runtime = await createRuntime(config, { routerMode: router });
  const scanStarted = Date.now();
  const evaluated = await Promise.allSettled(
    fixtures.map((fixture) => evaluateOneProfile(runtime, fixture, concurrency, maxFiles)),
  );
  const scanMs = Date.now() - scanStarted;

  const profileReports: L2EvalProfileReport[] = [];
  const durations: number[] = [];
  let failures = 0;
  for (const [index, result] of evaluated.entries()) {
    const fixture = fixtures[index];
    if (!fixture) continue;
    if (result.status === "fulfilled") {
      profileReports.push(result.value.report);
      durations.push(...result.value.durations);
      failures += result.value.failures;
    } else {
      profileReports.push({
        profile: fixture.profile,
        sourceId: L2_EVAL_PROFILE_DEFINITIONS[fixture.profile].sourceId,
        root: fixture.root,
        exists: true,
        files: fixture.files.length,
        expected: emptyCounts(),
        observed: emptyCounts(),
        mismatches: [],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
      failures += 1;
    }
  }

  const stats = runtime.ledger.stats();
  const rows = runtime.ledger.listFilesForReconciliation(100_000);
  await runtime.close();

  const after = await hashFixtureFiles(fixtures);
  const allFiles = fixtures.flatMap((fixture) => fixture.files);
  const indexOnlyFiles = fixtures
    .filter((fixture) => L2_EVAL_PROFILE_DEFINITIONS[fixture.profile].strategy === "index-only")
    .flatMap((fixture) => fixture.files);
  const protectedPaths = new Set<string>();
  for (const fixture of fixtures) {
    for (const [index, spec] of fixture.specs.entries()) {
      const file = fixture.files[index];
      if (file && spec.expected === "protected") protectedPaths.add(pathKey(file));
    }
  }
  const protectedMismatchCount = profileReports.reduce(
    (sum, profile) => sum + profile.mismatches.filter((mismatch) => mismatch.expected === "protected").length,
    0,
  );
  const report = buildReport({
    mode: "batch",
    runRoot,
    sandboxRoot,
    router,
    generatedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    totalFiles: allFiles.length,
    profiles: profileReports,
    durations,
    scanMs,
    checks: {
      protectedLeaks: protectedLeakCount(rows, protectedPaths, protectedMismatchCount),
      originalSha256Unchanged: hashesUnchanged(before, after, allFiles),
      indexOnlySha256Unchanged: hashesUnchanged(before, after, indexOnlyFiles),
      failures,
      ledgerTransactions: stats.transactions,
      ledgerFiles: stats.files,
      ledgerIndexConsistent: stats.files === rows.length,
      sourceFilesVerified: allFiles.length,
    },
    warnings,
  });
  return writeReportFiles(report, options.outputDir ?? path.join(runRoot, "reports"));
}
