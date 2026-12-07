# Project-local pi resources

- `extensions/pifv.ts` re-exports `extensions/pi-file-tools/index.ts`, so
  `/reload` picks up a rebuilt L3 extension without copying code.
- `settings.json` points pi's skill loader at `../extensions/skills` (the
  source of truth). The expected pi locations resolve relative to this `.pi`
  directory.

Run `pnpm build` after changing the extension, then `/reload` inside pi.
