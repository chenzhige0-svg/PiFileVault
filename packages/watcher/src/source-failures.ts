/** One enabled source root that could not be mounted or watched. */
export interface WatcherSourceFailure {
  sourceId: string;
  root: string;
  message: string;
}

/** Aggregated failure used when every enabled source is unmountable. */
export class SourceMountError extends Error {
  readonly failures: WatcherSourceFailure[];

  constructor(failures: WatcherSourceFailure[]) {
    super(
      [
        "Failed to mount all watcher sources:",
        ...failures.map((failure) => `- ${failure.sourceId} (${failure.root}): ${failure.message}`),
      ].join("\n"),
    );
    this.name = "SourceMountError";
    this.failures = failures;
  }
}

/** Tracks failures for the currently enabled source set. */
export class SourceFailureTracker {
  private readonly failures = new Map<string, WatcherSourceFailure>();

  record(failure: WatcherSourceFailure): void {
    this.failures.set(failure.sourceId, failure);
  }

  clear(sourceId: string): void {
    this.failures.delete(sourceId);
  }

  list(): WatcherSourceFailure[] {
    return [...this.failures.values()];
  }

  get size(): number {
    return this.failures.size;
  }

  toError(): SourceMountError {
    return new SourceMountError(this.list());
  }
}
