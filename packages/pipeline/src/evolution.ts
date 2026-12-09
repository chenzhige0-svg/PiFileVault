import path from "node:path";

import {
  ConfigError,
  appendProposedRule,
  categoryFromTargetDir,
  deriveNamePattern,
  isWorkspaceTargetDir,
  learnedRuleId,
  loadProposedRulesFile,
  loadRulesFile,
  meaningfulFileNameTokens,
  mergeProposedRules,
  tier2RuleId,
  type LoadedConfig,
  type SourceStrategy,
} from "@pifv/shared";
import type { DecisionSample, Ledger, UndoCounterExample } from "@pifv/fs-guard";

import { archiveEvidence, escapeRegExp, isBroadCandidate, mineContentPatterns } from "./content-patterns.js";
import { RuleMatcher } from "./rules.js";

export interface PatternCandidate {
  key: string;
  source: "correction" | "tier2";
  ruleId: string;
  description: string;
  targetDir: string;
  category: string;
  sampleCount: number;
  sampleFileNames: string[];
  fileExt: string;
  mime: string;
  namePattern?: string;
  contentPattern?: string;
  archiveEntries?: string[];
  sourceIds?: string[];
  strategy?: SourceStrategy;
  broad: boolean;
  reasons: string[];
  alreadyProposed: boolean;
  totalTokens?: number;
  costUsd?: number;
  avgToolCalls?: number;
}

export interface PatternAnalysis {
  examined: { corrections: number; tier2Decisions: number };
  corrections: PatternCandidate[];
  tier2: PatternCandidate[];
  candidates: PatternCandidate[];
}

export interface AnalyzePatternsOptions {
  minSamples?: number;
  sampleLimit?: number;
  preferenceLimit?: number;
}

export interface WriteCandidatesOptions {
  includeBroad?: boolean;
}

export interface WrittenCandidate {
  candidate: PatternCandidate;
  ruleId: string;
  file: string;
}

export interface SkippedCandidate {
  ruleId: string;
  reason: string;
}

export interface WriteCandidatesResult {
  written: WrittenCandidate[];
  skipped: SkippedCandidate[];
}

export interface ReplayConflict {
  sampleName: string;
  expectedDir: string;
  activeRuleId: string;
  activeTargetDir: string;
  proposedRuleId: string;
  proposedTargetDir: string;
  kind?: "shadowed" | "undo-regression";
}

export interface ProposalReplay {
  ruleId: string;
  targetDir: string;
  matchedSamples: number;
  newHits: number;
  redundant: number;
  shadowed: number;
  undoConflicts?: number;
  expectedMatches: number;
  expectedMismatches: number;
  conflicts: ReplayConflict[];
}

export interface RuleReplayReport {
  samples: number;
  active: {
    matched: number;
    expectedMismatches: number;
    byRule: Record<string, number>;
  };
  combined: {
    matched: number;
    newHits: number;
    byRule: Record<string, number>;
  };
  proposals: ProposalReplay[];
  totalConflicts: number;
  warnings: string[];
}

export interface ReplayOptions {
  sampleLimit?: number;
}

export interface PromoteRulesOptions {
  ids?: string[];
  allowConflicts?: boolean;
  dryRun?: boolean;
  sampleLimit?: number;
  position?: "append" | "prepend";
  beforeRuleId?: string;
}

export interface PromoteRulesResult {
  replay: RuleReplayReport;
  merge: Awaited<ReturnType<typeof mergeProposedRules>>;
}

interface Tier2Group {
  key: string;
  targetDir: string;
  fileExt: string;
  mimeSet: Set<string>;
  categorySet: Map<string, number>;
  sourceIds: Set<string>;
  samples: DecisionSample[];
}

function describeSamples(samples: readonly { fileName: string }[]): string {
  const names = samples.map((sample) => sample.fileName);
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown}, +${names.length - 3} more` : shown;
}

function mode(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
}

function normalizeSourceIds(ids: Iterable<string>): string[] | undefined {
  const unique = [...new Set(ids)];
  return unique.length > 0 ? unique : undefined;
}

function profileFor(sample: DecisionSample, sandboxRoot: string) {
  return {
    path: path.join(sandboxRoot, sample.targetDir, sample.fileName),
    name: sample.fileName,
    ext: sample.fileExt || path.extname(sample.fileName).toLowerCase(),
    mime: sample.mime,
    size: sample.size ?? 0,
    sha256: "0".repeat(64),
    textPreview: sample.textPreview ?? "",
    metadata: { mtimeMs: sample.createdAt, entries: archiveEvidence(sample) },
    ...(sample.sourceContext ? { sourceContext: sample.sourceContext } : {}),
    warnings: [],
  };
}

function undoProfileFor(undo: UndoCounterExample, sandboxRoot: string) {
  return {
    path: path.join(sandboxRoot, undo.predictedDir, undo.fileName),
    name: undo.fileName,
    ext: undo.fileExt || path.extname(undo.fileName).toLowerCase(),
    mime: undo.mime,
    size: 0,
    sha256: "0".repeat(64),
    textPreview: "",
    metadata: { mtimeMs: undo.createdAt },
    warnings: [],
  };
}

function sampleCostStats(samples: readonly DecisionSample[]): {
  totalTokens: number;
  costUsd: number;
  avgToolCalls: number;
} {
  let totalTokens = 0;
  let costUsd = 0;
  let toolCalls = 0;
  for (const sample of samples) {
    totalTokens += (sample.inputTokens ?? 0) + (sample.outputTokens ?? 0);
    costUsd += sample.costUsd ?? 0;
    toolCalls += sample.toolCalls ?? 0;
  }
  return {
    totalTokens,
    costUsd,
    avgToolCalls: samples.length > 0 ? Number((toolCalls / samples.length).toFixed(2)) : 0,
  };
}

function subClusterByTokens(
  samples: readonly DecisionSample[],
  minSamples: number,
): Array<{ token?: string; pattern?: string; samples: DecisionSample[] }> {
  let remaining = [...samples];
  const clusters: Array<{ token?: string; pattern?: string; samples: DecisionSample[] }> = [];

  for (;;) {
    if (remaining.length < minSamples) break;
    const tokenBuckets = new Map<string, DecisionSample[]>();
    for (const sample of remaining) {
      for (const token of new Set(meaningfulFileNameTokens(sample.fileName))) {
        const list = tokenBuckets.get(token) ?? [];
        list.push(sample);
        tokenBuckets.set(token, list);
      }
    }
    const candidates = [...tokenBuckets.entries()]
      .filter(([, list]) => list.length >= minSamples && list.length < remaining.length)
      .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length || a[0].localeCompare(b[0]));

    const best = candidates[0];
    if (!best) break;
    const [token, matched] = best;
    const matchedSet = new Set(matched);
    clusters.push({ token, pattern: escapeRegExp(token), samples: matched });
    remaining = remaining.filter((sample) => !matchedSet.has(sample));
  }

  if (remaining.length >= minSamples) {
    const leftoverPattern = deriveNamePattern(remaining.map((sample) => sample.fileName));
    clusters.push({
      ...(leftoverPattern ? { pattern: leftoverPattern } : {}),
      samples: remaining,
    });
  }
  return clusters;
}

function increment(counts: Record<string, number>, key: string | undefined): void {
  if (!key) return;
  counts[key] = (counts[key] ?? 0) + 1;
}

function replayMatch(matcher: RuleMatcher, profile: ReturnType<typeof profileFor>, sourceId?: string) {
  return matcher.matchTier1(profile, "move", sourceId) ?? matcher.matchTier1_5(profile, "move", sourceId);
}

/**
 * Turns the decision ledger into two kinds of rule candidates:
 * - repeated positive corrections (the existing preference table), and
 * - frequent Tier-2 decisions that never matched a deterministic rule.
 *
 * Analysis is read-only. Writing candidates is a separate, explicit step so a
 * broad pattern never silently becomes a proposal.
 */
export class RuleEvolutionService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;

  constructor(config: LoadedConfig, ledger: Ledger) {
    this.config = config;
    this.ledger = ledger;
  }

  analyze(options: AnalyzePatternsOptions = {}): Promise<PatternAnalysis> {
    const minSamples = Math.max(1, options.minSamples ?? this.config.agent.learning.promotionThreshold);
    const sampleLimit = Math.max(1, Math.min(options.sampleLimit ?? 2_000, 10_000));
    const preferenceLimit = Math.max(1, Math.min(options.preferenceLimit ?? 200, 200));

    const preferences = this.ledger
      .listPreferences(preferenceLimit)
      .filter((preference) => preference.sampleCount >= minSamples);
    const corrections = this.analyzeCorrections(preferences, minSamples);

    const tier2Samples = this.ledger.listTier2DecisionSamples(sampleLimit);
    const tier2 = this.analyzeTier2(tier2Samples, minSamples);

    return Promise.resolve({
      examined: {
        corrections: preferences.length,
        tier2Decisions: tier2Samples.length,
      },
      corrections,
      tier2,
      candidates: [...corrections, ...tier2].sort(
        (left, right) =>
          (right.costUsd ?? 0) - (left.costUsd ?? 0) ||
          (right.totalTokens ?? 0) - (left.totalTokens ?? 0) ||
          right.sampleCount - left.sampleCount ||
          left.ruleId.localeCompare(right.ruleId),
      ),
    });
  }

  private analyzeCorrections(
    preferences: ReturnType<Ledger["listPreferences"]>,
    minSamples: number,
  ): PatternCandidate[] {
    const candidates: PatternCandidate[] = [];
    for (const preference of preferences) {
      if (!isWorkspaceTargetDir(preference.correctedDir)) continue;
      const samples = this.ledger.listFeedbackSamples(preference, 20);
      if (samples.length < minSamples) continue;
      const namePattern = deriveNamePattern(samples.map((sample) => sample.fileName));
      const fileExt = preference.fileExt;
      const mime = preference.mime === "application/octet-stream" ? "" : preference.mime;
      if (!fileExt && !namePattern && !mime) continue;

      const sourceIds = undefined;
      const reasons = [`${samples.length} positive correction(s) point at ${preference.correctedDir}`];
      if (namePattern) reasons.push(`shared filename token: ${namePattern}`);
      if (preference.proposedAt) reasons.push("a proposal was already generated for this preference");

      candidates.push({
        key: preference.signature,
        source: "correction",
        ruleId: learnedRuleId(preference),
        description: `Learned from ${samples.length} correction(s): ${describeSamples(samples)} -> ${preference.correctedDir}`,
        targetDir: preference.correctedDir,
        category: preference.category ?? categoryFromTargetDir(preference.correctedDir),
        sampleCount: samples.length,
        sampleFileNames: samples.map((sample) => sample.fileName),
        fileExt,
        mime,
        ...(namePattern ? { namePattern } : {}),
        broad: isBroadCandidate(fileExt, namePattern, sourceIds),
        reasons,
        alreadyProposed: preference.proposedAt !== undefined,
      });
    }
    return candidates;
  }

  private analyzeTier2(samples: DecisionSample[], minSamples: number): PatternCandidate[] {
    const sourceById = new Map(this.config.sources.sources.map((source) => [source.id, source]));
    const groups = new Map<string, Tier2Group>();
    const scope = (sample: DecisionSample) =>
      sample.sourceId && sourceById.get(sample.sourceId)?.kind === "l2" ? sample.sourceId : "";
    const format = (sample: DecisionSample) => sample.fileExt.toLowerCase() || "<noext>";
    const groupKey = (sample: DecisionSample) =>
      `${format(sample)}|${sample.targetDir.toLowerCase()}|${scope(sample) || "*"}`;
    const content = mineContentPatterns(
      samples,
      groupKey,
      (sample) => `${format(sample)}|${scope(sample)}`,
      minSamples,
    );
    for (const sample of samples) {
      if (!isWorkspaceTargetDir(sample.targetDir)) continue;
      const scopedSource = scope(sample);
      const fileExt = sample.fileExt.toLowerCase();
      const key = groupKey(sample);
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          targetDir: sample.targetDir,
          fileExt,
          mimeSet: new Set(),
          categorySet: new Map(),
          sourceIds: new Set(),
          samples: [],
        };
        groups.set(key, group);
      }
      group.samples.push(sample);
      if (sample.mime && sample.mime !== "application/octet-stream") {
        group.mimeSet.add(sample.mime.toLowerCase());
      }
      if (sample.category) {
        group.categorySet.set(sample.category, (group.categorySet.get(sample.category) ?? 0) + 1);
      }
      if (scopedSource) group.sourceIds.add(scopedSource);
    }

    const candidates: PatternCandidate[] = [];
    for (const group of groups.values()) {
      if (group.samples.length < minSamples) continue;
      const globalNames = group.samples.map((sample) => sample.fileName);
      const globalPattern = deriveNamePattern(globalNames);
      const sourceIds = normalizeSourceIds(group.sourceIds);

      const clusters = globalPattern
        ? [{ pattern: globalPattern, samples: group.samples }]
        : subClusterByTokens(group.samples, minSamples);

      const emitCandidate = (
        clusterSamples: DecisionSample[],
        namePattern: string | undefined,
        clusterToken: string | undefined,
        evidence?: { contentPattern: string } | { archiveEntries: string[] },
      ): void => {
        const names = clusterSamples.map((sample) => sample.fileName);
        const mime = group.mimeSet.size === 1 ? ([...group.mimeSet][0] ?? "") : "";
        const category =
          mode(
            [...group.categorySet.entries()].flatMap(([name, count]) => Array<string>(count).fill(name)),
          ) ?? categoryFromTargetDir(group.targetDir);
        const broad = !evidence && isBroadCandidate(group.fileExt, namePattern, sourceIds);
        const costStats = sampleCostStats(clusterSamples);
        const reasons = [`${clusterSamples.length} Tier-2 decision(s) landed in ${group.targetDir}`];
        if (evidence) reasons.push("recurring Tier-1.5 signal exclusive to this destination in the sample");
        if (group.fileExt) reasons.push(`extension ${group.fileExt}`);
        if (namePattern) reasons.push(`shared filename token: ${namePattern}`);
        if (sourceIds) reasons.push(`scoped to source(s) ${sourceIds.join(", ")}`);
        if (costStats.totalTokens > 0 || costStats.costUsd > 0) {
          reasons.push(
            `cost ${costStats.totalTokens} tokens ($${costStats.costUsd.toFixed(4)}), avg ${costStats.avgToolCalls} probes`,
          );
        }
        if (broad) reasons.push("no name pattern or source scope; too broad to auto-propose");

        const clusterKey = clusterToken ? `${group.key}|${clusterToken}` : group.key;
        candidates.push({
          key: clusterKey,
          source: "tier2",
          ruleId: tier2RuleId({ key: clusterKey, targetDir: group.targetDir }),
          description: `Frequent Tier-2 decisions (${clusterSamples.length}): ${describeSamples(clusterSamples)} -> ${group.targetDir}`,
          targetDir: group.targetDir,
          category,
          sampleCount: clusterSamples.length,
          sampleFileNames: names.slice(0, 20),
          fileExt: group.fileExt,
          mime,
          ...evidence,
          ...(namePattern ? { namePattern } : {}),
          ...(sourceIds ? { sourceIds } : {}),
          broad,
          reasons,
          alreadyProposed: false,
          totalTokens: costStats.totalTokens,
          costUsd: costStats.costUsd,
          avgToolCalls: costStats.avgToolCalls,
        });
      };

      for (const { signal, samples: matches } of content.get(group.key) ?? []) {
        const { key, ...evidence } = signal;
        emitCandidate(matches, undefined, key, evidence);
      }
      if (clusters.length === 0) {
        emitCandidate(group.samples, undefined, undefined);
      } else {
        for (const cluster of clusters) {
          emitCandidate(cluster.samples, cluster.pattern, cluster.token);
        }
      }
    }
    return candidates.sort(
      (left, right) =>
        (right.costUsd ?? 0) - (left.costUsd ?? 0) ||
        (right.totalTokens ?? 0) - (left.totalTokens ?? 0) ||
        right.sampleCount - left.sampleCount,
    );
  }

  async writeCandidates(
    candidates: readonly PatternCandidate[],
    options: WriteCandidatesOptions = {},
  ): Promise<WriteCandidatesResult> {
    const active = loadRulesFile(this.config.paths.rules, {
      sourceIds: this.config.sources.sources.map((source) => source.id),
    });
    const proposed = loadProposedRulesFile(this.config.configDir, {
      sourceIds: this.config.sources.sources.map((source) => source.id),
    });
    const existing = new Set([
      ...active.rules.map((rule) => rule.id),
      ...proposed.rules.map((rule) => rule.id),
    ]);
    const written: WrittenCandidate[] = [];
    const skipped: SkippedCandidate[] = [];

    for (const candidate of candidates) {
      if (candidate.broad && !options.includeBroad) {
        skipped.push({
          ruleId: candidate.ruleId,
          reason: "broad candidate (add a name pattern or source scope, or pass includeBroad)",
        });
        continue;
      }
      if (existing.has(candidate.ruleId)) {
        skipped.push({ ruleId: candidate.ruleId, reason: "already active or already proposed" });
        continue;
      }
      try {
        const result = await appendProposedRule(this.config.configDir, {
          id: candidate.ruleId,
          description: candidate.description,
          ...(candidate.fileExt ? { extensions: [candidate.fileExt] } : {}),
          ...(candidate.mime ? { mimePrefixes: [candidate.mime] } : {}),
          ...(candidate.namePattern ? { namePattern: candidate.namePattern } : {}),
          ...(candidate.contentPattern ? { contentPattern: candidate.contentPattern } : {}),
          ...(candidate.archiveEntries ? { archiveEntries: candidate.archiveEntries } : {}),
          ...(candidate.sourceIds ? { sourceIds: candidate.sourceIds } : {}),
          ...(candidate.strategy && candidate.strategy !== "lifecycle-archive"
            ? { strategy: candidate.strategy }
            : {}),
          targetDir: candidate.targetDir,
          category: candidate.category,
          confidence: candidate.source === "correction" ? 0.85 : 0.9,
        });
        existing.add(candidate.ruleId);
        written.push({ candidate, ruleId: result.rule.id, file: result.file });
      } catch (error) {
        skipped.push({
          ruleId: candidate.ruleId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { written, skipped };
  }

  replay(options: ReplayOptions = {}): Promise<RuleReplayReport> {
    const sourceIds = this.config.sources.sources.map((source) => source.id);
    const active = loadRulesFile(this.config.paths.rules, { sourceIds });
    const proposed = loadProposedRulesFile(this.config.configDir, { sourceIds });
    const samples = this.ledger.listReplaySamples(
      Math.max(1, Math.min(options.sampleLimit ?? 1_000, 10_000)),
    );
    const undoExamples = this.ledger.listUndoCounterExamples(500);

    const activeMatcher = new RuleMatcher(active.rules);
    const combinedMatcher = new RuleMatcher([...active.rules, ...proposed.rules]);
    const proposalMatchers = proposed.rules.map((rule) => ({
      rule,
      matcher: new RuleMatcher([rule]),
    }));

    const activeByRule: Record<string, number> = {};
    const combinedByRule: Record<string, number> = {};
    const proposals: ProposalReplay[] = proposalMatchers.map(({ rule }) => ({
      ruleId: rule.id,
      targetDir: rule.action.targetDir,
      matchedSamples: 0,
      newHits: 0,
      redundant: 0,
      shadowed: 0,
      undoConflicts: 0,
      expectedMatches: 0,
      expectedMismatches: 0,
      conflicts: [],
    }));

    let activeMatched = 0;
    let activeMismatches = 0;
    let combinedMatched = 0;
    let newHits = 0;
    let sizeUnknown = 0;

    for (const sample of samples) {
      if (sample.size === undefined) sizeUnknown += 1;
      const profile = profileFor(sample, this.config.agent.sandbox.root);
      const activePlan = replayMatch(activeMatcher, profile, sample.sourceId);
      const combinedPlan = replayMatch(combinedMatcher, profile, sample.sourceId);

      if (activePlan) {
        activeMatched += 1;
        increment(activeByRule, activePlan.ruleId);
        if (activePlan.targetDir !== sample.targetDir) activeMismatches += 1;
      }
      if (combinedPlan) {
        combinedMatched += 1;
        increment(combinedByRule, combinedPlan.ruleId);
        if (!activePlan) newHits += 1;
      }

      proposalMatchers.forEach(({ rule, matcher }, index) => {
        const plan = matcher.match(profile, "move", sample.sourceId);
        if (!plan) return;
        const stat = proposals[index];
        if (!stat) return;
        stat.matchedSamples += 1;
        if (activePlan) {
          if (activePlan.targetDir === plan.targetDir) {
            stat.redundant += 1;
          } else {
            stat.shadowed += 1;
            if (stat.conflicts.length < 20) {
              stat.conflicts.push({
                sampleName: sample.fileName,
                expectedDir: sample.targetDir,
                activeRuleId: activePlan.ruleId ?? "<unknown>",
                activeTargetDir: activePlan.targetDir,
                proposedRuleId: rule.id,
                proposedTargetDir: plan.targetDir,
              });
            }
          }
        } else {
          stat.newHits += 1;
          if (plan.targetDir === sample.targetDir) stat.expectedMatches += 1;
          else stat.expectedMismatches += 1;
        }
      });
    }

    for (const undo of undoExamples) {
      const profile = undoProfileFor(undo, this.config.agent.sandbox.root);
      proposalMatchers.forEach(({ rule, matcher }, index) => {
        const plan = matcher.match(profile, "move");
        if (!plan) return;
        if (plan.targetDir.toLowerCase() !== undo.predictedDir.toLowerCase()) return;
        const stat = proposals[index];
        if (!stat) return;
        stat.undoConflicts = (stat.undoConflicts ?? 0) + 1;
        if (stat.conflicts.length < 20) {
          stat.conflicts.push({
            sampleName: undo.fileName,
            expectedDir: `_Undo(${undo.reason ?? "rejected earlier"})`,
            activeRuleId: "user-undo",
            activeTargetDir: undo.predictedDir,
            proposedRuleId: rule.id,
            proposedTargetDir: plan.targetDir,
            kind: "undo-regression",
          });
        }
      });
    }

    const warnings: string[] = [];
    if (samples.length === 0 && undoExamples.length === 0) {
      warnings.push("No historical decisions yet; replay has nothing to compare.");
    }
    if (sizeUnknown > 0) {
      warnings.push(
        `${sizeUnknown} historical sample(s) have no recorded size; size-constrained rules may under-match.`,
      );
    }
    const proposedIds = new Set(proposed.rules.map((rule) => rule.id));
    if (proposed.rules.length === 0) warnings.push("rules.proposed.yaml has no proposals.");

    return Promise.resolve({
      samples: samples.length,
      active: { matched: activeMatched, expectedMismatches: activeMismatches, byRule: activeByRule },
      combined: { matched: combinedMatched, newHits, byRule: combinedByRule },
      proposals: proposals.filter((proposal) => proposedIds.has(proposal.ruleId)),
      totalConflicts: proposals.reduce(
        (total, proposal) =>
          total + proposal.shadowed + proposal.expectedMismatches + (proposal.undoConflicts ?? 0),
        0,
      ),
      warnings,
    });
  }

  async promote(options: PromoteRulesOptions = {}): Promise<PromoteRulesResult> {
    const replay = await this.replay({
      ...(options.sampleLimit !== undefined ? { sampleLimit: options.sampleLimit } : {}),
    });
    const selected = options.ids ? new Set(options.ids) : undefined;
    const relevant = selected
      ? replay.proposals.filter((proposal) => selected.has(proposal.ruleId))
      : replay.proposals;
    const shadowedConflicts = relevant.reduce((total, proposal) => total + proposal.shadowed, 0);
    const undoConflicts = relevant.reduce((total, proposal) => total + (proposal.undoConflicts ?? 0), 0);
    const mismatches = relevant.reduce((total, proposal) => total + proposal.expectedMismatches, 0);
    const conflicts = shadowedConflicts + undoConflicts + mismatches;
    if (conflicts > 0 && !options.allowConflicts) {
      throw new ConfigError(
        `Replay found ${conflicts} conflict(s) (${shadowedConflicts} shadowed, ${undoConflicts} undo regression, ${mismatches} historical mismatch). ` +
          "Run `pifv rules test` and either edit the proposal or pass --allow-conflicts deliberately.",
      );
    }

    const merge = await mergeProposedRules(this.config.configDir, {
      ...(options.ids ? { ids: options.ids } : {}),
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.position ? { position: options.position } : {}),
      ...(options.beforeRuleId ? { beforeRuleId: options.beforeRuleId } : {}),
      sourceIds: this.config.sources.sources.map((source) => source.id),
    });
    return { replay, merge };
  }
}
