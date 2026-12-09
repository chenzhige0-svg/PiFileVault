export type L2EvalMode = "batch" | "local-sample";

export interface L2EvalClassCounts {
  asset: number;
  cache: number;
  protected: number;
}

export interface L2EvalClassificationMismatch {
  path: string;
  expected: "asset" | "cache" | "protected";
  actual: "asset" | "cache" | "protected";
  reason: string;
}

export interface L2EvalScanSummary {
  total: number;
  processed: number;
  applied: number;
  planned: number;
  skipped: number;
  failed: number;
  truncated: boolean;
  durationMs: number;
}

export interface L2EvalCacheSummary {
  files: number;
  bytes: number;
  protectedFiles: number;
  releasableFiles: number;
  stagedDryRunFiles: number;
  durationMs: number;
}

export interface L2EvalDetailRow {
  path: string;
  entryClass: "asset" | "cache" | "protected";
  tier?: number;
  targetDir?: string;
  renamed: boolean;
  confidence?: number;
  durationMs: number;
}

export interface L2EvalProfileReport {
  profile: string;
  sourceId: string;
  root: string;
  exists: boolean;
  files: number;
  /** Local-sample mode: files seen during the read-only source walk. */
  sourceFiles?: number;
  sampled?: number;
  expected: L2EvalClassCounts;
  observed: L2EvalClassCounts;
  mismatches: L2EvalClassificationMismatch[];
  skipReasons?: Record<string, number>;
  targetDirs?: Record<string, number>;
  scan?: L2EvalScanSummary;
  cache?: L2EvalCacheSummary;
  details?: L2EvalDetailRow[];
  error?: string;
}

export interface L2EvalChecks {
  protectedLeaks: number;
  originalSha256Unchanged: boolean;
  indexOnlySha256Unchanged: boolean;
  /** Local-sample mode only: sampled source files were never written. */
  sourceSha256Unchanged?: boolean;
  failures: number;
  ledgerTransactions: number;
  ledgerFiles: number;
  ledgerIndexConsistent: boolean;
  sourceFilesVerified: number;
}

export interface L2EvalReport {
  mode: L2EvalMode;
  generatedAt: number;
  runRoot: string;
  sandboxRoot: string;
  router: string;
  durationMs: number;
  totalFiles: number;
  profiles: L2EvalProfileReport[];
  throughput: {
    filesPerSecond: number;
    p50Ms: number;
    p95Ms: number;
    scanMs: number;
  };
  checks: L2EvalChecks;
  warnings: string[];
}

export interface L2EvalRunResult {
  report: L2EvalReport;
  jsonPath: string;
  markdownPath: string;
}

export function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index] ?? 0;
}

export function percentilePair(values: readonly number[]): { p50Ms: number; p95Ms: number } {
  return { p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95) };
}

function countCell(counts: L2EvalClassCounts): string {
  return `${counts.asset}/${counts.cache}/${counts.protected}`;
}

export function renderL2EvalMarkdown(report: L2EvalReport): string {
  const lines: string[] = [
    `# L2 ${report.mode} evaluation`,
    "",
    `- Generated: ${new Date(report.generatedAt).toISOString()}`,
    `- Router: ${report.router}`,
    `- Run root: \`${report.runRoot}\``,
    `- Sandbox: \`${report.sandboxRoot}\``,
    `- Duration: ${report.durationMs} ms`,
    `- Files: ${report.totalFiles}`,
    `- Throughput: ${report.throughput.filesPerSecond.toFixed(2)} files/sec`,
    `- Per-file latency: P50 ${report.throughput.p50Ms} ms, P95 ${report.throughput.p95Ms} ms`,
    "",
    "## Safety checks",
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Protected leaks | ${report.checks.protectedLeaks} |`,
    `| Mirror SHA-256 unchanged | ${report.checks.originalSha256Unchanged ? "pass" : "FAIL"} |`,
    `| index-only SHA-256 unchanged | ${report.checks.indexOnlySha256Unchanged ? "pass" : "FAIL"} |`,
    ...(report.checks.sourceSha256Unchanged === undefined
      ? []
      : [`| Source SHA-256 unchanged | ${report.checks.sourceSha256Unchanged ? "pass" : "FAIL"} |`]),
    `| Failures | ${report.checks.failures} |`,
    `| Ledger transactions | ${report.checks.ledgerTransactions} |`,
    `| Ledger file index | ${report.checks.ledgerFiles} |`,
    `| Ledger index consistent | ${report.checks.ledgerIndexConsistent ? "pass" : "FAIL"} |`,
    `| Source files verified | ${report.checks.sourceFilesVerified} |`,
    "",
    "## Profiles",
    "",
    "| Profile | Exists | Source files | Sampled | Expected A/C/P | Observed A/C/P | Applied | Skipped | Failed | Cache files | Cache protected |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const profile of report.profiles) {
    lines.push(
      `| ${profile.profile} | ${profile.exists ? "yes" : "no"} | ${profile.sourceFiles ?? "-"} | ${profile.sampled ?? profile.files} | ${countCell(profile.expected)} | ${countCell(profile.observed)} | ${profile.scan?.applied ?? 0} | ${profile.scan?.skipped ?? 0} | ${profile.scan?.failed ?? 0} | ${profile.cache?.files ?? 0} | ${profile.cache?.protectedFiles ?? 0} |`,
    );
  }
  const distributions = report.profiles.filter(
    (profile) => profile.targetDirs && Object.keys(profile.targetDirs).length > 0,
  );
  if (distributions.length > 0) {
    lines.push(
      "",
      "## Target directory distribution",
      "",
      "| Profile | Target | Files |",
      "| --- | --- | --- |",
    );
    for (const profile of distributions) {
      const entries = Object.entries(profile.targetDirs ?? {}).sort(([, left], [, right]) => right - left);
      for (const [target, count] of entries.slice(0, 12)) {
        lines.push(`| ${profile.profile} | \`${target}\` | ${count} |`);
      }
    }
  }
  const mismatched = report.profiles.filter((profile) => profile.mismatches.length > 0);
  if (mismatched.length > 0) {
    lines.push("", "## Classification mismatches", "");
    for (const profile of mismatched) {
      lines.push(`### ${profile.profile}`, "");
      for (const mismatch of profile.mismatches.slice(0, 50)) {
        lines.push(
          `- \`${mismatch.path}\`: expected ${mismatch.expected}, got ${mismatch.actual} (${mismatch.reason})`,
        );
      }
      if (profile.mismatches.length > 50) lines.push(`- ... and ${profile.mismatches.length - 50} more`);
    }
  }
  const errored = report.profiles.filter((profile) => profile.error);
  if (errored.length > 0) {
    lines.push("", "## Profile errors", "");
    for (const profile of errored) lines.push(`- ${profile.profile}: ${profile.error}`);
  }
  const detailed = report.profiles.filter((profile) => (profile.details?.length ?? 0) > 0);
  if (detailed.length > 0) {
    lines.push(
      "",
      "## Sampled classification details",
      "",
      "| Profile | File | Class | Tier | Target | Renamed | Confidence | ms |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const profile of detailed) {
      for (const row of (profile.details ?? []).slice(0, 200)) {
        lines.push(
          `| ${profile.profile} | \`${row.path}\` | ${row.entryClass} | ${row.tier ?? "-"} | \`${row.targetDir ?? "-"}\` | ${row.renamed ? "yes" : "no"} | ${row.confidence?.toFixed(2) ?? "-"} | ${row.durationMs} |`,
        );
      }
    }
  }
  if (report.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  lines.push("");
  return lines.join("\n");
}
