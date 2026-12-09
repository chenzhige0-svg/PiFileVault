import type { L4IndexStatus, L4PluginInfo, L4StatusResponse } from "@pifv/api-contract";
import {
  L4ToolError,
  l4ToolStateForCode,
  type L4ToolBridge,
  type L4ToolReadInput,
  type L4ToolReadResult,
  type L4ToolSearchInput,
  type L4ToolSearchResult,
  type L4ToolStatus,
} from "@pifv/pi-file-tools";

import { ServerError } from "./errors.js";
import type { L4ValidatedHit } from "./l4-snapshot.js";

export interface L4SearchData {
  hits: L4ValidatedHit[];
  filtered: number;
  index?: L4IndexStatus;
  plugin: L4PluginInfo;
}

export interface L4ReadData {
  ref: string;
  version: string;
  relativePath: string;
  title: string;
  page?: number;
  section?: string;
  text: string;
  truncated: boolean;
  plugin: L4PluginInfo;
}

interface ToolBridgeSource {
  status(refresh?: boolean): Promise<L4StatusResponse>;
  search(input: L4ToolSearchInput, signal?: AbortSignal): Promise<L4SearchData>;
  read(input: L4ToolReadInput, signal?: AbortSignal): Promise<L4ReadData>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toolError(error: unknown): L4ToolError {
  if (error instanceof L4ToolError) return error;
  if (error instanceof ServerError) {
    return new L4ToolError(error.code, l4ToolStateForCode(error.code), error.message, error.details);
  }
  return new L4ToolError("L4_UNKNOWN", "error", describeError(error));
}

function toolStatus(status: L4StatusResponse): L4ToolStatus {
  const state =
    status.state === "disabled" ? "disabled" : status.state === "connecting" ? "indexing" : status.state;
  return {
    state,
    enabled: status.enabled,
    ...(status.lastError ? { message: status.lastError } : {}),
    scan: {
      status: status.scan.status,
      files: status.scan.files,
      ...(status.scan.scanId ? { scanId: status.scan.scanId } : {}),
      ...(status.scan.error ? { error: status.scan.error } : {}),
    },
    ...(status.index ? { index: status.index } : {}),
    ...(status.plugin
      ? {
          plugin: {
            name: status.plugin.name,
            version: status.plugin.version,
            url: status.plugin.url,
          },
        }
      : {}),
  };
}

/** Converts server errors into structured tool errors without leaking stack traces. */
export function createL4ToolBridge(source: ToolBridgeSource): L4ToolBridge {
  return {
    async status(signal?: AbortSignal): Promise<L4ToolStatus> {
      if (signal?.aborted) throw new L4ToolError("L4_CANCELLED", "error", "L4 status was cancelled");
      try {
        return toolStatus(await source.status(false));
      } catch (error) {
        throw toolError(error);
      }
    },
    async search(input: L4ToolSearchInput, signal?: AbortSignal): Promise<L4ToolSearchResult> {
      try {
        const result = await source.search(input, signal);
        return {
          hits: result.hits,
          filtered: result.filtered,
          ...(result.index ? { index: result.index } : {}),
        };
      } catch (error) {
        throw toolError(error);
      }
    },
    async read(input: L4ToolReadInput, signal?: AbortSignal): Promise<L4ToolReadResult> {
      try {
        const result = await source.read(input, signal);
        return {
          ref: result.ref,
          version: result.version,
          relativePath: result.relativePath,
          title: result.title,
          ...(result.page !== undefined ? { page: result.page } : {}),
          ...(result.section ? { section: result.section } : {}),
          text: result.text,
          truncated: result.truncated,
        };
      } catch (error) {
        throw toolError(error);
      }
    },
  };
}
