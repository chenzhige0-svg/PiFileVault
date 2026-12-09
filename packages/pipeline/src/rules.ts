import path from "node:path";

import {
  renderRenameTemplate,
  type ActionPlan,
  type ConcreteSourceStrategy,
  type FileProfile,
  type RuleConfig,
  type SourceStrategy,
} from "@pifv/shared";

interface CompiledRule {
  rule: RuleConfig;
  pattern?: RegExp;
  excludePatterns: RegExp[];
  contentPattern?: RegExp;
  excludeContentPatterns: RegExp[];
  archiveEntries?: string[];
  isContentRule: boolean;
}

function isContentRuleConfig(rule: RuleConfig): boolean {
  return Boolean(rule.match.archiveEntries?.length || rule.match.contentPattern);
}

function entryMatchesPattern(entry: string, pattern: string): boolean {
  const normalizedEntry = entry.replace(/\\/g, "/").toLowerCase();
  const normalizedPattern = pattern.replace(/\\/g, "/").toLowerCase();
  if (normalizedEntry === normalizedPattern) return true;
  if (normalizedEntry.endsWith(`/${normalizedPattern}`)) return true;
  return path.posix.basename(normalizedEntry) === normalizedPattern;
}

export class RuleMatcher {
  private readonly rules: CompiledRule[];
  private readonly tier1Rules: CompiledRule[];
  private readonly tier1_5Rules: CompiledRule[];

  constructor(rules: RuleConfig[]) {
    this.rules = rules
      .filter((rule) => rule.enabled)
      .map((rule, index) => ({ rule, index }))
      .sort(
        (left, right) => (right.rule.priority ?? 0) - (left.rule.priority ?? 0) || left.index - right.index,
      )
      .map(({ rule }) => ({
        rule,
        // Filename matching is case-insensitive, matching Windows semantics.
        ...(rule.match.namePattern ? { pattern: new RegExp(rule.match.namePattern, "i") } : {}),
        excludePatterns: (rule.match.excludeNamePatterns ?? []).map((pattern) => new RegExp(pattern, "i")),
        ...(rule.match.contentPattern ? { contentPattern: new RegExp(rule.match.contentPattern, "i") } : {}),
        excludeContentPatterns: (rule.match.excludeContentPatterns ?? []).map(
          (pattern) => new RegExp(pattern, "i"),
        ),
        ...(rule.match.archiveEntries?.length ? { archiveEntries: rule.match.archiveEntries } : {}),
        isContentRule: isContentRuleConfig(rule),
      }));
    this.tier1Rules = this.rules.filter((compiled) => !compiled.isContentRule);
    this.tier1_5Rules = this.rules.filter((compiled) => compiled.isContentRule);
  }

  get hasContentRules(): boolean {
    return this.tier1_5Rules.length > 0;
  }

  match(profile: FileProfile, fallbackStrategy: SourceStrategy, sourceId?: string): ActionPlan | undefined {
    return this.matchList(this.rules, profile, fallbackStrategy, sourceId);
  }

  /**
   * Tier-1 deterministic metadata-only rules (no content extraction needed).
   * `explicitSourceOnly` ignores global rules so cache/hot observation cannot be
   * overridden unless a rule names this source in `match.sourceIds`.
   */
  matchTier1(
    profile: FileProfile,
    fallbackStrategy: SourceStrategy,
    sourceId?: string,
    options: { explicitSourceOnly?: boolean } = {},
  ): ActionPlan | undefined {
    return this.matchList(this.tier1Rules, profile, fallbackStrategy, sourceId, options);
  }

  /** Tier-1.5 lightweight content/archive-manifest rules. */
  matchTier1_5(
    profile: FileProfile,
    fallbackStrategy: SourceStrategy,
    sourceId?: string,
  ): ActionPlan | undefined {
    return this.matchList(this.tier1_5Rules, profile, fallbackStrategy, sourceId);
  }

  private matchList(
    compiledRules: readonly CompiledRule[],
    profile: FileProfile,
    fallbackStrategy: SourceStrategy,
    sourceId: string | undefined,
    options: { explicitSourceOnly?: boolean } = {},
  ): ActionPlan | undefined {
    for (const compiled of compiledRules) {
      const { rule, excludePatterns, excludeContentPatterns } = compiled;
      if (options.explicitSourceOnly && !rule.match.sourceIds?.length) continue;
      if (excludePatterns.some((exclude) => exclude.test(profile.name))) continue;
      if (
        excludeContentPatterns.length > 0 &&
        profile.textPreview &&
        excludeContentPatterns.some((exclude) => exclude.test(profile.textPreview))
      ) {
        continue;
      }
      if (this.matches(profile, compiled, sourceId)) {
        const targetName = this.renderTargetName(profile, rule);
        const tier: 1 | 1.5 = compiled.isContentRule ? 1.5 : 1;
        const concreteFallback: ConcreteSourceStrategy =
          fallbackStrategy === "lifecycle-archive" ? "copy" : fallbackStrategy;
        return {
          sourcePath: profile.path,
          targetDir: rule.action.targetDir,
          ...(targetName ? { targetName } : {}),
          category: rule.action.category,
          confidence: rule.action.confidence,
          strategy: rule.action.strategy ?? concreteFallback,
          reasons: [
            `Matched Tier-${tier} rule "${rule.id}"${rule.description ? `: ${rule.description}` : ""}`,
          ],
          ruleId: rule.id,
          tags: [],
          review: false,
          router: "rule",
          tier,
        };
      }
    }
    return undefined;
  }

  private matches(profile: FileProfile, compiled: CompiledRule, sourceId: string | undefined): boolean {
    const { rule, pattern, contentPattern, archiveEntries } = compiled;
    const match = rule.match;
    if (match.extensions?.length) {
      const extension = profile.ext.toLowerCase();
      const allowed = match.extensions.map((entry) => {
        const lower = entry.toLowerCase();
        return lower.startsWith(".") ? lower : `.${lower}`;
      });
      if (!allowed.includes(extension)) return false;
    }
    if (match.mimePrefixes?.length) {
      if (!match.mimePrefixes.some((prefix) => profile.mime.toLowerCase().startsWith(prefix.toLowerCase()))) {
        return false;
      }
    }
    if (match.sourceIds?.length) {
      if (!sourceId || !match.sourceIds.includes(sourceId)) return false;
    }
    if (match.sourceSoftware?.length) {
      const software = profile.sourceContext?.software?.trim().toLowerCase();
      if (!software || !match.sourceSoftware.some((entry) => entry.trim().toLowerCase() === software)) {
        return false;
      }
    }
    if (match.sourceProjects?.length) {
      const project = profile.sourceContext?.channelOrProject?.trim().toLowerCase();
      if (!project || !match.sourceProjects.some((entry) => entry.trim().toLowerCase() === project)) {
        return false;
      }
    }
    if (pattern && !pattern.test(profile.name)) return false;
    if (match.minSizeBytes !== undefined && profile.size < match.minSizeBytes) return false;
    if (match.maxSizeBytes !== undefined && profile.size > match.maxSizeBytes) return false;

    if (archiveEntries?.length) {
      const entries = Array.isArray(profile.metadata.entries)
        ? profile.metadata.entries.filter((entry): entry is string => typeof entry === "string")
        : [];
      if (entries.length === 0) return false;
      const hit = archiveEntries.some((target) =>
        entries.some((entry) => entryMatchesPattern(entry, target)),
      );
      if (!hit) return false;
    }

    if (contentPattern) {
      const ocrText = typeof profile.metadata.ocrText === "string" ? profile.metadata.ocrText : "";
      const text = `${profile.textPreview}\n${ocrText}`.trim();
      if (!text || !contentPattern.test(text)) return false;
    }

    return true;
  }

  private renderTargetName(profile: FileProfile, rule: RuleConfig): string | undefined {
    const template = rule.action.renameTemplate;
    if (!template) return undefined;
    try {
      const mtimeMs = typeof profile.metadata.mtimeMs === "number" ? profile.metadata.mtimeMs : undefined;
      const metadata = profile.sourceContext?.sidecarMetadata;
      const title =
        typeof metadata?.title === "string"
          ? metadata.title
          : typeof metadata?.displayTitle === "string"
            ? metadata.displayTitle
            : undefined;
      const rendered = renderRenameTemplate(template, {
        name: profile.name,
        ext: profile.ext,
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        category: rule.action.category,
        ...(profile.sourceContext?.software ? { software: profile.sourceContext.software } : {}),
        ...(profile.sourceContext?.channelOrProject
          ? { project: profile.sourceContext.channelOrProject }
          : {}),
        ...(title ? { title } : {}),
      });
      if (!rendered) return undefined;
      // Templates normally omit {ext}; the action plan should still carry a
      // complete filename, and the pipeline re-checks the original extension.
      if (profile.ext && !rendered.toLowerCase().endsWith(profile.ext.toLowerCase())) {
        return `${rendered}${profile.ext}`;
      }
      return rendered;
    } catch {
      // Invalid templates are rejected when config is loaded. If a direct
      // caller bypassed validation, keep the original name rather than fail.
      return undefined;
    }
  }
}
