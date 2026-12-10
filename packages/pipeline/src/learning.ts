import {
  AMBIGUOUS_FEEDBACK_EXTENSIONS,
  ConfigError,
  appendProposedRule,
  categoryFromTargetDir,
  deriveNamePattern,
  isWorkspaceTargetDir,
  learnedRuleId,
  type FeedbackEvent,
  type FileProfile,
  type LoadedConfig,
  type PreferenceRecord,
} from "@pifv/shared";
import type { Ledger } from "@pifv/fs-guard";

export interface PromotedRule {
  signature: string;
  ruleId: string;
  file: string;
  targetDir: string;
  sampleCount: number;
  sampleFileNames: string[];
}

export interface ProjectProposalInput {
  preference: PreferenceRecord;
  samples: FeedbackEvent[];
  threshold: number;
}

export interface ProjectProposalResult {
  handled: boolean;
  /** Human-readable destination, e.g. `project-library:lib_...` preview id. */
  file?: string;
  ruleId?: string;
}

/** Injected by the host so pipeline never imports the project-library server. */
export interface ProjectProposalSink {
  propose(input: ProjectProposalInput): Promise<ProjectProposalResult>;
}

function describeSamples(samples: FeedbackEvent[]): string {
  const names = samples.map((sample) => sample.fileName);
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown}, +${names.length - 3} more` : shown;
}

/**
 * Owns the short-term recall and the long-term promotion of corrections.
 * The ledger records raw events; this class turns repeated positive events
 * into inert proposals under `rules.proposed.yaml`, never into active rules.
 */
export class LearningService {
  private readonly config: LoadedConfig;
  private readonly ledger: Ledger;
  private projectProposals?: ProjectProposalSink;

  constructor(config: LoadedConfig, ledger: Ledger) {
    this.config = config;
    this.ledger = ledger;
  }

  setProjectProposalSink(sink: ProjectProposalSink | undefined): void {
    this.projectProposals = sink;
  }

  get enabled(): boolean {
    return this.config.agent.learning.enabled;
  }

  /** Few-shot corrections injected into the Tier-2 router input. */
  recall(profile: FileProfile, sourceId?: string): FeedbackEvent[] {
    if (!this.enabled) return [];
    return this.ledger.recallFeedback(
      {
        name: profile.name,
        ext: profile.ext,
        mime: profile.mime,
        path: profile.path,
        ...(profile.textPreview ? { textPreview: profile.textPreview } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(profile.sourceContext?.software ? { software: profile.sourceContext.software } : {}),
        ...(profile.sourceContext?.channelOrProject
          ? { channelOrProject: profile.sourceContext.channelOrProject }
          : {}),
      },
      this.config.agent.learning.feedbackRecallLimit,
    );
  }

  /**
   * Promotes every preference that reached the configured threshold.
   * Unpromotable broad preferences are marked evaluated at their current
   * sampleCount so repeated runs do not re-scan them until more samples arrive.
   */
  async promote(): Promise<PromotedRule[]> {
    if (!this.enabled) return [];
    const threshold = this.config.agent.learning.promotionThreshold;
    const preferences = this.ledger.listPromotablePreferences(threshold);
    const promoted: PromotedRule[] = [];

    for (const preference of preferences) {
      if (!isWorkspaceTargetDir(preference.correctedDir)) {
        this.ledger.markPreferenceProposed(preference.signature);
        continue;
      }

      const samples = this.ledger.listFeedbackSamples(preference, 20);
      if (samples.length < threshold) {
        this.ledger.markPreferenceEvaluated(preference.signature, preference.sampleCount);
        continue;
      }

      const projectProposal = await this.projectProposals?.propose({
        preference,
        samples,
        threshold,
      });
      if (projectProposal?.handled) {
        this.ledger.markPreferenceProposed(preference.signature);
        promoted.push({
          signature: preference.signature,
          ruleId: projectProposal.ruleId ?? learnedRuleId(preference),
          file: projectProposal.file ?? "project-library",
          targetDir: preference.correctedDir,
          sampleCount: samples.length,
          sampleFileNames: samples.map((sample) => sample.fileName),
        });
        continue;
      }

      const namePattern = deriveNamePattern(samples.map((sample) => sample.fileName));
      const extensions = preference.fileExt ? [preference.fileExt] : [];
      const mimePrefixes =
        preference.mime && preference.mime !== "application/octet-stream" ? [preference.mime] : [];
      const onlyAmbiguousExt =
        !namePattern &&
        extensions.length > 0 &&
        extensions.every((ext) => AMBIGUOUS_FEEDBACK_EXTENSIONS.has(ext.toLowerCase()));
      if ((extensions.length === 0 && !namePattern && mimePrefixes.length === 0) || onlyAmbiguousExt) {
        this.ledger.markPreferenceEvaluated(preference.signature, preference.sampleCount);
        continue;
      }

      const ruleId = learnedRuleId(preference);
      try {
        const result = await appendProposedRule(this.config.configDir, {
          id: ruleId,
          description: `Learned from ${samples.length} user correction(s): ${describeSamples(samples)} -> ${preference.correctedDir}`,
          ...(extensions.length ? { extensions } : {}),
          ...(namePattern ? { namePattern } : {}),
          ...(mimePrefixes.length ? { mimePrefixes } : {}),
          targetDir: preference.correctedDir,
          category: preference.category ?? categoryFromTargetDir(preference.correctedDir),
          confidence: 0.85,
        });
        promoted.push({
          signature: preference.signature,
          ruleId: result.rule.id,
          file: result.file,
          targetDir: preference.correctedDir,
          sampleCount: samples.length,
          sampleFileNames: samples.map((sample) => sample.fileName),
        });
      } catch (error) {
        // A hand-edited proposal with the same deterministic id is already the
        // desired end state; mark it and move on.
        if (!(error instanceof ConfigError) || !error.message.includes("already exists")) {
          throw error;
        }
      }

      this.ledger.markPreferenceProposed(preference.signature);
    }

    return promoted;
  }
}
