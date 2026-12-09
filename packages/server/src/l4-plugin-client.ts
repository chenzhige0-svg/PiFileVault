import {
  L4PluginErrorResponseSchema,
  L4PluginHealthSchema,
  L4PluginIndexResponseSchema,
  L4PluginReadRequestSchema,
  L4PluginReadResponseSchema,
  L4PluginSearchRequestSchema,
  L4PluginSearchResponseSchema,
  type L4PluginHealth,
  type L4PluginIndexResponse,
  type L4PluginReadRequest,
  type L4PluginReadResponse,
  type L4PluginSearchRequest,
  type L4PluginSearchResponse,
} from "@pifv/api-contract";
import type { z } from "zod";

export type L4PluginClientErrorKind =
  "invalid_url" | "offline" | "timeout" | "cancelled" | "http" | "bad_response";

export class L4PluginClientError extends Error {
  readonly kind: L4PluginClientErrorKind;
  readonly details?: Record<string, unknown>;

  constructor(kind: L4PluginClientErrorKind, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "L4PluginClientError";
    this.kind = kind;
    this.details = details;
  }
}

export interface L4PluginClientOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Rejects non-loopback, credential-bearing or query/fragment plugin URLs. */
export function validatePluginUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new L4PluginClientError("invalid_url", `Plugin URL is invalid: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new L4PluginClientError("invalid_url", "Plugin URL must use http or https");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new L4PluginClientError(
      "invalid_url",
      `Plugin URL must be a registered loopback address: ${url.hostname}`,
    );
  }
  if (url.username || url.password) {
    throw new L4PluginClientError("invalid_url", "Plugin URL must not contain credentials");
  }
  if (url.search || url.hash) {
    throw new L4PluginClientError("invalid_url", "Plugin URL must not contain a query or fragment");
  }
  return url;
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(100, timeoutMs));
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

function abortKind(external: AbortSignal | undefined): L4PluginClientError {
  if (external?.aborted) return new L4PluginClientError("cancelled", "L4 plugin request was cancelled");
  return new L4PluginClientError("timeout", "L4 plugin request timed out");
}

export class L4PluginClient {
  readonly baseUrl: URL;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: L4PluginClientOptions) {
    this.baseUrl = validatePluginUrl(options.baseUrl);
    this.token = options.token;
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 5_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  health(signal?: AbortSignal): Promise<L4PluginHealth> {
    return this.request("pifv-l4/v1/health", "GET", undefined, L4PluginHealthSchema, signal);
  }

  index(signal?: AbortSignal): Promise<L4PluginIndexResponse> {
    return this.request("pifv-l4/v1/index", "GET", undefined, L4PluginIndexResponseSchema, signal);
  }

  search(input: L4PluginSearchRequest, signal?: AbortSignal): Promise<L4PluginSearchResponse> {
    const body = L4PluginSearchRequestSchema.parse(input);
    return this.request("pifv-l4/v1/search", "POST", body, L4PluginSearchResponseSchema, signal);
  }

  read(input: L4PluginReadRequest, signal?: AbortSignal): Promise<L4PluginReadResponse> {
    const body = L4PluginReadRequestSchema.parse(input);
    return this.request("pifv-l4/v1/read", "POST", body, L4PluginReadResponseSchema, signal);
  }

  private async request<T extends z.ZodTypeAny>(
    relativePath: string,
    method: "GET" | "POST",
    body: unknown,
    schema: T,
    signal?: AbortSignal,
  ): Promise<z.infer<T>> {
    const url = new URL(
      relativePath,
      this.baseUrl.href.endsWith("/") ? this.baseUrl.href : `${this.baseUrl.href}/`,
    );
    const combined = combineSignals(this.timeoutMs, signal);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: combined,
      });
    } catch (error) {
      if (combined.aborted) throw abortKind(signal);
      throw new L4PluginClientError("offline", `L4 plugin is unreachable: ${url.origin}`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (combined.aborted) throw abortKind(signal);
      throw new L4PluginClientError("bad_response", "L4 plugin returned non-JSON content", {
        status: response.status,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    if (!response.ok) {
      const parsed = L4PluginErrorResponseSchema.safeParse(payload);
      if (parsed.success) {
        throw new L4PluginClientError("http", parsed.data.error.message, {
          status: response.status,
          pluginCode: parsed.data.error.code,
          ...(parsed.data.error.details ? { pluginDetails: parsed.data.error.details } : {}),
        });
      }
      throw new L4PluginClientError("http", `L4 plugin returned HTTP ${response.status}`, {
        status: response.status,
      });
    }

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new L4PluginClientError("bad_response", "L4 plugin response does not match the protocol", {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
    }
    return parsed.data;
  }
}
