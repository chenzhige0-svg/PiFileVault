import { AsyncLocalStorage } from "node:async_hooks";

import type { PythonSidecarPool } from "@pifv/shared";

import type { RouterLedgerSearchFn } from "./types.js";

export interface RouterToolContext {
  /** Directories whose subtrees are readable/listable (e.g. Workspace). */
  roots: string[];
  /** Exact file paths readable/probeable outside `roots` (the file under classification). */
  readableFiles?: string[];
  /** Directories allowed only for shallow depth<=1 listing (never file reads). */
  listOnlyDirs?: string[];
  /** Foreign source roots explicitly excluded even if physically inside a root. */
  excludedRoots?: string[];
  /** Read-only historical ledger query function. */
  searchLedger?: RouterLedgerSearchFn;
  /** Shared Python sidecar pool for PDF/Office/archive/image probes. */
  sidecarPool?: PythonSidecarPool;
}

/**
 * Per-classification tool scope. The RPC transport writes roots to
 * PIFV_ROUTER_ROOTS, while the in-process SDK runs concurrent classifications in
 * one process, so AsyncLocalStorage keeps every tool call isolated per file.
 */
const contextStorage = new AsyncLocalStorage<RouterToolContext>();

export function scopedRouterContext(): RouterToolContext | undefined {
  return contextStorage.getStore();
}

export function scopedRouterRoots(): string[] | undefined {
  return contextStorage.getStore()?.roots;
}

export function withRouterContext<T>(
  context: RouterToolContext,
  operation: () => Promise<T>,
): Promise<T> {
  return contextStorage.run(context, operation);
}

export function withRouterRoots<T>(roots: string[], operation: () => Promise<T>): Promise<T> {
  return contextStorage.run({ roots }, operation);
}
