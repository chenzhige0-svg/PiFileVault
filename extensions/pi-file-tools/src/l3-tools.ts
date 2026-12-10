import { extensionTools } from "./extension-tools.js";
import { ruleManagementTools } from "./rule-management.js";
import { skillManagementTools } from "./skill-management.js";
import { sourceTools } from "./source-tools.js";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";
import { catalogTools } from "./l3-tools-catalog.js";
import { evolutionTools } from "./l3-tools-evolution.js";
import { planTools } from "./l3-tools-plan.js";
import { reviewTools } from "./l3-tools-review.js";
import { skillTools } from "./l3-tools-skills.js";
import { workflowTools } from "./workflow-tools.js";
import { vaultReadTools } from "./vault-read-tools.js";
import { l4Tools } from "./l4-tools.js";
import { projectLibraryTools } from "./library-tools.js";

/**
 * One registry serves the TUI extension and the Web Copilot. Tool bodies never
 * touch pi's ExtensionAPI; the caller supplies cwd, UI confirmation and
 * lifecycle hooks, so approval and context refresh are transport-specific.
 */
export function createL3ToolDefinitions(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    ...vaultReadTools(deps),
    ...l4Tools(deps),
    ...catalogTools(deps),
    ...planTools(deps),
    ...evolutionTools(deps),
    ...reviewTools(deps),
    ...skillTools(deps),
    ...ruleManagementTools(deps),
    ...skillManagementTools(deps),
    ...sourceTools(deps),
    ...extensionTools(deps),
    ...workflowTools(deps),
    ...projectLibraryTools(deps),
  ];
}

export * from "./l3-tools-contract.js";
