import { RuleConfigSchema } from "@pifv/shared";
import { z } from "zod";

import {
  AnalyzeRulesRequestSchema,
  AnalyzeRulesResponseSchema,
  CreateProposedRuleRequestSchema,
  DeleteProposedRuleResponseSchema,
  PromoteRulesRequestSchema,
  PromoteRulesResponseSchema,
  RuleReplayReportSchema,
  RulesListResponseSchema,
  TestRulesRequestSchema,
  UpdateActiveRuleRequestSchema,
  UpdateActiveRuleResponseSchema,
} from "./rule-models.js";
import type { RouteContract } from "./routes.js";

export const RuleIdParamsSchema = z.object({
  ruleId: z.string().min(1),
});

export const RULE_ROUTES = [
  {
    method: "GET",
    path: "/api/v1/rules",
    operationId: "listRules",
    tag: "Rules",
    summary: "List active and proposed routing rules",
    auth: "bearer",
    response: RulesListResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/rules/proposed",
    operationId: "createProposedRule",
    tag: "Rules",
    summary: "Add a candidate rule to rules.proposed.yaml",
    auth: "bearer",
    responseStatus: 201,
    body: CreateProposedRuleRequestSchema,
    response: RuleConfigSchema,
  },
  {
    method: "DELETE",
    path: "/api/v1/rules/proposed/{ruleId}",
    operationId: "deleteProposedRule",
    tag: "Rules",
    summary: "Remove a proposed rule draft from rules.proposed.yaml",
    auth: "bearer",
    params: RuleIdParamsSchema,
    response: DeleteProposedRuleResponseSchema,
  },
  {
    method: "PATCH",
    path: "/api/v1/rules/active/{ruleId}",
    operationId: "updateActiveRule",
    tag: "Rules",
    summary: "Edit or enable/disable an active rule in rules.yaml",
    auth: "bearer",
    params: RuleIdParamsSchema,
    body: UpdateActiveRuleRequestSchema,
    response: UpdateActiveRuleResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/rules/analyze",
    operationId: "analyzeRulePatterns",
    tag: "Rules",
    summary: "Mine corrections and Tier-2 decisions for candidate Tier-1 rules",
    auth: "bearer",
    body: AnalyzeRulesRequestSchema,
    response: AnalyzeRulesResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/rules/test",
    operationId: "testProposedRules",
    tag: "Rules",
    summary: "Replay proposed rules against historical ledger samples",
    auth: "bearer",
    body: TestRulesRequestSchema,
    response: RuleReplayReportSchema,
  },
  {
    method: "POST",
    path: "/api/v1/rules/promote",
    operationId: "promoteRules",
    tag: "Rules",
    summary: "Promote tested proposals into active rules.yaml and reload pipeline",
    auth: "bearer",
    body: PromoteRulesRequestSchema,
    response: PromoteRulesResponseSchema,
  },
] as const satisfies readonly RouteContract[];
