import { assertManagedPath, readManagedText, writeFileAtomic } from "@pifv/shared";
import { Type } from "typebox";

import {
  checkCommandTarget,
  discoverCommands,
  parseUserExtension,
  userExtensionPath,
} from "./command-registry.js";
import { defineL3Tool, type AnyL3ToolDefinition, type L3ToolDeps } from "./l3-tools-contract.js";

export function extensionTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  return [
    defineL3Tool({
      name: "scaffold_extension",
      label: "Create a reusable pi command",
      description:
        "Create or replace a validated user extension manifest for a skill or workflow. Run /reload to register the command.",
      parameters: Type.Object(
        {
          id: Type.String({ description: "Lowercase kebab-case command id" }),
          description: Type.String({ description: "Help text shown in pi's command menu" }),
          target: Type.Union([Type.Literal("skill"), Type.Literal("workflow")]),
          targetId: Type.String({ description: "Installed skill or workflow id" }),
          script: Type.Optional(Type.String({ description: "JSON script id within the target skill" })),
          argumentHint: Type.Optional(Type.String({ description: "Argument help in the command menu" })),
          requireArgs: Type.Optional(Type.Boolean()),
          enabled: Type.Optional(Type.Boolean()),
          replace: Type.Optional(
            Type.Boolean({ description: "Replace an existing manifest, for example to disable it" }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_call, { replace, ...input }) {
        const { repoRoot } = await deps.config();
        const file = userExtensionPath(repoRoot, input.id);
        const manifest = parseUserExtension(JSON.stringify({ version: 1, ...input }), file);
        if (manifest.enabled) await checkCommandTarget(repoRoot, manifest);
        const write = async () => {
          await assertManagedPath(repoRoot, file);
          await writeFileAtomic(file, `${JSON.stringify(manifest, null, 2)}\n`, undefined, {
            exclusive: replace !== true,
          });
        };
        if (deps.withMutationLock) await deps.withMutationLock(write);
        else await write();
        return deps.text(`Saved /${`pifv-run-${input.id}`}. Run /reload to register or refresh it.`);
      },
    }),
    defineL3Tool({
      name: "validate_extension",
      label: "Validate a reusable pi command",
      description: "Validate a user extension's strict manifest, safety checks and target.",
      parameters: Type.Object({ id: Type.String({ description: "User extension id" }) }),
      async execute(_call, { id }) {
        const { repoRoot } = await deps.config();
        const file = userExtensionPath(repoRoot, id);
        const manifest = parseUserExtension(await readManagedText(repoRoot, file), file);
        if (manifest.enabled) await checkCommandTarget(repoRoot, manifest);
        return deps.text(JSON.stringify(manifest, null, 2));
      },
    }),
    defineL3Tool({
      name: "list_extensions",
      label: "List reusable pi commands",
      description:
        "List commands and validation errors from the current skill, workflow and user extension files.",
      parameters: Type.Object({}),
      async execute() {
        return deps.text(JSON.stringify(await discoverCommands((await deps.config()).repoRoot), null, 2));
      },
    }),
  ];
}
