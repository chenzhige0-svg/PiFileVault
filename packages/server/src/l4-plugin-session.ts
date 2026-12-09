import { randomBytes } from "node:crypto";

import type { L4IndexStatus, L4PluginHealth, L4PluginInfo, L4StatusResponse } from "@pifv/api-contract";

import { ServerError } from "./errors.js";
import { L4PluginClient, L4PluginClientError } from "./l4-plugin-client.js";

export interface ActivePlugin {
  id: string;
  url: string;
  client: L4PluginClient;
  health: L4PluginHealth;
  index: L4IndexStatus;
  available: boolean;
  generation: number;
  registeredAt: number;
  lastCheckedAt: number;
}

export function pluginError(error: unknown): ServerError {
  if (error instanceof ServerError) return error;
  if (error instanceof L4PluginClientError) {
    switch (error.kind) {
      case "invalid_url":
        return new ServerError(400, "L4_INVALID_PLUGIN_URL", error.message);
      case "offline":
        return new ServerError(503, "L4_PLUGIN_OFFLINE", error.message, error.details);
      case "timeout":
        return new ServerError(504, "L4_TIMEOUT", error.message);
      case "cancelled":
        return new ServerError(499, "L4_CANCELLED", error.message);
      case "bad_response":
        return new ServerError(502, "L4_BAD_RESPONSE", error.message, error.details);
      default:
        return new ServerError(502, "L4_PLUGIN_ERROR", error.message, error.details);
    }
  }
  return new ServerError(
    502,
    "L4_PLUGIN_ERROR",
    `L4 plugin call failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

export function markPluginFailure(active: ActivePlugin, error: unknown): ServerError {
  if (error instanceof L4PluginClientError && (error.kind === "offline" || error.kind === "timeout")) {
    active.available = false;
  }
  if (error instanceof L4PluginClientError && error.kind === "http") {
    const pluginCode = typeof error.details?.pluginCode === "string" ? error.details.pluginCode : "UNKNOWN";
    if (pluginCode === "NOT_READY") {
      return new ServerError(409, "L4_INDEX_NOT_READY", error.message, { pluginCode });
    }
    if (pluginCode === "REF_NOT_INDEXED" || pluginCode === "VERSION_MISMATCH") {
      return new ServerError(409, "L4_REF_NOT_INDEXED", error.message, { pluginCode });
    }
  }
  return pluginError(error);
}

/** Validates health and index before a plugin is registered or swapped in. */
export async function probePlugin(
  url: string,
  token: string | undefined,
  timeoutMs: number | undefined,
  now: () => number,
): Promise<ActivePlugin> {
  let client: L4PluginClient;
  try {
    client = new L4PluginClient({ baseUrl: url, ...(token ? { token } : {}), timeoutMs });
  } catch (error) {
    if (error instanceof L4PluginClientError) {
      throw new ServerError(400, "L4_INVALID_PLUGIN_URL", error.message);
    }
    throw error;
  }

  let health: L4PluginHealth;
  try {
    health = await client.health();
  } catch (error) {
    throw pluginError(error);
  }
  if (health.protocolVersion !== 1) {
    throw new ServerError(502, "L4_PROTOCOL_MISMATCH", "The plugin protocol version is not supported", {
      expected: 1,
      actual: health.protocolVersion,
    });
  }

  let index = health.index;
  try {
    const reported = await client.index();
    if (reported.protocolVersion !== 1) {
      throw new ServerError(
        502,
        "L4_PROTOCOL_MISMATCH",
        "The plugin index protocol version is not supported",
        {
          expected: 1,
          actual: reported.protocolVersion,
        },
      );
    }
    index = reported.index;
  } catch (error) {
    if (error instanceof ServerError) throw error;
    // Health already carries the index state; a separate progress read is optional.
  }

  return {
    id: `plugin_${randomBytes(6).toString("hex")}`,
    url: client.baseUrl.href,
    client,
    health,
    index,
    available: true,
    generation: 0,
    registeredAt: now(),
    lastCheckedAt: now(),
  };
}

export async function refreshPlugin(active: ActivePlugin, now: () => number): Promise<void> {
  const health = await active.client.health(AbortSignal.timeout(2_000));
  if (health.protocolVersion !== 1) {
    throw new ServerError(502, "L4_PROTOCOL_MISMATCH", "The plugin protocol version is not supported", {
      expected: 1,
      actual: health.protocolVersion,
    });
  }
  active.health = health;
  active.index = health.index;
  active.lastCheckedAt = now();
  active.available = true;
}

export function pluginInfo(active: ActivePlugin): L4PluginInfo {
  return {
    name: active.health.name,
    version: active.health.version,
    url: active.url,
    protocolVersion: active.health.protocolVersion,
    lastCheckedAt: active.lastCheckedAt,
    ...(active.health.libraryId ? { libraryId: active.health.libraryId } : {}),
  };
}

export function connectionState(
  enabled: boolean,
  active: ActivePlugin | undefined,
): L4StatusResponse["state"] {
  if (!enabled) return "disabled";
  if (!active || !active.available) return "offline";
  if (active.index.state !== "ready") return "indexing";
  return "ready";
}
