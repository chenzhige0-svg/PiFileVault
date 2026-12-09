# pi-file-tools (L3 extension template)

A pi extension that exposes PiFileVault's safe substrate to the L3 agent and
adds code-level guardrails around pi's native tools. It is a template, not an
auto-loaded production extension: load it explicitly or opt in through pi's
project extension directory.

## Prerequisites

```powershell
pnpm install
pnpm build            # the extension imports @pifv/* from dist/
```

The tools read the same config as the CLI. If pi is not started from the repo
root, set `PIFV_CONFIG_DIR` to `<repo>\config`.

## Load it

The supported entry point is the managed copilot session:

```powershell
pnpm cli copilot
```

It sets `PIFV_CONFIG_DIR` and the sandbox overrides, loads this extension
explicitly, and mounts `extensions/skills/<name>/SKILL.md` with `--skill`.
`.pi/settings.json` points pi's own skill loader at the same directory for
plain `pi --approve` sessions.

Quick trial without the wrapper (explicit extension path):

```powershell
pi --approve -e <repo>\extensions\pi-file-tools\index.ts
```

The repository also ships `.pi/extensions/pifv.ts`, a project-local re-export.
Running `pi --approve` from the repo root discovers it automatically, and
`/reload` re-reads the extension after a rebuild. The re-export keeps a single
source of truth in `extensions/pi-file-tools/index.ts`; do not copy the
implementation around.

`pifv copilot` passes `--no-extensions -e <this file>` so the explicit path and
the project re-export are not loaded twice in one process.

> pi runs extensions with the same OS permissions as the agent. Only load code
> you trust. The guardrails below are defence in depth, not an OS sandbox.

## Tools

| Tool | Effect |
|---|---|
| `query_index` | Read-only cross-source search of the SQLite ledger by path, original name, category, tags, summary (FTS5), extension, or an explicit source-id filter. Returns the source of each hit plus per-source index counts. |
| `plan_batch` | Dry-runs up to 10 files through Tier 0/1/2 and stages an immutable plan. Nothing changes. |
| `apply_plan` | Asks for interactive confirmation, then applies exactly the staged plan through fs-guard. |
| `preview_plan` | Deprecated single-file alias for `plan_batch`; dry-run only. |
| `undo_tx` | Restores a move, trashes a copy through fs-guard, updates the ledger. Accepts a `reason` that is stored with the correction. Also closes a staged cache observation as `restored`. |
| `audit_caches` | Read-only L2 audit grouped by software/subtype with size, count, hot/warm/cold split and bloat thresholds. Returns a reversible cleanup manifest; nothing is moved. |
| `stage_cache_cleanup` | Reviews the manifest, asks `ctx.ui.confirm`, then moves cold safe candidates into `_Trash/cache-observation/<txId>/`. Never permanently deletes. |
| `propose_rule` | Appends to `config/rules.proposed.yaml` with extension, MIME, name, source, size, strategy or rename-template matchers. Never edits active `rules.yaml`. |
| `analyze_patterns` | Mines repeated corrections and Tier-2 decisions; optionally writes safe candidates to `rules.proposed.yaml`. |
| `test_rule_proposal` | Replays active + proposed rules against historical ledger decisions; reports new hits, redundant matches and conflicts. |
| `promote_rules` | Runs replay, asks `ctx.ui.confirm`, then atomically merges proposals into `rules.yaml` and hot-reloads the running pipeline. |
| `validate_skill` | Checks a skill's frontmatter and safety contract (no hardcoded keys, raw deletes or fs-guard bypasses). |
| `scaffold_skill` | Creates `extensions/skills/<id>/SKILL.md` plus `references/` and `scripts/`; never overwrites. |
| `recall_corrections` | Read-only search of past corrections by path, extension or keyword. |
| `review_list` | Lists unresolved `_Review` transactions with their suggested destinations. |
| `resolve_review` | Approves or moves one `_Review` item after interactive confirmation. |
| `override_plan` | Changes one staged destination, validates it against directory governance, and records an `override` correction. |

Typical flow:

1. `plan_batch` with one or more paths → returns `planId` and exact targets.
2. Review the list. If it is wrong, run `plan_batch` again; nothing changed.
3. `apply_plan` with the `planId` → `ctx.ui.confirm` → fs-guard executes.

The plan is short-lived (15 minutes, five pending plans) and `apply_plan`
re-checks source size/mtime plus the allowed roots before every operation.
`plan_batch` always uses the deterministic mock router, so it never starts a
nested `pi` process. Tier-1 YAML rules still apply normally. `override_plan`
updates a staged entry in place, validates the new directory with the same
governance gate, and stores the old proposal, new destination, reason and file
features in `feedback_events` (visible through the `corrections` view).

## Rule evolution and hot reload

1. `analyze_patterns` scans the preference table and Tier-2 transactions for
   repeated destinations. Extension-only candidates for ambiguous formats
   (PDF, DOCX, images, archives...) are marked broad and are not written unless
   the caller explicitly asks.
2. `propose_rule` accepts extensions, MIME prefixes, a filename regex,
   `sourceIds`, a size range, `strategy` and `renameTemplate`; no matcher is
   mandatory except that at least one must be present.
3. `test_rule_proposal` replays `rules.yaml` + `rules.proposed.yaml` against
   historical decisions. It reports new hits, matches that merely duplicate an
   active rule, and conflicts where an earlier active rule shadows a proposal.
4. `promote_rules` refuses conflicts by default, shows a confirmation dialog,
   then appends the proposals through an atomic temp-file rename. The CLI
   equivalent is `pifv rules promote`.
5. `FilePipeline` checks the mtime/size of `rules.yaml` and `taxonomy.md` before
   each file. A promoted rule applies immediately in a running `pifv watch`;
   an invalid half-written YAML keeps the last known-good configuration.

## L2 cache governance

`audit_caches` is the read-only half of the workflow. It scans enabled L2
sources (or an explicitly named disabled fixture source), aggregates by
`software` and cache subtype, and marks each file as `release`, `keep`,
`protected`, `locked`, `temporary`, `symlink` or `unreadable`. Databases,
configuration files, active downloads, hot/warm files and companion metadata
(`.json`/`.xml`/`.meta`) are always kept together with their asset.

`stage_cache_cleanup` shows the candidate count and byte total in
`ctx.ui.confirm`, then stages the observation through
`_Trash/cache-observation/<txId>/`. The observation deadline and manifest are
recorded in the ledger and in `manifest.json`. During the window, `undo_tx`
restores the exact original paths. Permanent release is intentionally CLI-only:
`pifv cache release <txId> --confirm` after the deadline. There is no timer that
deletes anything on its own.

For a zero-risk rehearsal:

```powershell
pnpm cli l2 init-fixtures
pnpm cli cache audit --source l2-wechat-demo --include-entries
pnpm cli cache stage --source l2-wechat-demo --dry-run
```

## Skills

`.pi/settings.json` points pi at `extensions/skills`. Use `scaffold_skill` (or
`pifv skills scaffold`) to create the portable `SKILL.md` layout, then
`validate_skill` (or `pifv skills validate`) to enforce the safety contract.
`/reload` picks up the new skill without restarting pi.

## Automatic context

On every `before_agent_start`, the extension assembles one bounded system-prompt
block from the same `ContextAssembler` used by Tier-2:

- the taxonomy constitution from `config/taxonomy.md`;
- sandbox/source summary plus the Workspace tree with direct file counts and
  representative names;
- the unresolved `_Review` backlog, active Tier-1 rules and proposed rules;
- the latest corrections and learned preferences.

The block is replaced, not appended repeatedly. The footer status shows
`PIFV · <n> files · _Review <n>` and is refreshed after mutating tools. Native
writes and shell mutations are still blocked by the guard below.

## Guardrails

The extension registers `pi.on("tool_call", ...)` and refuses:

- native `write` / `edit` inside the data sandbox (`D:\PiFileVault`), to
  `data/ledger.db` (including `-wal`/`-shm`), to active `config/*.yaml`, to
  `.env` files, or to `.git/` / `node_modules/`;
- native `write` / `edit` outside the repository;
- `bash` / `powershell` commands that delete, move, copy or redirect into the
  sandbox, the ledger, the active config, system directories, or a drive root;
- relative shell mutations while the working directory is inside the vault.

Normal repository work stays available. Set `PIFV_GUARD_STRICT=1` to allow
repository edits only under `extensions/skills/`, `extensions/user-workflows/`,
`config/rules.proposed.yaml` and `config/taxonomy.md`. Extend that allowlist
with `PIFV_GUARD_EXTRA_EDIT_ROOTS` (`;`-separated on Windows).

`pi.on("user_bash", ...)` applies the same command checks to user-typed `!`
commands and returns a refusal instead of running them.

All data-changing file operations must go through `apply_plan` / `undo_tx`,
which use fs-guard's allowed roots, hash verification, `_Trash` and ledger.

## Runtime reuse

One `PipelineRuntime` is cached per router mode and reused for the whole pi
session. SQLite is opened once; rules.yaml and taxonomy.md are re-read only
when their mtime/size changes (or after `promote_rules` forces a reload), so a
long session sees promoted rules without restarting. `session_shutdown` closes
the runtimes cleanly.

## Safety notes

- `apply_plan` never hard-deletes. Undo of a copy moves the copy into
  `_Trash/<txId>/`.
- `stage_cache_cleanup` never hard-deletes. It moves cold cache files into
  `_Trash/cache-observation/<txId>/`; `undo_tx` restores them. Release is a
  separate explicit CLI command after the observation deadline.
- `propose_rule` writes only a proposal file. Merging is a human decision.
- The guard is a policy layer over a cooperative agent, not a container. Do not
  load untrusted extensions into the same pi process.
- No API keys are read or written by this template.
