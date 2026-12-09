#!/usr/bin/env node
/**
 * Standalone L4 mock retrieval plugin.
 *
 * It implements the plugin side of docs/l4-plugin-protocol.md well enough to
 * exercise the daemon end to end: pull the authorized manifest, read content,
 * index text, search, and read extracted text back by opaque reference.
 *
 * Example (PowerShell):
 *   node scripts/l4-mock-plugin.mjs --host-url http://127.0.0.1:4317 `
 *     --plugin-token plugin-secret --ingest-token ingest-secret-123
 */

import { createServer } from "node:http";

function parseArgs(argv) {
  const options = {
    port: 4321,
    hostUrl: "http://127.0.0.1:4317",
    pluginToken: process.env.PIFV_L4_PLUGIN_TOKEN ?? "",
    ingestToken: process.env.PIFV_L4_INGEST_TOKEN ?? "",
    intervalMs: 5_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--port") options.port = Number.parseInt(next() ?? "4321", 10);
    else if (arg === "--host-url") options.hostUrl = next() ?? options.hostUrl;
    else if (arg === "--plugin-token") options.pluginToken = next() ?? "";
    else if (arg === "--ingest-token") options.ingestToken = next() ?? "";
    else if (arg === "--interval") options.intervalMs = Number.parseInt(next() ?? "5000", 10);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/l4-mock-plugin.mjs [options]",
          "  --port <n>            listen port (default 4321)",
          "  --host-url <url>      daemon base URL (default http://127.0.0.1:4317)",
          "  --plugin-token <s>    inbound bearer required from the daemon",
          "  --ingest-token <s>    scoped credential for manifest/content reads",
          "  --interval <ms>       reconcile interval (default 5000)",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
if (!options.ingestToken) {
  console.error("Missing --ingest-token (or PIFV_L4_INGEST_TOKEN)");
  process.exit(2);
}

const documents = new Map();
let indexState = "empty";
let ready = false;
let syncing = false;

function json(response, status, body) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function hostJson(pathname, init = {}) {
  const response = await fetch(new URL(pathname, options.hostUrl), {
    ...init,
    headers: {
      Authorization: `Bearer ${options.ingestToken}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

function excerpt(text, terms, maxChars) {
  const lower = text.toLowerCase();
  const found = terms.map((term) => lower.indexOf(term)).find((index) => index >= 0) ?? 0;
  return text.slice(Math.max(0, found - 60), Math.max(0, found - 60) + maxChars).trim();
}

async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const first = await hostJson("/api/v1/l4/files?limit=100");
    if (first.status !== 200) {
      indexState = first.status === 409 ? "stale" : "error";
      if (first.status !== 409) ready = false;
      console.error(`manifest unavailable (${first.status}): ${first.payload?.error?.message ?? ""}`);
      return;
    }
    const pages = [...first.payload.data.items];
    let cursor = first.payload.data.nextCursor;
    while (cursor) {
      const page = await hostJson(`/api/v1/l4/files?limit=100&cursor=${encodeURIComponent(cursor)}`);
      if (page.status !== 200) {
        indexState = "error";
        ready = false;
        return;
      }
      pages.push(...page.payload.data.items);
      cursor = page.payload.data.nextCursor;
    }

    const next = new Map();
    for (const item of pages) {
      const content = await hostJson("/api/v1/l4/files/content", {
        method: "POST",
        body: JSON.stringify({ ref: item.ref, maxBytes: 8 * 1024 * 1024 }),
      });
      if (content.status !== 200) {
        throw new Error(`content read failed for ${item.relativePath}`);
      }
      const payload = content.payload.data;
      const text =
        payload.encoding === "utf8" ? payload.content : `[${payload.kind} binary] ${item.relativePath}`;
      next.set(item.ref, {
        ref: item.ref,
        version: item.version,
        relativePath: item.relativePath,
        title: item.title,
        kind: item.kind,
        page: item.kind === "pdf" ? 1 : undefined,
        section: item.kind === "markdown" ? "Body" : undefined,
        text,
      });
    }
    // Only replace the index after a complete manifest and all content reads.
    documents.clear();
    for (const [ref, document] of next) documents.set(ref, document);
    indexState = "ready";
    ready = true;
    console.log(`[l4-mock] indexed ${docs().length} document(s) from scan ${first.payload.data.scanId}`);
  } catch (error) {
    indexState = "error";
    ready = false;
    console.error(`[l4-mock] sync failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    syncing = false;
  }
}

function docs() {
  return [...documents.values()];
}

function indexStatus() {
  return {
    state: indexState,
    documents: documents.size,
    indexedDocuments: ready ? documents.size : 0,
    updatedAt: Date.now(),
    progress: indexState === "ready" ? 1 : 0.5,
  };
}

async function handle(request, response) {
  if (options.pluginToken) {
    const expected = `Bearer ${options.pluginToken}`;
    if (request.headers.authorization !== expected) {
      json(response, 401, { error: { code: "UNAUTHORIZED", message: "Bad plugin token" } });
      return;
    }
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  if (request.method === "GET" && url.pathname === "/pifv-l4/v1/health") {
    json(response, 200, {
      protocolVersion: 1,
      state: ready ? "ready" : "indexing",
      name: "pifv-l4-mock",
      version: "0.1.0",
      libraryId: "mock-library",
      index: indexStatus(),
      capabilities: ["search", "read"],
    });
    return;
  }
  if (request.method === "GET" && url.pathname === "/pifv-l4/v1/index") {
    json(response, 200, { protocolVersion: 1, index: indexStatus() });
    return;
  }
  if (request.method === "POST" && url.pathname === "/pifv-l4/v1/search") {
    const body = JSON.parse((await bodyOf(request)) || "{}");
    if (indexState !== "ready") {
      json(response, 503, { error: { code: "NOT_READY", message: "Index is not ready" } });
      return;
    }
    const terms = String(body.query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const limit = Math.min(20, Math.max(1, Number(body.limit) || 10));
    const maxExcerptChars = Math.min(600, Math.max(40, Number(body.maxExcerptChars) || 240));
    const hits = docs()
      .map((document) => {
        const haystack = `${document.title}\n${document.text}`.toLowerCase();
        const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
        return {
          ref: document.ref,
          version: document.version,
          title: document.title,
          ...(document.page ? { page: document.page } : {}),
          ...(document.section ? { section: document.section } : {}),
          excerpt: excerpt(document.text, terms, maxExcerptChars),
          score,
        };
      })
      .filter((hit) => hit.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit);
    json(response, 200, { hits });
    return;
  }
  if (request.method === "POST" && url.pathname === "/pifv-l4/v1/read") {
    const body = JSON.parse((await bodyOf(request)) || "{}");
    const document = documents.get(body.ref);
    if (!document) {
      json(response, 404, { error: { code: "REF_NOT_INDEXED", message: "Reference is not indexed" } });
      return;
    }
    if (document.version !== body.version) {
      json(response, 409, { error: { code: "VERSION_MISMATCH", message: "Version changed" } });
      return;
    }
    const maxChars = Math.min(8000, Math.max(100, Number(body.maxChars) || 4000));
    json(response, 200, {
      ref: document.ref,
      version: document.version,
      title: document.title,
      text: document.text.slice(0, maxChars),
      truncated: document.text.length > maxChars,
      ...(document.page ? { page: document.page } : {}),
      ...(document.section ? { section: document.section } : {}),
    });
    return;
  }
  json(response, 404, { error: { code: "NOT_FOUND", message: `No route ${url.pathname}` } });
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error) => {
    if (!response.headersSent) json(response, 500, { error: { code: "INTERNAL", message: String(error) } });
    else response.destroy();
  });
});

server.listen(options.port, "127.0.0.1", () => {
  console.log(`[l4-mock] listening on http://127.0.0.1:${options.port}`);
  console.log(`[l4-mock] host ${options.hostUrl}; waiting for /api/v1/l4/files`);
  void sync();
});
const timer = setInterval(() => void sync(), Math.max(1_000, options.intervalMs));
timer.unref();

const shutdown = () => {
  clearInterval(timer);
  server.close(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
