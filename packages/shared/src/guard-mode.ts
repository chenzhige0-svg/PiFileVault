export const GUARD_MODES = ["safe", "dev", "unrestricted"] as const;
export type GuardMode = (typeof GUARD_MODES)[number];

export function isGuardMode(value: string): value is GuardMode {
  return GUARD_MODES.some((mode) => mode === value);
}

/**
 * Resolves the L3 guard mode once per process.
 *
 * `PIFV_GUARD_MODE` wins over the legacy `PIFV_GUARD_STRICT` flag; the legacy
 * flag can only ever unlock `dev`, never `unrestricted`. Unknown values fall
 * back to `safe` so a typo cannot silently widen native tool access. With no
 * explicit setting at all, the default is `dev`.
 */
export function resolveGuardMode(env: NodeJS.ProcessEnv = process.env): GuardMode {
  const explicit = env.PIFV_GUARD_MODE?.trim();
  if (explicit) return isGuardMode(explicit) ? explicit : "safe";
  if (env.PIFV_GUARD_STRICT !== undefined) return env.PIFV_GUARD_STRICT === "0" ? "dev" : "safe";
  return "dev";
}
