import type { z } from "zod";

import {
  CacheAuditReportSchema,
  CacheQuarantineResponseSchema,
  CacheReleaseResponseSchema,
  CacheStageResultSchema,
  CacheStatusResponseSchema,
} from "./cache.js";
import { ApiFailureSchema, ApiSuccessSchema, PaginationSchema } from "./envelope.js";
import { ApiErrorCodeSchema, ApiErrorDetailSchema } from "./errors.js";
import {
  CopilotCommandDescriptorSchema,
  CopilotCommandResponseSchema,
  CopilotCommandsResponseSchema,
  CopilotSessionPatchSchema,
  CopilotSessionSummarySchema,
  CopilotSessionsResponseSchema,
  CopilotStateSchema,
  L3CommandResultSchema,
} from "./copilot.js";
import { CopilotApprovalRequestSchema, CopilotStreamEventSchema, ServerEventSchema } from "./events.js";
import {
  L4ContentRequestSchema,
  L4ContentResponseSchema,
  L4DisableResponseSchema,
  L4EnableResponseSchema,
  L4FileEntrySchema,
  L4IndexStatusSchema,
  L4ManifestPageSchema,
  L4PluginHealthSchema,
  L4PluginInfoSchema,
  L4ReadResponseSchema,
  L4ScanStatusSchema,
  L4SearchHitSchema,
  L4SearchResponseSchema,
  L4StatusResponseSchema,
} from "./l4.js";
import {
  ProjectLibraryApprovalResponseSchema,
  ProjectLibraryCandidateSchema,
  ProjectLibraryDiscoveryResponseSchema,
  ProjectLibraryListResponseSchema,
  ProjectLibraryPreviewItemSchema,
  ProjectLibraryPreviewSchema,
  ProjectLibraryPreviewSummarySchema,
  ProjectLibraryRecordSchema,
  ProjectLibraryResultsResponseSchema,
  ProjectLibraryRuleSchema,
  ProjectLibraryRulesInputSchema,
  ProjectLibraryRulesResponseSchema,
  ProjectLibraryRulesSchema,
  ProjectLibraryTargetStateSchema,
} from "./library.js";
import {
  ActionPlanSchema,
  AgentConfigSchema,
  CopilotMessageSchema,
  CopilotSessionSchema,
  FeedbackEventSchema,
  FileIndexRowSchema,
  FilePreviewResponseSchema,
  FileProfileSchema,
  JobRecordSchema,
  PipelineResultSchema,
  PreferenceRecordSchema,
  ReviewItemSchema,
  RuleConfigSchema,
  SourcePolicyOutputSchema,
  SourceSummarySchema,
  StoredPlanSchema,
  TaskQueueEntrySchema,
  TransactionRecordSchema,
  VaultTreeNodeSchema,
} from "./models.js";
import { convertZodSchema, type OpenApiSchemaObject } from "./openapi-json-schema.js";
import { API_ROUTES, type RouteContract } from "./routes.js";

export interface OpenApiDocument {
  openapi: "3.1.0";
  jsonSchemaDialect: string;
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{
    url: string;
    description: string;
  }>;
  tags: Array<{
    name: string;
    description?: string;
  }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, OpenApiSchemaObject>;
  };
}

const NAMED_COMPONENT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ApiErrorCode: ApiErrorCodeSchema,
  ApiErrorDetail: ApiErrorDetailSchema,
  ApiFailure: ApiFailureSchema,
  Pagination: PaginationSchema,
  ServerEvent: ServerEventSchema,
  CopilotStreamEvent: CopilotStreamEventSchema,
  CopilotApprovalRequest: CopilotApprovalRequestSchema,
  CopilotMessage: CopilotMessageSchema,
  CopilotSession: CopilotSessionSchema,
  CopilotSessionSummary: CopilotSessionSummarySchema,
  CopilotCommandDescriptor: CopilotCommandDescriptorSchema,
  CopilotCommandResult: L3CommandResultSchema,
  CopilotCommandResponse: CopilotCommandResponseSchema,
  CopilotCommandsResponse: CopilotCommandsResponseSchema,
  CopilotSessionsResponse: CopilotSessionsResponseSchema,
  CopilotSessionPatch: CopilotSessionPatchSchema,
  CopilotState: CopilotStateSchema,
  AgentConfig: AgentConfigSchema,
  SourcePolicy: SourcePolicyOutputSchema,
  SourceSummary: SourceSummarySchema,
  RuleConfig: RuleConfigSchema,
  FileProfile: FileProfileSchema,
  ActionPlan: ActionPlanSchema,
  FileIndexRow: FileIndexRowSchema,
  FilePreviewResponse: FilePreviewResponseSchema,
  TransactionRecord: TransactionRecordSchema,
  FeedbackEvent: FeedbackEventSchema,
  PreferenceRecord: PreferenceRecordSchema,
  TaskQueueEntry: TaskQueueEntrySchema,
  PipelineResult: PipelineResultSchema,
  StoredPlan: StoredPlanSchema,
  JobRecord: JobRecordSchema,
  ReviewItem: ReviewItemSchema,
  VaultTreeNode: VaultTreeNodeSchema,
  CacheAuditReport: CacheAuditReportSchema,
  CacheStageResult: CacheStageResultSchema,
  CacheStatusResponse: CacheStatusResponseSchema,
  CacheReleaseResponse: CacheReleaseResponseSchema,
  CacheQuarantineResponse: CacheQuarantineResponseSchema,
  L4FileEntry: L4FileEntrySchema,
  L4ManifestPage: L4ManifestPageSchema,
  L4ContentRequest: L4ContentRequestSchema,
  L4ContentResponse: L4ContentResponseSchema,
  L4IndexStatus: L4IndexStatusSchema,
  L4PluginHealth: L4PluginHealthSchema,
  L4PluginInfo: L4PluginInfoSchema,
  L4ScanStatus: L4ScanStatusSchema,
  L4SearchHit: L4SearchHitSchema,
  L4SearchResponse: L4SearchResponseSchema,
  L4ReadResponse: L4ReadResponseSchema,
  L4StatusResponse: L4StatusResponseSchema,
  L4EnableResponse: L4EnableResponseSchema,
  L4DisableResponse: L4DisableResponseSchema,
  ProjectLibraryRule: ProjectLibraryRuleSchema,
  ProjectLibraryRulesInput: ProjectLibraryRulesInputSchema,
  ProjectLibraryRules: ProjectLibraryRulesSchema,
  ProjectLibraryRecord: ProjectLibraryRecordSchema,
  ProjectLibraryCandidate: ProjectLibraryCandidateSchema,
  ProjectLibraryTargetState: ProjectLibraryTargetStateSchema,
  ProjectLibraryDiscoveryResponse: ProjectLibraryDiscoveryResponseSchema,
  ProjectLibraryPreviewItem: ProjectLibraryPreviewItemSchema,
  ProjectLibraryPreviewSummary: ProjectLibraryPreviewSummarySchema,
  ProjectLibraryPreview: ProjectLibraryPreviewSchema,
  ProjectLibraryApprovalResponse: ProjectLibraryApprovalResponseSchema,
  ProjectLibraryListResponse: ProjectLibraryListResponseSchema,
  ProjectLibraryRulesResponse: ProjectLibraryRulesResponseSchema,
  ProjectLibraryResultsResponse: ProjectLibraryResultsResponseSchema,
};

function buildParameters(
  route: RouteContract,
  definitions: Record<string, OpenApiSchemaObject>,
): Array<Record<string, unknown>> {
  const parameters: Array<Record<string, unknown>> = [];

  if (route.params) {
    const schemaObj = convertZodSchema(route.params, "input", definitions);
    const properties = (schemaObj.properties ?? {}) as Record<string, OpenApiSchemaObject>;
    for (const [name, propSchema] of Object.entries(properties)) {
      parameters.push({
        name,
        in: "path",
        required: true,
        schema: propSchema,
      });
    }
  }

  if (route.query) {
    const schemaObj = convertZodSchema(route.query, "input", definitions);
    const properties = (schemaObj.properties ?? {}) as Record<string, OpenApiSchemaObject>;
    const requiredSet = new Set(Array.isArray(schemaObj.required) ? (schemaObj.required as string[]) : []);
    for (const [name, propSchema] of Object.entries(properties)) {
      parameters.push({
        name,
        in: "query",
        required: requiredSet.has(name),
        schema: propSchema,
      });
    }
  }

  return parameters;
}

function securityForRoute(auth: RouteContract["auth"]): Array<Record<string, string[]>> {
  if (auth === "none") return [];
  if (auth === "bearer-or-ticket") {
    return [{ bearerAuth: [] }, { streamTicket: [] }];
  }
  if (auth === "l4-ingest") return [{ l4Ingest: [] }];
  return [{ bearerAuth: [] }];
}

function buildResponses(
  route: RouteContract,
  definitions: Record<string, OpenApiSchemaObject>,
): Record<string, unknown> {
  const successStatus = String(route.responseStatus ?? 200);
  const responses: Record<string, unknown> = {};

  if (route.responseKind === "sse") {
    responses[successStatus] = {
      description: route.summary,
      content: {
        "text/event-stream": {
          schema: {
            $ref: "#/components/schemas/ServerEvent",
          },
        },
      },
    };
  } else if (route.responseKind === "raw-json") {
    responses[successStatus] = {
      description: route.summary,
      content: {
        "application/json": {
          schema: { type: "object" },
        },
      },
    };
  } else if (route.responseKind === "preview") {
    const envelopeSchema = route.response
      ? convertZodSchema(ApiSuccessSchema(route.response), "output", definitions)
      : { type: "object" };
    responses[successStatus] = {
      description: route.summary,
      content: {
        "application/json": {
          schema: envelopeSchema,
        },
        "application/octet-stream": {
          schema: {
            type: "string",
            format: "binary",
          },
        },
      },
    };
  } else if (route.responseKind === "text") {
    responses[successStatus] = {
      description: route.summary,
      content: {
        "text/plain": {
          schema: { type: "string" },
        },
      },
    };
  } else if (route.response) {
    const envelopeSchema = convertZodSchema(ApiSuccessSchema(route.response), "output", definitions);
    if (route.operationId === "sendCopilotMessage") {
      responses[successStatus] = {
        description: route.summary,
        content: {
          "application/json": { schema: envelopeSchema },
          "text/event-stream": {
            schema: { $ref: "#/components/schemas/CopilotStreamEvent" },
          },
        },
      };
    } else {
      responses[successStatus] = {
        description: route.summary,
        content: {
          "application/json": {
            schema: envelopeSchema,
          },
        },
      };
    }
  }

  const failureContent = {
    "application/json": {
      schema: {
        $ref: "#/components/schemas/ApiFailure",
      },
    },
  };

  responses["400"] = { description: "Validation or request error", content: failureContent };
  if (route.auth !== "none") {
    responses["401"] = { description: "Authentication failed", content: failureContent };
    responses["403"] = { description: "Forbidden by security policy", content: failureContent };
  }
  responses["404"] = { description: "Resource not found", content: failureContent };
  responses["500"] = { description: "Internal server error", content: failureContent };

  return responses;
}

/**
 * Generates an OpenAPI 3.1.0 document directly from the Zod v4 schemas
 * using native `z.toJSONSchema()`.
 */
export function buildOpenApiDocument(options: { serverUrl?: string } = {}): OpenApiDocument {
  const componentSchemas: Record<string, OpenApiSchemaObject> = {};

  for (const [name, schema] of Object.entries(NAMED_COMPONENT_SCHEMAS)) {
    componentSchemas[name] = convertZodSchema(schema, "output", componentSchemas, name);
  }

  const paths: Record<string, Record<string, unknown>> = {};
  const tagNames = new Set<string>();
  const routes: readonly RouteContract[] = API_ROUTES;

  for (const route of routes) {
    tagNames.add(route.tag);
    const methodKey = route.method.toLowerCase();
    const parameters = buildParameters(route, componentSchemas);

    const operation: Record<string, unknown> = {
      operationId: route.operationId,
      tags: [route.tag],
      summary: route.summary,
      security: securityForRoute(route.auth),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.body
        ? {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: convertZodSchema(route.body, "input", componentSchemas),
                },
              },
            },
          }
        : {}),
      responses: buildResponses(route, componentSchemas),
    };

    paths[route.path] = {
      ...(paths[route.path] ?? {}),
      [methodKey]: operation,
    };
  }

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    info: {
      title: "PiFileVault Local Daemon API",
      version: "0.1.0",
      description:
        "Local-first HTTP + SSE API for PiFileVault sandbox management, review queue, ledger queries, rules evolution, L3 Copilot, and the L4 local library bridge.",
    },
    servers: [
      {
        url: options.serverUrl ?? "http://127.0.0.1:4317",
        description: "Local PiFileVault daemon (loopback only by default)",
      },
    ],
    tags: [...tagNames].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Bearer token from --token, PIFV_API_TOKEN, data/runtime/api-token, or generated at startup.",
        },
        streamTicket: {
          type: "apiKey",
          in: "query",
          name: "ticket",
          description:
            "Short-lived (60s) single-scope ticket minted via POST /api/v1/auth/stream-ticket for SSE or raw preview.",
        },
        l4Ingest: {
          type: "http",
          scheme: "bearer",
          description:
            "Plugin-only scoped credential returned once by POST /api/v1/l4/enable or /replace. It can read the L4 manifest and content and is rejected after disable/replace even when daemon auth is disabled.",
        },
      },
      schemas: componentSchemas,
    },
  };
}
