import { z } from "zod";

import {
  CopilotApprovalRequestSchema,
  CopilotSessionStatusSchema,
  ProjectLibrarySessionContextSchema,
} from "./events.js";

export const CopilotDriverSchema = z.enum(["mock", "pi"]);

export const CopilotToolInvocationSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  outputSummary: z.string().optional(),
  isError: z.boolean().optional(),
});

export const CopilotMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string(),
  createdAt: z.number().int().min(0),
  toolCalls: z.array(CopilotToolInvocationSchema).optional(),
});

export const CopilotSessionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  driver: CopilotDriverSchema,
  status: CopilotSessionStatusSchema,
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  messages: z.array(CopilotMessageSchema),
  pendingApprovals: z.array(CopilotApprovalRequestSchema),
  context: ProjectLibrarySessionContextSchema.optional().describe(
    "Validated structured mode binding; omitted for ordinary Copilot sessions",
  ),
  lastError: z.string().optional(),
});

export const CopilotSessionTitleSourceSchema = z.enum(["auto", "user"]);
export const CopilotSessionOriginSchema = z.enum(["web", "tui"]);

/**
 * List and management projection. It keeps every `CopilotSession` field so
 * older clients keep working, then adds the repository metadata the session
 * rail needs.
 */
export const CopilotSessionSummarySchema = CopilotSessionSchema.extend({
  pinned: z.boolean(),
  archived: z.boolean(),
  titleSource: CopilotSessionTitleSourceSchema,
  origin: CopilotSessionOriginSchema,
  messageCount: z.number().int().min(0),
  lastMessagePreview: z.string().max(160).optional(),
});

export const CreateCopilotSessionRequestSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    driver: CopilotDriverSchema.optional(),
    context: ProjectLibrarySessionContextSchema.optional(),
  })
  .default({});

export const CopilotMessageRequestSchema = z.object({
  content: z.string().min(1),
  stream: z.boolean().optional(),
});

export const L3CommandActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("switch"),
    sessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal("refresh"),
    target: z.enum(["session", "list"]),
  }),
]);

export const L3CommandResultSchema = z.object({
  ok: z.boolean(),
  text: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  action: L3CommandActionSchema.optional(),
});

export const CopilotCommandDescriptorSchema = z.object({
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  description: z.string().min(1),
  argumentHint: z.string().min(1).optional(),
  requiresIdle: z.boolean(),
  requiresConfirmation: z.boolean(),
  scope: z.enum(["session", "workspace"]),
});

export const CopilotCommandsResponseSchema = z.object({
  items: z.array(CopilotCommandDescriptorSchema),
});

export const CopilotCommandRequestSchema = z.object({
  name: z.string().min(1),
  args: z.string().optional(),
  force: z.boolean().optional(),
});

export const CopilotCommandResponseSchema = z.object({
  session: CopilotSessionSchema,
  result: L3CommandResultSchema,
});

export const CopilotMessageResponseSchema = z.object({
  session: CopilotSessionSchema,
  reply: CopilotMessageSchema.optional(),
  pendingApproval: CopilotApprovalRequestSchema.optional(),
  command: L3CommandResultSchema.optional(),
});

export const ResolveCopilotApprovalRequestSchema = z.object({
  approved: z.boolean(),
  reason: z.string().max(500).optional(),
});

export const CopilotDeleteSessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  deleted: z.boolean(),
});

export const CopilotSessionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().max(200).optional(),
  archived: z.enum(["true", "false", "1", "0"]).optional(),
  pinned: z.enum(["true", "false", "1", "0"]).optional(),
});

export const CopilotSessionsResponseSchema = z.object({
  items: z.array(CopilotSessionSummarySchema),
  total: z.number().int().min(0),
});

export const CopilotSessionPatchSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
});

export const CopilotExportQuerySchema = z.object({
  format: z.enum(["jsonl", "md"]).default("jsonl"),
});

export const CopilotStateSchema = z.object({
  activeSessionId: z.string().min(1).optional(),
});

export const CopilotStateRequestSchema = z.object({
  activeSessionId: z.string().min(1).nullable(),
});

export type CopilotDriver = z.infer<typeof CopilotDriverSchema>;
export type CopilotMessage = z.infer<typeof CopilotMessageSchema>;
export type CopilotMessageResponse = z.infer<typeof CopilotMessageResponseSchema>;
export type CopilotSession = z.infer<typeof CopilotSessionSchema>;
export type CopilotSessionSummary = z.infer<typeof CopilotSessionSummarySchema>;
export type CopilotSessionTitleSource = z.infer<typeof CopilotSessionTitleSourceSchema>;
export type CopilotSessionOrigin = z.infer<typeof CopilotSessionOriginSchema>;
export type CopilotDeleteSessionResponse = z.infer<typeof CopilotDeleteSessionResponseSchema>;
export type CreateCopilotSessionRequest = z.infer<typeof CreateCopilotSessionRequestSchema>;
export type CopilotMessageRequest = z.infer<typeof CopilotMessageRequestSchema>;
export type ResolveCopilotApprovalRequest = z.infer<typeof ResolveCopilotApprovalRequestSchema>;
export type L3CommandAction = z.infer<typeof L3CommandActionSchema>;
export type L3CommandResult = z.infer<typeof L3CommandResultSchema>;
export type CopilotCommandDescriptor = z.infer<typeof CopilotCommandDescriptorSchema>;
export type CopilotCommandsResponse = z.infer<typeof CopilotCommandsResponseSchema>;
export type CopilotCommandRequest = z.infer<typeof CopilotCommandRequestSchema>;
export type CopilotCommandResponse = z.infer<typeof CopilotCommandResponseSchema>;
export type CopilotSessionsQuery = z.infer<typeof CopilotSessionsQuerySchema>;
export type CopilotSessionsResponse = z.infer<typeof CopilotSessionsResponseSchema>;
export type CopilotSessionPatch = z.infer<typeof CopilotSessionPatchSchema>;
export type CopilotExportQuery = z.infer<typeof CopilotExportQuerySchema>;
export type CopilotState = z.infer<typeof CopilotStateSchema>;
export type CopilotStateRequest = z.infer<typeof CopilotStateRequestSchema>;
