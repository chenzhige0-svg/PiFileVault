import {
  ProjectLibraryApprovePreviewRequestSchema,
  ProjectLibraryBindingPreviewRequestSchema,
  ProjectLibraryCreatePreviewRequestSchema,
  ProjectLibraryDiscoveryQuerySchema,
  ProjectLibraryIdParamsSchema,
  ProjectLibraryIdeaPreviewRequestSchema,
  ProjectLibraryImportPreviewRequestSchema,
  ProjectLibraryIntakePreviewRequestSchema,
  ProjectLibraryPreviewParamsSchema,
  ProjectLibraryRejectPreviewRequestSchema,
  ProjectLibraryResultsQuerySchema,
  ProjectLibraryRulesPreviewRequestSchema,
} from "@pifv/api-contract";
import type { Context, Hono } from "hono";
import type { z } from "zod";

import type { AppEnv } from "./app.js";
import { ok, parseBody } from "./http-body.js";
import type { ServerHost } from "./host.js";

function parseQuery<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): z.infer<T> {
  return schema.parse(c.req.query());
}

export function registerLibraryRoutes(app: Hono<AppEnv>, host: ServerHost): void {
  app.get("/api/v1/libraries/discover", async (c) => {
    const query = parseQuery(c, ProjectLibraryDiscoveryQuerySchema);
    return ok(
      c,
      await host.libraries.discover({
        ...(query.sourceId ? { sourceId: query.sourceId } : {}),
        ...(query.maxCandidates !== undefined ? { maxCandidates: query.maxCandidates } : {}),
      }),
    );
  });

  app.get("/api/v1/libraries", async (c) => ok(c, { items: await host.libraries.list() }));

  app.post("/api/v1/libraries/previews", async (c) => {
    const body = await parseBody(c, ProjectLibraryCreatePreviewRequestSchema);
    return ok(c, await host.libraries.createPreview(body), 201);
  });

  app.get("/api/v1/libraries/previews/:previewId", (c) => {
    const { previewId } = ProjectLibraryPreviewParamsSchema.parse(c.req.param());
    return ok(c, host.libraries.getPreview(previewId));
  });

  app.post("/api/v1/libraries/previews/:previewId/approve", async (c) => {
    const { previewId } = ProjectLibraryPreviewParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryApprovePreviewRequestSchema);
    return ok(c, await host.libraries.approvePreview(previewId, body));
  });

  app.post("/api/v1/libraries/previews/:previewId/reject", async (c) => {
    const { previewId } = ProjectLibraryPreviewParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryRejectPreviewRequestSchema);
    return ok(c, host.libraries.rejectPreview(previewId, body));
  });

  app.post("/api/v1/libraries/idea-previews", async (c) => {
    const body = await parseBody(c, ProjectLibraryIdeaPreviewRequestSchema);
    return ok(c, await host.libraries.createIdeaPreview(body), 201);
  });

  app.post("/api/v1/libraries/:libraryId/binding-previews", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryBindingPreviewRequestSchema);
    return ok(c, await host.libraries.createBindingPreview(libraryId, body), 201);
  });

  app.post("/api/v1/libraries/:libraryId/intake-previews", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryIntakePreviewRequestSchema);
    return ok(c, await host.libraries.createIntakePreview(libraryId, body), 201);
  });

  app.get("/api/v1/libraries/:libraryId/contract", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    return ok(c, await host.libraries.contract(libraryId));
  });

  app.get("/api/v1/libraries/:libraryId", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    return ok(c, await host.libraries.get(libraryId));
  });

  app.get("/api/v1/libraries/:libraryId/rules", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    return ok(c, await host.libraries.rules(libraryId));
  });

  app.post("/api/v1/libraries/:libraryId/rule-previews", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryRulesPreviewRequestSchema);
    return ok(c, await host.libraries.createRulesPreview(libraryId, body), 201);
  });

  app.post("/api/v1/libraries/:libraryId/previews", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    const body = await parseBody(c, ProjectLibraryImportPreviewRequestSchema);
    return ok(c, await host.libraries.createImportPreview(libraryId, body), 201);
  });

  app.get("/api/v1/libraries/:libraryId/results", async (c) => {
    const { libraryId } = ProjectLibraryIdParamsSchema.parse(c.req.param());
    const query = parseQuery(c, ProjectLibraryResultsQuerySchema);
    return ok(c, await host.libraries.results(libraryId, query.limit ?? 20));
  });
}
