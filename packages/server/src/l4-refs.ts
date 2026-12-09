import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

const REF_PREFIX = "l4ref_";
const CURSOR_PREFIX = "l4cur_";

const RefPayloadSchema = z
  .object({
    v: z.literal(1),
    p: z.string().min(1).max(4096),
    h: z.string().min(1).max(160),
    g: z.number().int().min(0),
  })
  .strict();

const CursorPayloadSchema = z
  .object({
    v: z.literal(1),
    s: z.string().min(1).max(120),
    o: z.number().int().min(0),
  })
  .strict();

export interface L4RefPayload {
  /** Workspace-relative POSIX path at scan time. */
  relativePath: string;
  /** Content version at scan time. */
  version: string;
  /** Authorization generation at scan time. */
  authorizationGeneration: number;
}

export interface L4CursorPayload {
  scanId: string;
  offset: number;
}

function sign(secret: string, prefix: string, payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(`${prefix}${body}`).digest("base64url");
  return `${prefix}${body}.${signature}`;
}

function verify(secret: string, prefix: string, token: string): unknown {
  if (!token.startsWith(prefix)) return undefined;
  const rest = token.slice(prefix.length);
  const separator = rest.lastIndexOf(".");
  if (separator <= 0 || separator === rest.length - 1) return undefined;
  const body = rest.slice(0, separator);
  const signature = rest.slice(separator + 1);
  const expected = createHmac("sha256", secret).update(`${prefix}${body}`).digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return undefined;
  if (!timingSafeEqual(actualBuffer, expectedBuffer)) return undefined;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function createFileRef(secret: string, payload: L4RefPayload): string {
  return sign(secret, REF_PREFIX, {
    v: 1,
    p: payload.relativePath,
    h: payload.version,
    g: payload.authorizationGeneration,
  });
}

export function parseFileRef(secret: string, token: string | undefined | null): L4RefPayload | undefined {
  if (!token || token.length > 8192) return undefined;
  const parsed = RefPayloadSchema.safeParse(verify(secret, REF_PREFIX, token));
  if (!parsed.success) return undefined;
  return {
    relativePath: parsed.data.p,
    version: parsed.data.h,
    authorizationGeneration: parsed.data.g,
  };
}

export function createManifestCursor(secret: string, payload: L4CursorPayload): string {
  return sign(secret, CURSOR_PREFIX, { v: 1, s: payload.scanId, o: payload.offset });
}

export function parseManifestCursor(
  secret: string,
  token: string | undefined | null,
): L4CursorPayload | undefined {
  if (!token || token.length > 8192) return undefined;
  const parsed = CursorPayloadSchema.safeParse(verify(secret, CURSOR_PREFIX, token));
  if (!parsed.success) return undefined;
  return { scanId: parsed.data.s, offset: parsed.data.o };
}
