import { lstat } from "node:fs/promises";
import path from "node:path";

import type {
  ApiErrorCode,
  ProjectLibraryApprovalResponse,
  ProjectLibraryBindingPreviewRequest,
  ProjectLibraryContractResponse,
  ProjectLibraryCreatePreviewRequest,
  ProjectLibraryDiscoveryResponse,
  ProjectLibraryIdeaPreviewRequest,
  ProjectLibraryImportPreviewRequest,
  ProjectLibraryIntakePreviewRequest,
  ProjectLibraryPreview,
  ProjectLibraryRecord,
  ProjectLibraryRejectPreviewRequest,
  ProjectLibraryRulesPreviewRequest,
  ProjectLibrarySessionContext,
  TransactionRecord,
} from "@pifv/api-contract";
import { resolveDirectPath } from "@pifv/fs-guard";
import type { PipelineRuntime } from "@pifv/pipeline";
import { isSafeRelativePath, type SourcePolicy } from "@pifv/shared";

import type { ServerEventInput } from "./event-bus.js";
import { ServerError } from "./errors.js";
import { contractTree } from "./project-library-contract.js";
import {
  executeApprovedPreview,
  previewResponse,
  type PreviewExecutionDeps,
} from "./project-library-execution.js";
import { buildBindingPreview, buildIdeaPreview } from "./project-library-idea.js";
import { buildIntakePreview, intakeSignature } from "./project-library-intake.js";
import {
  buildCreatePreview,
  buildImportPreview,
  buildRulesPreview,
  type InternalPreview,
  type PreviewBuilderDeps,
} from "./project-library-preview-builder.js";
import { discoverProjectCandidates, scanProjectFiles } from "./project-library-scan.js";
import { ProjectLibrarySessionGuard } from "./project-library-session.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

const DEFAULT_PREVIEW_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_BATCH_FILES = 100;

const BLOCKED_CODE_MAP: Readonly<Record<string, ApiErrorCode>> = {
  LIBRARY_TARGET_NOT_EMPTY: "LIBRARY_TARGET_NOT_EMPTY",
  LIBRARY_BINDING_OVERLAP: "LIBRARY_BINDING_OVERLAP",
  LIBRARY_BINDING_EXISTS: "LIBRARY_BINDING_EXISTS",
  LIBRARY_CONTRACT_DRIFT: "LIBRARY_CONTRACT_DRIFT",
  SOURCE_DISABLED: "LIBRARY_SOURCE_UNAUTHORIZED",
};
function blockedCode(codes: readonly string[] | undefined): ApiErrorCode {
  const code = codes?.[0];
  return (code ? BLOCKED_CODE_MAP[code] : undefined) ?? "LIBRARY_SCOPE_INVALID";
}

export interface ProjectLibraryServiceOptions {
  getRuntime(): PipelineRuntime;
  store: ProjectLibraryStore;
  events: { publish(event: ServerEventInput): unknown };
  getSessionContext?(sessionId: string): ProjectLibrarySessionContext | undefined;
  withMutationLock<T>(operation: () => Promise<T>): Promise<T>;
  previewTtlMs?: number;
  maxBatchFiles?: number;
  now?(): number;
}

/**
 * Owns project-library discovery, immutable previews, approval and execution.
 * Every write is delegated to fs-guard; the service only validates and binds.
 */
export class ProjectLibraryService {
  private readonly options: ProjectLibraryServiceOptions;
  private readonly store: ProjectLibraryStore;
  private readonly sessionGuard: ProjectLibrarySessionGuard;
  private readonly previews = new Map<string, InternalPreview>();
  private readonly inflight = new Map<string, Promise<ProjectLibraryApprovalResponse>>();
  private readonly intakeCache = new Map<string, { signature: string; previewId: string }>();
  private readonly ttlMs: number;
  private readonly maxBatchFiles: number;

  constructor(options: ProjectLibraryServiceOptions) {
    this.options = options;
    this.store = options.store;
    this.sessionGuard = new ProjectLibrarySessionGuard(
      (sessionId) => options.getSessionContext?.(sessionId),
      options.store,
    );
    this.ttlMs = options.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS;
    this.maxBatchFiles = options.maxBatchFiles ?? DEFAULT_MAX_BATCH_FILES;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private builderDeps(): PreviewBuilderDeps {
    return {
      store: this.store,
      runtime: () => this.options.getRuntime(),
      now: () => this.now(),
      ttlMs: this.ttlMs,
      maxBatchFiles: this.maxBatchFiles,
    };
  }

  private executionDeps(): PreviewExecutionDeps {
    return {
      store: this.store,
      runtime: () => this.options.getRuntime(),
      now: () => this.now(),
      publish: (preview) => this.publish(preview),
    };
  }

  private registerPreview(internal: InternalPreview): ProjectLibraryPreview {
    this.previews.set(internal.public.previewId, internal);
    this.publish(internal.public);
    return structuredClone(internal.public);
  }

  private publish(preview: ProjectLibraryPreview): void {
    this.options.events.publish({
      type: "library.updated",
      payload: {
        ...(preview.libraryId ? { libraryId: preview.libraryId } : {}),
        previewId: preview.previewId,
        kind: preview.kind,
        status: preview.status,
        executionState: preview.execution.state,
        ...(preview.execution.txId ? { txId: preview.execution.txId } : {}),
        ...(preview.execution.error ? { error: preview.execution.error } : {}),
      },
    });
  }

  private source(sourceId: string): SourcePolicy {
    const source = this.options.getRuntime().config.sources.sources.find((entry) => entry.id === sourceId);
    if (!source) throw new ServerError(404, "LIBRARY_SOURCE_NOT_FOUND", `Unknown source ${sourceId}`);
    if (!source.enabled) {
      throw new ServerError(403, "LIBRARY_SOURCE_UNAUTHORIZED", `Source ${sourceId} is disabled`);
    }
    return source;
  }

  private async projectRoot(source: SourcePolicy, projectPath: string): Promise<string> {
    if (projectPath !== "." && !isSafeRelativePath(projectPath)) {
      throw new ServerError(400, "LIBRARY_PROJECT_NOT_FOUND", `Invalid project path: ${projectPath}`);
    }
    const raw = projectPath === "." ? source.root : path.join(source.root, projectPath);
    const resolved = await resolveDirectPath(raw, [source.root]).catch(() => {
      throw new ServerError(404, "LIBRARY_PROJECT_NOT_FOUND", `Project does not exist: ${raw}`);
    });
    const info = await lstat(resolved).catch(() => undefined);
    if (!info?.isDirectory()) {
      throw new ServerError(404, "LIBRARY_PROJECT_NOT_FOUND", `Project is not a directory: ${resolved}`);
    }
    return resolved;
  }

  async validateSessionContext(context: ProjectLibrarySessionContext): Promise<void> {
    const source = this.source(context.sourceId);
    const projectPath = context.projectPath.replace(/\\/g, "/").replace(/^\.\//, "") || ".";
    if (projectPath !== "." && !isSafeRelativePath(projectPath)) {
      throw new ServerError(
        400,
        "LIBRARY_SESSION_MISMATCH",
        `Invalid session project path: ${context.projectPath}`,
      );
    }
    await this.projectRoot(source, projectPath);
    if (context.libraryId) {
      const stored = await this.store.readExisting(context.libraryId);
      if (stored.record.sourceId !== context.sourceId || stored.record.projectPath !== projectPath) {
        throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session context does not match the library");
      }
    }
  }

  async discover(input: {
    sourceId?: string;
    maxCandidates?: number;
  }): Promise<ProjectLibraryDiscoveryResponse> {
    const sources = this.options.getRuntime().config.sources.sources;
    const selected = input.sourceId ? [this.source(input.sourceId)] : sources;
    const existing = await this.store.readAll();
    return discoverProjectCandidates({
      sources: selected.map((source) => ({ id: source.id, root: source.root, enabled: source.enabled })),
      maxCandidates: input.maxCandidates ?? 8,
      inspectTarget: (targetDir) => this.store.inspectTarget(targetDir, existing),
      now: () => this.now(),
    });
  }

  async createPreview(input: ProjectLibraryCreatePreviewRequest): Promise<ProjectLibraryPreview> {
    this.sessionGuard.assertSession(input.sessionId);
    const source = this.source(input.sourceId);
    const projectPath = input.projectPath.replace(/\\/g, "/").replace(/^\.\//, "") || ".";
    const projectRoot = await this.projectRoot(source, projectPath);
    if (input.sessionId) {
      const context = this.options.getSessionContext?.(input.sessionId);
      if (context?.libraryId) {
        throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "This session is already bound to a library");
      }
      if (context && (context.sourceId !== source.id || context.projectPath !== projectPath)) {
        throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session project does not match the preview");
      }
    }
    const internal = await buildCreatePreview(this.builderDeps(), {
      source,
      projectRoot,
      projectPath,
      existing: await this.store.readAll(),
      request: input,
    });
    return this.registerPreview(internal);
  }

  async createIdeaPreview(input: ProjectLibraryIdeaPreviewRequest): Promise<ProjectLibraryPreview> {
    this.sessionGuard.assertSession(input.sessionId);
    const internal = await buildIdeaPreview(this.builderDeps(), {
      request: input,
      existing: await this.store.readAll(),
    });
    return this.registerPreview(internal);
  }

  async createBindingPreview(
    libraryId: string,
    input: ProjectLibraryBindingPreviewRequest,
  ): Promise<ProjectLibraryPreview> {
    const state = await this.store.contractState(libraryId);
    if (!state?.effective) {
      throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    }
    this.sessionGuard.assertRecord(input.sessionId, state.stored.record);
    this.assertNoDrift(state.drift);
    const source = this.options
      .getRuntime()
      .config.sources.sources.find((entry) => entry.id === input.sourceId);
    const internal = await buildBindingPreview(this.builderDeps(), {
      stored: state.stored,
      effectiveVersion: state.effective.version,
      request: input,
      ...(source ? { source } : {}),
      existing: await this.store.readAll(),
    });
    return this.registerPreview(internal);
  }

  async createIntakePreview(
    libraryId: string,
    input: ProjectLibraryIntakePreviewRequest,
  ): Promise<ProjectLibraryPreview> {
    const state = await this.store.contractState(libraryId);
    if (!state?.effective) {
      throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    }
    const record = state.stored.record;
    this.sessionGuard.assertRecord(input.sessionId, record);
    this.assertNoDrift(state.drift);
    if (record.status !== "active") {
      throw new ServerError(409, "LIBRARY_CONTRACT_DRIFT", `Library ${libraryId} is suspended`);
    }
    const runtime = this.options.getRuntime();
    const previewId = `prv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const internal = await buildIntakePreview(this.builderDeps(), {
      record,
      contractVersion: state.effective.version,
      baseSha256: state.stored.sha256,
      sources: runtime.config.sources.sources,
      maxFiles: this.maxBatchFiles,
      now: () => this.now(),
      fingerprint: (sourceId, sourcePath) => runtime.ledger.getSourceFingerprint(sourceId, sourcePath),
      previewId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    const key = `${libraryId}:${state.effective.version}:${input.sessionId ?? ""}`;
    const signature = intakeSignature(record, state.effective.version, internal.public.items ?? []);
    const cached = this.intakeCache.get(key);
    if (cached && cached.signature === signature) {
      const existing = this.previews.get(cached.previewId);
      if (existing && existing.public.status === "pending" && this.now() < existing.public.expiresAt) {
        return structuredClone(existing.public);
      }
    }
    this.intakeCache.set(key, { signature, previewId: internal.public.previewId });
    return this.registerPreview(internal);
  }

  async contract(libraryId: string): Promise<ProjectLibraryContractResponse> {
    const state = await this.store.contractState(libraryId);
    if (!state) throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    const record = state.stored.record;
    return {
      libraryId,
      kind: record.kind,
      status: record.status,
      contractVersion: state.effective?.version ?? record.rules.version,
      ...(state.effective ? { appliedTxId: state.effective.txId } : {}),
      drift: { state: state.drift.length > 0 ? "drift" : "ok", reasons: state.drift },
      bindings: record.bindings,
      directories: contractTree(record),
      contractPath: this.store.contractRelativePath(record.targetDir),
      readmePath: this.store.readmeRelativePath(record.targetDir),
      rulePath: this.store.ruleRelativePath(libraryId),
    };
  }

  private assertNoDrift(reasons: readonly string[]): void {
    if (reasons.length === 0) return;
    throw new ServerError(409, "LIBRARY_CONTRACT_DRIFT", reasons.join("; "), { reasons });
  }

  async createRulesPreview(
    libraryId: string,
    input: ProjectLibraryRulesPreviewRequest,
  ): Promise<ProjectLibraryPreview> {
    const state = await this.store.contractState(libraryId);
    if (!state?.effective) {
      throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    }
    this.sessionGuard.assertRecord(input.sessionId, state.stored.record);
    this.assertNoDrift(state.drift);
    const stored = { ...state.stored, record: { ...state.stored.record } };
    stored.record.rules = { ...state.stored.record.rules, version: state.effective.version };
    const internal = await buildRulesPreview(this.builderDeps(), stored, input);
    return this.registerPreview(internal);
  }

  async createImportPreview(
    libraryId: string,
    input: ProjectLibraryImportPreviewRequest,
  ): Promise<ProjectLibraryPreview> {
    const state = await this.store.contractState(libraryId);
    if (!state?.effective) {
      throw new ServerError(404, "LIBRARY_NOT_FOUND", `Unknown project library ${libraryId}`);
    }
    const stored = state.stored;
    this.sessionGuard.assertRecord(input.sessionId, stored.record);
    this.assertNoDrift(state.drift);
    if (!stored.record.sourceId || !stored.record.projectPath) {
      throw new ServerError(
        409,
        "LIBRARY_SCOPE_INVALID",
        `Library ${libraryId} has no source; use intake-previews instead`,
      );
    }
    const source = this.source(stored.record.sourceId);
    const projectRoot = await this.projectRoot(source, stored.record.projectPath);
    const internal = await buildImportPreview(this.builderDeps(), stored, source, projectRoot, input);
    return this.registerPreview(internal);
  }

  getPreview(previewId: string): ProjectLibraryPreview {
    return structuredClone(this.requirePreview(previewId).public);
  }

  rejectPreview(previewId: string, input: ProjectLibraryRejectPreviewRequest): ProjectLibraryPreview {
    const internal = this.requirePreview(previewId);
    this.assertPreviewSession(internal, input.sessionId);
    if (internal.public.status === "applied" || internal.public.status === "failed") {
      throw new ServerError(409, "LIBRARY_PREVIEW_STALE", "Preview already executed");
    }
    if (internal.public.status === "approved") {
      throw new ServerError(409, "LIBRARY_PREVIEW_BUSY", "Preview is already being applied");
    }
    if (internal.public.status === "expired") {
      throw new ServerError(410, "LIBRARY_PREVIEW_EXPIRED", "Preview expired; create a new preview");
    }
    if (internal.public.status === "rejected") return structuredClone(internal.public);
    internal.public.status = "rejected";
    internal.public.decision = {
      approved: false,
      ...(input.reason ? { reason: input.reason } : {}),
      resolvedAt: this.now(),
    };
    internal.plan = undefined;
    this.publish(internal.public);
    return structuredClone(internal.public);
  }

  async approvePreview(
    previewId: string,
    input: { reason?: string; sessionId?: string },
  ): Promise<ProjectLibraryApprovalResponse> {
    const internal = this.requirePreview(previewId);
    this.assertPreviewSession(internal, input.sessionId);
    const status = internal.public.status;
    if (status === "applied" || status === "failed") return previewResponse(this.executionDeps(), internal);
    if (status === "rejected") {
      throw new ServerError(409, "LIBRARY_PREVIEW_REJECTED", "Preview was rejected; create a new preview");
    }
    if (status === "expired") {
      throw new ServerError(410, "LIBRARY_PREVIEW_EXPIRED", "Preview expired; create a new preview");
    }
    if (status !== "pending") {
      const running = this.inflight.get(previewId);
      if (running) return running;
      throw new ServerError(409, "LIBRARY_PREVIEW_BUSY", "Preview is already being applied");
    }
    if (!internal.public.approvable || !internal.plan) {
      const error = internal.public.conflicts.join("; ") || "Preview has no executable plan";
      const code = blockedCode(internal.public.conflictCodes);
      internal.public.status = "failed";
      internal.public.execution = {
        state: "failed",
        code,
        error,
        finishedAt: this.now(),
      };
      throw new ServerError(409, code, error, { preview: internal.public });
    }

    internal.public.status = "approved";
    internal.public.decision = {
      approved: true,
      ...(input.reason ? { reason: input.reason } : {}),
      resolvedAt: this.now(),
    };
    internal.public.execution = { state: "running", startedAt: this.now() };
    this.publish(internal.public);

    const task = this.options
      .withMutationLock(() => executeApprovedPreview(this.executionDeps(), internal))
      .finally(() => this.inflight.delete(previewId));
    this.inflight.set(previewId, task);
    return task;
  }

  private requirePreview(previewId: string): InternalPreview {
    const internal = this.previews.get(previewId);
    if (!internal) {
      throw new ServerError(404, "LIBRARY_PREVIEW_NOT_FOUND", `Unknown or restarted preview ${previewId}`);
    }
    if (internal.public.status === "pending" && this.now() >= internal.public.expiresAt) {
      internal.public.status = "expired";
      this.publish(internal.public);
    }
    return internal;
  }

  private assertPreviewSession(internal: InternalPreview, sessionId: string | undefined): void {
    const bound = internal.public.sessionId;
    if (bound && sessionId !== bound) {
      throw new ServerError(
        409,
        "LIBRARY_SESSION_MISMATCH",
        "Preview belongs to a different Copilot session",
      );
    }
  }

  private async assertSourceAuthorized(record: ProjectLibraryRecord): Promise<void> {
    if (!record.sourceId || !record.sourceRoot || !record.projectPath) return;
    const source = this.source(record.sourceId);
    if (path.resolve(source.root) !== path.resolve(record.sourceRoot)) {
      throw new ServerError(403, "LIBRARY_SOURCE_UNAUTHORIZED", "Source root changed; create a new library");
    }
    await this.projectRoot(source, record.projectPath);
  }

  async list(): Promise<ProjectLibraryRecord[]> {
    return this.store.readAll();
  }

  async get(libraryId: string): Promise<ProjectLibraryRecord> {
    return (await this.store.readExisting(libraryId)).record;
  }

  async scanProject(input: { sourceId: string; projectPath: string }) {
    const source = this.source(input.sourceId);
    const projectRoot = await this.projectRoot(source, input.projectPath);
    const scan = await scanProjectFiles(projectRoot);
    return {
      sourceId: source.id,
      projectPath: input.projectPath,
      projectRoot,
      fileCount: scan.fileCount,
      directoryCount: scan.directoryCount,
      totalBytes: scan.totalBytes,
      truncated: scan.truncated,
      markers: scan.markers,
      extensions: scan.extensions,
      samplePaths: scan.samplePaths,
    };
  }

  async rules(libraryId: string) {
    const stored = await this.store.readExisting(libraryId);
    return {
      libraryId,
      version: stored.record.rules.version,
      rules: stored.record.rules,
      rulePath: this.store.ruleRelativePath(libraryId),
    };
  }

  async results(libraryId: string, limit = 20) {
    await this.store.readExisting(libraryId);
    const page = this.store.listTransactions(libraryId, limit);
    return { libraryId, items: page.items, total: page.total };
  }

  assertUndoAllowed(transaction: TransactionRecord): Promise<void> {
    return this.store.assertUndoAllowed(transaction);
  }

  assertManagedTargets(paths: readonly string[]): Promise<void> {
    return this.store.assertManagedTargets(paths);
  }

  assertToolAccess(
    sessionId: string | undefined,
    input: { libraryId?: string; sourceId?: string; projectPath?: string },
  ): Promise<ProjectLibrarySessionContext | undefined> {
    return this.sessionGuard.access(sessionId, input);
  }

  get ruleStorePath(): string {
    return this.store.librariesRoot;
  }

  close(): void {
    this.previews.clear();
    this.inflight.clear();
    this.intakeCache.clear();
  }
}
