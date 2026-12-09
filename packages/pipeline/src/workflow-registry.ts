import { readdir } from "node:fs/promises";
import path from "node:path";
import { assertWorkflowPath, readWorkflowText, scaffoldWorkflowFile } from "@pifv/fs-guard";
import {
  MAX_WORKFLOW_BYTES,
  parseWorkflow,
  WORKFLOW_FILE,
  WorkflowIdSchema,
  workflowTemplate,
  type Workflow,
} from "@pifv/shared";

export function workflowPath(repoRoot: string, rawId: string): string {
  return path.join(repoRoot, "extensions", "user-workflows", WorkflowIdSchema.parse(rawId), WORKFLOW_FILE);
}

export function scaffoldWorkflow(repoRoot: string, id: string): string {
  const file = workflowPath(repoRoot, id);
  scaffoldWorkflowFile(repoRoot, file, workflowTemplate(id));
  return file;
}

export function validateWorkflow(repoRoot: string, id: string): Workflow {
  const file = workflowPath(repoRoot, id);
  const content = readWorkflowText(repoRoot, file, MAX_WORKFLOW_BYTES);
  if (content === null) throw new Error(`No executable workflow at ${file}`);
  return parseWorkflow(content, id);
}

export async function listWorkflows(
  repoRoot: string,
): Promise<{ workflows: Workflow[]; errors: { id: string; message: string }[] }> {
  const root = path.join(repoRoot, "extensions", "user-workflows");
  assertWorkflowPath(repoRoot, root);
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  });
  const workflows: Workflow[] = [];
  const errors: { id: string; message: string }[] = [];
  for (const entry of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const id = entry.name;
    if (!entry.isDirectory() || !WorkflowIdSchema.safeParse(id).success) continue;
    const file = workflowPath(repoRoot, id);
    try {
      const content = readWorkflowText(repoRoot, file, MAX_WORKFLOW_BYTES);
      if (content !== null) workflows.push(parseWorkflow(content, id));
    } catch (error) {
      errors.push({ id, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { workflows, errors };
}
