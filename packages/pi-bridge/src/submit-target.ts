import { isSafeRelativePath, isWorkspaceTargetDir, toPosixPath } from "@pifv/shared";

import { ROUTER_SUBMIT_TOOL } from "./router-tool-names.js";

/** Runtime-owned archive layout used to validate a model-submitted targetDir. */
export interface SubmitTargetPolicy {
  /** Configured workspace directory name, for example "Workspace". */
  workspaceDir: string;
}

function normalizeRelative(value: string): string {
  return toPosixPath(value)
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

function correctionSuffix(policy: SubmitTargetPolicy): string {
  const workspace = normalizeRelative(policy.workspaceDir) || "Workspace";
  return `Submit a forward-slash relative path under "${workspace}/", for example "${workspace}/Documents/PDF". _Review, the ${workspace} root and sandbox metadata paths are holding areas, not archive destinations. If evidence is weak, keep the best semantic directory and lower confidence instead; the pipeline will park it in _Review with that candidate. Call ${ROUTER_SUBMIT_TOOL} again with the corrected targetDir.`;
}

/**
 * Rejects a model-submitted destination that is not a safe archive directory
 * under the configured workspace. The message is intentionally actionable so
 * the model can correct the plan and call the submit tool again in the same
 * classification run.
 */
export function validateSubmittedTargetDir(targetDir: string, policy: SubmitTargetPolicy): void {
  const workspace = normalizeRelative(policy.workspaceDir);
  if (!workspace || !isSafeRelativePath(workspace)) {
    throw new Error(`Router workspaceDir is not a safe relative directory: ${policy.workspaceDir}`);
  }

  if (!isSafeRelativePath(targetDir)) {
    throw new Error(
      `targetDir ${JSON.stringify(targetDir)} must be a safe forward-slash relative path. Absolute paths, drive letters, UNC paths, NUL bytes and ".." segments are not allowed. ${correctionSuffix(policy)}`,
    );
  }

  const normalized = normalizeRelative(targetDir);
  if (!normalized || normalized.toLowerCase() === workspace.toLowerCase()) {
    throw new Error(
      `targetDir ${JSON.stringify(targetDir)} must include at least one subdirectory under "${workspace}/". ${correctionSuffix(policy)}`,
    );
  }
  if (!isWorkspaceTargetDir(normalized, workspace)) {
    throw new Error(
      `targetDir ${JSON.stringify(targetDir)} is outside the configured workspace "${workspace}". ${correctionSuffix(policy)}`,
    );
  }
}
