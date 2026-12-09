# pi-file-tools (L3 Extension)

PiFileVault L3 interactive `pi` extension exposing safe read, dry-run staging, human-confirmed apply/undo, rule mining, cache observation, and guardrail hooks.

## Loading Contract

- Wrapper entrypoint kept at repo contract: `extensions/pi-file-tools/index.ts` (re-exports `extensions/pi-file-tools/src/index.ts`).
- Project auto-discovery re-export: `.pi/extensions/pifv.ts` (skill discovery configured in `.pi/settings.json`).
- Managed launch via CLI: `pnpm build && pnpm copilot`. The explicit PiFileVault host rediscovers validated user commands on `/reload`.
- Standalone pi launch: `pi --approve -e extensions/pi-file-tools/index.ts` (run `pnpm build` first so `@pifv/*` imports resolve to built `dist/` outputs; `/reload` refreshes after rebuilds).

## Code Truth Sources

- Shared TUI and Web Copilot tool registry: `extensions/pi-file-tools/src/l3-tools.ts`
- Cache observation status and controlled release: `extensions/pi-file-tools/src/cache-tools.ts`
- L3 context snapshot, `_Review` queue tools & overrides: `extensions/pi-file-tools/src/l3-context.ts`
- Two-phase plan staging store (`plan_batch` -> `apply_plan`): `extensions/pi-file-tools/src/plan-store.ts`
- Native `tool_call` / `user_bash` safety guardrails (`PIFV_GUARD_STRICT`, `PIFV_GUARD_EXTRA_EDIT_ROOTS`): `extensions/pi-file-tools/src/guard.ts`
- Skills directory (`extensions/skills`) contract & CLI parity: `packages/shared/src/skills.ts`

## Ad hoc vault work

Use `query_index` for filtered file pages and `query_ledger_readonly` for grouped counts and bytes. Time windows use the index's last-seen timestamp. `audit_vault_structure` inspects the Workspace tree. `find_duplicates_and_versions` uses indexed SHA-256 digests and reports filename-based version candidates from a page of up to 200 files. `inspect_file` reads bounded content from Workspace or an enabled source, including PDF pages, Office sections, archive pages and OCR. These tools cover temporary analysis with argument-based queries while native shell protections stay in effect.

Use `stage_custom_plan` for explicit file actions, directory merges and empty-directory cleanup. Targets go under Workspace. External sources permit copies when enabled, and moves or soft deletes when configured as an enabled L1 move source. Use `stage_artifact` for a report or manifest. Both previews stay in memory until the plan store expires them or the process exits. `apply_plan` asks for approval and commits each custom plan or artifact as one transaction. `undo_tx` takes that transaction ID. Prior versions of overwritten artifacts go to `_Trash`.

## Safety Invariants

- All mutations run only after interactive confirmation (`ctx.ui.confirm`) and go through `@pifv/fs-guard` (atomic copy/move, hash verification, reversible `_Trash`).
- `cache_status` is read-only. `release_cache_observation` refuses non-due batches and still asks for confirmation; the CLI parity path is `pnpm cli cache release <txId> --confirm`.
- `tool_call` and `user_bash` refuse writes/shell mutations inside `D:\PiFileVault`, `data/ledger.db`, active `config/*.yaml`, or paths outside the repository.
