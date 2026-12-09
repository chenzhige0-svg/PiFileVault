# pi-file-tools (L3 Extension)

PiFileVault L3 interactive `pi` extension exposing safe read, dry-run staging, human-confirmed apply/undo, rule mining, cache observation, and guardrail hooks.

## Loading Contract

- Wrapper entrypoint kept at repo contract: `extensions/pi-file-tools/index.ts` (re-exports `extensions/pi-file-tools/src/index.ts`).
- Project auto-discovery re-export: `.pi/extensions/pifv.ts` (skill discovery configured in `.pi/settings.json`).
- Managed launch via CLI: `pnpm build && pnpm copilot` (defined in `packages/cli/src/copilot.ts`, passes `--no-extensions -e extensions/pi-file-tools/index.ts`).
- Standalone pi launch: `pi --approve -e extensions/pi-file-tools/index.ts` (run `pnpm build` first so `@pifv/*` imports resolve to built `dist/` outputs; `/reload` refreshes after rebuilds).

## Code Truth Sources

- Registered tools & TypeBox parameter schemas: `extensions/pi-file-tools/src/index.ts`
- Cache observation status and controlled release: `extensions/pi-file-tools/src/cache-tools.ts`
- L3 context snapshot, `_Review` queue tools & overrides: `extensions/pi-file-tools/src/l3-context.ts`
- Two-phase plan staging store (`plan_batch` -> `apply_plan`): `extensions/pi-file-tools/src/plan-store.ts`
- Native `tool_call` / `user_bash` safety guardrails (`PIFV_GUARD_STRICT`, `PIFV_GUARD_EXTRA_EDIT_ROOTS`): `extensions/pi-file-tools/src/guard.ts`
- Skills directory (`extensions/skills`) contract & CLI parity: `packages/shared/src/skills.ts`

## Safety Invariants

- All mutations run only after interactive confirmation (`ctx.ui.confirm`) and go through `@pifv/fs-guard` (atomic copy/move, hash verification, reversible `_Trash`).
- `cache_status` is read-only. `release_cache_observation` refuses non-due batches and still asks for confirmation; the CLI parity path is `pnpm cli cache release <txId> --confirm`.
- `tool_call` and `user_bash` refuse writes/shell mutations inside `D:\PiFileVault`, `data/ledger.db`, active `config/*.yaml`, or paths outside the repository.
