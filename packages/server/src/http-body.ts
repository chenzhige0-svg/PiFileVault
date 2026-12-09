import type { Context } from "hono";
import type { z } from "zod";

import type { AppEnv } from "./app.js";
import { ServerError } from "./errors.js";

export function ok<T>(c: Context<AppEnv>, data: T, status = 200): Response {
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

export async function parseBody<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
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
