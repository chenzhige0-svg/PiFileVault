import path from "node:path";

import { moveManagedSkill, skillStateRoot, type SkillState } from "@pifv/fs-guard";
import {
  assertManagedPath,
  assertSkillDocument,
  defaultSkillsRoot,
  discoverSkills,
  ManagedIdSchema,
  readManagedText,
  validateSkillDirectory,
  writeFileAtomic,
} from "@pifv/shared";
import { Type } from "typebox";

import { formatSkillValidation } from "./l3-format.js";
import { defineL3Tool, type AnyL3ToolDefinition, type L3ToolDeps } from "./l3-tools-contract.js";
import { parseSkillScript, runManagedSkillScript, scriptPath } from "./skill-scripts.js";

const id = Type.String({ description: "Skill id under extensions/skills" });
const script = Type.String({
  description: "Script id for a JSON definition under the skill's scripts directory",
});
const args = Type.Optional(
  Type.Object(
    {
      paths: Type.Optional(
        Type.Array(Type.String(), { maxItems: 50, description: "Workspace-relative file paths" }),
      ),
      text: Type.Optional(
        Type.String({ maxLength: 32_000, description: "Text supplied directly to a match-text script" }),
      ),
    },
    { additionalProperties: false },
  ),
);
const states: SkillState[] = ["active", "disabled", "deleted"];

export function skillManagementTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const mutate = <T>(operation: () => Promise<T>): Promise<T> =>
    deps.withMutationLock ? deps.withMutationLock(operation) : operation();
  return [
    defineL3Tool({
      name: "list_skills",
      label: "List reusable skills",
      description: "List active, disabled and archived skills.",
      parameters: Type.Object({}),
      async execute() {
        const { repoRoot } = await deps.config();
        const result = await Promise.all(
          states.map(async (state) => {
            const root = skillStateRoot(repoRoot, state);
            await assertManagedPath(repoRoot, root);
            return (await discoverSkills(root)).map((skill) => ({ id: skill.id, state }));
          }),
        );
        return deps.text(JSON.stringify(result.flat(), null, 2));
      },
    }),
    defineL3Tool({
      name: "update_skill",
      label: "Update, disable, remove or restore a skill",
      description:
        "Replace SKILL.md, save a validated JSON script, or change the skill's lifecycle state. Removal keeps a recoverable copy.",
      parameters: Type.Union([
        Type.Object(
          { id, operation: Type.Literal("edit"), markdown: Type.String({ maxLength: 64 * 1024 }) },
          { additionalProperties: false },
        ),
        Type.Object(
          { id, operation: Type.Literal("save-script"), script, json: Type.String({ maxLength: 64 * 1024 }) },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            id,
            operation: Type.Union([Type.Literal("disable"), Type.Literal("delete"), Type.Literal("restore")]),
            from: Type.Optional(
              Type.Union([Type.Literal("disabled"), Type.Literal("deleted")], {
                description: "Previous state when restoring or deleting a disabled skill",
              }),
            ),
          },
          { additionalProperties: false },
        ),
      ]),
      async execute(_call, params, _signal, _update, ctx) {
        const { repoRoot } = await deps.config();
        const skillId = ManagedIdSchema.parse(params.id);
        const document = path.join(defaultSkillsRoot(repoRoot), skillId, "SKILL.md");
        if (params.operation === "edit" || params.operation === "save-script") {
          const file = params.operation === "edit" ? document : scriptPath(repoRoot, skillId, params.script);
          const content = params.operation === "edit" ? params.markdown : params.json;
          if (Buffer.byteLength(content) > 64 * 1024) throw new Error("Skill file exceeds 64 KiB");
          if (params.operation === "edit") assertSkillDocument(content, skillId, file);
          else parseSkillScript(content, file);
          await mutate(async () => {
            await readManagedText(repoRoot, document);
            await assertManagedPath(repoRoot, file);
            await writeFileAtomic(file, content);
          });
          await deps.afterMutation?.({ kind: "skill-updated", skillId });
          return deps.text(`Updated ${file}. Run /reload to refresh the skill.`);
        }
        const from = params.operation === "restore" ? (params.from ?? "disabled") : (params.from ?? "active");
        const to =
          params.operation === "restore" ? "active" : params.operation === "disable" ? "disabled" : "deleted";
        if (!ctx.hasUI || !(await ctx.ui.confirm(`Change skill ${skillId}?`, `${from} → ${to}`))) {
          return deps.text("Skill state change requires confirmation.");
        }
        await mutate(() => moveManagedSkill(repoRoot, skillId, from, to));
        await deps.afterMutation?.({ kind: "skill-updated", skillId });
        return deps.text(`Skill ${skillId} is ${to}. Run /reload to refresh available skills and commands.`);
      },
    }),
    defineL3Tool({
      name: "test_skill",
      label: "Replay a skill in dry-run mode",
      description:
        "Audit the skill and replay the selected JSON script or its embedded examples without staging or applying a plan.",
      parameters: Type.Object({ id, script: Type.Optional(script), args }),
      async execute(_call, params) {
        const config = await deps.config();
        if (params.script) {
          return deps.text(
            JSON.stringify(
              await runManagedSkillScript(config, params.id, params.script, params.args ?? {}, true),
              null,
              2,
            ),
          );
        }
        const dir = path.join(defaultSkillsRoot(config.repoRoot), ManagedIdSchema.parse(params.id));
        await assertManagedPath(config.repoRoot, path.join(dir, "SKILL.md"));
        return deps.text(formatSkillValidation(await validateSkillDirectory(dir)));
      },
    }),
    defineL3Tool({
      name: "run_skill_script",
      label: "Run a validated read-only skill script",
      description:
        "Run a bounded JSON skill script. Returns results or an actions JSON proposal for stage_custom_plan.",
      parameters: Type.Object({ id, script, args }),
      async execute(_call, params) {
        const result = await runManagedSkillScript(
          await deps.config(),
          params.id,
          params.script,
          params.args ?? {},
        );
        return deps.text(JSON.stringify(result, null, 2));
      },
    }),
  ];
}
