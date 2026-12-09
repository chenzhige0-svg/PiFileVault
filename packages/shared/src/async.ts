/**
 * Runs `mapper` over `items` with a fixed number of workers and preserves
 * input order. Rejects as soon as a worker throws; already-scheduled work is
 * allowed to finish, so callers that need per-item error isolation should
 * catch inside `mapper`.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  let next = 0;

  const workers = Array.from({ length: limit }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index] as T, index);
    }
  });

  await Promise.all(workers);
  return results;
}

/** Explicit sink for expected cleanup/probe errors that must not abort execution. */
export function ignoreExpectedError(_error?: unknown): void {}

/** Runs `operation` and returns `fallback` when an expected failure occurs. */
export function tryOrFallback<T>(operation: () => T, fallback: T): T {
  try {
    return operation();
  } catch (error) {
    ignoreExpectedError(error);
    return fallback;
  }
}

/** Async counterpart of `tryOrFallback` for expected probe/cleanup operations. */
export async function tryOrFallbackAsync<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    ignoreExpectedError(error);
    return fallback;
  }
}
