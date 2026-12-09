import { readDaemonReloadEvent, type DaemonReloadReason } from "@pifv/shared";

export interface DaemonSyncOptions {
  databasePath: string;
  onReload: (reasons: readonly DaemonReloadReason[], origin: string) => Promise<void>;
  /** Poll interval for the local event file; 0 disables polling. */
  intervalMs?: number;
}

/**
 * Cross-process bridge for `pifv serve`: L3 sessions publish reload requests by
 * HTTP when a daemon endpoint is known, or by an atomic local event file when
 * the endpoint is missing. This poller consumes the file fallback.
 *
 * The poller deliberately starts at the current sequence so a restart does not
 * replay an old request; configuration is already loaded at startup.
 */
export class DaemonSync {
  private readonly databasePath: string;
  private readonly onReload: DaemonSyncOptions["onReload"];
  private readonly intervalMs: number;
  private timer?: NodeJS.Timeout;
  private lastSeq = 0;
  private running = false;

  constructor(options: DaemonSyncOptions) {
    this.databasePath = options.databasePath;
    this.onReload = options.onReload;
    this.intervalMs = Math.max(0, options.intervalMs ?? 1_000);
  }

  async start(): Promise<void> {
    if (this.timer || this.intervalMs === 0) return;
    const current = await readDaemonReloadEvent(this.databasePath).catch(() => undefined);
    this.lastSeq = current?.seq ?? 0;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Test seam: run one poll cycle immediately. */
  async pollNow(): Promise<boolean> {
    return this.poll();
  }

  private async poll(): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const event = await readDaemonReloadEvent(this.databasePath);
      if (!event || event.seq <= this.lastSeq) return false;
      this.lastSeq = event.seq;
      await this.onReload(event.reasons, event.origin);
      return true;
    } catch {
      return false;
    } finally {
      this.running = false;
    }
  }
}
