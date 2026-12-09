# L3 skills: sedimentation rules

Skills are how user-specific file management knowledge becomes reusable without
touching the L1/L2 substrate. A skill is a directory with a `SKILL.md` file
(frontmatter + instructions), optionally with scripts, references and assets.

## Where to put them

```text
extensions/skills/
└── invoice-triage/
    ├── SKILL.md
    ├── references/
    │   └── vendor-map.md
    └── scripts/
        └── summarize.ps1
```

- Keep the source of truth here, under `extensions/skills/<skill-id>/`.
- `.pi/settings.json` already points pi's skill loader at `../extensions/skills`,
  so a new directory is discovered after `/reload` without copying or linking.
  `pifv copilot` also passes each discovered `SKILL.md` with `--skill`.
- Scaffold one with `pifv skills scaffold <id> --description "..."` or the
  `scaffold_skill` L3 tool.
- Validate one with `pifv skills validate extensions/skills/<id>` or the
  `validate_skill` L3 tool.
- Load one explicitly with `pi --skill extensions/skills/<skill-id>/SKILL.md`.
- Invoke it with `/skill:<name>` when model auto-selection is unreliable.

## Required frontmatter

```markdown
---
name: invoice-triage
description: Classify invoices and receipts into Workspace/Finance. Use when the user asks where a bill, invoice, receipt or 发票 belongs.
---

# Invoice triage

...
```

The description must say both what the skill does and when it applies. That text
is the routing signal; "Helps with files" is not enough.

## Non-negotiable safety contract

Any skill that mutates files must go through the PiFileVault tools or CLI:

1. Run `plan_batch` (or `pnpm cli process <file> --dry-run`) first, then
   `apply_plan` after human confirmation.
2. Treat confidence below `confidenceThreshold` as `_Review`, never as a guess.
3. Use `undo_tx` / `pifv undo` for reversal. Never issue `rm`, `del`, `Remove-Item`
   or direct overwrite against user data.
4. L2 sources (WeChat, cloud drives, caches) are `copy` / `index-only` unless the
   user explicitly changes the source policy.
5. A repeated pattern becomes a proposal (`propose_rule`), not an edit to the
   active `rules.yaml`.
6. Do not embed API keys in skills, scripts or references.

`validate_skill` / `pifv skills validate` enforces these mechanically: it scans
`SKILL.md` code fences and bundled scripts for hardcoded credentials, raw
deletes (`rm`, `del`, `Remove-Item`, `fs.rm`, `shutil.rmtree`) and direct
move/copy calls that bypass fs-guard. Fix errors before `/reload`; warnings
cover frontmatter triggers, thin descriptions and oversized files.

## Good candidate skills

- Invoice/receipt triage into `Workspace/Finance`.
- Resume/portfolio sorting into `Workspace/Career`.
- Manual/booklet detection into `Workspace/Documents/Manuals`.
- Project-archive intake into `Workspace/Code` with an explicit preview.
- Weekly "what changed in the vault" reports built from `query_index`.

Avoid skills that batch-move an entire third-party directory or that bypass the
ledger. The value of L3 is local knowledge, not unchecked filesystem power.

## 受控脚本和生命周期

`list_skills` 显示 Skill 状态。`update_skill` 可以修改 `SKILL.md`、保存 JSON 脚本，或在确认后停用、移除和恢复 Skill。停用和移除会保留可恢复的目录。在 pi 运行 `/reload` 刷新可用命令。

用 `update_skill` 的 `save-script` 操作保存 `scripts/<id>.json`，再用 `test_skill` 回放。`run_skill_script` 每次会审计 Skill 和脚本。脚本可匹配输入文本、查看 Workspace 内文件元数据，或生成文件计划。

```json
{
  "version": 1,
  "operation": "match-text",
  "keywords": ["receipt"],
  "examples": [{ "text": "Receipt 34", "matches": ["receipt"] }]
}
```

`inspect-files` 接收 Workspace 相对路径。`plan-files` 另需 `action`、`targetDir` 和 `reason`。它输出 `actions`，可交给 `stage_custom_plan` 预览和暂存，再由 `apply_plan` 请求确认。脚本执行环境只提供合同中声明的操作。
