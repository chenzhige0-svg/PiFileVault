import type { GuardMode } from "@pifv/shared";

const PLAN_BULLETS = [
  "- Use plan_batch for a dry run; show the exact destinations; call apply_plan only after the user confirms.",
  "- If the user says a destination is wrong, call override_plan before applying, or undo_tx with a reason after applying. Both record the correction.",
];

const WORKFLOW_BULLETS = [
  "- Files already in _Review should be resolved with review_list and resolve_review; do not guess silently.",
  "- Prefer an existing directory from VAULT TREE. Reuse is mandatory when it covers the same meaning.",
  "- When the user asks what can be cleaned up, quote the CACHE GOVERNANCE section first; staging/release still requires the CLI confirmation flow.",
];

/**
 * Renders the L3 operating procedure for the guard mode fixed at process
 * start. `safe` and `dev` keep the fs-guard-first workflow; `unrestricted`
 * tells the model that native tools are loose and what that costs.
 */
export function renderL3OperatingProcedure(mode: GuardMode): string {
  const header = "## L3 OPERATING PROCEDURE";
  if (mode === "unrestricted") {
    return [
      header,
      "- Native write/edit/bash/powershell are fully unlocked, including paths outside the repository and files inside D:\\PiFileVault.",
      "- Direct vault writes are not ledger-tracked, are not indexed immediately, and cannot be undone by `pifv undo`; use plan_batch/apply_plan when a change must be reversible or audited.",
      "- L3 tools auto-confirm in unrestricted mode; before any permanent deletion, still name the exact targets in the conversation and confirm the user intends it.",
      "- propose_rule still writes only config/rules.proposed.yaml; editing the active rules.yaml directly bypasses the audit trail.",
      ...WORKFLOW_BULLETS,
    ].join("\n");
  }

  const guardBullets =
    mode === "dev"
      ? [
          "- Native write/edit/bash/powershell may edit any file inside the repository; non-allowlisted shell commands no longer ask for confirmation.",
          "- Vault, source roots, personal folders, protected config and ledger files still require plan_batch/apply_plan (fs-guard); native tools stay blocked there.",
        ]
      : ["- Never bypass fs-guard with native write/edit/bash/powershell operations."];

  return [header, PLAN_BULLETS[0], ...guardBullets, PLAN_BULLETS[1], ...WORKFLOW_BULLETS].join("\n");
}
