import { ignoreExpectedError } from "@pifv/shared";
import type { ServerEvent } from "@pifv/api-contract";

export type ServerEventInput = Omit<ServerEvent, "id" | "timestamp">;

export type ServerEventListener = (event: ServerEvent) => void;

function eventSequence(id: string): number {
  const match = /^evt_(\d+)$/.exec(id);
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}

/**
 * In-memory fan-out for SSE: monotonic event ids, a bounded replay buffer for
 * `Last-Event-ID`, and synchronous listeners so publishing stays ordered.
 */
export class EventBus {
  private readonly maxEntries: number;
  private readonly buffer: ServerEvent[] = [];
  private readonly listeners = new Set<ServerEventListener>();
  private sequence = 0;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(10, options.maxEntries ?? 200);
  }

  publish(event: ServerEventInput): ServerEvent {
    this.sequence += 1;
    const stored = {
      ...event,
      id: `evt_${this.sequence}`,
      timestamp: Date.now(),
    } as ServerEvent;
    this.buffer.push(stored);
    while (this.buffer.length > this.maxEntries) this.buffer.shift();
    for (const listener of [...this.listeners]) {
      try {
        listener(stored);
      } catch (listenerError) {
        // A dead SSE connection must not break the producer.
        ignoreExpectedError(listenerError);
      }
    }
    return stored;
  }

  subscribe(listener: ServerEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  replayAfter(lastEventId: string | undefined): ServerEvent[] {
    if (!lastEventId) return [];
    const last = eventSequence(lastEventId);
    if (last <= 0) return [];
    return this.buffer.filter((event) => eventSequence(event.id) > last);
  }

  latestId(): string | undefined {
    return this.buffer.at(-1)?.id;
  }
}
