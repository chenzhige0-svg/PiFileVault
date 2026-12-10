import { z } from "zod";

import { CACHE_ROUTES } from "./cache-routes.js";
import { CONFIG_ROUTES } from "./config-routes.js";
import { COPILOT_ROUTES } from "./copilot-routes.js";
import { PagedDataSchema, PaginationQuerySchema } from "./envelope.js";
import { L4_ROUTES } from "./l4-routes.js";
import { LIBRARY_ROUTES } from "./library-routes.js";
import { RULE_ROUTES } from "./rule-routes.js";
import {
  ApplyPlanRequestSchema,
  ApplyPlanResponseSchema,
  BatchReviewApprovalResultSchema,
  CreatePlanRequestSchema,
  DaemonReloadRequestSchema,
  DaemonReloadResponseSchema,
  DeletePlanResponseSchema,
  FeedbackEventSchema,
  FeedbackQuerySchema,
  FileDetailResponseSchema,
  FileIndexRowSchema,
  FilePreviewQuerySchema,
  FilePreviewResponseSchema,
  FilesQuerySchema,
  HealthResponseSchema,
  JobRecordSchema,
  MoveFileRequestSchema,
  MoveFileResponseSchema,
  PatchPlanItemRequestSchema,
  PatchPlanItemResponseSchema,
  PipelineResultSchema,
  PreferenceRecordSchema,
  ProcessFileRequestSchema,
  QueueFailedQuerySchema,
  QueueRetryRequestSchema,
  QueueRetryResponseSchema,
  QueueStatsSchema,
  QueueTaskDeleteResponseSchema,
  ReconcileReportSchema,
  ReviewBatchRequestSchema,
  ReviewItemSchema,
  ReviewMoveRequestSchema,
  ReviewResolutionSchema,
  ReviewResolveRequestSchema,
  SandboxInitResponseSchema,
  SandboxSyncRequestSchema,
  ScaffoldSkillRequestSchema,
  ScaffoldSkillResultSchema,
  SkillsListResponseSchema,
  SkillValidationResultSchema,
  StartScanRequestSchema,
  StatusResponseSchema,
  StoredPlanSchema,
  StreamTicketRequestSchema,
  StreamTicketResponseSchema,
  TaskQueueEntrySchema,
  TransactionRecordSchema,
  TransactionsQuerySchema,
  UndoRequestSchema,
  UndoResultSchema,
  ValidateSkillRequestSchema,
  VaultTreeQueryInputSchema,
  VaultTreeResponseSchema,
  WatcherStartRequestSchema,
  WatcherStatusSchema,
} from "./models.js";

// ---------------------------------------------------------------------------
// Path param schemas
// ---------------------------------------------------------------------------

export const JobIdParamsSchema = z.object({
  jobId: z.string().min(1),
});

export const PlanIdParamsSchema = z.object({
  planId: z.string().min(1),
});

export const TxIdParamsSchema = z.object({
  txId: z.string().min(1),
});

export const FileIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export const TaskIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export { RuleIdParamsSchema } from "./rule-routes.js";

export { SourceIdParamsSchema } from "./config-routes.js";

export { CopilotApprovalParamsSchema, CopilotSessionIdParamsSchema } from "./copilot-routes.js";

// ---------------------------------------------------------------------------
// Common list wrappers
// ---------------------------------------------------------------------------

export const JobsListResponseSchema = z.object({
  items: z.array(JobRecordSchema),
});
export const PlansListResponseSchema = z.object({
  items: z.array(StoredPlanSchema),
});
export const ReviewsListResponseSchema = PagedDataSchema(ReviewItemSchema);
export const FilesListResponseSchema = PagedDataSchema(FileIndexRowSchema);
export const TransactionsListResponseSchema = PagedDataSchema(TransactionRecordSchema);
export const FeedbackListResponseSchema = PagedDataSchema(FeedbackEventSchema);
export const PreferencesListResponseSchema = PagedDataSchema(PreferenceRecordSchema);
export const QueueFailedResponseSchema = PagedDataSchema(TaskQueueEntrySchema).extend({
  stats: QueueStatsSchema,
});

// ---------------------------------------------------------------------------
// Route Contract Catalog
// ---------------------------------------------------------------------------

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type RouteAuthMode = "none" | "bearer" | "bearer-or-ticket" | "l4-ingest";
export type RouteResponseKind = "envelope" | "raw-json" | "sse" | "preview" | "text";

export interface RouteContract {
  method: HttpMethod;
  path: string;
  operationId: string;
  tag: string;
  summary: string;
  description?: string;
  auth: RouteAuthMode;
  responseStatus?: number;
  responseKind?: RouteResponseKind;
  params?: z.ZodObject<Record<string, z.ZodTypeAny>>;
  query?: z.ZodTypeAny;
  body?: z.ZodTypeAny;
  response?: z.ZodTypeAny;
}

export const API_ROUTES = [
  // System & Contract
  {
    method: "GET",
    path: "/api/v1/health",
    operationId: "getHealth",
    tag: "System",
    summary: "Health check (public loopback probe)",
    auth: "none",
    response: HealthResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/openapi.json",
    operationId: "getOpenApiSpec",
    tag: "System",
    summary: "Return OpenAPI 3.1.0 specification JSON",
    auth: "bearer",
    responseKind: "raw-json",
  },
  {
    method: "POST",
    path: "/api/v1/auth/stream-ticket",
    operationId: "createStreamTicket",
    tag: "System",
    summary: "Issue short-lived scoped ticket for SSE events or raw preview",
    auth: "bearer",
    responseStatus: 201,
    body: StreamTicketRequestSchema,
    response: StreamTicketResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/status",
    operationId: "getStatus",
    tag: "System",
    summary: "System configuration, ledger observability, watcher, and recent activity",
    auth: "bearer",
    response: StatusResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/daemon/reload",
    operationId: "reloadDaemon",
    tag: "System",
    summary: "Hot-reload rules, sources, taxonomy, agent config or skills in the running daemon",
    auth: "bearer",
    body: DaemonReloadRequestSchema,
    response: DaemonReloadResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/sandbox/init",
    operationId: "initSandboxDirs",
    tag: "System",
    summary: "Initialize sandbox Workspace, _Review, and _Trash directories",
    auth: "bearer",
    response: SandboxInitResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/sandbox/sync",
    operationId: "syncSandbox",
    tag: "System",
    summary: "Reconcile manual filesystem moves inside the sandbox with the SQLite ledger",
    auth: "bearer",
    body: SandboxSyncRequestSchema,
    response: ReconcileReportSchema,
  },

  // Watcher Control
  {
    method: "GET",
    path: "/api/v1/watcher",
    operationId: "getWatcherStatus",
    tag: "Watcher",
    summary: "Get current watcher and retry loop status",
    auth: "bearer",
    response: WatcherStatusSchema,
  },
  {
    method: "POST",
    path: "/api/v1/watcher/start",
    operationId: "startWatcher",
    tag: "Watcher",
    summary: "Start file watcher, sandbox monitor, and retry timer",
    auth: "bearer",
    body: WatcherStartRequestSchema,
    response: WatcherStatusSchema,
  },
  {
    method: "POST",
    path: "/api/v1/watcher/stop",
    operationId: "stopWatcher",
    tag: "Watcher",
    summary: "Stop running file watcher and flush pending tasks",
    auth: "bearer",
    response: WatcherStatusSchema,
  },

  // Process / Scans / Jobs / Plans
  {
    method: "POST",
    path: "/api/v1/process",
    operationId: "processFile",
    tag: "Processing",
    summary: "Run the tiered classification and execution pipeline on a single file",
    auth: "bearer",
    body: ProcessFileRequestSchema,
    response: PipelineResultSchema,
  },
  {
    method: "POST",
    path: "/api/v1/scans",
    operationId: "startScanJob",
    tag: "Processing",
    summary: "Start an asynchronous directory scan job",
    auth: "bearer",
    responseStatus: 202,
    body: StartScanRequestSchema,
    response: JobRecordSchema,
  },
  {
    method: "GET",
    path: "/api/v1/jobs",
    operationId: "listJobs",
    tag: "Processing",
    summary: "List background jobs",
    auth: "bearer",
    response: JobsListResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/jobs/{jobId}",
    operationId: "getJob",
    tag: "Processing",
    summary: "Get background job status and report",
    auth: "bearer",
    params: JobIdParamsSchema,
    response: JobRecordSchema,
  },
  {
    method: "POST",
    path: "/api/v1/jobs/{jobId}/cancel",
    operationId: "cancelJob",
    tag: "Processing",
    summary: "Request cancellation of a running background job",
    auth: "bearer",
    params: JobIdParamsSchema,
    response: JobRecordSchema,
  },
  {
    method: "GET",
    path: "/api/v1/plans",
    operationId: "listPlans",
    tag: "Plans",
    summary: "List staged dry-run plans",
    auth: "bearer",
    response: PlansListResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/plans",
    operationId: "createPlan",
    tag: "Plans",
    summary: "Stage a dry-run batch organization plan without moving files",
    auth: "bearer",
    responseStatus: 201,
    body: CreatePlanRequestSchema,
    response: StoredPlanSchema,
  },
  {
    method: "GET",
    path: "/api/v1/plans/{planId}",
    operationId: "getPlan",
    tag: "Plans",
    summary: "Get a staged plan by ID",
    auth: "bearer",
    params: PlanIdParamsSchema,
    response: StoredPlanSchema,
  },
  {
    method: "PATCH",
    path: "/api/v1/plans/{planId}/items",
    operationId: "overridePlanItem",
    tag: "Plans",
    summary: "Override destination or filename of one staged plan entry",
    auth: "bearer",
    params: PlanIdParamsSchema,
    body: PatchPlanItemRequestSchema,
    response: PatchPlanItemResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/plans/{planId}/apply",
    operationId: "applyPlan",
    tag: "Plans",
    summary: "Execute a staged plan through fs-guard",
    auth: "bearer",
    params: PlanIdParamsSchema,
    body: ApplyPlanRequestSchema,
    response: ApplyPlanResponseSchema,
  },
  {
    method: "DELETE",
    path: "/api/v1/plans/{planId}",
    operationId: "deletePlan",
    tag: "Plans",
    summary: "Discard a staged plan (does not delete user files)",
    auth: "bearer",
    params: PlanIdParamsSchema,
    response: DeletePlanResponseSchema,
  },

  // Review Queue
  {
    method: "GET",
    path: "/api/v1/reviews",
    operationId: "listReviews",
    tag: "Reviews",
    summary: "List pending _Review queue items",
    auth: "bearer",
    query: PaginationQuerySchema,
    response: ReviewsListResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/reviews/{txId}/approve",
    operationId: "approveReview",
    tag: "Reviews",
    summary: "Approve suggested destination for a pending review transaction",
    auth: "bearer",
    params: TxIdParamsSchema,
    body: ReviewResolveRequestSchema,
    response: ReviewResolutionSchema,
  },
  {
    method: "POST",
    path: "/api/v1/reviews/{txId}/move",
    operationId: "moveReview",
    tag: "Reviews",
    summary: "Move a pending review item to an explicit Workspace directory",
    auth: "bearer",
    params: TxIdParamsSchema,
    body: ReviewMoveRequestSchema,
    response: ReviewResolutionSchema,
  },
  {
    method: "POST",
    path: "/api/v1/reviews/batch",
    operationId: "batchResolveReviews",
    tag: "Reviews",
    summary: "Batch-resolve pending review items sharing a suggested directory",
    auth: "bearer",
    body: ReviewBatchRequestSchema,
    response: BatchReviewApprovalResultSchema,
  },

  // Vault & Files
  {
    method: "GET",
    path: "/api/v1/vault/tree",
    operationId: "getVaultTree",
    tag: "Vault",
    summary: "Inspect Workspace, _Review, and _Trash directory tree",
    auth: "bearer",
    query: VaultTreeQueryInputSchema,
    response: VaultTreeResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/files",
    operationId: "listFiles",
    tag: "Vault",
    summary: "Search indexed files with pagination and folder/extension filters",
    auth: "bearer",
    query: FilesQuerySchema,
    response: FilesListResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/knowledge/search",
    operationId: "searchKnowledge",
    tag: "Vault",
    summary: "Search the indexed knowledge base with pagination and folder/extension filters",
    auth: "bearer",
    query: FilesQuerySchema,
    response: FilesListResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/files/{id}",
    operationId: "getFile",
    tag: "Vault",
    summary: "Get indexed file metadata, related transactions and feedback by ledger ID",
    auth: "bearer",
    params: FileIdParamsSchema,
    response: FileDetailResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/files/{id}/preview",
    operationId: "previewFile",
    tag: "Vault",
    summary: "Read-only sandboxed file preview (JSON summary or raw bytes with ?raw=1)",
    auth: "bearer-or-ticket",
    responseKind: "preview",
    params: FileIdParamsSchema,
    query: FilePreviewQuerySchema,
    response: FilePreviewResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/files/{id}/move",
    operationId: "moveFile",
    tag: "Vault",
    summary: "Move an indexed Workspace file through fs-guard and record manual_move feedback",
    auth: "bearer",
    params: FileIdParamsSchema,
    body: MoveFileRequestSchema,
    response: MoveFileResponseSchema,
  },

  // Transactions & Undo
  {
    method: "GET",
    path: "/api/v1/transactions",
    operationId: "listTransactions",
    tag: "Transactions",
    summary: "List ledger transactions with pagination and filters",
    auth: "bearer",
    query: TransactionsQuerySchema,
    response: TransactionsListResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/transactions/{txId}",
    operationId: "getTransaction",
    tag: "Transactions",
    summary: "Get full transaction record and operations log",
    auth: "bearer",
    params: TxIdParamsSchema,
    response: TransactionRecordSchema,
  },
  {
    method: "POST",
    path: "/api/v1/transactions/{txId}/undo",
    operationId: "undoTransaction",
    tag: "Transactions",
    summary: "Roll back a specific applied transaction",
    auth: "bearer",
    params: TxIdParamsSchema,
    body: UndoRequestSchema,
    response: UndoResultSchema,
  },
  {
    method: "POST",
    path: "/api/v1/transactions/undo-last",
    operationId: "undoLastTransaction",
    tag: "Transactions",
    summary: "Roll back the most recent applied transaction",
    auth: "bearer",
    body: UndoRequestSchema,
    response: UndoResultSchema,
  },

  // Retry Queue
  {
    method: "GET",
    path: "/api/v1/queue/failed",
    operationId: "listFailedQueueTasks",
    tag: "Queue",
    summary: "List retryable / failed queue tasks and queue stats",
    auth: "bearer",
    query: QueueFailedQuerySchema,
    response: QueueFailedResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/queue/retry",
    operationId: "retryQueueTasks",
    tag: "Queue",
    summary: "Requeue failed tasks and drain due retries",
    auth: "bearer",
    body: QueueRetryRequestSchema,
    response: QueueRetryResponseSchema,
  },
  {
    method: "DELETE",
    path: "/api/v1/queue/tasks/{id}",
    operationId: "deleteQueueTask",
    tag: "Queue",
    summary: "Remove a task queue row by numeric ID",
    auth: "bearer",
    params: TaskIdParamsSchema,
    response: QueueTaskDeleteResponseSchema,
  },

  ...RULE_ROUTES,

  // Learning Memory
  {
    method: "GET",
    path: "/api/v1/feedback",
    operationId: "listFeedback",
    tag: "Learning",
    summary: "List recorded user feedback events",
    auth: "bearer",
    query: FeedbackQuerySchema,
    response: FeedbackListResponseSchema,
  },
  {
    method: "GET",
    path: "/api/v1/preferences",
    operationId: "listPreferences",
    tag: "Learning",
    summary: "List aggregated learning preferences",
    auth: "bearer",
    query: PaginationQuerySchema,
    response: PreferencesListResponseSchema,
  },

  ...CONFIG_ROUTES,

  // Skills & Copilot
  {
    method: "GET",
    path: "/api/v1/skills",
    operationId: "listSkills",
    tag: "Skills",
    summary: "Discover L3 skills under extensions/skills",
    auth: "bearer",
    response: SkillsListResponseSchema,
  },
  {
    method: "POST",
    path: "/api/v1/skills/validate",
    operationId: "validateSkill",
    tag: "Skills",
    summary: "Validate SKILL.md frontmatter and safety contract",
    auth: "bearer",
    body: ValidateSkillRequestSchema,
    response: SkillValidationResultSchema,
  },
  {
    method: "POST",
    path: "/api/v1/skills/scaffold",
    operationId: "scaffoldSkill",
    tag: "Skills",
    summary: "Scaffold a new L3 skill with the safety contract",
    auth: "bearer",
    responseStatus: 201,
    body: ScaffoldSkillRequestSchema,
    response: ScaffoldSkillResultSchema,
  },
  ...COPILOT_ROUTES,
  ...CACHE_ROUTES,
  ...L4_ROUTES,
  ...LIBRARY_ROUTES,
  {
    method: "GET",
    path: "/api/v1/events",
    operationId: "streamEvents",
    tag: "Events",
    summary: "Subscribe to real-time SSE server events (supports Last-Event-ID and ?ticket=)",
    auth: "bearer-or-ticket",
    responseKind: "sse",
  },
] as const satisfies readonly RouteContract[];
