#!/usr/bin/env node
/**
 * Optional L4 bootstrap for the review demo.
 *
 * The entrypoint starts scripts/l4-mock-plugin.mjs first; this script only
 * authorizes Workspace/Projects, enables the plugin, and waits for the index
 * to become ready. Every failure is logged and returns a non-zero exit code,
 * but the entrypoint never lets it stop the main site.
 */
const HOST_URL = (process.env.L4_HOST_URL ?? "http://127.0.0.1:4317").replace(/\/+$/, "");
const PLUGIN_URL = (process.env.L4_PLUGIN_URL ?? "http://127.0.0.1:4321").replace(/\/+$/, "");
const API_TOKEN = process.env.PIFV_API_TOKEN ?? "";
const PLUGIN_TOKEN = process.env.L4_PLUGIN_TOKEN ?? "";
const INGEST_TOKEN = process.env.L4_INGEST_TOKEN ?? "";
const SUBDIR = "Projects";
const READY_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 30_000;

function log(message) {
  console.log(`[l4-bootstrap] ${message}`);
}

async function jsonFetch(url, init = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: response.status, body };
}

async function waitForPlugin() {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  for (;;) {
    if (await pluginHealthy()) return;
    if (Date.now() > deadline) {
      throw new Error(`plugin ${PLUGIN_URL} did not answer /pifv-l4/v1/health`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function pluginHealthy() {
  try {
    const health = await jsonFetch(`${PLUGIN_URL}/pifv-l4/v1/health`, {
      headers: { Authorization: `Bearer ${PLUGIN_TOKEN}` },
    });
    return health.status === 200;
  } catch {
    return false;
  }
}

async function authorize() {
  const result = await jsonFetch(`${HOST_URL}/api/v1/l4/authorization`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ workspaceSubdirs: [SUBDIR] }),
  });
  if (result.status !== 200) {
    throw new Error(`authorization failed (${result.status}): ${JSON.stringify(result.body).slice(0, 300)}`);
  }
  log(`authorized Workspace/${SUBDIR}`);
}

async function enable() {
  const result = await jsonFetch(`${HOST_URL}/api/v1/l4/enable`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      plugin: { url: PLUGIN_URL, token: PLUGIN_TOKEN },
      ingestToken: INGEST_TOKEN,
      authorization: { workspaceSubdirs: [SUBDIR] },
    }),
  });
  if (result.status === 201) {
    log("L4 enabled");
    return;
  }
  if (result.status === 409) {
    // A previous boot already stored the plugin; keep the existing instance.
    log("L4 was already enabled; reusing it");
    return;
  }
  throw new Error(`enable failed (${result.status}): ${JSON.stringify(result.body).slice(0, 300)}`);
}

async function waitForReady() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const result = await jsonFetch(`${HOST_URL}/api/v1/l4/status`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    const data = result.body?.data;
    if (result.status === 200 && data?.enabled === true && data?.index?.state === "ready") {
      log(`ready: ${data.index.documents ?? 0} document(s) indexed`);
      return;
    }
    if (result.status === 200 && data?.lastError) {
      throw new Error(`L4 reported ${data.lastError}`);
    }
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for the L4 index to become ready");
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function main() {
  if (!API_TOKEN) throw new Error("PIFV_API_TOKEN is required");
  if (!PLUGIN_TOKEN || !INGEST_TOKEN) throw new Error("L4 plugin and ingest tokens are required");
  await waitForPlugin();
  log(`plugin is up at ${PLUGIN_URL}`);
  await authorize();
  await enable();
  await waitForReady();
}

main().catch((error) => {
  console.error(`[l4-bootstrap] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
