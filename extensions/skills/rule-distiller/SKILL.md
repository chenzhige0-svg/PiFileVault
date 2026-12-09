---
name: rule-distiller
description: Distill high-cost Tier-2 LLM routing patterns and user corrections into deterministic Tier-1 or Tier-1.5 rules safely. Use when reviewing token spend, cleaning up recurring un-ruled categories, or promoting proposals into rules.yaml.
---

# Rule Distiller

Turn repeated Tier-2 classifications and user corrections into zero-cost Tier-1 / Tier-1.5 rules without introducing false positives.

## Workflow

1. **Inspect patterns and cost drivers**
   - Call `analyze_patterns` (set `writeProposals: false` first if you want a dry audit).
   - Focus on clusters with high sample count or high `tokens` / `cost`, paying special attention to sub-clusters that already isolate a filename regex (`namePattern`).

2. **Author narrow proposals (`propose_rule`)**
   - Avoid extension-only rules for ambiguous formats (`.pdf`, `.docx`, `.xlsx`, `.zip`, `.png`).
   - Combine narrow filename regexes (`namePattern`, `excludeNamePatterns`), `sourceIds`, or Tier-1.5 content matchers (`archiveEntries`, `contentPattern`, `excludeContentPatterns`).
   - Set an explicit `priority` when a specific content or filename rule must beat a broader fallback rule.

3. **Replay against history and undo counter-examples**
   - Always call `test_rule_proposal` before suggesting promotion.
   - Check both `shadowed` conflicts and `UNDO-CONFLICT` counter-examples (cases where the user previously undid the same target direction).

4. **Promote with explicit human approval**
   - Only call `promote_rules` once replay is clean (use `beforeRuleId` or `position: "prepend"` if ordering matters); `promote_rules` requires interactive confirmation and hot-reloads the running pipeline.

## Safety Contract

- Never edit `config/rules.yaml`, `config/sources.yaml`, or `config/agent.yaml` directly; use `propose_rule` and `promote_rules`.
- Never write shell commands that move, copy, or delete vault files.
