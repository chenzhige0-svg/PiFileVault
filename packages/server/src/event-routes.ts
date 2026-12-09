import type { ServerEvent } from "@pifv/api-contract";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";

import type { AppEnv } from "./app.js";
import type { ServerHost } from "./host.js";

/** The SSE heartbeat keeps intermediary read timeouts alive; proxies must wait longer. */
export const EVENTS_HEARTBEAT_MS = 15_000;

export function registerEventRoutes(app: Hono<AppEnv>, host: ServerHost): void {
  app.get("/api/v1/events", (c) => {
    const lastEventId = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    const response = streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => {
        closed = true;
      });
      const write = async (event: ServerEvent) => {
        await stream.writeSSE({
          event: "pifv",
          id: event.id,
          data: JSON.stringify(event),
        });
      };
      for (const event of host.events.replayAfter(lastEventId)) {
        if (closed) break;
        await write(event);
      }
      const unsubscribe = host.events.subscribe((event) => {
        if (closed) return;
        void write(event).catch(() => undefined);
      });
      const heartbeat = setInterval(() => {
        if (closed) return;
        void stream
          .writeSSE({ event: "heartbeat", data: JSON.stringify({ timestamp: Date.now() }) })
          .catch(() => undefined);
      }, EVENTS_HEARTBEAT_MS);
      heartbeat.unref();
      stream.onAbort(() => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      while (!closed) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      clearInterval(heartbeat);
      unsubscribe();
    });
    // streamSSE already sets no-cache/keep-alive; these two keep reverse
    // proxies from buffering event frames and preserve the heartbeat contract.
    response.headers.set("Cache-Control", "no-cache, no-transform");
    response.headers.set("X-Accel-Buffering", "no");
    return response;
  });
}
