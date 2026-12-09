import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { LoadedConfig } from "@pifv/shared";
import { loadProjectConfig } from "@pifv/shared";
import { initSandbox } from "@pifv/fs-guard";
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
  configDir: string;
  config: LoadedConfig;
  host: ServerHost;
  app: ReturnType<typeof createApp>;
  token: string;
  request: (pathname: string, init?: RequestInit) => Promise<Response>;
  authed: (pathname: string, init?: RequestInit) => Promise<Response>;
  close: () => Promise<void>;
}

export async function createServerFixture(options: { noAuth?: boolean } = {}): Promise<ServerFixture> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-server-"));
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
    copilotDriver: "mock",
    noAuth: options.noAuth,
    retryIntervalMs: 60_000,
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
    configDir,
    config,
    host,
    app,
    token,
    request,
    authed,
    close: async () => {
      await host.close();
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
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
