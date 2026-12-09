import path from "node:path";

import {
  AnalyzeRulesRequestSchema,
  CreateProposedRuleRequestSchema,
  PromoteRulesRequestSchema,
  TestRulesRequestSchema,
  UpdateActiveRuleRequestSchema,
} from "@pifv/api-contract";
import {
  appendProposedRule,
  deleteProposedRule,
  loadProposedRulesFile,
  loadRulesFile,
  updateActiveRule,
  type ProposedRuleInput,
} from "@pifv/shared";
import type { Hono } from "hono";
import type { z } from "zod";

import type { AppEnv } from "./app.js";
import type { ServerHost } from "./host.js";
import { ok, parseBody } from "./http-body.js";

function ruleProposalInput(rule: z.infer<typeof CreateProposedRuleRequestSchema>): ProposedRuleInput {
  return {
    id: rule.id,
    description: rule.description ?? `Proposed rule ${rule.id}`,
    ...(rule.priority !== undefined ? { priority: rule.priority } : {}),
    ...(rule.match.extensions?.length ? { extensions: rule.match.extensions } : {}),
    ...(rule.match.namePattern ? { namePattern: rule.match.namePattern } : {}),
    ...(rule.match.mimePrefixes?.length ? { mimePrefixes: rule.match.mimePrefixes } : {}),
    ...(rule.match.excludeNamePatterns?.length
      ? { excludeNamePatterns: rule.match.excludeNamePatterns }
      : {}),
    ...(rule.match.sourceIds?.length ? { sourceIds: rule.match.sourceIds } : {}),
    ...(rule.match.sourceSoftware?.length ? { sourceSoftware: rule.match.sourceSoftware } : {}),
    ...(rule.match.sourceProjects?.length ? { sourceProjects: rule.match.sourceProjects } : {}),
    ...(rule.match.archiveEntries?.length ? { archiveEntries: rule.match.archiveEntries } : {}),
    ...(rule.match.contentPattern ? { contentPattern: rule.match.contentPattern } : {}),
    ...(rule.match.excludeContentPatterns?.length
      ? { excludeContentPatterns: rule.match.excludeContentPatterns }
      : {}),
    ...(rule.match.minSizeBytes !== undefined ? { minSizeBytes: rule.match.minSizeBytes } : {}),
    ...(rule.match.maxSizeBytes !== undefined ? { maxSizeBytes: rule.match.maxSizeBytes } : {}),
    targetDir: rule.action.targetDir,
    category: rule.action.category,
    ...(rule.action.strategy ? { strategy: rule.action.strategy } : {}),
    ...(rule.action.renameTemplate ? { renameTemplate: rule.action.renameTemplate } : {}),
    confidence: rule.action.confidence,
  };
}

export function registerRuleRoutes(app: Hono<AppEnv>, host: ServerHost): void {
  app.get("/api/v1/rules", (c) => {
    const config = host.config;
    const sourceIds = config.sources.sources.map((source) => source.id);
    const active = loadRulesFile(config.paths.rules, { sourceIds });
    const proposed = loadProposedRulesFile(config.configDir, { sourceIds });
    return ok(c, {
      activeFile: config.paths.rules,
      proposedFile: path.join(config.configDir, "rules.proposed.yaml"),
      active: active.rules,
      proposed: proposed.rules,
    });
  });

  app.post("/api/v1/rules/proposed", async (c) => {
    const rule = await parseBody(c, CreateProposedRuleRequestSchema);
    const result = await appendProposedRule(host.config.configDir, ruleProposalInput(rule));
    return ok(c, result.rule, 201);
  });

  app.delete("/api/v1/rules/proposed/:ruleId", async (c) => {
    const ruleId = c.req.param("ruleId");
    const result = await deleteProposedRule(host.config.configDir, ruleId);
    return ok(c, { ruleId, removed: true, remaining: result.remaining });
  });

  app.patch("/api/v1/rules/active/:ruleId", async (c) => {
    const ruleId = c.req.param("ruleId");
    const body = await parseBody(c, UpdateActiveRuleRequestSchema);
    const result = await updateActiveRule(host.config.configDir, ruleId, body);
    await host.reload({ rules: true });
    return ok(c, { file: result.file, rule: result.rule, rules: result.rules });
  });

  app.post("/api/v1/rules/analyze", async (c) => {
    const body = await parseBody(c, AnalyzeRulesRequestSchema);
    const analysis = await host.runtime.evolution.analyze({
      ...(body.minSamples !== undefined ? { minSamples: body.minSamples } : {}),
      ...(body.sampleLimit !== undefined ? { sampleLimit: body.sampleLimit } : {}),
      ...(body.preferenceLimit !== undefined ? { preferenceLimit: body.preferenceLimit } : {}),
    });
    const candidatesResult = body.writeCandidates
      ? await host.runtime.evolution.writeCandidates(analysis.candidates, {
          includeBroad: body.includeBroad ?? false,
        })
      : undefined;
    return ok(c, {
      analysis,
      ...(candidatesResult ? { candidatesResult } : {}),
    });
  });

  app.post("/api/v1/rules/test", async (c) => {
    const body = await parseBody(c, TestRulesRequestSchema);
    return ok(
      c,
      await host.runtime.evolution.replay({
        ...(body.sampleLimit !== undefined ? { sampleLimit: body.sampleLimit } : {}),
      }),
    );
  });

  app.post("/api/v1/rules/promote", async (c) => {
    const body = await parseBody(c, PromoteRulesRequestSchema);
    const result = await host.runtime.evolution.promote({
      ...(body.ids ? { ids: body.ids } : {}),
      ...(body.allowConflicts !== undefined ? { allowConflicts: body.allowConflicts } : {}),
      ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
      ...(body.sampleLimit !== undefined ? { sampleLimit: body.sampleLimit } : {}),
      ...(body.position ? { position: body.position } : {}),
      ...(body.beforeRuleId ? { beforeRuleId: body.beforeRuleId } : {}),
    });
    await host.reload({ rules: true });
    return ok(c, result);
  });
}
