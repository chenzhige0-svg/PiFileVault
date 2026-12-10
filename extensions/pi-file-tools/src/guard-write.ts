import path from "node:path";

import {
  ALLOW,
  block,
  isEnvFile,
  isExecutableWorkflow,
  isInside,
  resolveForWrite,
  samePath,
  type GuardDecision,
  type GuardPolicy,
} from "./guard-policy.js";

export function isSensitiveWrite(target: string, policy: GuardPolicy): GuardDecision | undefined {
  if (isInside(policy.sandboxRoot, target)) {
    return block(
      `PiFileVault data sandbox is read-only to native tools: ${target}. Use plan_batch/apply_plan, which run fs-guard.`,
    );
  }
  if (policy.sourceRoots.some((root) => isInside(root, target))) {
    return block(
      `Configured PiFileVault source root is protected from native edits: ${target}. Use plan_batch/apply_plan (fs-guard).`,
    );
  }
  if (policy.userProtectedRoots.some((root) => isInside(root, target))) {
    return block(
      `User personal directory is protected from native edits: ${target}. Use plan_batch/apply_plan (fs-guard).`,
    );
  }
  if (policy.protectedFiles.some((entry) => samePath(entry, target))) {
    return block(`Protected PiFileVault file cannot be edited by a native tool: ${target}`);
  }
  if (isEnvFile(target)) {
    return block(`Environment/secret file cannot be edited by a native tool: ${target}`);
  }
  if (isExecutableWorkflow(target, policy.repoRoot)) {
    return block(
      `Executable workflow changes can enable background writes. Edit this definition outside the agent: ${target}`,
    );
  }
  if (
    isInside(path.join(policy.repoRoot, ".git"), target) ||
    isInside(path.join(policy.repoRoot, "node_modules"), target)
  ) {
    return block(`Version-control and dependency internals are off limits: ${target}`);
  }
  return undefined;
}

export function checkWrite(raw: string, cwd: string, policy: GuardPolicy): GuardDecision {
  if (policy.mode === "unrestricted") return ALLOW;
  const target = resolveForWrite(raw, cwd);
  const sensitive = isSensitiveWrite(target, policy);
  if (sensitive) return sensitive;

  if (!isInside(policy.repoRoot, target)) {
    return block(
      `Native writes outside the repository are refused: ${target}. Move the file through plan_batch/apply_plan instead.`,
    );
  }
  if (policy.mode === "safe" && !policy.editAllowlist.some((entry) => isInside(entry, target))) {
    return block(`Safe mode only allows edits under ${policy.editAllowlist.join(", ")}; refused: ${target}`);
  }
  return ALLOW;
}
