# pi-file-tools (L3 Extension)

PiFileVault L3 interactive `pi` extension exposing safe read, dry-run staging, human-confirmed apply/undo, rule mining, cache observation, and guardrail hooks.

## Loading Contract

- Wrapper entrypoint kept at repo contract: `extensions/pi-file-tools/index.ts` (re-exports `extensions/pi-file-tools/src/index.ts`).
- Project auto-discovery re-export: `.pi/extensions/pifv.ts` (skill discovery configured in `.pi/settings.json`).
- Managed launch via CLI: `pnpm build && pnpm copilot`. The explicit PiFileVault host rediscovers validated user commands on `/reload`.
- Standalone pi launch: `pi --approve -e extensions/pi-file-tools/index.ts` (run `pnpm build` first so `@pifv/*` imports resolve to built `dist/` outputs; `/reload` refreshes after rebuilds).

## Session commands

`/clear` starts a new pi session and keeps the previous transcript on disk. If an agent turn is running, the handler calls `ctx.abort()` and `ctx.waitForIdle()` first, then `ctx.newSession()`. The TUI does not re-register pi's built-in `/new`, `/resume`, `/compact`, `/name` or `/export`; `/pifv-help` lists the PiFileVault command catalog. `pifv copilot` passes `--session-dir <data>/copilot/transcripts` so TUI and Web sessions share one transcript directory.

## Code Truth Sources

- Shared TUI and Web Copilot tool registry: `extensions/pi-file-tools/src/l3-tools.ts`
- Cache observation status and controlled release: `extensions/pi-file-tools/src/cache-tools.ts`
- L3 context snapshot, `_Review` queue tools & overrides: `extensions/pi-file-tools/src/l3-context.ts`
- Two-phase plan staging store (`plan_batch` -> `apply_plan`): `extensions/pi-file-tools/src/plan-store.ts`
- Native `tool_call` / `user_bash` safety guardrails (`PIFV_GUARD_MODE`, `PIFV_GUARD_EXTRA_EDIT_ROOTS`): `extensions/pi-file-tools/src/guard.ts`
- Skills directory (`extensions/skills`) contract & CLI parity: `packages/shared/src/skills.ts`

## Guard modes

`pifv copilot` starts in `dev` mode by default; pass `--mode safe` or `--mode unrestricted` to change it. The mode is resolved once at process start from `PIFV_GUARD_MODE`; `/reload` does not change it. `PIFV_GUARD_MODE` wins over the legacy `PIFV_GUARD_STRICT` flag, and `PIFV_GUARD_STRICT=0` maps only to `dev`.

- `safe`: native `write`/`edit` stay inside `extensions/skills`, `extensions/user-workflows`, `config/rules.proposed.yaml` and `config/taxonomy.md`; other shell commands ask for confirmation; vault, source roots, personal folders, protected files and `.env` stay blocked.
- `dev`: the old `PIFV_GUARD_STRICT=0` behavior. The whole repository is editable and non-allowlisted shell commands run without confirmation; vault, sources, personal folders and protected files stay blocked.
- `unrestricted`: pifv-guard registers no `tool_call` or `user_bash` hook, so native tools and shell can write anywhere, including `D:\PiFileVault`. L3 tools auto-confirm. Direct vault writes skip the ledger, are not indexed immediately, and `pifv undo` cannot restore them.

Launch with `pnpm cli copilot --mode dev`, `pnpm cli copilot --mode unrestricted`, or `pnpm copilot:unrestricted`. `--dev` is an alias for `--mode dev`. `--native` keeps your own pi extensions, global skills and `AGENTS.md` loaded; the default managed session passes `--no-extensions`.

## Ad hoc vault work

Use `query_index` for filtered file pages and `query_ledger_readonly` for grouped counts and bytes. Time windows use the index's last-seen timestamp. `audit_vault_structure` inspects the Workspace tree. `find_duplicates_and_versions` uses indexed SHA-256 digests and reports filename-based version candidates from a page of up to 200 files. `inspect_file` reads bounded content from Workspace or an enabled source, including PDF pages, Office sections, archive pages and OCR. These tools cover temporary analysis with argument-based queries while native shell protections stay in effect in `safe` and `dev` mode.

Use `stage_custom_plan` for explicit file actions, directory merges and empty-directory cleanup. Targets go under Workspace. External sources permit copies when enabled, and moves or soft deletes when configured as an enabled L1 move source. Use `stage_artifact` for a report or manifest. Both previews stay in memory until the plan store expires them or the process exits. `apply_plan` asks for approval and commits each custom plan or artifact as one transaction. `undo_tx` takes that transaction ID. Prior versions of overwritten artifacts go to `_Trash`.

## Safety Invariants

- In `safe` and `dev`, all mutations run only after interactive confirmation (`ctx.ui.confirm`) and go through `@pifv/fs-guard` (atomic copy/move, hash verification, reversible `_Trash`).
- `cache_status` is read-only. `release_cache_observation` refuses non-due batches and still asks for confirmation; the CLI parity path is `pnpm cli cache release <txId> --confirm`.
- `tool_call` and `user_bash` refuse writes/shell mutations inside `D:\PiFileVault`, `data/ledger.db`, active `config/*.yaml`, or paths outside the repository in `safe` and `dev` mode. `unrestricted` registers neither hook.
