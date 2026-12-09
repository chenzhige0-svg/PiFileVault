import { stat } from "node:fs/promises";
import path from "node:path";

import {
  CacheAuditQuerySchema,
  CacheQuarantineRequestSchema,
  CacheReleaseRequestSchema,
  CacheStageRequestSchema,
  CacheStatusQuerySchema,
} from "@pifv/api-contract";
import { CacheSubtypeSchema, isInsideRoot, type CacheSubtype } from "@pifv/shared";
import { createAdapter, describeEntry } from "@pifv/watcher";
import type { Context, Hono } from "hono";
import type { z } from "zod";

import type { AppEnv } from "./app.js";
import { ServerError } from "./errors.js";
import type { ServerHost } from "./host.js";

type CacheApp = Hono<AppEnv>;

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

function parseQuery<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): z.infer<T> {
  return schema.parse(c.req.query());
}

async function parseBody<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ServerError(400, "BAD_REQUEST", "Request body must be valid JSON");
    }
  }
  return schema.parse(raw);
}

function csv(value: string | undefined): string[] | undefined {
  const items = value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items?.length ? items : undefined;
}

function parseSubtypes(value: string | undefined): CacheSubtype[] | undefined {
  const items = csv(value);
  return items?.map((entry) => CacheSubtypeSchema.parse(entry));
}

function truthyBoolean(value: string | undefined): boolean | undefined {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

/** Registers the L2 cache governance endpoints on the main v1 app. */
export function registerCacheRoutes(app: CacheApp, host: ServerHost): void {
  app.get("/api/v1/cache/audit", async (c) => {
    const query = parseQuery(c, CacheAuditQuerySchema);
    const sourceIds = csv(query.sources);
    const subtypes = parseSubtypes(query.subtypes);
    const includeEntries = truthyBoolean(query.includeEntries);
    const report = await host.runtime.cache.audit({
      ...(sourceIds ? { sourceIds } : {}),
      ...(subtypes ? { subtypes } : {}),
      ...(includeEntries !== undefined ? { includeEntries } : {}),
      ...(query.maxEntries !== undefined ? { maxEntries: query.maxEntries } : {}),
      ...(query.maxManifestEntries !== undefined ? { maxManifestEntries: query.maxManifestEntries } : {}),
      ...(query.thresholdBytes !== undefined ? { bloatThresholdBytes: query.thresholdBytes } : {}),
      ...(query.maxScanFiles !== undefined ? { maxScanFiles: query.maxScanFiles } : {}),
    });
    host.events.publish({
      type: "cache.audited",
      payload: {
        sources: report.summary.sources,
        files: report.summary.files,
        bytes: report.summary.bytes,
        candidates: report.manifest.totals.candidates,
        candidateBytes: report.manifest.totals.candidateBytes,
        truncated: report.truncated,
      },
    });
    return ok(c, report);
  });

  app.post("/api/v1/cache/stage", async (c) => {
    const body = await parseBody(c, CacheStageRequestSchema);
    const result = await host.runExclusive(() =>
      host.runtime.cache.stage({
        dryRun: body.dryRun,
        ...(body.sources?.length ? { sourceIds: body.sources } : {}),
        ...(body.subtypes?.length ? { subtypes: body.subtypes } : {}),
        ...(body.maxFiles !== undefined ? { maxFiles: body.maxFiles } : {}),
        ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
        ...(body.thresholdBytes !== undefined ? { bloatThresholdBytes: body.thresholdBytes } : {}),
      }),
    );
    host.events.publish({
      type: "cache.staged",
      payload: {
        dryRun: result.dryRun,
        sourceIds: [...new Set(result.selected.map((entry) => entry.sourceId))],
        files: result.totals.files,
        bytes: result.totals.bytes,
        ...(result.txId ? { txId: result.txId } : {}),
        ...(result.observationDir ? { observationDir: result.observationDir } : {}),
        ...(result.releaseAfter !== undefined ? { releaseAfter: result.releaseAfter } : {}),
      },
    });
    return ok(c, result);
  });

  app.get("/api/v1/cache/status", async (c) => {
    const query = parseQuery(c, CacheStatusQuerySchema);
    return ok(c, await host.runtime.cache.status({ limit: query.limit }));
  });

  app.post("/api/v1/cache/release", async (c) => {
    const body = await parseBody(c, CacheReleaseRequestSchema);
    const result = await host.runExclusive(() =>
      host.runtime.cache.release(body.txId, { confirm: body.confirm }),
    );
    host.events.publish({
      type: "cache.released",
      payload: {
        txId: result.record.txId,
        files: result.releasedFiles,
        bytes: result.releasedBytes,
        observationDir: result.observationDir,
      },
    });
    return ok(c, result);
  });

  app.post("/api/v1/cache/quarantine", async (c) => {
    const body = await parseBody(c, CacheQuarantineRequestSchema);
    const sourcePath = path.resolve(body.path);
    const source = host.config.sources.sources
      .filter((entry) => entry.enabled && entry.kind === "l2" && isInsideRoot(entry.root, sourcePath))
      .sort((left, right) => path.resolve(right.root).length - path.resolve(left.root).length)[0];
    if (!source) {
      throw new ServerError(
        400,
        "BAD_REQUEST",
        `Cache quarantine only accepts a file inside an enabled L2 source: ${sourcePath}`,
      );
    }
    const adapter = createAdapter(source);
    const classification = adapter.classifyEntry(sourcePath);
    if (classification.kind !== "cache") {
      throw new ServerError(
        400,
        "BAD_REQUEST",
        `${sourcePath} is classified as ${classification.kind} (${classification.reason}); quarantine is only for cache entries`,
      );
    }
    let info;
    try {
      info = await stat(sourcePath);
    } catch {
      throw new ServerError(404, "NOT_FOUND", `Cache file is missing: ${sourcePath}`);
    }
    if (!info.isFile()) {
      throw new ServerError(400, "BAD_REQUEST", `Not a regular file: ${sourcePath}`);
    }
    const sourceContext = await describeEntry(adapter, sourcePath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
    });
    const policy = host.config.agent.cacheGovernance;
    const result = await host.runtime.executor.quarantineCacheFile({
      sourcePath,
      confirmed: true,
      sourceId: source.id,
      adapterId: adapter.id,
      sourceContext,
      reason: body.reason ?? "explicit cache quarantine via HTTP",
      observationDays: source.cacheGovernance?.observationDays ?? policy.observationDays,
      observationDirName: policy.observationDir,
      expectedSize: info.size,
      sourceMtimeMs: info.mtimeMs,
      dryRun: body.dryRun,
    });
    host.events.publish({
      type: "cache.quarantined",
      payload: {
        txId: result.record.txId,
        dryRun: result.dryRun,
        ...(source.id ? { sourceId: source.id } : {}),
        trashPath: result.trashPath,
        hash: result.hash,
        releaseAfter: result.releaseAfter,
      },
    });
    return ok(c, result);
  });
}
