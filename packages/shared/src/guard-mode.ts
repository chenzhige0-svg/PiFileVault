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
 * back to `safe` so a typo cannot silently widen native tool access.
 */
export function resolveGuardMode(env: NodeJS.ProcessEnv = process.env): GuardMode {
  const explicit = env.PIFV_GUARD_MODE?.trim();
  if (explicit) return isGuardMode(explicit) ? explicit : "safe";
  return env.PIFV_GUARD_STRICT === "0" ? "dev" : "safe";
}
