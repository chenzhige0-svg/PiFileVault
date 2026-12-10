import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";

import { createApp, type AppEnv, type CreateAppOptions } from "./app.js";
import { createServerHost, type ServerHost, type ServerHostOptions } from "./host.js";

export * from "./app.js";
export * from "./auth.js";
export * from "./copilot-l3.js";
export * from "./copilot-manager.js";
export * from "./daemon-sync.js";
export * from "./errors.js";
export * from "./event-bus.js";
export * from "./event-routes.js";
export * from "./host.js";
export * from "./job-manager.js";
export * from "./l4-authorization.js";
export * from "./l4-credentials.js";
export * from "./l4-library.js";
export * from "./l4-manager.js";
export * from "./l4-plugin-client.js";
export * from "./l4-plugin-session.js";
export * from "./l4-refs.js";
export * from "./l4-scan.js";
export * from "./l4-snapshot.js";
export * from "./l4-tool-bridge.js";
export * from "./l4-types.js";
export * from "./plans.js";
export * from "./project-library-routes.js";
export * from "./project-library-rules.js";
export * from "./project-library-scan.js";
export * from "./project-library-service.js";
export * from "./project-library-store.js";
export * from "./project-library-tool-bridge.js";
export * from "./watcher-controller.js";

export interface StartServerOptions extends Omit<CreateAppOptions, "host"> {
  host?: ServerHost;
  hostOptions?: ServerHostOptions;
  hostname?: string;
  port?: number;
  allowNonLoopback?: boolean;
}

export interface RunningServer {
  host: ServerHost;
  app: Hono<AppEnv>;
  server: ServerType;
  hostname: string;
  port: number;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/** Bind the API to a loopback address unless the caller opts out explicitly. */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 4317;
  if (!isLoopback(hostname) && !options.allowNonLoopback) {
    throw new Error(
      `Refusing to bind ${hostname}: pass --allow-non-loopback to expose the local API beyond loopback`,
    );
  }

  const host =
    options.host ??
    (await createServerHost(
      options.hostOptions ??
        (() => {
          throw new Error("startServer requires host or hostOptions.config");
        })(),
    ));

  const app = createApp({
    host,
    ...(options.corsOrigins ? { corsOrigins: options.corsOrigins } : {}),
    requireLoopbackHost: !options.allowNonLoopback,
  });

  const server = serve({
    fetch: app.fetch,
    hostname,
    port,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", (error: unknown) => {
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });

  await host.attachDaemon({ hostname, port });

  return { host, app, server, hostname, port };
}
