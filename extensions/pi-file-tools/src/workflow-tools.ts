import { Type, type Static } from "typebox";
import { listWorkflows, scaffoldWorkflow, validateWorkflow, workflowPath } from "@pifv/pipeline";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";

const Id = Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" });
const WorkflowId = Type.Object({ id: Id });
const Run = Type.Object({
  id: Id,
  txId: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  jobId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  dryRun: Type.Optional(
    Type.Boolean({ description: "Defaults to true. Applying requires interactive approval." }),
  ),
});

export function workflowTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const result = (value: unknown) => deps.text(JSON.stringify(value, null, 2));
  return [
    {
      name: "scaffold_workflow",
      label: "Scaffold workflow",
      parameters: WorkflowId,
      description:
        "Create a disabled personal workflow after interactive approval. Existing definitions are preserved.",
      async execute(_call, { id }: Static<typeof WorkflowId>, _signal, _update, ctx) {
        const repoRoot = (await deps.config()).repoRoot;
        const target = workflowPath(repoRoot, id);
        if (!ctx.hasUI || !(await ctx.ui.confirm("Create disabled workflow", target)))
          return deps.text("Workflow scaffold was not approved.");
        return result({ path: scaffoldWorkflow(repoRoot, id) });
      },
    },
    {
      name: "validate_workflow",
      label: "Validate workflow",
      parameters: WorkflowId,
      description: "Read and validate an executable workflow definition.",
      async execute(_call, { id }: Static<typeof WorkflowId>) {
        return result(validateWorkflow((await deps.config()).repoRoot, id));
      },
    },
    {
      name: "list_workflows",
      label: "List workflows",
      parameters: Type.Object({}),
      description: "List personal workflows, validation errors and recent workflow jobs.",
      async execute() {
        const runtime = await deps.runtimeFor("mock");
        return result({ ...(await listWorkflows(runtime.config.repoRoot)), jobs: runtime.workflows.jobs() });
      },
    },
    {
      name: "run_workflow",
      label: "Preview or run workflow",
      parameters: Run,
      description:
        "Preview a workflow, or request interactive approval to write its declared outputs. Pass txId for an archived input or jobId for a queued run.",
      async execute(_call, params: Static<typeof Run>, signal, _update, ctx) {
        const runtime = await deps.runtimeFor("mock");
        const input = {
          ...(params.txId ? { sourceTx: params.txId } : {}),
          ...(params.jobId ? { jobId: params.jobId } : {}),
          ...(signal ? { signal } : {}),
        };
        const preview = await runtime.workflows.run(params.id, { ...input, dryRun: true });
        if (preview.status !== "preview" || !("approval" in preview)) return result(preview);
        const { approval, ...visiblePreview } = preview;
        if (params.dryRun !== false || !approval) return result(visiblePreview);
        if (
          !ctx.hasUI ||
          !(await ctx.ui.confirm(`Run ${params.id}`, JSON.stringify(visiblePreview, null, 2)))
        ) {
          return result({ ...visiblePreview, status: "declined" });
        }
        return result(await runtime.workflows.run(params.id, { ...input, approve: approval }));
      },
    },
  ];
}
