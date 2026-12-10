import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { sha256File } from "@pifv/fs-guard";
import { mapConcurrent, writeFileAtomic, type LoadedConfig, type RouterMode } from "@pifv/shared";
import { createAdapter, describeEntry, type SourceAdapter } from "@pifv/watcher";

import { type L2BatchProfile } from "./l2-batch-profiles.js";
import { buildL2EvalConfig, L2_EVAL_PROFILE_DEFINITIONS } from "./l2-eval-config.js";
import {
  percentilePair,
  renderL2EvalMarkdown,
  type L2EvalDetailRow,
  type L2EvalProfileReport,
  type L2EvalReport,
  type L2EvalRunResult,
} from "./l2-eval-report.js";
import {
  emptyCounts,
  mirrorProfile,
  parseSourceMap,
  pathKey,
  resolveLocalSources,
  type MirroredFile,
} from "./l2-local-sampling.js";
import { createRuntime } from "./runtime.js";
import { scanDirectory } from "./scan.js";

export { L2_LOCAL_SOURCE_ENV } from "./l2-local-sampling.js";

export interface L2LocalSampleEvalOptions {
  baseConfig?: LoadedConfig;
  /** JSON object (inline or file path) mapping profile/software to a local root. */
  sourceMap?: string | Record<string, string>;
  samplePerSource?: number;
  maxFileMB?: number;
  concurrency?: number;
  maxFiles?: number;
  routerMode?: RouterMode;
  outputDir?: string;
  runRoot?: string;
  now?: number;
}

async function hashMany(files: readonly string[]): Promise<Map<string, string>> {
  const pairs = await mapConcurrent(files, 16, async (file) => [file, await sha256File(file)] as const);
  return new Map(pairs);
}

function unchanged(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): boolean {
  return [...before].every(([file, hash]) => after.get(file) === hash);
}

function profileAdapter(profile: L2BatchProfile, root: string, config?: LoadedConfig): SourceAdapter {
  const definition = L2_EVAL_PROFILE_DEFINITIONS[profile];
  const source = config?.sources.sources.find((entry) => entry.id === definition.sourceId);
  if (source) return createAdapter(source);
  return createAdapter({
    id: definition.sourceId,
    kind: "l2",
    adapter: definition.adapter,
    root,
    strategy: definition.strategy,
    role: definition.role,
    maxDepth: definition.maxDepth,
    enabled: true,
    initialScan: "catch-up",
    ignoreExtensions: [],
    ignoreNamePatterns: [],
    hardlinkFallback: "fail",
  });
}

function targetDistribution(rows: readonly L2EvalDetailRow[]): Record<string, number> {
  const distribution: Record<string, number> = {};
  for (const row of rows) {
    if (!row.targetDir) continue;
    distribution[row.targetDir] = (distribution[row.targetDir] ?? 0) + 1;
  }
  return distribution;
}

function detailRows(
  mirroredFiles: readonly MirroredFile[],
  adapter: SourceAdapter,
  scan: Awaited<ReturnType<typeof scanDirectory>>,
): L2EvalDetailRow[] {
  const outcomes = new Map(scan.results.map((outcome) => [pathKey(outcome.file), outcome]));
  return mirroredFiles.map(({ candidate, mirrorFile }) => {
    const outcome = outcomes.get(pathKey(mirrorFile));
    const result = outcome?.result;
    const processed = result && result.status !== "skipped" ? result : undefined;
    return {
      path: candidate.relativePath,
      entryClass: adapter.classifyEntry(mirrorFile).kind,
      ...(processed ? { tier: processed.tier } : {}),
      ...(processed ? { targetDir: processed.plan.targetDir } : {}),
      renamed: Boolean(processed?.plan.targetName && processed.plan.targetName !== path.basename(mirrorFile)),
      ...(processed ? { confidence: processed.plan.confidence } : {}),
      durationMs: outcome?.durationMs ?? 0,
    };
  });
}

/** Read-only stratified sampling of real local software directories. */
export async function runL2LocalSampleEval(options: L2LocalSampleEvalOptions = {}): Promise<L2EvalRunResult> {
  const startedAt = Date.now();
  const router = options.routerMode ?? "mock";
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 8));
  const maxFiles = Math.max(1, options.maxFiles ?? 50_000);
  const samplePerSource = Math.max(1, options.samplePerSource ?? 30);
  const maxBytes = Math.max(1, Math.trunc((options.maxFileMB ?? 10) * 1024 * 1024));
  const warnings: string[] = [];
  const sourceMap = await parseSourceMap(options.sourceMap);
  const sources = resolveLocalSources(sourceMap);
  const runRoot = options.runRoot ?? (await mkdtemp(path.join(os.tmpdir(), `pifv-l2-sample-${Date.now()}-`)));
  const sandboxRoot = path.join(runRoot, "sandbox");
  const databasePath = path.join(runRoot, "ledger.db");
  await mkdir(sandboxRoot, { recursive: true });

  const mirrored: Array<Awaited<ReturnType<typeof mirrorProfile>>> = [];
  for (const source of sources) {
    mirrored.push(await mirrorProfile(source, runRoot, samplePerSource, maxBytes, warnings));
  }
  const ready = mirrored.filter((entry) => entry.report.exists && entry.mirrorRoot);
  const mirrorBefore = await hashMany(
    ready.flatMap((entry) => entry.mirroredFiles.map((file) => file.mirrorFile)),
  );

  const config = buildL2EvalConfig({
    ...(options.baseConfig ? { baseConfig: options.baseConfig } : {}),
    runRoot,
    sandboxRoot,
    databasePath,
    profiles: ready.map((entry) => ({
      profile: entry.report.profile as L2BatchProfile,
      root: entry.mirrorRoot ?? "",
    })),
    routerMode: router,
    concurrency,
  });
  const runtime = ready.length > 0 ? await createRuntime(config, { routerMode: router }) : undefined;
  const scanStarted = Date.now();
  const durations: number[] = [];
  let failures = 0;
  const liveReports: L2EvalProfileReport[] = [];
  let stats: { files: number; transactions: number } = { files: 0, transactions: 0 };
  let rows: Array<{ path: string; sourcePath?: string }> = [];

  try {
    for (const entry of ready) {
      const profile = entry.report.profile as L2BatchProfile;
      const definition = L2_EVAL_PROFILE_DEFINITIONS[profile];
      const mirrorRoot = entry.mirrorRoot ?? "";
      const adapter = profileAdapter(profile, mirrorRoot, runtime ? runtime.config : undefined);
      const expected = emptyCounts();
      const observed = emptyCounts();
      for (const mirroredFile of entry.mirroredFiles) {
        const classification = adapter.classifyEntry(mirroredFile.mirrorFile);
        expected[classification.kind] += 1;
        observed[classification.kind] += 1;
      }
      let scanReport: L2EvalProfileReport["scan"];
      let details: L2EvalDetailRow[] = [];
      if (runtime) {
        const started = Date.now();
        const scan = await scanDirectory(runtime, {
          sourceId: definition.sourceId,
          concurrency,
          maxFiles,
          hooks: {
            shouldIgnore: (filePath) => adapter.shouldIgnore(filePath),
            shouldIgnoreDirectory: (dirPath) => adapter.shouldIgnoreDirectory(dirPath),
            describeEntry: (scanEntry, _source, stable) =>
              describeEntry(adapter, scanEntry.path, { mtimeMs: stable.mtimeMs, size: stable.size }),
          },
        });
        durations.push(...scan.results.map((outcome) => outcome.durationMs ?? 0));
        failures += scan.counts.failed;
        scanReport = {
          total: scan.total,
          processed: scan.processed,
          applied: scan.counts.applied,
          planned: scan.counts.planned,
          skipped: scan.counts.skipped,
          failed: scan.counts.failed,
          truncated: scan.truncated,
          durationMs: Date.now() - started,
        };
        details = detailRows(entry.mirroredFiles, adapter, scan);
      }
      if (runtime && (definition.cacheAudit || observed.cache > 0)) {
        const cacheStarted = Date.now();
        const audit = await runtime.cache.audit({
          sourceIds: [definition.sourceId],
          maxManifestEntries: 50,
        });
        const stage = await runtime.cache.stage({
          sourceIds: [definition.sourceId],
          dryRun: true,
        });
        failures += stage.failures.length;
        liveReports.push({
          ...entry.report,
          expected,
          observed,
          ...(scanReport ? { scan: scanReport } : {}),
          details,
          targetDirs: targetDistribution(details),
          cache: {
            files: audit.summary.files,
            bytes: audit.summary.bytes,
            protectedFiles: audit.summary.protectedFiles,
            releasableFiles: audit.summary.releasableFiles,
            stagedDryRunFiles: stage.totals.files,
            durationMs: Date.now() - cacheStarted,
          },
        });
      } else {
        liveReports.push({
          ...entry.report,
          expected,
          observed,
          ...(scanReport ? { scan: scanReport } : {}),
          details,
          targetDirs: targetDistribution(details),
        });
      }
    }

    if (runtime) {
      stats = runtime.ledger.stats();
      rows = runtime.ledger.listFilesForReconciliation(100_000);
    }
  } finally {
    await runtime?.close();
  }

  const sourcePairs = await mapConcurrent(
    mirrored.flatMap((entry) => [...entry.sourceHashes]),
    16,
    async ([file, hash]) => [file, hash, await sha256File(file)] as const,
  );
  let sourceUnchanged = true;
  for (const [, hash, after] of sourcePairs) {
    if (after !== hash) sourceUnchanged = false;
  }
  const mirrorAfter = await hashMany(
    ready.flatMap((entry) => entry.mirroredFiles.map((file) => file.mirrorFile)),
  );
  const mirrorFiles = ready.flatMap((entry) => entry.mirroredFiles.map((file) => file.mirrorFile));
  const indexOnlyFiles = ready
    .filter(
      (entry) =>
        L2_EVAL_PROFILE_DEFINITIONS[entry.report.profile as L2BatchProfile].strategy === "index-only",
    )
    .flatMap((entry) => entry.mirroredFiles.map((file) => file.mirrorFile));
  const protectedMirror = new Set<string>();
  for (const entry of ready) {
    const adapter = profileAdapter(entry.report.profile as L2BatchProfile, entry.mirrorRoot ?? "");
    for (const mirroredFile of entry.mirroredFiles) {
      if (adapter.classifyEntry(mirroredFile.mirrorFile).kind === "protected") {
        protectedMirror.add(pathKey(mirroredFile.mirrorFile));
      }
    }
  }
  let protectedLeaks = 0;
  for (const row of rows) {
    if (protectedMirror.has(pathKey(row.path))) protectedLeaks += 1;
    if (row.sourcePath && protectedMirror.has(pathKey(row.sourcePath))) protectedLeaks += 1;
  }
  const allReports = mirrored.map((entry) => {
    const live = liveReports.find((report) => report.profile === entry.report.profile);
    return live ?? entry.report;
  });
  const scanMs = Date.now() - scanStarted;
  const report: L2EvalReport = {
    mode: "local-sample",
    generatedAt: Date.now(),
    runRoot,
    sandboxRoot,
    router,
    durationMs: Date.now() - startedAt,
    totalFiles: mirrorFiles.length,
    profiles: allReports,
    throughput: {
      filesPerSecond:
        scanMs > 0
          ? Number(
              (
                (allReports.reduce((sum, profile) => sum + (profile.scan?.processed ?? 0), 0) * 1000) /
                scanMs
              ).toFixed(2),
            )
          : 0,
      ...percentilePair(durations),
      scanMs,
    },
    checks: {
      protectedLeaks,
      originalSha256Unchanged: unchanged(mirrorBefore, mirrorAfter),
      indexOnlySha256Unchanged: hashesUnchanged(mirrorBefore, mirrorAfter, indexOnlyFiles),
      sourceSha256Unchanged: sourceUnchanged,
      failures,
      ledgerTransactions: stats.transactions,
      ledgerFiles: stats.files,
      ledgerIndexConsistent: stats.files === rows.length,
      sourceFilesVerified: sourcePairs.length,
    },
    warnings,
  };
  const outputDir = options.outputDir ?? path.join(runRoot, "reports");
  await mkdir(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, "report.json");
  const markdownPath = path.join(outputDir, "report.md");
  await writeFileAtomic(jsonPath, JSON.stringify(report, null, 2));
  await writeFileAtomic(markdownPath, renderL2EvalMarkdown(report));
  return { report, jsonPath, markdownPath };
}

function hashesUnchanged(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  files: readonly string[],
): boolean {
  return files.every((file) => before.get(file) !== undefined && before.get(file) === after.get(file));
}
