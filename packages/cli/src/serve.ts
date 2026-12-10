import {
  resolveApiToken,
  type ConfigOverrides,
  type LoadedConfig,
  type ResolvedApiToken,
  type RouterMode,
} from "@pifv/shared";
import { DEFAULT_CORS_ORIGINS, createServerHost, startServer, type RunningServer } from "@pifv/server";

export interface RunServeOptions {
  config: LoadedConfig;
  routerMode?: RouterMode;
  overrides?: ConfigOverrides;
  host?: string;
  port: string;
  token?: string;
  noAuth: boolean;
  allowNonLoopback: boolean;
  corsOrigins: string[];
  watch: boolean;
  dryRun: boolean;
  /** Suppress printing a generated bearer token (daemon logs stay secret-free). */
  printToken?: boolean;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shared serve/daemon entrypoint. The API binds first; a watcher that cannot
 * mount any source is reported but never takes the API down.
 */
export async function runServe(options: RunServeOptions): Promise<void> {
  const { config } = options;
  const port = Number.parseInt(options.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  const explicitToken = options.token?.trim();
  const resolvedToken: ResolvedApiToken | undefined = options.noAuth
    ? undefined
    : await resolveApiToken({
        databasePath: config.paths.database,
        ...(explicitToken ? { token: explicitToken } : {}),
      });
  const token = resolvedToken?.token ?? explicitToken;
  const host = await createServerHost({
    config,
    // Only an explicit router flag overrides agent.router.mode; reloads keep
    // following whatever is written through PATCH /config.
    ...(options.routerMode ? { routerMode: options.routerMode } : {}),
    ...(token ? { token } : {}),
    noAuth: options.noAuth,
    overrides: {
      ...(options.overrides ?? {}),
      ...(options.routerMode ? { routerMode: options.routerMode } : {}),
    },
  });
  let running: RunningServer;
  try {
    running = await startServer({
      host,
      hostname: options.host ?? "127.0.0.1",
      port,
      allowNonLoopback: options.allowNonLoopback,
      ...(options.corsOrigins.length > 0 ? { corsOrigins: options.corsOrigins } : {}),
    });
  } catch (error) {
    await host.close().catch(() => undefined);
    throw error;
  }

  const address = `http://${running.hostname}:${running.port}`;
  console.log(`PiFileVault API: ${address}`);
  console.log(`OpenAPI:         ${address}/api/v1/openapi.json`);
  console.log(`Health:          ${address}/api/v1/health`);
  console.log(
    `CORS:            ${(options.corsOrigins.length > 0 ? options.corsOrigins : DEFAULT_CORS_ORIGINS).join(", ")}`,
  );
  if (options.noAuth) {
    console.log("Auth:            DISABLED (--no-auth)");
  } else if (resolvedToken?.source === "generated") {
    if (options.printToken === false) {
      console.log(`Auth:            bearer token generated (${resolvedToken.path}; see daemon.json)`);
    } else {
      console.log(`Auth:            bearer token ${resolvedToken.token}`);
    }
  } else if (resolvedToken?.source === "file") {
    console.log(`Auth:            bearer token loaded from ${resolvedToken.path}`);
  } else {
    console.log("Auth:            bearer token configured");
  }

  if (options.watch) {
    try {
      const status = await host.watcher.start({ dryRun: options.dryRun });
      console.log(`Watcher:         on (${status.watchedRoots.join(", ") || "no roots"})`);
      for (const failure of status.failedSources ?? []) {
        console.error(`Watcher source failed: ${failure.sourceId} (${failure.root}): ${failure.message}`);
      }
    } catch (error) {
      console.error(`Watcher failed to start; API stays available: ${describeError(error)}`);
      for (const failure of host.watcher.status().failedSources ?? []) {
        console.error(`Watcher source failed: ${failure.sourceId} (${failure.root}): ${failure.message}`);
      }
    }
  }

  await new Promise<void>((resolve) => {
    let closing = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (closing) return;
      closing = true;
      console.log(`\n[serve] ${signal} received; shutting down`);
      await new Promise<void>((done) => running.server.close(() => done()));
      await host.close();
      process.exitCode = 0;
      resolve();
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
  });
}
