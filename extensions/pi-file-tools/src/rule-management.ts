import {
  assertManagedPath,
  deleteProposedRule,
  loadProposedRulesFile,
  loadRulesFile,
  updateActiveRule,
  type LoadedConfig,
} from "@pifv/shared";
import { Type } from "typebox";

import { defineL3Tool, type AnyL3ToolDefinition, type L3ToolDeps } from "./l3-tools-contract.js";

const fields = {
  id: Type.String({ minLength: 1, maxLength: 120, description: "Existing rule id" }),
  proposed: Type.Optional(Type.Boolean({ description: "Manage the proposal instead of the active rule" })),
};

function ruleFile(config: LoadedConfig, proposed: boolean) {
  const options = {
    workspaceDir: config.agent.sandbox.workspaceDir,
    sourceIds: config.sources.sources.map((source) => source.id),
  };
  return proposed
    ? loadProposedRulesFile(config.configDir, options)
    : { ...loadRulesFile(config.paths.rules, options), file: config.paths.rules };
}

export function ruleManagementTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const mutate = <T>(operation: () => Promise<T>): Promise<T> =>
    deps.withMutationLock ? deps.withMutationLock(operation) : operation();

  return [
    defineL3Tool({
      name: "list_rules",
      label: "List active or proposed rules",
      description: "List deterministic rule ids, enablement, matchers and destinations.",
      parameters: Type.Object({ proposed: fields.proposed }),
      async execute(_call, params) {
        const { rules } = ruleFile(await deps.config(), params.proposed === true);
        return deps.text(JSON.stringify(rules, null, 2));
      },
    }),
    defineL3Tool({
      name: "update_rule",
      label: "Edit or disable a rule",
      description:
        "Update an active rule or proposal. Set enabled to false to disable it. Active edits require confirmation.",
      parameters: Type.Object({
        ...fields,
        patch: Type.Object(
          {
            description: Type.Optional(Type.Union([Type.String(), Type.Null()])),
            enabled: Type.Optional(Type.Boolean()),
            priority: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
            match: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            action: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          },
          { minProperties: 1, additionalProperties: false },
        ),
      }),
      async execute(_call, params, _signal, _update, ctx) {
        const config = await deps.config();
        const proposed = params.proposed === true;
        const { rules, file } = ruleFile(config, proposed);
        const snapshot = rules.find((rule) => rule.id === params.id);
        if (!snapshot) return deps.text(`Unknown rule ${params.id}.`);
        if (
          !proposed &&
          (!ctx.hasUI ||
            !(await ctx.ui.confirm(
              `Update active rule ${params.id}?`,
              JSON.stringify(params.patch, null, 2),
            )))
        )
          return deps.text("Active rule update requires confirmation.");
        const result = await mutate(async () => {
          await assertManagedPath(config.configDir, file);
          const latest = ruleFile(config, proposed).rules.find((rule) => rule.id === params.id);
          if (JSON.stringify(latest) !== JSON.stringify(snapshot))
            throw new Error("Rule changed. Review the current rule and retry.");
          return updateActiveRule(config.configDir, params.id, params.patch, { proposed });
        });
        await deps.afterMutation?.(
          proposed ? { kind: "rules-proposed", ruleId: params.id } : { kind: "rules-updated" },
        );
        return deps.text(JSON.stringify(result.rule, null, 2));
      },
    }),
    defineL3Tool({
      name: "delete_rule",
      label: "Remove an active rule or a proposal",
      description: "Remove an existing rule after human confirmation.",
      parameters: Type.Object(fields),
      async execute(_call, params, _signal, _update, ctx) {
        const config = await deps.config();
        const proposed = params.proposed === true;
        const { rules, file } = ruleFile(config, proposed);
        const snapshot = rules.find((rule) => rule.id === params.id);
        if (!snapshot) return deps.text(`Unknown rule ${params.id}.`);
        if (
          !ctx.hasUI ||
          !(await ctx.ui.confirm(`Remove rule ${params.id}?`, JSON.stringify(snapshot, null, 2)))
        ) {
          return deps.text("Rule removal requires confirmation.");
        }
        await mutate(async () => {
          await assertManagedPath(config.configDir, file);
          const latest = ruleFile(config, proposed).rules.find((rule) => rule.id === params.id);
          if (JSON.stringify(latest) !== JSON.stringify(snapshot))
            throw new Error("Rule changed. Review the current rule and retry.");
          await deleteProposedRule(config.configDir, params.id, { active: !proposed });
        });
        await deps.afterMutation?.(
          proposed ? { kind: "rules-proposed", ruleId: params.id } : { kind: "rules-updated" },
        );
        return deps.text(`Removed rule ${params.id}.`);
      },
    }),
  ];
}
