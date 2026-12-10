import { readFile, stat } from "node:fs/promises";

import {
  ConfigPatchRequestSchema,
  CreateSourceRequestSchema,
  UpdateSourceRequestSchema,
  UpdateTaxonomyRequestSchema,
} from "@pifv/api-contract";
import {
  ConfigError,
  PROTECTED_CONFIG_FIELDS,
  removeSourceConfig,
  updateAgentSafeConfig,
  updateSourceConfig,
  upsertSourceConfig,
  writeTaxonomyFile,
  type SourcePolicy,
} from "@pifv/shared";
import type { Hono } from "hono";

import type { AppEnv } from "./app.js";
import { ServerError } from "./errors.js";
import type { ServerHost } from "./host.js";
import { ok, parseBody } from "./http-body.js";

/** Adds filesystem health to one configured source for the management UI. */
export async function sourceSummary(source: SourcePolicy) {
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

export async function listSourceSummaries(host: ServerHost) {
  return Promise.all(host.config.sources.sources.map((source) => sourceSummary(source)));
}

export function registerConfigRoutes(app: Hono<AppEnv>, host: ServerHost): void {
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

  app.delete("/api/v1/sources/:id", async (c) => {
    const id = c.req.param("id");
    // `mapError` turns a ConfigError NOT_FOUND into generic NOT_FOUND. The Web
    // client treats generic NOT_FOUND as "delete unsupported", so a missing
    // source must surface as SOURCE_NOT_FOUND instead.
    const removed = await removeSourceConfig(host.config.configDir, id).catch((error: unknown) => {
      if (error instanceof ConfigError && error.code === "NOT_FOUND") {
        throw new ServerError(404, "SOURCE_NOT_FOUND", `Source ${id} is not configured`, {
          sourceId: id,
        });
      }
      throw error;
    });
    await host.reload({ sources: true });
    return ok(c, removed);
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
}
