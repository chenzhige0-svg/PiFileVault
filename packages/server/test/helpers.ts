import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

import type { CopilotDriver } from "@pifv/api-contract";
import type { ConfigOverrides, LoadedConfig, RouterMode } from "@pifv/shared";
import { loadProjectConfig } from "@pifv/shared";
import { initSandbox } from "@pifv/fs-guard";
import type { PipelineRuntime, RuntimeOptions } from "@pifv/pipeline";
import type { createPiSdkSessionFactory } from "@pifv/pi-bridge";
import { createApp, createServerHost, type ServerHost } from "@pifv/server";

const WORKSPACE_DIRS = [
  "Documents",
  "Documents/Text",
  "Documents/PDF",
  "Documents/Office",
  "Media",
  "Media/Images",
  "Finance",
  "Software",
  "Software/Installers",
  "Code",
  "Archives",
  "Personal",
];

export interface ServerFixture {
  tempDir: string;
  sandboxRoot: string;
  sourceRoot: string;
  sourceRoots: Record<string, string>;
  configDir: string;
  config: LoadedConfig;
  host: ServerHost;
  app: ReturnType<typeof createApp>;
  token: string;
  request: (pathname: string, init?: RequestInit) => Promise<Response>;
  authed: (pathname: string, init?: RequestInit) => Promise<Response>;
  close: () => Promise<void>;
}

export async function createServerFixture(
  options: {
    noAuth?: boolean;
    routerMode?: RouterMode;
    /** `null` leaves the driver unset so the host derives it from router.mode. */
    copilotDriver?: CopilotDriver | null;
    overrides?: ConfigOverrides;
    reloadConfig?: () => Promise<LoadedConfig>;
    runtimeFactory?: (config: LoadedConfig, options: RuntimeOptions) => Promise<PipelineRuntime>;
    l4?: {
      reconcileIntervalMs?: number;
      credentialTtlMs?: number;
      maxFiles?: number;
      maxHashBytes?: number;
    };
    piSessionFactory?: typeof createPiSdkSessionFactory;
    projectLibrary?: {
      previewTtlMs?: number;
      maxBatchFiles?: number;
    };
    /** Extra sources written into sources.yaml; roots default under tempDir/sources/<id>. */
    extraSources?: Array<Record<string, unknown> & { id: string; root?: string }>;
    /** Reuse an existing root, for restart tests that keep the same ledger path. */
    tempDir?: string;
    /** Set false to keep the temp root after close. */
    cleanup?: boolean;
  } = {},
): Promise<ServerFixture> {
  const tempDir = options.tempDir ?? (await mkdtemp(path.join(os.tmpdir(), "pifv-server-")));
  const sandboxRoot = path.join(tempDir, "sandbox");
  const sourceRoot = path.join(sandboxRoot, "_Inbox_Test");
  const configDir = path.join(tempDir, "config");

  await initSandbox(sandboxRoot, {
    inboxDir: "_Inbox_Test",
    reviewDir: "_Review",
    trashDir: "_Trash",
    workspaceDir: "Workspace",
  });
  for (const relative of WORKSPACE_DIRS) {
    await mkdir(path.join(sandboxRoot, "Workspace", relative), { recursive: true });
  }
  await mkdir(configDir, { recursive: true });

  const agent = {
    sandbox: {
      root: sandboxRoot,
      allowedRoots: [sandboxRoot],
      workspaceDir: "Workspace",
      reviewDir: "_Review",
      trashDir: "_Trash",
    },
    dryRun: false,
    confidenceThreshold: 0.7,
    directoryGovernance: {
      enabled: true,
      maxDepth: 3,
      newDirConfidenceThreshold: 0.9,
      requireConfirmationForNewDirs: true,
      topLevelAllowlist: [
        "Documents",
        "Media",
        "Archives",
        "Software",
        "Design",
        "Code",
        "Finance",
        "Career",
        "Personal",
      ],
      synonymGroups: [],
    },
    watcher: {
      stabilityMs: 100,
      pollIntervalMs: 25,
      stabilityTimeoutMs: 5_000,
      concurrency: 2,
      ignoreExtensions: [".crdownload", ".part", ".tmp"],
    },
    database: { path: path.join(tempDir, "ledger.db"), driver: "auto" },
    extraction: {
      enabled: false,
      command: "uv",
      pythonCommand: "python",
      projectDir: path.join(tempDir, "missing-python-project"),
      timeoutMs: 1_000,
      maxPreviewChars: 500,
    },
    router: {
      mode: "mock",
      pi: { command: "pi", args: [], timeoutMs: 5_000 },
    },
    learning: {
      enabled: true,
      feedbackRecallLimit: 5,
      promotionThreshold: 2,
    },
    cacheGovernance: {
      enabled: true,
      coldAfterDays: 30,
      hotWindowDays: 7,
      observationDays: 7,
      bloatThresholdBytes: 512 * 1024 * 1024,
      maxScanFiles: 250_000,
      maxStageFiles: 5_000,
      stagingSubtypes: ["thumbnails", "avatars", "media-cache", "update-leftovers", "logs"],
      protectedExtensions: [".db", ".db-shm", ".db-wal", ".sqlite", ".ini", ".lock"],
      protectedNamePatterns: [],
      protectedPathPatterns: ["(?:^|[\\\\/])config(?:[\\\\/]|$)"],
      observationDir: "cache-observation",
    },
  };

  const sourceRoots: Record<string, string> = { "test-source": sourceRoot };
  const extraSources = (options.extraSources ?? []).map((entry) => {
    const root = entry.root ?? path.join(tempDir, "sources", entry.id);
    sourceRoots[entry.id] = root;
    return { ...entry, root };
  });
  await Promise.all(extraSources.map((entry) => mkdir(entry.root, { recursive: true })));

  const sources = {
    sources: [
      {
        id: "test-source",
        kind: "l1",
        adapter: "generic-download",
        root: sourceRoot,
        strategy: "move",
        enabled: true,
        maxDepth: 0,
        ignoreExtensions: [],
        ignoreNamePatterns: [],
      },
      ...extraSources,
    ],
  };

  await Promise.all([
    writeFile(path.join(configDir, "agent.yaml"), JSON.stringify(agent, null, 2), "utf8"),
    writeFile(path.join(configDir, "sources.yaml"), JSON.stringify(sources, null, 2), "utf8"),
    writeFile(path.join(configDir, "rules.yaml"), JSON.stringify({ rules: [] }, null, 2), "utf8"),
    writeFile(
      path.join(configDir, "taxonomy.md"),
      "Test taxonomy: archive under Workspace, review when unsure.\n",
      "utf8",
    ),
  ]);

  const config = await loadProjectConfig({ configDir });
  const host = await createServerHost({
    config,
    ...(options.copilotDriver === null ? {} : { copilotDriver: options.copilotDriver ?? "mock" }),
    noAuth: options.noAuth,
    ...(options.routerMode ? { routerMode: options.routerMode } : {}),
    ...(options.overrides ? { overrides: options.overrides } : {}),
    ...(options.reloadConfig ? { reloadConfig: options.reloadConfig } : {}),
    ...(options.runtimeFactory ? { runtimeFactory: options.runtimeFactory } : {}),
    ...(options.piSessionFactory ? { piSessionFactory: options.piSessionFactory } : {}),
    ...(options.projectLibrary ? { projectLibrary: options.projectLibrary } : {}),
    retryIntervalMs: 60_000,
    l4: options.l4 ?? { reconcileIntervalMs: 0 },
  });
  const app = createApp({ host });
  const token = host.auth.token;
  const base = "http://127.0.0.1";

  const request = (pathname: string, init?: RequestInit): Promise<Response> =>
    Promise.resolve(app.request(`${base}${pathname}`, init));
  const authed = (pathname: string, init: RequestInit = {}): Promise<Response> =>
    Promise.resolve(
      app.request(`${base}${pathname}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${token}`,
        },
      }),
    );

  return {
    tempDir,
    sandboxRoot,
    sourceRoot,
    sourceRoots,
    configDir,
    config,
    host,
    app,
    token,
    request,
    authed,
    close: async () => {
      await host.close();
      if (options.cleanup !== false) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

export async function createSourceFile(
  fixture: ServerFixture,
  name: string,
  content: string,
): Promise<string> {
  const file = path.join(fixture.sourceRoot, name);
  await writeFile(file, content, "utf8");
  return file;
}

export type JsonObject = Record<string, unknown>;

export function asJsonObject(value: unknown, label = "JSON object"): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label}`);
  }
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = item;
  }
  return out;
}

export function asJsonArray(value: unknown, label = "JSON array"): JsonObject[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${label}`);
  return value.map((item: unknown, index) => asJsonObject(item, `${label}[${index}]`));
}

export function jsonProp(obj: JsonObject, key: string): JsonObject {
  return asJsonObject(obj[key], key);
}

export function jsonArr(obj: JsonObject, key: string): JsonObject[] {
  return asJsonArray(obj[key], key);
}

export function jsonStr(obj: JsonObject, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") throw new Error(`Expected string at ${key}`);
  return value;
}

export function jsonStrings(obj: JsonObject, key: string): string[] {
  const value = obj[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`Expected string array at ${key}`);
  }
  return value.map((entry) => String(entry));
}

export async function jsonBody(response: Response): Promise<JsonObject> {
  const parsed: unknown = await response.json();
  return asJsonObject(parsed, "response body");
}

export async function jsonData(response: Response): Promise<JsonObject> {
  return jsonProp(await jsonBody(response), "data");
}

export async function jsonError(response: Response): Promise<JsonObject> {
  return jsonProp(await jsonBody(response), "error");
}

export interface ListeningApp {
  url: string;
  close: () => Promise<void>;
}

/** Small HTTP wrapper so mock plugins can pull the host API over real loopback. */
export async function listenApp(app: {
  fetch(request: Request): Response | Promise<Response>;
}): Promise<ListeningApp> {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      if (Buffer.isBuffer(chunk)) chunks.push(Buffer.from(chunk));
      else chunks.push(Buffer.from(String(chunk)));
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    }
    const port = request.socket.localPort ?? 0;
    const url = `http://127.0.0.1:${port}${request.url ?? "/"}`;
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const honoRequest = new Request(url, {
      method: request.method ?? "GET",
      headers,
      ...(body ? { body } : {}),
    });
    try {
      const honoResponse = await app.fetch(honoRequest);
      response.statusCode = honoResponse.status;
      honoResponse.headers.forEach((value, name) => response.setHeader(name, value));
      response.end(Buffer.from(await honoResponse.arrayBuffer()));
    } catch (error) {
      response.statusCode = 500;
      response.end(error instanceof Error ? error.message : String(error));
    }
  };
  const server = createServer((request, response) => {
    void handle(request, response);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listening address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
