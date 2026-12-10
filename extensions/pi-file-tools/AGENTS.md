# AGENTS.md — L3 extension (pi-file-tools)

L3-only slice. Start the agent session in this directory when the task is confined
here, so this file is the nearest instruction file (Codex merges it with the
repo-wide `AGENTS.md`).

## Entry contract

- `.pi/extensions/pifv.ts` -> `extensions/pi-file-tools/index.ts` -> `src/index.ts`
- Keep `index.ts` a one-line re-export. Register tools, commands and hooks in `src/index.ts`.
- `src/index.ts` adapts pi's `ExtensionAPI`; tool bodies stay in `src/l3-tools.ts`.

## Where things live

- Tool registry shared by TUI and Web Copilot: `src/l3-tools.ts` (`createL3ToolDefinitions`)
- Domain tool bodies: `src/l3-tools-*.ts`, `src/vault-*.ts`, `src/library-tools.ts`, `src/cache-tools.ts`
- Plan staging and apply: `src/plan-store.ts`, `src/plan-collect.ts`
- Guardrails: `src/guard.ts`, `src/guard-policy.ts`, `src/guard-write.ts`
- Context injection: `src/l3-context.ts`; session commands: `src/l3-commands.ts`
- Tests: `test/*.test.ts` (Vitest aliases `@pifv/*` to package source, so no build needed)

## Commands

From the repo root:

- `pnpm l3:check` — Prettier + ESLint + tsc + Vitest for this directory (~25s)
- `pnpm l3:lint`, `pnpm l3:typecheck`, `pnpm l3:test` — one stage at a time
- `pnpm l3:contract` — typecheck against built `@pifv/*/dist/*.d.ts` only; run `pnpm build` first

From this directory, use the workspace flag: `pnpm -w l3:check`.

Do not run the root `pnpm check` for L3-only edits. Run it when this change also
touches a shared package, the root config, or the extension's public exports.

## Boundaries

- Import only public `@pifv/*` entries. No relative imports into `packages/*`, no `src/` or `dist/` deep imports.
- Vault mutations go through `@pifv/fs-guard`; preserve the `D:\PiFileVault` sandbox semantics.
- No `eslint-disable`, `@ts-ignore`, explicit `any`, `as unknown as`, non-null `!`, or silent empty `catch {}`.
- Keep files <= 450 lines, or below the cap in `tools/file-budget-baseline.json`.
