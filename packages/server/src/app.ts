import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  AnalyzeRulesRequestSchema,
  ApplyPlanRequestSchema,
  ConfigPatchRequestSchema,
  CopilotMessageRequestSchema,
  CreateCopilotSessionRequestSchema,
  CreatePlanRequestSchema,
  CreateProposedRuleRequestSchema,
  CreateSourceRequestSchema,
  FeedbackQuerySchema,
  FileIdParamsSchema,
  FilePreviewQuerySchema,
  FilesQuerySchema,
  JobIdParamsSchema,
  MoveFileRequestSchema,
  PaginationQuerySchema,
  PatchPlanItemRequestSchema,
  ProcessFileRequestSchema,
  PromoteRulesRequestSchema,
  QueueFailedQuerySchema,
  QueueRetryRequestSchema,
  ResolveCopilotApprovalRequestSchema,
  ReviewBatchRequestSchema,
  ReviewMoveRequestSchema,
  ReviewResolveRequestSchema,
  SandboxSyncRequestSchema,
  ScaffoldSkillRequestSchema,
  StartScanRequestSchema,
  StreamTicketRequestSchema,
  TaskIdParamsSchema,
  TestRulesRequestSchema,
  TransactionsQuerySchema,
  TxIdParamsSchema,
  UndoRequestSchema,
  UpdateActiveRuleRequestSchema,
  UpdateSourceRequestSchema,
  UpdateTaxonomyRequestSchema,
  ValidateSkillRequestSchema,
  VaultTreeQueryInputSchema,
  WatcherStartRequestSchema,
  buildOpenApiDocument,
  type ApiErrorCode,
  type CopilotStreamEvent,
  type ServerEvent,
} from "@pifv/api-contract";
import type { SourcePolicy } from "@pifv/shared";
import {
  appendProposedRule,
  categoryFromTargetDir,
  defaultSkillsRoot,
  deleteProposedRule,
  discoverSkills,
  isInsideRoot,
  loadProposedRulesFile,
  loadRulesFile,
  PROTECTED_CONFIG_FIELDS,
  scaffoldSkill,
  ignoreExpectedError,
  updateActiveRule,
  updateAgentSafeConfig,
  updateSourceConfig,
  upsertSourceConfig,
  validateSkillDirectory,
  writeTaxonomyFile,
  type ProposedRuleInput,
} from "@pifv/shared";
import { initSandbox, pathExists } from "@pifv/fs-guard";
import {
  evaluateDirectoryTarget,
  isInsideWorkspaceDir,
  isTextLike,
  listExistingDirs,
  normalizeTargetDir,
  overrideStoredPlanItem,
} from "@pifv/pipeline";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";

import { registerCacheRoutes } from "./cache-routes.js";
import { mapError, ServerError } from "./errors.js";
import type { ServerHost } from "./host.js";
import { applyStoredPlan, createPlan } from "./plans.js";

export interface CreateAppOptions {
  host: ServerHost;
  corsOrigins?: string[];
  requireLoopbackHost?: boolean;
}

type AppEnv = {
  Variables: {
    requestId: string;
    ticketAuthorized: boolean;
  };
};

export type { AppEnv };

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

let openApiCache: ReturnType<typeof buildOpenApiDocument> | undefined;

function requestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
function ok<T>(c: Context<AppEnv>, data: T, status = 200) {
  return c.json(
    {
      ok: true as const,
      data,
      requestId: c.get("requestId"),
      timestamp: Date.now(),
    },
    status as 200,
  );
}
function fail(
  c: Pick<Context<AppEnv>, "get" | "json">,
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
) {
  return c.json(
    {
      ok: false as const,
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
      requestId: c.get("requestId"),
      timestamp: Date.now(),
    },
    status as 400,
  );
}
async function parseBody<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  const text = await c.req.text();
  if (!text.trim()) {
    raw = {};
  } else {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ServerError(400, "BAD_REQUEST", "Request body must be valid JSON");
    }
  }
  return schema.parse(raw);
}

function parseQuery<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): z.infer<T> {
  return schema.parse(c.req.query());
}

function pagination(total: number, limit: number, offset: number) {
  return {
    total,
    limit,
    offset,
    hasMore: offset + limit < total,
  };
}

function hostName(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end > 0 ? hostHeader.slice(1, end).toLowerCase() : hostHeader.toLowerCase();
  }
  return (hostHeader.split(":")[0] ?? "").toLowerCase();
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

async function sourceSummary(source: SourcePolicy) {
  let rootStatus: "ok" | "missing" | "not-directory" | "error" = "ok";
  let rootError: string | undefined;
  try {
    const info = await stat(source.root);
    rootStatus = info.isDirectory() ? "ok" : "not-directory";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    rootStatus = code === "ENOENT" ? "missing" : "error";
    rootError = error instanceof Error ? error.message : String(error);
  }
  return {
    ...source,
    maxDepth: source.maxDepth ?? 0,
    role: source.role ?? "asset",
    hardlinkFallback: source.hardlinkFallback ?? "fail",
    rootStatus,
    ...(rootError ? { rootError } : {}),
  };
}

function allowedPreviewRoots(host: ServerHost): string[] {
  const roots = new Set<string>([
    ...host.config.agent.sandbox.allowedRoots,
    ...host.config.sources.sources.filter((source) => source.enabled).map((source) => source.root),
  ]);
  return [...roots];
}

async function assertPreviewPathAllowed(host: ServerHost, filePath: string): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(filePath);
  } catch {
    throw new ServerError(404, "NOT_FOUND", `File is no longer present: ${filePath}`);
  }
  const roots = allowedPreviewRoots(host);
  if (!roots.some((root) => isInsideRoot(root, resolved))) {
    throw new ServerError(403, "PATH_OUTSIDE_SANDBOX", `Preview path escapes allowed roots: ${filePath}`);
  }
}

function vaultNodePath(sandboxRoot: string, absolute: string): string {
  return path.relative(sandboxRoot, absolute).split(path.sep).join("/");
}

interface TreeNode {
  name: string;
  path: string;
  kind: "directory" | "file";
  fileCount?: number;
  size?: number;
  children?: TreeNode[];
}

async function buildTree(
  sandboxRoot: string,
  dir: string,
  depth: number,
  maxDepth: number,
  includeFiles: boolean,
): Promise<TreeNode[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
    return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
  });

  const nodes: TreeNode[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const node: TreeNode = {
        name: entry.name,
        path: vaultNodePath(sandboxRoot, absolute),
        kind: "directory",
      };
      if (depth < maxDepth) {
        const children = await buildTree(sandboxRoot, absolute, depth + 1, maxDepth, includeFiles);
        if (children.length > 0) node.children = children;
      }
      let fileCount = 0;
      let size = 0;
      try {
        const direct = await readdir(absolute, { withFileTypes: true });
        for (const child of direct) {
          if (!child.isFile()) continue;
          fileCount += 1;
          size += (await stat(path.join(absolute, child.name)).catch(() => ({ size: 0 }))).size;
        }
      } catch (dirReadError) {
        // Directory disappeared mid-walk.
        ignoreExpectedError(dirReadError);
      }
      node.fileCount = fileCount;
      node.size = size;
      nodes.push(node);
    } else if (entry.isFile() && includeFiles) {
      const info = await stat(absolute).catch(() => undefined);
      nodes.push({
        name: entry.name,
        path: vaultNodePath(sandboxRoot, absolute),
        kind: "file",
        size: info?.size ?? 0,
      });
    }
  }
  return nodes;
}

function statusPayload(host: ServerHost): Record<string, unknown> {
  const runtime = host.runtime;
  const config = runtime.config;
  const sandbox = config.agent.sandbox;
  return {
    repoRoot: config.repoRoot,
    configDir: config.configDir,
    sandboxRoot: sandbox.root,
    allowedRoots: sandbox.allowedRoots,
    workspaceDir: path.join(sandbox.root, sandbox.workspaceDir),
    reviewDir: path.join(sandbox.root, sandbox.reviewDir),
    trashDir: path.join(sandbox.root, sandbox.trashDir),
    dryRun: config.agent.dryRun,
    confidenceThreshold: config.agent.confidenceThreshold,
    directoryGovernance: config.agent.directoryGovernance,
    router: runtime.router.id,
    learning: config.agent.learning,
    database: config.paths.database,
    driver: runtime.ledger.driver,
    stats: runtime.ledger.stats(),
    observability: runtime.ledger.observabilityStats(),
    queue: runtime.ledger.queueStats(),
    watcher: host.watcher.status(),
    pendingReviewsCount: runtime.ledger.countReviewTransactions(),
    recentTransactions: runtime.ledger.listRecentTransactions(10),
    recentFiles: runtime.ledger.searchFiles({ limit: 10 }),
  };
}

async function listSourceSummaries(host: ServerHost) {
  return Promise.all(host.config.sources.sources.map((source) => sourceSummary(source)));
}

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

export function createApp(options: CreateAppOptions): Hono<AppEnv> {
  const { host } = options;
  const app = new Hono<AppEnv>();
  const allowedOrigins = new Set(options.corsOrigins ?? DEFAULT_CORS_ORIGINS);
  const requireLoopbackHost = options.requireLoopbackHost ?? true;

  app.use("*", async (c, next) => {
    c.set("requestId", requestId());
    c.set("ticketAuthorized", false);
    await next();
  });

  app.use("*", async (c, next) => {
    if (requireLoopbackHost) {
      const hostHeader = c.req.header("host") ?? (c.req.url ? new URL(c.req.url).host : undefined);
      if (hostHeader && !isLoopbackHost(hostName(hostHeader))) {
        return fail(c, 403, "FORBIDDEN_HOST", `Host header is not loopback: ${hostHeader}`);
      }
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin) {
      if (!allowedOrigins.has(origin)) {
        return fail(c, 403, "FORBIDDEN_ORIGIN", `Origin is not allowed: ${origin}`);
      }
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, Last-Event-ID");
      c.header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
    }
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    await next();
  });

  app.use("/api/v1/*", async (c, next) => {
    if (!host.auth.required) {
      await next();
      return;
    }
    if (c.req.path === "/api/v1/health") {
      await next();
      return;
    }

    if (host.auth.verifyBearer(c.req.header("authorization"))) {
      await next();
      return;
    }

    const ticket = c.req.query("ticket");
    const eventStream = c.req.path === "/api/v1/events";
    const previewMatch = /^\/api\/v1\/files\/(\d+)\/preview$/.exec(c.req.path);
    const previewId = previewMatch?.[1] ? Number.parseInt(previewMatch[1], 10) : undefined;

    if (ticket && eventStream) {
      const result = host.auth.verifyTicket(ticket, "events");
      if (result === "ok") {
        c.set("ticketAuthorized", true);
        await next();
        return;
      }
      return fail(c, 401, "INVALID_TICKET", `Stream ticket rejected: ${result}`);
    }
    if (ticket && previewId !== undefined) {
      const result = host.auth.verifyTicket(ticket, "file-preview", previewId);
      if (result === "ok") {
        c.set("ticketAuthorized", true);
        await next();
        return;
      }
      return fail(c, 401, "INVALID_TICKET", `Preview ticket rejected: ${result}`);
    }

    const hadHeader = Boolean(c.req.header("authorization"));
    return fail(
      c,
      401,
      hadHeader ? "INVALID_TOKEN" : "UNAUTHORIZED",
      hadHeader ? "Bearer token is invalid" : "Authorization header is required",
    );
  });

  app.onError((error, c) => {
    const mapped = mapError(error);
    return fail(c, mapped.status, mapped.code, mapped.message, mapped.details);
  });

  app.notFound((c) => fail(c, 404, "NOT_FOUND", `No route for ${c.req.method} ${c.req.path}`));

  // -------------------------------------------------------------------------
  // System & auth
  // -------------------------------------------------------------------------

  app.get("/api/v1/health", (c) =>
    ok(c, {
      status: "ok" as const,
      version: "0.1.0",
      time: Date.now(),
      authRequired: host.auth.required,
    }),
  );

  app.get("/api/v1/openapi.json", (c) => {
    openApiCache ??= buildOpenApiDocument();
    return c.json(openApiCache);
  });

  app.post("/api/v1/auth/stream-ticket", async (c) => {
    const body = await parseBody(c, StreamTicketRequestSchema);
    if (body.scope === "file-preview" && body.fileId === undefined) {
      throw new ServerError(400, "BAD_REQUEST", "fileId is required for a file-preview ticket");
    }
    return ok(c, host.auth.issueTicket(body.scope, body.fileId), 201);
  });

  app.get("/api/v1/status", async (c) => {
    const payload = statusPayload(host);
    return ok(c, { ...payload, sources: await listSourceSummaries(host) });
  });

  app.post("/api/v1/sandbox/init", async (c) => {
    const config = host.config;
    const result = await initSandbox(config.agent.sandbox.root, {
      inboxDir: "_Inbox_Test",
      reviewDir: config.agent.sandbox.reviewDir,
      trashDir: config.agent.sandbox.trashDir,
      workspaceDir: config.agent.sandbox.workspaceDir,
    });
    return ok(c, {
      root: result.root,
      created: result.created,
      allowedRoots: config.agent.sandbox.allowedRoots,
    });
  });

  app.post("/api/v1/sandbox/sync", async (c) => {
    const body = await parseBody(c, SandboxSyncRequestSchema);
    const report = await host.runtime.reconciler.reconcile({
      dryRun: body.dryRun ?? host.config.agent.dryRun,
      ...(body.promote !== undefined ? { promote: body.promote } : {}),
      ...(body.sourcePaths ? { sourcePaths: body.sourcePaths } : {}),
    });
    host.events.publish({
      type: "sandbox.reconciled",
      payload: {
        dryRun: report.dryRun,
        changesCount: report.changes.length,
        promotedCount: report.promoted.length,
      },
    });
    return ok(c, report);
  });

  // -------------------------------------------------------------------------
  // Watcher control
  // -------------------------------------------------------------------------

  app.get("/api/v1/watcher", (c) => ok(c, host.watcher.status()));

  app.post("/api/v1/watcher/start", async (c) => {
    const body = await parseBody(c, WatcherStartRequestSchema);
    return ok(c, await host.watcher.start(body));
  });

  app.post("/api/v1/watcher/stop", async (c) => ok(c, await host.watcher.stop()));

  // -------------------------------------------------------------------------
  // Processing, scans & jobs
  // -------------------------------------------------------------------------

  app.post("/api/v1/process", async (c) => {
    const body = await parseBody(c, ProcessFileRequestSchema);
    const result = await host.runtime.pipeline.process(path.resolve(body.path), {
      ...(body.sourceId ? { sourceId: body.sourceId } : {}),
      ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
    });
    return ok(c, result);
  });

  app.post("/api/v1/scans", async (c) => {
    const body = await parseBody(c, StartScanRequestSchema);
    return ok(c, host.jobs.start(body), 202);
  });

  app.get("/api/v1/jobs", (c) => ok(c, { items: host.jobs.list() }));

  app.get("/api/v1/jobs/:jobId", (c) => {
    const { jobId } = JobIdParamsSchema.parse(c.req.param());
    return ok(c, host.jobs.get(jobId));
  });

  app.post("/api/v1/jobs/:jobId/cancel", (c) => {
    const { jobId } = JobIdParamsSchema.parse(c.req.param());
    return ok(c, host.jobs.cancel(jobId));
  });

  // -------------------------------------------------------------------------
  // Plans
  // -------------------------------------------------------------------------

  app.get("/api/v1/plans", (c) => ok(c, { items: host.planStore.list() }));

  app.post("/api/v1/plans", async (c) => {
    const body = await parseBody(c, CreatePlanRequestSchema);
    return ok(c, await createPlan(host.runtime, host.planStore, body), 201);
  });

  app.get("/api/v1/plans/:planId", (c) => {
    const planId = c.req.param("planId");
    const plan = host.planStore.get(planId);
    if (!plan) throw new ServerError(404, "PLAN_NOT_FOUND", `Unknown or expired plan ${planId}`);
    return ok(c, plan);
  });

  app.patch("/api/v1/plans/:planId/items", async (c) => {
    const planId = c.req.param("planId");
    const body = await parseBody(c, PatchPlanItemRequestSchema);
    const result = await overrideStoredPlanItem({
      planStore: host.planStore,
      planId,
      sourcePath: body.sourcePath,
      targetDir: body.targetDir,
      ...(body.targetName ? { targetName: body.targetName } : {}),
      reason: body.reason,
      runtime: host.runtime,
    });
    if (!result.ok) {
      const status =
        result.code === "PLAN_NOT_FOUND" || result.code === "PLAN_ITEM_NOT_FOUND"
          ? 404
          : result.code === "PLAN_ALREADY_APPLIED" || result.code === "PLAN_ITEM_ALREADY_APPLIED"
            ? 409
            : 400;
      throw new ServerError(status, result.code, result.message);
    }
    return ok(c, {
      plan: result.plan,
      entry: result.entry,
      previousDir: result.previousDir,
      previousPath: result.previousPath,
      feedback: result.feedback,
    });
  });

  app.post("/api/v1/plans/:planId/apply", async (c) => {
    const planId = c.req.param("planId");
    const body = await parseBody(c, ApplyPlanRequestSchema);
    const result = await applyStoredPlan(host.runtime, host.planStore, planId, body.sourcePaths);
    return ok(c, result);
  });

  app.delete("/api/v1/plans/:planId", (c) => {
    const planId = c.req.param("planId");
    const deleted = host.planStore.delete(planId);
    if (!deleted) throw new ServerError(404, "PLAN_NOT_FOUND", `Unknown or expired plan ${planId}`);
    return ok(c, { id: planId, deleted });
  });

  // -------------------------------------------------------------------------
  // Review queue
  // -------------------------------------------------------------------------

  app.get("/api/v1/reviews", async (c) => {
    const query = parseQuery(c, PaginationQuerySchema);
    const all = await host.runtime.review.list(10_000);
    const items = all.slice(query.offset, query.offset + query.limit);
    return ok(c, {
      items,
      pagination: pagination(all.length, query.limit, query.offset),
    });
  });

  app.post("/api/v1/reviews/:txId/approve", async (c) => {
    const { txId } = TxIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ReviewResolveRequestSchema);
    const resolution = await host.runtime.review.resolve(txId, {
      approve: true,
      ...(body.targetName ? { targetName: body.targetName } : {}),
      ...(body.restoreName !== undefined ? { restoreName: body.restoreName } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
    });
    host.events.publish({
      type: "review.resolved",
      payload: {
        originalTxId: resolution.originalTxId,
        ...(resolution.txId ? { txId: resolution.txId } : {}),
        resolution: resolution.resolution,
        targetPath: resolution.targetPath,
      },
    });
    return ok(c, resolution);
  });

  app.post("/api/v1/reviews/:txId/move", async (c) => {
    const { txId } = TxIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ReviewMoveRequestSchema);
    const resolution = await host.runtime.review.resolve(txId, {
      toDir: body.toDir,
      ...(body.targetName ? { targetName: body.targetName } : {}),
      ...(body.restoreName !== undefined ? { restoreName: body.restoreName } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
    });
    host.events.publish({
      type: "review.resolved",
      payload: {
        originalTxId: resolution.originalTxId,
        ...(resolution.txId ? { txId: resolution.txId } : {}),
        resolution: resolution.resolution,
        targetPath: resolution.targetPath,
      },
    });
    return ok(c, resolution);
  });

  app.post("/api/v1/reviews/batch", async (c) => {
    const body = await parseBody(c, ReviewBatchRequestSchema);
    const result = await host.runtime.review.approveBySuggestedDir(body.suggestedDir, {
      ...(body.toDir ? { toDir: body.toDir } : {}),
      ...(body.targetName ? { targetName: body.targetName } : {}),
      ...(body.restoreName !== undefined ? { restoreName: body.restoreName } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
    });
    return ok(c, result);
  });

  // -------------------------------------------------------------------------
  // Vault & files
  // -------------------------------------------------------------------------

  app.get("/api/v1/vault/tree", async (c) => {
    const query = parseQuery(c, VaultTreeQueryInputSchema);
    const includeFiles =
      query.includeFiles === true || query.includeFiles === "true" || query.includeFiles === "1";
    const config = host.config;
    const sandbox = config.agent.sandbox;
    const root = sandbox.root;
    const nodes: TreeNode[] = [];
    for (const relative of [sandbox.workspaceDir, sandbox.reviewDir, sandbox.trashDir]) {
      const absolute = path.join(root, relative);
      if (!(await pathExists(absolute))) continue;
      const info = await stat(absolute).catch(() => undefined);
      if (!info?.isDirectory()) continue;
      nodes.push({
        name: relative,
        path: relative.split(path.sep).join("/"),
        kind: "directory",
        fileCount: (await readdir(absolute).catch(() => [])).length,
        size: 0,
        ...(query.maxDepth > 0
          ? {
              children: await buildTree(root, absolute, 1, query.maxDepth, includeFiles),
            }
          : {}),
      });
    }
    return ok(c, {
      sandboxRoot: root,
      workspaceDir: path.join(root, sandbox.workspaceDir),
      reviewDir: path.join(root, sandbox.reviewDir),
      trashDir: path.join(root, sandbox.trashDir),
      nodes,
    });
  });

  app.get("/api/v1/files", (c) => {
    const query = parseQuery(c, FilesQuerySchema);
    const result = host.runtime.ledger.searchFilesPaged({
      ...(query.query ? { query: query.query } : {}),
      ...(query.extension ? { extension: query.extension } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.dirPrefix ? { dirPrefix: query.dirPrefix } : {}),
      ...(query.sourceId ? { sourceId: query.sourceId } : {}),
      limit: query.limit,
      offset: query.offset,
    });
    return ok(c, {
      items: result.items,
      pagination: pagination(result.total, query.limit, query.offset),
    });
  });

  app.get("/api/v1/files/:id", (c) => {
    const { id } = FileIdParamsSchema.parse(c.req.param());
    const file = host.runtime.ledger.getFileById(id);
    if (!file) throw new ServerError(404, "NOT_FOUND", `Unknown file index id ${id}`);
    return ok(c, file);
  });

  app.get("/api/v1/files/:id/preview", async (c) => {
    const { id } = FileIdParamsSchema.parse(c.req.param());
    const query = parseQuery(c, FilePreviewQuerySchema);
    const file = host.runtime.ledger.getFileById(id);
    if (!file) throw new ServerError(404, "NOT_FOUND", `Unknown file index id ${id}`);
    await assertPreviewPathAllowed(host, file.path);

    const raw = query.raw === "1" || query.raw === "true";
    if (raw) {
      let data: Buffer;
      try {
        data = await readFile(file.path);
      } catch {
        throw new ServerError(404, "NOT_FOUND", `File is no longer readable: ${file.path}`);
      }
      return c.body(new Uint8Array(data), 200, {
        "Content-Type": file.mime || "application/octet-stream",
        "Content-Length": String(data.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(path.basename(file.path))}`,
      });
    }

    const isText = isTextLike(file.path, file.mime);
    let text: string | undefined;
    const previewType: "text" | "binary" | "unsupported" = isText ? "text" : "binary";
    let truncated = false;
    if (isText) {
      if (file.size <= query.maxBytes) {
        const data = await readFile(file.path);
        text = data.toString("utf8");
      } else {
        const handle = await readFile(file.path).catch(() => undefined);
        if (handle) {
          text = handle.subarray(0, query.maxBytes).toString("utf8");
          truncated = true;
        }
      }
    }
    return ok(c, {
      file,
      previewType,
      mime: file.mime,
      size: file.size,
      truncated,
      ...(text !== undefined ? { text } : {}),
      rawUrl: `/api/v1/files/${id}/preview?raw=1`,
    });
  });

  app.post("/api/v1/files/:id/move", async (c) => {
    const { id } = FileIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, MoveFileRequestSchema);
    const file = host.runtime.ledger.getFileById(id);
    if (!file) throw new ServerError(404, "NOT_FOUND", `Unknown file index id ${id}`);
    if (!(await pathExists(file.path))) {
      throw new ServerError(409, "OP_FAILED", `Indexed file is missing: ${file.path}`);
    }

    const workspaceDir = host.config.agent.sandbox.workspaceDir;
    const requestedDir = normalizeTargetDir(body.toDir);
    if (!isInsideWorkspaceDir(requestedDir, workspaceDir)) {
      throw new ServerError(400, "INVALID_TARGET_DIR", `Target must live under ${workspaceDir}/`);
    }
    const directoryMap = await listExistingDirs(host.config.agent.sandbox.root, {
      workspaceDir,
      maxDepth: host.config.agent.directoryGovernance.maxDepth,
      maxSamples: 3,
    });
    const governance = evaluateDirectoryTarget({
      targetDir: requestedDir,
      workspaceDir,
      existingDirs: directoryMap,
      confidence: 1,
      policy: {
        ...host.config.agent.directoryGovernance,
        requireConfirmationForNewDirs: false,
      },
      modelClaimedNewDir: true,
    });
    if (!governance.allowed && !governance.suggestedNewDir) {
      throw new ServerError(
        400,
        "GOVERNANCE_REJECTED",
        `Directory governance rejected target "${requestedDir}": ${governance.reasons.join("; ")}`,
      );
    }
    const targetDir = governance.suggestedNewDir ?? governance.targetDir;
    const targetName = body.targetName
      ? path.basename(body.targetName.replace(/\\/g, "/"))
      : path.basename(file.path);
    if (body.targetName && (targetName !== body.targetName || targetName === "." || targetName === "..")) {
      throw new ServerError(400, "INVALID_TARGET_NAME", `Invalid target name: ${body.targetName}`);
    }
    const targetPath = path.join(host.config.agent.sandbox.root, targetDir, targetName);
    const result = await host.runtime.executor.execute({
      sourcePath: file.path,
      targetPath,
      strategy: "move",
      sourceId: file.sourceId ?? "manual",
      adapterId: "manual",
      confidence: 1,
      mime: file.mime,
      category: categoryFromTargetDir(targetDir),
      tags: file.tags,
      summary: file.summary ?? "",
      originalName: file.originalName ?? path.basename(file.path),
      router: "fallback",
      targetDir,
      suggestedDir: targetDir,
      review: false,
    });
    const feedback = host.runtime.ledger.recordFeedback({
      kind: "manual_move",
      txId: result.record.txId,
      fileName: file.originalName ?? path.basename(file.path),
      fileExt: file.ext,
      mime: file.mime,
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      predictedDir: path.dirname(file.path),
      predictedPath: file.path,
      correctedDir: targetDir,
      correctedPath: result.targetPath ?? targetPath,
      category: categoryFromTargetDir(targetDir),
      tags: file.tags,
      summary: file.summary ?? "",
      ...(body.reason ? { reason: body.reason } : {}),
      learnable: true,
    });
    const updated = host.runtime.ledger.getFileById(id) ??
      host.runtime.ledger.findByPath(result.targetPath ?? targetPath) ?? {
        ...file,
        path: result.targetPath ?? targetPath,
      };
    return ok(c, {
      file: updated,
      record: result.record,
      targetPath: result.targetPath,
      feedback,
      promoted: [],
    });
  });

  // -------------------------------------------------------------------------
  // Transactions, undo & queue
  // -------------------------------------------------------------------------

  app.get("/api/v1/transactions", (c) => {
    const query = parseQuery(c, TransactionsQuerySchema);
    const review =
      query.review === "true" || query.review === "1"
        ? true
        : query.review === "false" || query.review === "0"
          ? false
          : undefined;
    const result = host.runtime.ledger.listTransactionsPaged({
      ...(query.status ? { status: query.status } : {}),
      ...(review !== undefined ? { review } : {}),
      ...(query.sourceId ? { sourceId: query.sourceId } : {}),
      ...(query.router ? { router: query.router } : {}),
      ...(query.query ? { query: query.query } : {}),
      limit: query.limit,
      offset: query.offset,
    });
    return ok(c, {
      items: result.items,
      pagination: pagination(result.total, query.limit, query.offset),
    });
  });

  app.get("/api/v1/transactions/:txId", (c) => {
    const { txId } = TxIdParamsSchema.parse(c.req.param());
    const record = host.runtime.ledger.getTransaction(txId);
    if (!record) throw new ServerError(404, "NOT_FOUND", `Unknown transaction ${txId}`);
    return ok(c, record);
  });

  app.post("/api/v1/transactions/:txId/undo", async (c) => {
    const { txId } = TxIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, UndoRequestSchema);
    const result = await host.runtime.executor.undo(txId, {
      ...(body.reason ? { reason: body.reason } : {}),
    });
    host.events.publish({
      type: "transaction.undone",
      payload: { txId, restored: result.restored, trashed: result.trashed },
    });
    return ok(c, result);
  });

  app.post("/api/v1/transactions/undo-last", async (c) => {
    const body = await parseBody(c, UndoRequestSchema);
    const result = await host.runtime.executor.undoLast({
      ...(body.reason ? { reason: body.reason } : {}),
    });
    host.events.publish({
      type: "transaction.undone",
      payload: {
        txId: result.record.txId,
        restored: result.restored,
        trashed: result.trashed,
      },
    });
    return ok(c, result);
  });

  app.get("/api/v1/queue/failed", (c) => {
    const query = parseQuery(c, QueueFailedQuerySchema);
    const result = host.runtime.ledger.listTasksPaged({
      ...(query.status ? { status: query.status } : {}),
      limit: query.limit,
      offset: query.offset,
    });
    return ok(c, {
      items: result.items,
      total: result.total,
      stats: host.runtime.ledger.queueStats(),
      pagination: pagination(result.total, query.limit, query.offset),
    });
  });

  app.post("/api/v1/queue/retry", async (c) => {
    const body = await parseBody(c, QueueRetryRequestSchema);
    const failed = host.runtime.ledger.listTasksPaged({ status: "failed", limit: 200, offset: 0 }).items;
    const selected = body.taskIds?.length ? failed.filter((task) => body.taskIds?.includes(task.id)) : failed;
    const requeued = host.runtime.ledger.requeueFailedTasks(body.taskIds);
    const outcomes: Array<{
      path: string;
      sourceId: string;
      status: "retried" | "removed" | "failed";
      txId?: string;
      error?: string;
    }> = [];

    for (const task of selected) {
      if (!(await pathExists(task.path))) {
        host.runtime.ledger.completeTask(task.path, task.sourceId);
        outcomes.push({ path: task.path, sourceId: task.sourceId, status: "removed" });
        continue;
      }
      try {
        const result = await host.runtime.pipeline.process(task.path, {
          sourceId: task.sourceId,
          dryRun: body.dryRun ?? host.config.agent.dryRun,
        });
        outcomes.push({
          path: task.path,
          sourceId: task.sourceId,
          status: "retried",
          ...(result.status !== "skipped" ? { txId: result.record.txId } : {}),
        });
      } catch (error) {
        outcomes.push({
          path: task.path,
          sourceId: task.sourceId,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const outcome of outcomes) {
      host.events.publish({
        type: "retry.completed",
        payload: outcome,
      });
    }
    return ok(c, { requeued, processed: outcomes.length, outcomes });
  });

  app.delete("/api/v1/queue/tasks/:id", (c) => {
    const { id } = TaskIdParamsSchema.parse(c.req.param());
    const deleted = host.runtime.ledger.removeTaskById(id);
    return ok(c, { id, deleted });
  });

  // -------------------------------------------------------------------------
  // Rules & evolution
  // -------------------------------------------------------------------------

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

  app.get("/api/v1/feedback", (c) => {
    const query = parseQuery(c, FeedbackQuerySchema);
    const result = host.runtime.ledger.listFeedbackPaged({
      ...(query.kind ? { kind: query.kind } : {}),
      limit: query.limit,
      offset: query.offset,
    });
    return ok(c, {
      items: result.items,
      pagination: pagination(result.total, query.limit, query.offset),
    });
  });

  app.get("/api/v1/preferences", (c) => {
    const query = parseQuery(c, PaginationQuerySchema);
    const result = host.runtime.ledger.listPreferencesPaged({
      limit: query.limit,
      offset: query.offset,
    });
    return ok(c, {
      items: result.items,
      pagination: pagination(result.total, query.limit, query.offset),
    });
  });

  // -------------------------------------------------------------------------
  // Config, sources & taxonomy
  // -------------------------------------------------------------------------

  app.get("/api/v1/config", (c) =>
    ok(c, {
      configDir: host.config.configDir,
      agent: host.config.agent,
      protectedFields: [...PROTECTED_CONFIG_FIELDS],
    }),
  );

  app.patch("/api/v1/config", async (c) => {
    const payload: unknown = await c.req.json().catch(() => {
      throw new ServerError(400, "BAD_REQUEST", "Request body must be valid JSON");
    });
    const body = ConfigPatchRequestSchema.parse(payload);
    const protectedTopLevel = (["sandbox", "database", "extraction", "cacheGovernance"] as const).find(
      (key) => body[key] !== undefined,
    );
    if (protectedTopLevel) {
      throw new ServerError(
        403,
        "FORBIDDEN_CONFIG_FIELD",
        `Protected configuration field cannot be changed: ${protectedTopLevel}`,
        { field: protectedTopLevel, protectedFields: [...PROTECTED_CONFIG_FIELDS] },
      );
    }
    const pi = body.router?.pi;
    if (pi && ("command" in pi || "args" in pi)) {
      const field = "command" in pi ? "router.pi.command" : "router.pi.args";
      throw new ServerError(
        403,
        "FORBIDDEN_CONFIG_FIELD",
        `Protected configuration field cannot be changed: ${field}`,
        {
          field,
        },
      );
    }
    const result = await updateAgentSafeConfig(host.config.configDir, body);
    await host.reload({ agent: true });
    return ok(c, {
      configDir: host.config.configDir,
      agent: result.agent,
      protectedFields: [...PROTECTED_CONFIG_FIELDS],
    });
  });

  app.get("/api/v1/sources", async (c) =>
    ok(c, {
      file: host.config.paths.sources,
      sources: await listSourceSummaries(host),
    }),
  );

  app.post("/api/v1/sources", async (c) => {
    const body = await parseBody(c, CreateSourceRequestSchema);
    const result = await upsertSourceConfig(host.config.configDir, body);
    if (!result.created) {
      throw new ServerError(409, "SOURCE_EXISTS", `Source ${result.source.id} already exists`);
    }
    await host.reload({ sources: true });
    return ok(
      c,
      {
        file: result.file,
        source: result.source,
        sources: result.sources,
      },
      201,
    );
  });

  app.patch("/api/v1/sources/:id", async (c) => {
    const id = c.req.param("id");
    const body = await parseBody(c, UpdateSourceRequestSchema);
    const result = await updateSourceConfig(host.config.configDir, id, body);
    await host.reload({ sources: true });
    return ok(c, {
      file: result.file,
      source: result.source,
      sources: result.sources,
    });
  });

  app.get("/api/v1/taxonomy", async (c) => {
    const file = host.config.paths.taxonomy;
    const content = await readFile(file, "utf8").catch(() => host.config.taxonomy);
    return ok(c, { file, content });
  });

  app.put("/api/v1/taxonomy", async (c) => {
    const body = await parseBody(c, UpdateTaxonomyRequestSchema);
    const result = await writeTaxonomyFile(host.config.configDir, body.content);
    await host.reload({ taxonomy: true });
    return ok(c, { file: result.file, content: result.content });
  });

  registerCacheRoutes(app, host);

  // -------------------------------------------------------------------------
  // Skills & Copilot
  // -------------------------------------------------------------------------

  app.get("/api/v1/skills", async (c) => {
    const root = defaultSkillsRoot(host.config.repoRoot);
    return ok(c, { root, skills: await discoverSkills(root) });
  });

  app.post("/api/v1/skills/validate", async (c) => {
    const body = await parseBody(c, ValidateSkillRequestSchema);
    const root = path.resolve(defaultSkillsRoot(host.config.repoRoot));
    const requested = path.resolve(body.dir);
    let real: string;
    try {
      real = await realpath(requested);
    } catch {
      throw new ServerError(404, "NOT_FOUND", `Skill directory not found: ${requested}`);
    }
    if (!isInsideRoot(root, real)) {
      throw new ServerError(403, "PATH_OUTSIDE_SANDBOX", `Skill directory is outside ${root}`);
    }
    return ok(c, await validateSkillDirectory(real));
  });

  app.post("/api/v1/skills/scaffold", async (c) => {
    const body = await parseBody(c, ScaffoldSkillRequestSchema);
    const root = defaultSkillsRoot(host.config.repoRoot);
    return ok(
      c,
      await scaffoldSkill(root, body.id, {
        description: body.description,
        ...(body.title ? { title: body.title } : {}),
      }),
      201,
    );
  });

  app.get("/api/v1/copilot/sessions", (c) => ok(c, { items: host.copilot.list() }));

  app.post("/api/v1/copilot/sessions", async (c) => {
    const body = await parseBody(c, CreateCopilotSessionRequestSchema);
    return ok(c, host.copilot.create(body), 201);
  });

  app.get("/api/v1/copilot/sessions/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId");
    return ok(c, host.copilot.get(sessionId));
  });

  app.post("/api/v1/copilot/sessions/:sessionId/messages", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await parseBody(c, CopilotMessageRequestSchema);
    const stream = body.stream === true || c.req.query("stream") === "true";
    if (!stream) {
      return ok(c, await host.copilot.sendMessage(sessionId, body.content));
    }

    return streamSSE(c, async (sse) => {
      const queue: Array<{ event: CopilotStreamEvent; done: boolean }> = [];
      let notify: (() => void) | undefined;
      let aborted = false;
      const wake = () => {
        const fn = notify;
        notify = undefined;
        fn?.();
      };
      const unsubscribe = host.events.subscribe((event: ServerEvent) => {
        if (event.type !== "copilot.event" || event.payload.sessionId !== sessionId) return;
        const inner = event.payload.event;
        queue.push({
          event: inner,
          done:
            inner.type === "session.done" ||
            inner.type === "session.error" ||
            inner.type === "approval.requested",
        });
        wake();
      });
      sse.onAbort(() => {
        aborted = true;
        unsubscribe();
        wake();
      });

      let settled = false;
      const pending = host.copilot
        .sendMessage(sessionId, body.content)
        .then((result) => ({ ok: true as const, result }))
        .catch((error: unknown) => ({ ok: false as const, error }))
        .finally(() => {
          settled = true;
          wake();
        });

      while (!aborted) {
        if (queue.length === 0) {
          if (settled) break;
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        const next = queue.shift();
        if (!next) continue;
        await sse.writeSSE({
          event: "copilot",
          data: JSON.stringify(next.event),
        });
        if (next.done) break;
      }

      if (aborted) {
        unsubscribe();
        return;
      }

      const outcome = await pending;
      if (!outcome.ok) {
        await sse.writeSSE({
          event: "copilot",
          data: JSON.stringify({
            type: "session.error",
            sessionId,
            message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
            timestamp: Date.now(),
          } satisfies CopilotStreamEvent),
        });
      }
      unsubscribe();
    });
  });

  app.post("/api/v1/copilot/sessions/:sessionId/approvals/:approvalId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const approvalId = c.req.param("approvalId");
    const body = await parseBody(c, ResolveCopilotApprovalRequestSchema);
    return ok(c, await host.copilot.resolveApproval(sessionId, approvalId, body.approved, body.reason));
  });

  app.post("/api/v1/copilot/sessions/:sessionId/abort", (c) => {
    const sessionId = c.req.param("sessionId");
    return ok(c, host.copilot.abort(sessionId));
  });

  app.delete("/api/v1/copilot/sessions/:sessionId", (c) => {
    const sessionId = c.req.param("sessionId");
    const deleted = host.copilot.delete(sessionId);
    if (!deleted) {
      throw new ServerError(404, "COPILOT_SESSION_NOT_FOUND", `Unknown Copilot session ${sessionId}`);
    }
    return ok(c, { sessionId, deleted });
  });

  // -------------------------------------------------------------------------
  // Server-sent events
  // -------------------------------------------------------------------------

  app.get("/api/v1/events", (c) => {
    const lastEventId = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    return streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => {
        closed = true;
      });
      const write = async (event: ServerEvent) => {
        await stream.writeSSE({
          event: "pifv",
          id: event.id,
          data: JSON.stringify(event),
        });
      };
      for (const event of host.events.replayAfter(lastEventId)) {
        if (closed) break;
        await write(event);
      }
      const unsubscribe = host.events.subscribe((event) => {
        if (closed) return;
        void write(event).catch(() => undefined);
      });
      const heartbeat = setInterval(() => {
        if (closed) return;
        void stream
          .writeSSE({ event: "heartbeat", data: JSON.stringify({ timestamp: Date.now() }) })
          .catch(() => undefined);
      }, 15_000);
      heartbeat.unref();
      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      while (!closed) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return app;
}
