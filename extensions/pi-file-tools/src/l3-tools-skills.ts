import path from "node:path";

import {
  assertManagedPath,
  defaultSkillsRoot,
  isInsideRoot,
  scaffoldSkill,
  validateSkillDirectory,
} from "@pifv/shared";
import { Type, type Static } from "typebox";

import { formatSkillValidation } from "./l3-format.js";
import type { AnyL3ToolDefinition, L3ToolDeps } from "./l3-tools-contract.js";

const ValidateSkillSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Skill directory (absolute or relative to the pi cwd)" })),
  id: Type.Optional(Type.String({ description: "Skill id under extensions/skills" })),
});
type ValidateSkillArgs = Static<typeof ValidateSkillSchema>;

const ScaffoldSkillSchema = Type.Object({
  id: Type.String({ description: "New skill id, lowercase kebab-case" }),
  description: Type.String({
    description: "What the skill does and when it applies; used as the routing description",
  }),
  title: Type.Optional(Type.String({ description: "Optional Markdown title" })),
});
type ScaffoldSkillArgs = Static<typeof ScaffoldSkillSchema>;

export function skillTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    {
      name: "validate_skill",
      label: "Validate a PiFileVault skill",
      description:
        "Check a skill's frontmatter and safety contract: no hardcoded keys, no raw deletes, no filesystem moves that bypass fs-guard. Read-only.",
      parameters: ValidateSkillSchema,
      async execute(_toolCallId, params: ValidateSkillArgs, _signal, _onUpdate, ctx) {
        try {
          if (Boolean(params.path) === Boolean(params.id)) {
            return deps.text("Pass exactly one of path or id.");
          }
          const config = await deps.config();
          const skillsRoot = defaultSkillsRoot(config.repoRoot);
          const target = params.path
            ? deps.resolveInputPath(params.path, ctx.cwd)
            : path.join(skillsRoot, requireId(params.id));
          if (!isInsideRoot(skillsRoot, target)) {
            return deps.text(`validate_skill only accepts skills under ${skillsRoot}; refused: ${target}`);
          }
          await assertManagedPath(config.repoRoot, path.join(target, "SKILL.md"));
          return deps.text(formatSkillValidation(await validateSkillDirectory(target)));
        } catch (error) {
          return deps.text(`Skill validation failed: ${deps.errorText(error)}`);
        }
      },
    },
    {
      name: "scaffold_skill",
      label: "Scaffold a PiFileVault skill",
      description:
        "Create extensions/skills/<id>/SKILL.md with the required frontmatter and safety contract, plus references/ and scripts/. Refuses to overwrite an existing skill.",
      parameters: ScaffoldSkillSchema,
      async execute(_toolCallId, params: ScaffoldSkillArgs) {
        try {
          const config = await deps.config();
          const root = defaultSkillsRoot(config.repoRoot);
          await assertManagedPath(config.repoRoot, root);
          const result = await scaffoldSkill(root, params.id, {
            description: params.description,
            ...(params.title ? { title: params.title } : {}),
          });
          await deps.afterMutation?.({ kind: "skill-scaffolded", skillId: params.id });
          return deps.text(
            `Created skill ${params.id} at ${result.skillDir}\n${result.created.map((entry) => `  ${entry}`).join("\n")}\nRun /reload to load it.`,
          );
        } catch (error) {
          return deps.text(`Skill scaffold failed: ${deps.errorText(error)}`);
        }
      },
    },
  ];
}

function requireId(value: string | undefined): string {
  if (!value) throw new Error("id is required");
  return value;
}
