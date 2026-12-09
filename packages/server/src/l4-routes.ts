import {
  L4AuthorizationInputSchema,
  L4AuthorizationResponseSchema,
  L4ContentRequestSchema,
  L4ContentResponseSchema,
  L4DisableResponseSchema,
  L4EnableRequestSchema,
  L4EnableResponseSchema,
  L4ManifestQuerySchema,
  L4ManifestPageSchema,
  L4ReadRequestSchema,
  L4ReadResponseSchema,
  L4ReplaceRequestSchema,
  L4ScanTriggerResponseSchema,
  L4SearchRequestSchema,
  L4SearchResponseSchema,
  L4StatusResponseSchema,
} from "@pifv/api-contract";
import type { Context, Hono } from "hono";
import type { z } from "zod";

import type { AppEnv } from "./app.js";
import { ServerError } from "./errors.js";
import type { ServerHost } from "./host.js";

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

function requireIngest(host: ServerHost, c: Context<AppEnv>): void {
  const result = host.l4.verifyIngestToken(c.req.header("authorization"));
  if (result === "ok") return;
  throw new ServerError(401, "L4_CREDENTIAL_INVALID", `L4 plugin credential rejected: ${result}`, {
    reason: result,
  });
}

/**
 * Plugin-only manifest/content routes always verify their scoped credential,
 * even when the daemon was started with --no-auth for local debugging.
 * Management routes use the normal daemon bearer middleware.
 */
export function registerL4Routes(app: Hono<AppEnv>, host: ServerHost): void {
  app.get("/api/v1/l4/files", (c) => {
    requireIngest(host, c);
    const query = parseQuery(c, L4ManifestQuerySchema);
    const page = host.l4.manifestPage({
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });
    return ok(c, L4ManifestPageSchema.parse(page));
  });

  app.post("/api/v1/l4/files/content", async (c) => {
    requireIngest(host, c);
    const body = await parseBody(c, L4ContentRequestSchema);
    const content = await host.l4.readContent(body.ref, body.maxBytes);
    return ok(c, L4ContentResponseSchema.parse(content));
  });

  app.get("/api/v1/l4/status", async (c) => ok(c, L4StatusResponseSchema.parse(await host.l4.status(true))));

  app.post("/api/v1/l4/enable", async (c) => {
    const body = await parseBody(c, L4EnableRequestSchema);
    return ok(c, L4EnableResponseSchema.parse(await host.l4.enable(body)), 201);
  });

  app.post("/api/v1/l4/disable", async (c) => ok(c, L4DisableResponseSchema.parse(await host.l4.disable())));

  app.post("/api/v1/l4/replace", async (c) => {
    const body = await parseBody(c, L4ReplaceRequestSchema);
    return ok(c, L4EnableResponseSchema.parse(await host.l4.replace(body)));
  });

  app.put("/api/v1/l4/authorization", async (c) => {
    const body = await parseBody(c, L4AuthorizationInputSchema);
    const status = await host.l4.setAuthorization(body.workspaceSubdirs);
    return ok(
      c,
      L4AuthorizationResponseSchema.parse({
        authorization: status.authorization,
        scan: status.scan,
      }),
    );
  });

  app.post("/api/v1/l4/scan", async (c) => {
    const status = await host.l4.rescan();
    return ok(c, L4ScanTriggerResponseSchema.parse({ scan: status.scan }));
  });

  app.post("/api/v1/l4/search", async (c) => {
    const body = await parseBody(c, L4SearchRequestSchema);
    return ok(c, L4SearchResponseSchema.parse(await host.l4.search(body, c.req.raw.signal)));
  });

  app.post("/api/v1/l4/read", async (c) => {
    const body = await parseBody(c, L4ReadRequestSchema);
    return ok(c, L4ReadResponseSchema.parse(await host.l4.read(body, c.req.raw.signal)));
  });
}
