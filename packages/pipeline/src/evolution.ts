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
  mergeProposedRules,
  tier2RuleId,
  type LoadedConfig,
  type SourceStrategy,
} from "@pifv/shared";
import type { DecisionSample, Ledger } from "@pifv/fs-guard";

import { RuleMatcher } from "./rules.js";

/**
 * Formats whose meaning lives in the content, not the container. An
 * extension-only Tier-1 rule for these would hijack every PDF/DOCX/photo, so
 * analysis emits them as broad candidates unless a name pattern or source
 * scope narrows them.
 */
const AMBIGUOUS_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".odt",
  ".rtf",
  ".xls",
  ".xlsx",
  ".ods",
  ".csv",
  ".ppt",
  ".pptx",
  ".odp",
  ".txt",
  ".md",
  ".markdown",
  ".rst",
  ".log",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".webp",
  ".tif",
  ".tiff",
  ".heic",
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".mp4",
  ".mkv",
  ".mov",
  ".avi",
  ".webm",
  ".wmv",
  ".flv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
]);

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
  sourceIds?: string[];
  strategy?: SourceStrategy;
  broad: boolean;
  reasons: string[];
  alreadyProposed: boolean;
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
}

export interface ProposalReplay {
  ruleId: string;
  targetDir: string;
  matchedSamples: number;
  newHits: number;
  redundant: number;
  shadowed: number;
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

function isBroadCandidate(fileExt: string, namePattern: string | undefined, sourceIds: string[] | undefined): boolean {
  if (namePattern || sourceIds?.length) return false;
  if (!fileExt) return true;
  return AMBIGUOUS_EXTENSIONS.has(fileExt.toLowerCase());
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
    textPreview: "",
    metadata: { mtimeMs: sample.createdAt },
    warnings: [],
  };
}

function increment(counts: Record<string, number>, key: string | undefined): void {
  if (!key) return;
  counts[key] = (counts[key] ?? 0) + 1;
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

  async analyze(options: AnalyzePatternsOptions = {}): Promise<PatternAnalysis> {
    const minSamples = Math.max(1, options.minSamples ?? this.config.agent.learning.promotionThreshold);
    const sampleLimit = Math.max(1, Math.min(options.sampleLimit ?? 2_000, 10_000));
    const preferenceLimit = Math.max(1, Math.min(options.preferenceLimit ?? 200, 200));

    const preferences = this.ledger
      .listPreferences(preferenceLimit)
      .filter((preference) => preference.sampleCount >= minSamples);
    const corrections = this.analyzeCorrections(preferences, minSamples);

    const tier2Samples = this.ledger.listTier2DecisionSamples(sampleLimit);
    const tier2 = this.analyzeTier2(tier2Samples, minSamples);

    return {
      examined: {
        corrections: preferences.length,
        tier2Decisions: tier2Samples.length,
      },
      corrections,
      tier2,
      candidates: [...corrections, ...tier2].sort(
        (left, right) => right.sampleCount - left.sampleCount || left.ruleId.localeCompare(right.ruleId),
      ),
    };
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
      const reasons = [
        `${samples.length} positive correction(s) point at ${preference.correctedDir}`,
      ];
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

    for (const sample of samples) {
      if (!isWorkspaceTargetDir(sample.targetDir)) continue;
      const source = sample.sourceId ? sourceById.get(sample.sourceId) : undefined;
      const sourceKind = source?.kind;
      // Scope a rule to one L2 cache; L1 sources share the global rule space.
      const scopedSource = sourceKind === "l2" && sample.sourceId ? sample.sourceId : "";
      const fileExt = sample.fileExt.toLowerCase();
      const key = `${fileExt || "<noext>"}|${sample.targetDir.toLowerCase()}|${scopedSource || "*"}`;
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
      const names = group.samples.map((sample) => sample.fileName);
      const namePattern = deriveNamePattern(names);
      const sourceIds = normalizeSourceIds(group.sourceIds);
      const mime = group.mimeSet.size === 1 ? [...group.mimeSet][0] ?? "" : "";
      const category =
        mode([...group.categorySet.entries()].flatMap(([name, count]) => Array<string>(count).fill(name))) ??
        categoryFromTargetDir(group.targetDir);
      const broad = isBroadCandidate(group.fileExt, namePattern, sourceIds);
      const reasons = [
        `${group.samples.length} Tier-2 decision(s) landed in ${group.targetDir}`,
      ];
      if (group.fileExt) reasons.push(`extension ${group.fileExt}`);
      if (namePattern) reasons.push(`shared filename token: ${namePattern}`);
      if (sourceIds) reasons.push(`scoped to source(s) ${sourceIds.join(", ")}`);
      if (broad) reasons.push("no name pattern or source scope; too broad to auto-propose");

      candidates.push({
        key: group.key,
        source: "tier2",
        ruleId: tier2RuleId({ key: group.key, targetDir: group.targetDir }),
        description: `Frequent Tier-2 decisions (${group.samples.length}): ${describeSamples(group.samples)} -> ${group.targetDir}`,
        targetDir: group.targetDir,
        category,
        sampleCount: group.samples.length,
        sampleFileNames: names.slice(0, 20),
        fileExt: group.fileExt,
        mime,
        ...(namePattern ? { namePattern } : {}),
        ...(sourceIds ? { sourceIds } : {}),
        broad,
        reasons,
        alreadyProposed: false,
      });
    }
    return candidates.sort((left, right) => right.sampleCount - left.sampleCount);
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
    const existing = new Set([...active.rules.map((rule) => rule.id), ...proposed.rules.map((rule) => rule.id)]);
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
          ...(candidate.sourceIds ? { sourceIds: candidate.sourceIds } : {}),
          ...(candidate.strategy ? { strategy: candidate.strategy } : {}),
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

  async replay(options: ReplayOptions = {}): Promise<RuleReplayReport> {
    const sourceIds = this.config.sources.sources.map((source) => source.id);
    const active = loadRulesFile(this.config.paths.rules, { sourceIds });
    const proposed = loadProposedRulesFile(this.config.configDir, { sourceIds });
    const samples = this.ledger.listReplaySamples(
      Math.max(1, Math.min(options.sampleLimit ?? 1_000, 10_000)),
    );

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
      const activePlan = activeMatcher.match(profile, "move", sample.sourceId);
      const combinedPlan = combinedMatcher.match(profile, "move", sample.sourceId);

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

    const warnings: string[] = [];
    if (samples.length === 0) {
      warnings.push("No historical decisions yet; replay has nothing to compare.");
    }
    if (sizeUnknown > 0) {
      warnings.push(
        `${sizeUnknown} historical sample(s) have no recorded size; size-constrained rules may under-match.`,
      );
    }
    const proposedIds = new Set(proposed.rules.map((rule) => rule.id));
    if (proposed.rules.length === 0) warnings.push("rules.proposed.yaml has no proposals.");

    return {
      samples: samples.length,
      active: { matched: activeMatched, expectedMismatches: activeMismatches, byRule: activeByRule },
      combined: { matched: combinedMatched, newHits, byRule: combinedByRule },
      proposals: proposals.filter((proposal) => proposedIds.has(proposal.ruleId)),
      totalConflicts: proposals.reduce((total, proposal) => total + proposal.shadowed, 0),
      warnings,
    };
  }

  async promote(options: PromoteRulesOptions = {}): Promise<PromoteRulesResult> {
    const replay = await this.replay({
      ...(options.sampleLimit !== undefined ? { sampleLimit: options.sampleLimit } : {}),
    });
    const selected = options.ids ? new Set(options.ids) : undefined;
    const relevant = selected
      ? replay.proposals.filter((proposal) => selected.has(proposal.ruleId))
      : replay.proposals;
    const conflicts = relevant.reduce((total, proposal) => total + proposal.shadowed, 0);
    if (conflicts > 0 && !options.allowConflicts) {
      throw new ConfigError(
        `Replay found ${conflicts} conflict(s) where an active rule shadows a proposal. ` +
          "Run `pifv rules test` and either edit the proposal or pass --allow-conflicts deliberately.",
      );
    }

    const merge = await mergeProposedRules(this.config.configDir, {
      ...(options.ids ? { ids: options.ids } : {}),
      ...(options.dryRun ? { dryRun: true } : {}),
      sourceIds: this.config.sources.sources.map((source) => source.id),
    });
    return { replay, merge };
  }
}
