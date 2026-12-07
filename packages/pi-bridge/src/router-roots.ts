import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Read roots for the confined router tools. The RPC transport writes them to
 * PIFV_ROUTER_ROOTS, but the in-process SDK runs several classifications in
 * one process, so each tool call needs its own scope.
 */
const rootStorage = new AsyncLocalStorage<string[]>();

export function scopedRouterRoots(): string[] | undefined {
  return rootStorage.getStore();
}

export function withRouterRoots<T>(roots: string[], operation: () => Promise<T>): Promise<T> {
  return rootStorage.run(roots, operation);
}
