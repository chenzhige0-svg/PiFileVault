import { parse, stringify } from "yaml";
import { z } from "zod";

export const WorkflowIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const WORKFLOW_FILE = "workflow.yaml";
export const MAX_WORKFLOW_BYTES = 64 * 1024;
const WorkspacePath = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      value
        .split("/")
        .every(
          (part) =>
            part.length > 0 &&
            !part.startsWith(".") &&
            !/[<>:"\\|?*\u0000-\u001f]/u.test(part) &&
            !/[. ]$/u.test(part) &&
            !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
        ),
    "Use a Workspace-relative path with forward slashes and regular file names",
  );
const Names = z.array(z.string().min(1).max(240)).min(1).max(32);
const MatchSchema = z
  .strictObject({
    category: Names.optional(),
    targetDir: z.array(WorkspacePath).min(1).max(32).optional(),
    ruleId: Names.optional(),
    tags: Names.optional(),
    ext: z
      .array(z.string().regex(/^\.[a-z0-9]{1,16}$/i))
      .min(1)
      .max(32)
      .optional(),
  })
  .refine((match) => Object.keys(match).length > 0, "Select at least one archive match field");

const Clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const schedule = z.discriminatedUnion("frequency", [
  z.strictObject({ frequency: z.literal("interval"), minutes: z.number().int().min(1).max(43_200) }),
  z.strictObject({ frequency: z.literal("weekly"), day: z.number().int().min(0).max(6), at: Clock }),
  z.strictObject({ frequency: z.literal("monthly"), day: z.number().int().min(1).max(28), at: Clock }),
]);
export type WorkflowSchedule = z.infer<typeof schedule>;

const fieldName = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
  .refine((value) => !["constructor", "prototype"].includes(value));
const field = z.strictObject({
  type: z.enum(["text", "number", "date", "boolean"]),
  description: z.string().min(1).max(400),
  optional: z.boolean().default(false),
  pattern: z.string().min(1).max(256).optional(),
});
const extract = z.strictObject({
  id: WorkflowIdSchema,
  type: z.literal("extract"),
  method: z.enum(["pattern", "pi"]),
  fields: z
    .record(fieldName, field)
    .refine(
      (value) => Object.keys(value).length > 0 && Object.keys(value).length <= 24,
      "Declare 1 to 24 fields",
    ),
});
const summarize = z.strictObject({
  id: WorkflowIdSchema,
  type: z.literal("summarize"),
  windowDays: z.number().int().min(1).max(366).optional(),
  period: z.literal("previous-month").optional(),
  ledgerPath: WorkspacePath.refine((value) => /\.jsonl$/i.test(value)).optional(),
  sumFields: z.array(fieldName).max(12).default([]),
  dateField: fieldName.optional(),
});

export const WorkflowSchema = z
  .strictObject({
    version: z.literal(1),
    id: WorkflowIdSchema,
    enabled: z.boolean().default(false),
    trigger: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("manual") }),
      z.strictObject({ type: z.literal("archive"), match: MatchSchema }),
      z.strictObject({ type: z.literal("schedule"), schedule }),
    ]),
    scope: z.strictObject({ inputDir: WorkspacePath.optional(), sourceIds: Names.optional() }),
    steps: z
      .array(z.discriminatedUnion("type", [extract, summarize]))
      .min(1)
      .max(8),
    outputs: z
      .array(
        z.strictObject({
          from: WorkflowIdSchema,
          format: z.enum(["jsonl", "obsidian", "markdown"]),
          path: WorkspacePath,
          keyField: fieldName.optional(),
        }),
      )
      .min(1)
      .max(8),
    approvalPolicy: z.enum(["required", "automatic"]).default("required"),
  })
  .superRefine((workflow, context) => {
    const steps = new Map(workflow.steps.map((step) => [step.id, step]));
    if (steps.size !== workflow.steps.length)
      context.addIssue({ code: "custom", path: ["steps"], message: "Step IDs must be unique" });
    for (const [index, step] of workflow.steps.entries()) {
      const problem =
        step.type === "summarize"
          ? summaryProblem(step)
          : workflow.trigger.type === "schedule"
            ? "Scheduled workflows cannot extract a single file"
            : checkPatterns(step);
      if (problem) context.addIssue({ code: "custom", path: ["steps", index], message: problem });
    }
    const paths = new Set<string>();
    for (const [index, output] of workflow.outputs.entries()) {
      const step = steps.get(output.from);
      const key = output.path.toLowerCase();
      const problem = !step
        ? "Output references an unknown step"
        : paths.has(key)
          ? "Output paths must be unique"
          : !key.endsWith(output.format === "jsonl" ? ".jsonl" : ".md")
            ? "File extension does not match format"
            : output.format === "obsidian" && step.type !== "extract"
              ? "Obsidian index requires an extract step"
              : output.keyField &&
                  (output.format !== "jsonl" ||
                    step.type !== "extract" ||
                    !Object.hasOwn(step.fields, output.keyField) ||
                    step.fields[output.keyField]?.optional)
                ? "keyField requires a declared, required extract field and a JSONL output"
                : undefined;
      if (problem) context.addIssue({ code: "custom", path: ["outputs", index], message: problem });
      paths.add(key);
    }
    for (const [index, step] of workflow.steps.entries()) {
      if (step.type === "summarize" && step.ledgerPath && paths.has(step.ledgerPath.toLowerCase())) {
        context.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "A ledger input cannot also be a workflow output",
        });
      }
    }
  });

function summaryProblem(step: z.infer<typeof summarize>): string | undefined {
  if (Boolean(step.windowDays) === Boolean(step.period)) return "Select exactly one of windowDays or period";
  if ((step.sumFields.length > 0 || step.dateField) && !step.ledgerPath)
    return "sumFields and dateField require ledgerPath";
  return undefined;
}

function checkPatterns(step: z.infer<typeof extract>): string | undefined {
  for (const [name, spec] of Object.entries(step.fields)) {
    if (step.method === "pattern" && !spec.pattern) return `Field ${name} requires a capture pattern`;
    if (step.method === "pi" && spec.pattern) return `Field ${name} cannot use a pattern with Pi`;
    if (spec.pattern) {
      try {
        new RegExp(spec.pattern, "iu");
      } catch {
        return `Field ${name} has an invalid capture pattern`;
      }
    }
  }
  return undefined;
}

export type Workflow = z.infer<typeof WorkflowSchema>;
export type WorkflowStep = Workflow["steps"][number];
export type WorkflowOutput = Workflow["outputs"][number];
export type WorkflowValue = string | number | boolean | null;
export type WorkflowFields = Record<string, WorkflowValue>;

export const WorkflowResultsSchema = z.record(
  WorkflowIdSchema,
  z.strictObject({
    fields: z.record(z.string().max(68), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    items: z
      .array(z.strictObject({ path: z.string(), title: z.string(), summary: z.string() }))
      .max(1_000)
      .optional(),
  }),
);

export function parseWorkflow(content: string, id: string): Workflow {
  if (Buffer.byteLength(content) > MAX_WORKFLOW_BYTES) throw new Error("Workflow exceeds 64 KiB");
  const workflow = WorkflowSchema.parse(parse(content, { maxAliasCount: 0 }));
  if (workflow.id !== id) throw new Error(`Workflow id must match directory ${id}`);
  return workflow;
}

export function workflowTemplate(rawId: string): string {
  const id = WorkflowIdSchema.parse(rawId);
  const workflow: Workflow = {
    version: 1,
    id,
    enabled: false,
    approvalPolicy: "required",
    trigger: { type: "manual" },
    scope: {},
    steps: [{ id: "summary", type: "summarize", windowDays: 7, sumFields: [] }],
    outputs: [{ from: "summary", format: "markdown", path: `Reports/${id}.md` }],
  };
  return stringify(workflow);
}
