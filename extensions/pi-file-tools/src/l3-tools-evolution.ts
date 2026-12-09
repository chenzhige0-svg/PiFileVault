import path from "node:path";

import { appendProposedRule } from "@pifv/shared";
import { Type, type Static } from "typebox";

import { formatAnalysis, formatReplay } from "./l3-format.js";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";

const ProposeRuleSchema = Type.Object({
  id: Type.String({ description: "Stable rule id, kebab-case" }),
  description: Type.String({ description: "Human explanation of the rule" }),
  extensions: Type.Optional(
    Type.Array(Type.String(), { description: "Extensions, with or without a leading dot" }),
  ),
  mimePrefixes: Type.Optional(
    Type.Array(Type.String(), {
      description: "MIME prefixes, e.g. application/pdf; matches parameters after the prefix",
    }),
  ),
  namePattern: Type.Optional(Type.String({ description: "Case-insensitive filename regex; keep it narrow" })),
  excludeNamePatterns: Type.Optional(
    Type.Array(Type.String(), { description: "Filename regexes that veto this rule" }),
  ),
  archiveEntries: Type.Optional(
    Type.Array(Type.String(), {
      description: "Archive entry suffixes that match inside .zip/.7z/.rar (Tier-1.5)",
    }),
  ),
  contentPattern: Type.Optional(
    Type.String({
      description: "Case-insensitive regex matched against light extracted textPreview (Tier-1.5)",
    }),
  ),
  excludeContentPatterns: Type.Optional(
    Type.Array(Type.String(), {
      description: "Extracted textPreview regexes that veto this rule (Tier-1.5)",
    }),
  ),
  sourceIds: Type.Optional(
    Type.Array(Type.String(), { description: "Source ids this rule applies to, e.g. a WeChat L2 cache" }),
  ),
  sourceSoftware: Type.Optional(Type.Array(Type.String(), { description: "Exact source software names" })),
  sourceProjects: Type.Optional(
    Type.Array(Type.String(), { description: "Exact source project or channel names" }),
  ),
  priority: Type.Optional(
    Type.Integer({ minimum: 0, maximum: 10_000, description: "Higher evaluates first" }),
  ),
  minSizeBytes: Type.Optional(Type.Integer({ minimum: 0, description: "Minimum file size in bytes" })),
  maxSizeBytes: Type.Optional(Type.Integer({ minimum: 0, description: "Maximum file size in bytes" })),
  targetDir: Type.String({ description: "Relative target under Workspace/, no .. or drive letters" }),
  category: Type.String({ description: "Human-readable category" }),
  strategy: Type.Optional(
    Type.Union(
      [Type.Literal("move"), Type.Literal("copy"), Type.Literal("hardlink"), Type.Literal("index-only")],
      {
        description: "Action strategy for L1 matches; L2 source policy still wins",
      },
    ),
  ),
  renameTemplate: Type.Optional(
    Type.String({
      description:
        "Deterministic rename template, e.g. {date}_{name}; tokens: {name},{ext},{date},{year},{month},{day},{category}",
    }),
  ),
  confidence: Type.Optional(
    Type.Number({ minimum: 0, maximum: 1, description: "Override confidence score [0, 1]" }),
  ),
});
type ProposeRuleArgs = Static<typeof ProposeRuleSchema>;

const AnalyzePatternsSchema = Type.Object({
  minSamples: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 20, description: "Minimum recurring samples" }),
  ),
  sampleLimit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10_000, description: "Maximum ledger samples examined" }),
  ),
  writeProposals: Type.Optional(
    Type.Boolean({ description: "Append safe candidates to rules.proposed.yaml (default true)" }),
  ),
  includeBroad: Type.Optional(
    Type.Boolean({ description: "Also propose extension-only candidates for ambiguous formats" }),
  ),
});
type AnalyzePatternsArgs = Static<typeof AnalyzePatternsSchema>;

const TestRuleProposalSchema = Type.Object({
  sampleLimit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10_000, description: "Maximum historical ledger samples replayed" }),
  ),
});
type TestRuleProposalArgs = Static<typeof TestRuleProposalSchema>;

const PromoteRulesSchema = Type.Object({
  ids: Type.Optional(Type.Array(Type.String(), { description: "Only promote these proposal ids" })),
  allowConflicts: Type.Optional(
    Type.Boolean({
      description: "Merge even when replay shows an active rule or undo counter-example conflict",
    }),
  ),
  position: Type.Optional(
    Type.Union([Type.Literal("append"), Type.Literal("prepend")], {
      description: "Insert at the start (prepend) or end (append) of rules.yaml",
    }),
  ),
  beforeRuleId: Type.Optional(
    Type.String({ description: "Insert promoted rules immediately before this existing rule id" }),
  ),
});
type PromoteRulesArgs = Static<typeof PromoteRulesSchema>;

export function evolutionTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    {
      name: "propose_rule",
      label: "Propose a Tier-1 rule",
      description:
        "Append a proposed deterministic rule to config/rules.proposed.yaml. Supports extension, MIME, filename regex, source id, size, strategy and rename-template matchers. Never modifies the active rules.yaml; test with test_rule_proposal, then promote_rules after human confirmation.",
      parameters: ProposeRuleSchema,
      async execute(_toolCallId, params: ProposeRuleArgs) {
        try {
          const config = await deps.config();
          const { file, rule } = await appendProposedRule(config.configDir, {
            id: params.id,
            description: params.description,
            ...(params.extensions ? { extensions: params.extensions } : {}),
            ...(params.mimePrefixes ? { mimePrefixes: params.mimePrefixes } : {}),
            ...(params.namePattern ? { namePattern: params.namePattern } : {}),
            ...(params.excludeNamePatterns ? { excludeNamePatterns: params.excludeNamePatterns } : {}),
            ...(params.archiveEntries ? { archiveEntries: params.archiveEntries } : {}),
            ...(params.contentPattern ? { contentPattern: params.contentPattern } : {}),
            ...(params.excludeContentPatterns
              ? { excludeContentPatterns: params.excludeContentPatterns }
              : {}),
            ...(params.sourceIds ? { sourceIds: params.sourceIds } : {}),
            ...(params.sourceSoftware ? { sourceSoftware: params.sourceSoftware } : {}),
            ...(params.sourceProjects ? { sourceProjects: params.sourceProjects } : {}),
            ...(params.priority !== undefined ? { priority: params.priority } : {}),
            ...(params.minSizeBytes !== undefined ? { minSizeBytes: params.minSizeBytes } : {}),
            ...(params.maxSizeBytes !== undefined ? { maxSizeBytes: params.maxSizeBytes } : {}),
            ...(params.strategy ? { strategy: params.strategy } : {}),
            ...(params.renameTemplate ? { renameTemplate: params.renameTemplate } : {}),
            targetDir: params.targetDir,
            category: params.category,
            ...(params.confidence !== undefined ? { confidence: params.confidence } : {}),
          });
          await deps.afterMutation?.({ kind: "rules-proposed", ruleId: rule.id });
          return deps.text(
            `Proposed rule ${rule.id} written to ${file}\nRun test_rule_proposal, then promote_rules (with the user's confirmation) to merge it into ${path.join(config.configDir, "rules.yaml")}. Active rules were not changed.`,
          );
        } catch (error) {
          return deps.text(`Rule proposal failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "analyze_patterns",
      label: "Mine recurring routing patterns",
      description:
        "Scan ledger.db for repeated positive corrections and frequent Tier-2 decisions that may deserve a deterministic Tier-1 rule. Returns candidates; safe candidates can be written to rules.proposed.yaml.",
      parameters: AnalyzePatternsSchema,
      async execute(_toolCallId, params: AnalyzePatternsArgs) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const analysis = await runtime.evolution.analyze({
            ...(params.minSamples !== undefined ? { minSamples: params.minSamples } : {}),
            ...(params.sampleLimit !== undefined ? { sampleLimit: params.sampleLimit } : {}),
          });
          const write = params.writeProposals ?? true;
          if (!write) {
            return deps.text(`${formatAnalysis(analysis)}\n\nNo proposals written (writeProposals=false).`);
          }
          const result = await runtime.evolution.writeCandidates(analysis.candidates, {
            ...(params.includeBroad !== undefined ? { includeBroad: params.includeBroad } : {}),
          });
          const lines = [formatAnalysis(analysis)];
          if (result.written.length) {
            lines.push("", `Wrote ${result.written.length} proposal(s) to rules.proposed.yaml:`);
            for (const entry of result.written) lines.push(`  ${entry.ruleId}`);
          } else {
            lines.push("", "No new proposals were written.");
          }
          for (const skipped of result.skipped) {
            lines.push(`  SKIP ${skipped.ruleId}: ${skipped.reason}`);
          }
          return deps.text(lines.join("\n"));
        } catch (error) {
          return deps.text(`Pattern analysis failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "test_rule_proposal",
      label: "Replay rules.proposed.yaml",
      description:
        "Dry-run the active rules plus rules.proposed.yaml against historical ledger decisions. Shows new hits, redundant matches and conflicts where an active rule shadows a proposal. Read-only.",
      parameters: TestRuleProposalSchema,
      async execute(_toolCallId, params: TestRuleProposalArgs) {
        try {
          const runtime = await deps.runtimeFor("mock");
          const report = await runtime.evolution.replay({
            ...(params.sampleLimit !== undefined ? { sampleLimit: params.sampleLimit } : {}),
          });
          return deps.text(formatReplay(report));
        } catch (error) {
          return deps.text(`Rule replay failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "promote_rules",
      label: "Promote rule proposals",
      description:
        "Merge validated rules.proposed.yaml entries into the active rules.yaml after an interactive confirmation. Refuses when replay shows a conflict, unless allowConflicts is explicitly set. The running pipeline hot-reloads the new rules immediately.",
      parameters: PromoteRulesSchema,
      async execute(_toolCallId, params: PromoteRulesArgs, _signal, _onUpdate, ctx) {
        try {
          const preview = await (await deps.runtimeFor("mock")).evolution.replay({});
          const selected = params.ids ? new Set(params.ids) : undefined;
          const relevant = selected
            ? preview.proposals.filter((proposal) => selected.has(proposal.ruleId))
            : preview.proposals;
          const conflicts = relevant.reduce(
            (total, proposal) =>
              total + proposal.shadowed + proposal.expectedMismatches + (proposal.undoConflicts ?? 0),
            0,
          );
          if (conflicts > 0 && !params.allowConflicts) {
            return deps.text(
              `Refusing to promote: replay found ${conflicts} conflict(s).\n${formatReplay(preview)}\n\nFix the proposal or pass allowConflicts only after reviewing the conflicts.`,
            );
          }
          if (!ctx.hasUI) {
            return deps.text(
              `No interactive confirmation is available. Changes were not merged.\n${formatReplay(preview)}`,
            );
          }
          const undoTotal = relevant.reduce((total, proposal) => total + (proposal.undoConflicts ?? 0), 0);
          const summary = [
            params.ids
              ? `Proposed ids: ${params.ids.join(", ")}`
              : `All ${preview.proposals.length} proposal(s)`,
            `Replay: ${preview.samples} sample(s), ${preview.totalConflicts} total conflict(s) (${undoTotal} undo regression(s))`,
            "This modifies config/rules.yaml and rules.proposed.yaml through an atomic merge.",
            "Merge now?",
          ].join("\n");
          const confirmed = await ctx.ui.confirm("Promote Tier-1 rules?", summary);
          if (!confirmed) return deps.text("Cancelled. rules.yaml was not changed.");

          const runtime = await deps.runtimeFor("mock");
          const promote = async () =>
            runtime.evolution.promote({
              ...(params.ids ? { ids: params.ids } : {}),
              ...(params.allowConflicts ? { allowConflicts: true } : {}),
              ...(params.position ? { position: params.position } : {}),
              ...(params.beforeRuleId ? { beforeRuleId: params.beforeRuleId } : {}),
            });
          const result = deps.withMutationLock ? await deps.withMutationLock(promote) : await promote();
          await deps.afterMutation?.({
            kind: "rules-promoted",
            promoted: result.merge.promoted.length,
          });
          const lines = [
            `Promoted ${result.merge.promoted.length} rule(s) into ${result.merge.file}.`,
            `${result.merge.remaining.length} proposal(s) remain.`,
          ];
          if (result.merge.alreadyActive.length) {
            lines.push(`Already active and cleaned up: ${result.merge.alreadyActive.join(", ")}`);
          }
          return deps.text(lines.join("\n"));
        } catch (error) {
          return deps.text(`Rule promotion failed: ${deps.errorText(error)}`);
        }
      },
    },
  ];
}
