# AGENTS.md

## 1. Architecture Layers (Enforced DAG via `pifv/layer-boundaries`)

```text
@pifv/shared -> []
@pifv/fs-guard, @pifv/watcher, @pifv/pi-bridge, @pifv/api-contract -> [@pifv/shared]
@pifv/pipeline -> [@pifv/shared, @pifv/fs-guard, @pifv/pi-bridge, @pifv/watcher]
@pifv/pi-file-tools -> [@pifv/shared, @pifv/fs-guard, @pifv/pipeline]
@pifv/server -> [@pifv/shared, @pifv/api-contract, @pifv/fs-guard, @pifv/watcher, @pifv/pipeline, @pifv/pi-bridge]
@pifv/cli -> all @pifv/* workspace packages
```

Cross-package relative imports and deep `src/*` / `dist/*` imports are forbidden.

## 2. Single Sources of Truth

- Schemas & config contracts: `packages/shared/src/schemas.ts`
- File safety sandbox, atomic writes, `_Trash`, SQLite ledger & `undo`: `packages/fs-guard/src/executor.ts`
- Tier-0/1/1.5/2 pipeline, governance & cache observation: `packages/pipeline/src/pipeline.ts`
- L3 extension entrypoint contract: `.pi/extensions/pifv.ts` -> `extensions/pi-file-tools/index.ts` -> `extensions/pi-file-tools/src/index.ts`; L3-only work starts from `extensions/pi-file-tools/AGENTS.md`
- HTTP/SSE OpenAPI contract & server: `packages/api-contract/src/routes.ts` & `packages/server/src/app.ts`
- Python read-only extractor sidecar: `workers/extractor/src/extractor/parsers.py`

## 3. Verification Loop Commands

```powershell
pnpm check:fast   # Rapid AI iteration on git-changed files (ESLint + format check)
pnpm check        # Full gate: format:check + AI lint + typecheck + check:invariants + check:py
pnpm l3:check     # L3-only gate for extensions/pi-file-tools (~25s)
pnpm l3:contract  # L3 published-interface check (run pnpm build first)
pnpm build        # Build all workspace packages
pnpm test         # Run the full Vitest suite
```

## 4. AI Agent Workflow Rules

1. Run `pnpm check` (or `pnpm check:fast` while iterating) before finishing; changes confined to `extensions/pi-file-tools` use `pnpm l3:check` instead. Every `[PIFV-*]` diagnostic embeds `Why:` and `Fix:` — execute the `Fix:` steps literally until exit code is `0` with zero errors and zero warnings.
2. Never use any escape hatch: `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, explicit `any`, `as unknown as`, non-null `!`, silent empty `catch {}`, `# noqa`, or `# type: ignore` are hard-blocked across source and tests.
3. Never mutate files outside `@pifv/fs-guard` (except `packages/shared/src/atomic-write.ts`) or hardcode personal user directories/keys.
4. Keep filenames `kebab-case.ts` / `kebab-case.test.ts` and preserve `extensions/pi-file-tools/index.ts` + `D:\PiFileVault` sandbox semantics.
5. Check `tools/file-budget-baseline.json` when editing code: keep files <= 450 lines or strictly below their baseline limit.
