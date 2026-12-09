import { readDaemonState, type LoadedConfig } from "@pifv/shared";

import {
  L4ToolError,
  l4ToolStateForCode,
  type L4ToolBridge,
  type L4ToolHit,
  type L4ToolIndexSummary,
  type L4ToolReadInput,
  type L4ToolReadResult,
  type L4ToolSearchInput,
  type L4ToolSearchResult,
  type L4ToolState,
  type L4ToolStatus,
} from "./l3-tools-contract.js";

interface DaemonEnvelope {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function indexSummary(value: unknown): L4ToolIndexSummary | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const state = record.state;
  if (
    state !== "empty" &&
    state !== "indexing" &&
    state !== "ready" &&
    state !== "stale" &&
    state !== "error"
  ) {
    return undefined;
  }
  return {
    state,
    ...(numberValue(record.documents) !== undefined ? { documents: numberValue(record.documents) } : {}),
    ...(numberValue(record.indexedDocuments) !== undefined
      ? { indexedDocuments: numberValue(record.indexedDocuments) }
      : {}),
    ...(numberValue(record.progress) !== undefined ? { progress: numberValue(record.progress) } : {}),
    ...(stringValue(record.lastError) ? { lastError: stringValue(record.lastError) } : {}),
  };
}

function toolState(state: unknown): L4ToolState {
  if (state === "ready" || state === "indexing" || state === "disabled" || state === "offline") {
    return state;
  }
  if (state === "connecting") return "indexing";
  return "error";
}

function statusFromData(data: unknown): L4ToolStatus {
  const record = asRecord(data);
  if (!record) throw new L4ToolError("L4_BAD_RESPONSE", "error", "Daemon returned an invalid L4 status");
  const scan = asRecord(record.scan);
  const plugin = asRecord(record.plugin);
  const index = indexSummary(record.index);
  const pluginName = stringValue(plugin?.name);
  const pluginVersion = stringValue(plugin?.version);
  const state = toolState(record.state);
  return {
    state,
    enabled: record.enabled === true,
    ...(stringValue(record.lastError) ? { message: stringValue(record.lastError) } : {}),
    ...(scan
      ? {
          scan: {
            status:
              scan.status === "scanning" || scan.status === "complete" || scan.status === "failed"
                ? scan.status
                : "idle",
            files: numberValue(scan.files) ?? 0,
            ...(stringValue(scan.scanId) ? { scanId: stringValue(scan.scanId) } : {}),
            ...(stringValue(scan.error) ? { error: stringValue(scan.error) } : {}),
          },
        }
      : {}),
    ...(index ? { index } : {}),
    ...(pluginName && pluginVersion
      ? {
          plugin: {
            name: pluginName,
            version: pluginVersion,
            ...(stringValue(plugin?.url) ? { url: stringValue(plugin?.url) } : {}),
          },
        }
      : {}),
  };
}

function searchResultFromData(data: unknown): L4ToolSearchResult {
  const record = asRecord(data);
  if (!record || !Array.isArray(record.hits)) {
    throw new L4ToolError("L4_BAD_RESPONSE", "error", "Daemon returned an invalid L4 search result");
  }
  const hits: L4ToolHit[] = [];
  for (const raw of record.hits) {
    const hit = asRecord(raw);
    if (!hit) continue;
    const ref = stringValue(hit.ref);
    const version = stringValue(hit.version);
    const relativePath = stringValue(hit.relativePath);
    const title = stringValue(hit.title);
    const excerpt = stringValue(hit.excerpt);
    if (!ref || !version || !relativePath || !title || !excerpt) continue;
    hits.push({
      ref,
      version,
      relativePath,
      title,
      excerpt,
      ...(numberValue(hit.page) !== undefined ? { page: numberValue(hit.page) } : {}),
      ...(stringValue(hit.section) ? { section: stringValue(hit.section) } : {}),
      ...(numberValue(hit.score) !== undefined ? { score: numberValue(hit.score) } : {}),
    });
  }
  return {
    hits,
    filtered: numberValue(record.filtered) ?? 0,
    ...(indexSummary(record.index) ? { index: indexSummary(record.index) } : {}),
  };
}

function readResultFromData(data: unknown): L4ToolReadResult {
  const record = asRecord(data);
  const ref = stringValue(record?.ref);
  const version = stringValue(record?.version);
  const relativePath = stringValue(record?.relativePath);
  const title = stringValue(record?.title);
  const text = stringValue(record?.text);
  if (!record || !ref || !version || !relativePath || !title || text === undefined) {
    throw new L4ToolError("L4_BAD_RESPONSE", "error", "Daemon returned an invalid L4 read result");
  }
  return {
    ref,
    version,
    relativePath,
    title,
    text,
    truncated: record.truncated === true,
    ...(numberValue(record.page) !== undefined ? { page: numberValue(record.page) } : {}),
    ...(stringValue(record.section) ? { section: stringValue(record.section) } : {}),
  };
}

function envelopeError(envelope: DaemonEnvelope): L4ToolError {
  const error = envelope.error;
  const code = error?.code ?? "L4_UNKNOWN";
  return new L4ToolError(
    code,
    l4ToolStateForCode(code),
    error?.message ?? "PiFileVault daemon returned an unknown L4 error",
    error?.details,
  );
}

/**
 * Terminal bridge: reuses the existing daemon.json discovery and management
 * bearer, so a TUI session talks to the same live plugin as Web Copilot.
 */
export function createDaemonL4Bridge(
  config: () => Promise<LoadedConfig>,
  fetchImpl: typeof fetch = fetch,
): L4ToolBridge {
  async function request(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const loaded = await config();
    const state = await readDaemonState(loaded.paths.database).catch(() => undefined);
    if (!state) {
      throw new L4ToolError(
        "L4_PLUGIN_OFFLINE",
        "offline",
        "PiFileVault daemon is not running (no daemon.json); start pnpm serve first.",
      );
    }
    const timeout = AbortSignal.timeout(15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(new URL(path, state.url), {
        ...init,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
          ...(init.headers ?? {}),
        },
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new L4ToolError("L4_CANCELLED", "error", "L4 daemon request was cancelled");
      }
      if (combined.aborted) {
        throw new L4ToolError("L4_TIMEOUT", "offline", "L4 daemon request timed out");
      }
      throw new L4ToolError(
        "L4_PLUGIN_OFFLINE",
        "offline",
        `PiFileVault daemon is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let envelope: DaemonEnvelope;
    try {
      envelope = (await response.json()) as DaemonEnvelope;
    } catch {
      throw new L4ToolError(
        "L4_BAD_RESPONSE",
        "error",
        `PiFileVault daemon returned non-JSON (HTTP ${response.status})`,
      );
    }
    if (!response.ok || envelope.ok !== true) throw envelopeError(envelope);
    return envelope.data;
  }

  return {
    async status(signal?: AbortSignal): Promise<L4ToolStatus> {
      try {
        return statusFromData(await request("/api/v1/l4/status", { method: "GET" }, signal));
      } catch (error) {
        if (error instanceof L4ToolError) {
          return {
            state: error.state,
            enabled: false,
            message: error.message,
          };
        }
        throw error;
      }
    },
    async search(input: L4ToolSearchInput, signal?: AbortSignal): Promise<L4ToolSearchResult> {
      const data = await request(
        "/api/v1/l4/search",
        {
          method: "POST",
          body: JSON.stringify({
            query: input.query,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.maxExcerptChars !== undefined ? { maxExcerptChars: input.maxExcerptChars } : {}),
            ...(input.filters ? { filters: input.filters } : {}),
          }),
        },
        signal,
      );
      return searchResultFromData(data);
    },
    async read(input: L4ToolReadInput, signal?: AbortSignal): Promise<L4ToolReadResult> {
      const data = await request(
        "/api/v1/l4/read",
        {
          method: "POST",
          body: JSON.stringify({
            ref: input.ref,
            ...(input.version !== undefined ? { version: input.version } : {}),
            ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
            ...(input.page !== undefined ? { page: input.page } : {}),
            ...(input.section !== undefined ? { section: input.section } : {}),
          }),
        },
        signal,
      );
      return readResultFromData(data);
    },
  };
}
