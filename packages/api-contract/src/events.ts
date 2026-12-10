import { z } from "zod";

export const ProjectLibrarySessionContextSchema = z.object({
  kind: z.literal("project-library"),
  sourceId: z.string().min(1).max(160).describe("Configured source that owns the project"),
  projectPath: z.string().min(1).max(600).describe("POSIX project path relative to the source root"),
  libraryId: z.string().min(1).max(160).optional().describe("Bound library for import/rules sessions"),
});

export const ProjectLibraryApprovalContextSchema = ProjectLibrarySessionContextSchema.extend({
  previewId: z.string().min(1).describe("Immutable preview this approval card is bound to"),
  action: z.enum(["create", "rules", "import"]).describe("Library action the preview will execute"),
});

export type ProjectLibrarySessionContext = z.infer<typeof ProjectLibrarySessionContextSchema>;
export type ProjectLibraryApprovalContext = z.infer<typeof ProjectLibraryApprovalContextSchema>;

export const CopilotApprovalRequestSchema = z.object({
  id: z.string().min(1),
  toolName: z.string().min(1),
  reason: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  createdAt: z.number().int().min(0),
  status: z.enum(["pending", "approved", "denied"]),
  context: ProjectLibraryApprovalContextSchema.optional().describe(
    "Structured library/preview binding; absent on ordinary approvals",
  ),
  decisionReason: z.string().optional(),
  resolvedAt: z.number().int().min(0).optional(),
});

export type CopilotApprovalRequest = z.infer<typeof CopilotApprovalRequestSchema>;

export const CopilotSessionStatusSchema = z.enum(["idle", "running", "waiting_approval", "aborted", "error"]);

export type CopilotSessionStatus = z.infer<typeof CopilotSessionStatusSchema>;

export const CopilotStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.status"),
    sessionId: z.string().min(1),
    status: CopilotSessionStatusSchema,
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("message.delta"),
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    delta: z.string(),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("message.completed"),
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    content: z.string(),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("tool.start"),
    sessionId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("tool.end"),
    sessionId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    outputSummary: z.string(),
    isError: z.boolean(),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("approval.requested"),
    sessionId: z.string().min(1),
    approval: CopilotApprovalRequestSchema,
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("approval.resolved"),
    sessionId: z.string().min(1),
    approvalId: z.string().min(1),
    approved: z.boolean(),
    reason: z.string().optional(),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("session.error"),
    sessionId: z.string().min(1),
    message: z.string(),
    code: z.string().optional(),
    timestamp: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("session.done"),
    sessionId: z.string().min(1),
    status: CopilotSessionStatusSchema,
    timestamp: z.number().int().min(0),
  }),
]);

export type CopilotStreamEvent = z.infer<typeof CopilotStreamEventSchema>;

export const ServerEventSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().min(1),
    type: z.literal("watcher.started"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      watchedRoots: z.array(z.string()),
      dryRun: z.boolean(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("watcher.stopped"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      reason: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("watcher.error"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      message: z.string(),
      context: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("file.processed"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      sourceId: z.string().optional(),
      sourcePath: z.string(),
      targetPath: z.string().nullable(),
      status: z.enum(["planned", "applied", "skipped"]),
      tier: z.union([z.literal(0), z.literal(1), z.literal(1.5), z.literal(2)]),
      txId: z.string().optional(),
      review: z.boolean().optional(),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("file.failed"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      sourceId: z.string().optional(),
      sourcePath: z.string(),
      error: z.string(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("retry.completed"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      path: z.string(),
      sourceId: z.string(),
      status: z.enum(["retried", "removed", "failed"]),
      txId: z.string().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("review.created"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      txId: z.string().min(1),
      fileName: z.string().min(1),
      suggestedDir: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("review.resolved"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      originalTxId: z.string().min(1),
      txId: z.string().optional(),
      resolution: z.enum(["approved", "moved"]),
      targetPath: z.string(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("transaction.undone"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      txId: z.string().min(1),
      restored: z.array(z.string()),
      trashed: z.array(z.string()),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("cache.audited"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      sources: z.number().int().min(0),
      files: z.number().int().min(0),
      bytes: z.number().int().min(0),
      candidates: z.number().int().min(0),
      candidateBytes: z.number().int().min(0),
      truncated: z.boolean(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("cache.staged"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      dryRun: z.boolean(),
      sourceIds: z.array(z.string().min(1)),
      files: z.number().int().min(0),
      bytes: z.number().int().min(0),
      txId: z.string().min(1).optional(),
      observationDir: z.string().min(1).optional(),
      releaseAfter: z.number().int().min(0).optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("cache.released"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      txId: z.string().min(1),
      files: z.number().int().min(0),
      bytes: z.number().int().min(0),
      observationDir: z.string().min(1),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("cache.quarantined"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      txId: z.string().min(1),
      dryRun: z.boolean(),
      sourceId: z.string().min(1).optional(),
      trashPath: z.string().min(1).nullable(),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      releaseAfter: z.number().int().min(0),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("sandbox.reconciled"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      dryRun: z.boolean(),
      changesCount: z.number().int().min(0),
      promotedCount: z.number().int().min(0),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("config.reloaded"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      rulesChanged: z.boolean(),
      taxonomyChanged: z.boolean(),
      sourcesChanged: z.boolean().optional(),
      agentChanged: z.boolean().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("job.updated"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      jobId: z.string().min(1),
      kind: z.literal("scan"),
      status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
      completed: z.number().int().min(0),
      total: z.number().int().min(0),
      currentFile: z.string().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("cache.alert"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      generatedAt: z.number().int().min(0),
      checkedSources: z.number().int().min(0),
      alerts: z.array(
        z.object({
          kind: z.enum(["bloat", "release-due", "release-soon"]),
          message: z.string(),
          sourceId: z.string().optional(),
          txId: z.string().optional(),
          files: z.number().int().min(0).optional(),
          bytes: z.number().int().min(0).optional(),
          overByBytes: z.number().int().min(0).optional(),
          releaseAfter: z.number().int().min(0).optional(),
        }),
      ),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("lifecycle.swept"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      dryRun: z.boolean(),
      archived: z.number().int().min(0),
      observed: z.number().int().min(0),
      skipped: z.number().int().min(0),
      failed: z.number().int().min(0),
      truncated: z.boolean(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("library.updated"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      libraryId: z.string().optional(),
      previewId: z.string().min(1),
      kind: z.enum(["create", "idea", "binding", "intake", "rules", "import"]),
      status: z.enum(["pending", "approved", "applied", "failed", "rejected", "expired"]),
      executionState: z.enum(["pending", "running", "applied", "failed"]),
      txId: z.string().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("copilot.event"),
    timestamp: z.number().int().min(0),
    payload: z.object({
      sessionId: z.string().min(1),
      event: CopilotStreamEventSchema,
    }),
  }),
]);

export type ServerEvent = z.infer<typeof ServerEventSchema>;
