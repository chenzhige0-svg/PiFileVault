import {
  renderRenameTemplate,
  type ActionPlan,
  type FileProfile,
  type RuleConfig,
  type SourceStrategy,
} from "@pifv/shared";

interface CompiledRule {
  rule: RuleConfig;
  pattern?: RegExp;
  excludePatterns: RegExp[];
}

export class RuleMatcher {
  private readonly rules: CompiledRule[];

  constructor(rules: RuleConfig[]) {
    this.rules = rules.filter((rule) => rule.enabled).map((rule) => ({
      rule,
      // Filename matching is case-insensitive, matching Windows semantics.
      ...(rule.match.namePattern ? { pattern: new RegExp(rule.match.namePattern, "i") } : {}),
      excludePatterns: (rule.match.excludeNamePatterns ?? []).map((pattern) => new RegExp(pattern, "i")),
    }));
  }

  match(
    profile: FileProfile,
    fallbackStrategy: SourceStrategy,
    sourceId?: string,
  ): ActionPlan | undefined {
    for (const { rule, pattern, excludePatterns } of this.rules) {
      if (excludePatterns.some((exclude) => exclude.test(profile.name))) continue;
      if (this.matches(profile, rule, pattern, sourceId)) {
        const targetName = this.renderTargetName(profile, rule);
        return {
          sourcePath: profile.path,
          targetDir: rule.action.targetDir,
          ...(targetName ? { targetName } : {}),
          category: rule.action.category,
          confidence: rule.action.confidence,
          strategy: rule.action.strategy ?? fallbackStrategy,
          reasons: [`Matched Tier-1 rule "${rule.id}"${rule.description ? `: ${rule.description}` : ""}`],
          ruleId: rule.id,
          tags: [],
          review: false,
          router: "rule",
        };
      }
    }
    return undefined;
  }

  private matches(
    profile: FileProfile,
    rule: RuleConfig,
    pattern: RegExp | undefined,
    sourceId: string | undefined,
  ): boolean {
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
    if (pattern && !pattern.test(profile.name)) return false;
    if (match.minSizeBytes !== undefined && profile.size < match.minSizeBytes) return false;
    if (match.maxSizeBytes !== undefined && profile.size > match.maxSizeBytes) return false;
    return true;
  }

  private renderTargetName(profile: FileProfile, rule: RuleConfig): string | undefined {
    const template = rule.action.renameTemplate;
    if (!template) return undefined;
    try {
      const mtimeMs =
        typeof profile.metadata.mtimeMs === "number" ? profile.metadata.mtimeMs : undefined;
      const rendered = renderRenameTemplate(template, {
        name: profile.name,
        ext: profile.ext,
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        category: rule.action.category,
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
