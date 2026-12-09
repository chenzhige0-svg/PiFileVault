import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { loadProjectConfig, writeDaemonState } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDaemonL4Bridge } from "../src/index.js";

describe("terminal L4 daemon bridge", () => {
  let temp: string;
  let databasePath: string;
  let port: number;
  let receivedAuth: string | undefined;
  const server = createServer((request, response) => {
    receivedAuth = request.headers.authorization;
    if (request.headers.authorization !== "Bearer daemon-token") {
      response.statusCode = 401;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          ok: false,
          error: { code: "INVALID_TOKEN", message: "bad daemon token" },
          requestId: "r",
          timestamp: 1,
        }),
      );
      return;
    }
    const envelope = (data: unknown) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ ok: true, data, requestId: "r", timestamp: 1 }));
    };
    if (request.url?.startsWith("/api/v1/l4/status")) {
      envelope({
        enabled: true,
        state: "ready",
        protocolVersion: 1,
        authorization: { workspaceSubdirs: ["Documents"], generation: 1, updatedAt: 1 },
        scan: { status: "complete", files: 1 },
        plugin: {
          name: "terminal-mock",
          version: "1.0.0",
          url: "http://127.0.0.1:9999/",
          protocolVersion: 1,
          lastCheckedAt: 1,
        },
        index: { state: "ready", documents: 1, indexedDocuments: 1 },
      });
      return;
    }
    if (request.url?.startsWith("/api/v1/l4/search")) {
      envelope({
        hits: [
          {
            ref: "l4ref_terminal",
            version: "sha256:abc",
            relativePath: "Documents/terminal.md",
            title: "Terminal",
            excerpt: "terminal excerpt",
          },
        ],
        filtered: 1,
        index: { state: "ready" },
      });
      return;
    }
    if (request.url?.startsWith("/api/v1/l4/read")) {
      envelope({
        ref: "l4ref_terminal",
        version: "sha256:abc",
        relativePath: "Documents/terminal.md",
        title: "Terminal",
        text: "terminal body",
        truncated: false,
      });
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });

  beforeEach(async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), "pifv-l4-terminal-"));
    databasePath = path.join(temp, "ledger.db");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(temp, { recursive: true, force: true });
  });

  it("reports offline without daemon.json and reuses the daemon URL and bearer", async () => {
    const base = await loadProjectConfig({ configDir: path.resolve("config") });
    const config = { ...base, paths: { ...base.paths, database: databasePath } };
    const bridge = createDaemonL4Bridge(() => Promise.resolve(config));

    const offline = await bridge.status();
    expect(offline.state).toBe("offline");
    expect(offline.enabled).toBe(false);

    await writeDaemonState(databasePath, {
      pid: process.pid,
      url: `http://127.0.0.1:${port}`,
      token: "daemon-token",
      hostname: "127.0.0.1",
      port,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });

    const status = await bridge.status();
    expect(status).toMatchObject({ state: "ready", enabled: true });
    expect(status.plugin?.name).toBe("terminal-mock");

    const search = await bridge.search({ query: "terminal", limit: 5 });
    expect(search.hits[0]?.relativePath).toBe("Documents/terminal.md");
    expect(search.filtered).toBe(1);
    expect(receivedAuth).toBe("Bearer daemon-token");

    const read = await bridge.read({ ref: "l4ref_terminal", version: "sha256:abc" });
    expect(read.text).toBe("terminal body");
  });
});
