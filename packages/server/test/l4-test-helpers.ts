import { L4ManifestPageSchema, type L4EnableRequest, type L4ManifestPage } from "@pifv/api-contract";

import type { ServerFixture } from "./helpers.js";
import { jsonData, jsonStr } from "./helpers.js";
import type { MockL4Plugin } from "./l4-mock-plugin.js";

export async function postJson(fixture: ServerFixture, pathname: string, body: unknown): Promise<Response> {
  return fixture.authed(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function enableL4(
  fixture: ServerFixture,
  plugin: MockL4Plugin,
  options: { dirs?: string[]; ingestToken?: string; pluginToken?: string; timeoutMs?: number } = {},
): Promise<{ token: string; data: Record<string, unknown> }> {
  const body: L4EnableRequest = {
    plugin: {
      url: plugin.url,
      token: options.pluginToken ?? "plugin-secret",
      timeoutMs: options.timeoutMs ?? 2_000,
    },
    ...(options.dirs ? { authorization: { workspaceSubdirs: options.dirs } } : {}),
    ...(options.ingestToken ? { ingestToken: options.ingestToken } : {}),
  };
  const response = await postJson(fixture, "/api/v1/l4/enable", body);
  if (response.status !== 201) {
    throw new Error(`enable failed: ${response.status} ${await response.text()}`);
  }
  const data = await jsonData(response);
  const credential = data.credential;
  if (!credential || typeof credential !== "object" || Array.isArray(credential)) {
    throw new Error("enable response has no credential");
  }
  return { token: jsonStr(credential as Record<string, unknown>, "token"), data };
}

export async function waitForScan(
  fixture: ServerFixture,
  expected: "complete" | "failed" = "complete",
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await fixture.host.l4.status(false);
    if (status.scan.status === expected) return;
    if (status.scan.status === "failed" && expected === "complete") {
      throw new Error(`scan failed: ${status.scan.error ?? "unknown"}`);
    }
    if (Date.now() > deadline) throw new Error(`scan did not reach ${expected}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function manifestPage(
  fixture: ServerFixture,
  token: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<L4ManifestPage> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100) });
  if (options.cursor) params.set("cursor", options.cursor);
  const response = await fixture.request(`/api/v1/l4/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status !== 200)
    throw new Error(`manifest failed: ${response.status} ${await response.text()}`);
  return L4ManifestPageSchema.parse(await jsonData(response));
}

export async function allManifest(
  fixture: ServerFixture,
  token: string,
  limit = 2,
): Promise<{ scanId: string; items: L4ManifestPage["items"] }> {
  const first = await manifestPage(fixture, token, { limit });
  const items = [...first.items];
  let cursor = first.nextCursor;
  const scanId = first.scanId;
  while (cursor) {
    const next = await manifestPage(fixture, token, { cursor, limit });
    if (next.scanId !== scanId) throw new Error("manifest changed mid-pagination");
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  return { scanId, items };
}

export async function manualScan(fixture: ServerFixture): Promise<void> {
  const response = await fixture.authed("/api/v1/l4/scan", { method: "POST" });
  if (response.status !== 200) throw new Error(`scan failed: ${response.status} ${await response.text()}`);
}

export async function readContent(
  fixture: ServerFixture,
  token: string,
  ref: string,
  maxBytes = 1024 * 1024,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fixture.request("/api/v1/l4/files/content", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref, maxBytes }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
