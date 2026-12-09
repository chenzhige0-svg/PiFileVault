import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  L4_PROTOCOL_VERSION,
  L4PluginReadRequestSchema,
  L4PluginSearchRequestSchema,
  type L4FileKind,
  type L4IndexStatus,
  type L4ManifestPage,
  type L4PluginReadResponse,
  type L4PluginSearchResponse,
} from "@pifv/api-contract";

interface MockDocument {
  ref: string;
  version: string;
  relativePath: string;
  title: string;
  text: string;
  page?: number;
  section?: string;
}

export interface MockPluginOptions {
  token?: string;
  protocolVersion?: number;
  indexState?: L4IndexStatus["state"];
  delayMs?: number;
  host?: { url: string; ingestToken: string };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (Buffer.isBuffer(chunk)) chunks.push(Buffer.from(chunk));
    else chunks.push(Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function excerpt(text: string, terms: string[], maxChars: number): string {
  const lower = text.toLowerCase();
  const index = terms.map((term) => lower.indexOf(term)).find((value) => value >= 0) ?? 0;
  return text.slice(Math.max(0, index - 60), Math.max(0, index - 60) + maxChars).trim();
}

/** Minimal but contract-valid plugin used by integration tests. */
export class MockL4Plugin {
  private readonly options: MockPluginOptions;
  private readonly documents = new Map<string, MockDocument>();
  private readonly server: Server;
  private indexState: L4IndexStatus["state"];
  private protocolVersion: number;
  private delayMs: number;
  private searchGate?: Promise<void>;
  private releaseSearch?: () => void;
  readonly requests: Array<{ method: string; path: string }> = [];
  url = "";

  constructor(options: MockPluginOptions = {}) {
    this.options = options;
    this.indexState = options.indexState ?? "empty";
    this.protocolVersion = options.protocolVersion ?? Number(L4_PROTOCOL_VERSION);
    this.delayMs = options.delayMs ?? 0;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        if (!response.headersSent) {
          response.statusCode = 500;
          response.end("mock plugin request failed");
        } else {
          response.destroy();
        }
      });
    });
    this.server.on("clientError", (_error, socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listening address");
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.releaseSearch?.();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  setIndexState(state: L4IndexStatus["state"]): void {
    this.indexState = state;
  }

  setProtocolVersion(version: number): void {
    this.protocolVersion = version;
  }

  setDelay(ms: number): void {
    this.delayMs = ms;
  }

  holdNextSearch(): void {
    this.searchGate = new Promise((resolve) => {
      this.releaseSearch = resolve;
    });
  }

  releaseHeldSearch(): void {
    this.releaseSearch?.();
    this.releaseSearch = undefined;
    this.searchGate = undefined;
  }

  seedDocument(document: MockDocument): void {
    this.documents.set(document.ref, document);
    this.indexState = "ready";
  }

  documentsSnapshot(): MockDocument[] {
    return [...this.documents.values()];
  }

  /** Pulls a complete manifest and every content page through the real host API. */
  async syncFromHost(timeoutMs = 10_000): Promise<number> {
    const host = this.options.host;
    if (!host) throw new Error("Mock plugin has no host registration");
    const deadline = Date.now() + timeoutMs;
    let page: L4ManifestPage | undefined;
    for (;;) {
      const response = await fetch(`${host.url}/api/v1/l4/files?limit=100`, {
        headers: { Authorization: `Bearer ${host.ingestToken}` },
      });
      const payload = (await response.json()) as
        { ok: true; data: L4ManifestPage } | { ok: false; error: { code: string; message: string } };
      if (response.ok && payload.ok) {
        page = payload.data;
        break;
      }
      if (!response.ok && !payload.ok && payload.error.code === "L4_SCAN_IN_PROGRESS") {
        if (Date.now() > deadline) throw new Error("Timed out waiting for the host scan");
        await sleep(25);
        continue;
      }
      throw new Error(payload.ok ? "Unexpected manifest failure" : payload.error.message);
    }

    const pages: L4ManifestPage["items"] = [...page.items];
    let cursor = page.nextCursor;
    while (cursor) {
      const response = await fetch(
        `${host.url}/api/v1/l4/files?limit=100&cursor=${encodeURIComponent(cursor)}`,
        { headers: { Authorization: `Bearer ${host.ingestToken}` } },
      );
      const payload = (await response.json()) as
        { ok: true; data: L4ManifestPage } | { ok: false; error: { code: string; message: string } };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.ok ? "Unexpected manifest page failure" : payload.error.message);
      }
      pages.push(...payload.data.items);
      cursor = payload.data.nextCursor;
    }

    const next = new Map<string, MockDocument>();
    for (const item of pages) {
      const response = await fetch(`${host.url}/api/v1/l4/files/content`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${host.ingestToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: item.ref, maxBytes: 8 * 1024 * 1024 }),
      });
      const payload = (await response.json()) as
        | {
            ok: true;
            data: {
              ref: string;
              version: string;
              relativePath: string;
              kind: L4FileKind;
              encoding: "utf8" | "base64";
              content: string;
            };
          }
        | { ok: false; error: { code: string; message: string } };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.ok ? "Unexpected content failure" : payload.error.message);
      }
      const content = payload.data;
      next.set(item.ref, {
        ref: item.ref,
        version: item.version,
        relativePath: item.relativePath,
        title: item.title,
        text:
          content.encoding === "utf8"
            ? content.content
            : `[${content.kind} placeholder] ${content.content.slice(0, 200)}`,
        ...(item.kind === "pdf" ? { page: 1 } : {}),
        ...(item.kind === "markdown" ? { section: "Body" } : {}),
      });
    }
    this.documents.clear();
    for (const [ref, document] of next) this.documents.set(ref, document);
    this.indexState = "ready";
    return next.size;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.requests.push({ method: request.method ?? "GET", path: request.url ?? "/" });
    if (this.delayMs > 0) await sleep(this.delayMs);
    if (this.options.token) {
      const expected = `Bearer ${this.options.token}`;
      if (request.headers.authorization !== expected) {
        json(response, 401, { error: { code: "UNAUTHORIZED", message: "Bad plugin token" } });
        return;
      }
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/pifv-l4/v1/health") {
      json(response, 200, {
        protocolVersion: this.protocolVersion,
        state: this.indexState === "ready" ? "ready" : "indexing",
        name: "mock-l4",
        version: "1.0.0",
        libraryId: "mock-library",
        index: this.indexStatus(),
        capabilities: ["search", "read"],
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/pifv-l4/v1/index") {
      json(response, 200, { protocolVersion: this.protocolVersion, index: this.indexStatus() });
      return;
    }
    if (request.method === "POST" && url.pathname === "/pifv-l4/v1/search") {
      const parsed = L4PluginSearchRequestSchema.safeParse(JSON.parse((await bodyOf(request)) || "{}"));
      if (!parsed.success) {
        json(response, 400, { error: { code: "BAD_REQUEST", message: "Invalid search request" } });
        return;
      }
      if (this.indexState !== "ready") {
        json(response, 503, { error: { code: "NOT_READY", message: "Index is not ready" } });
        return;
      }
      if (this.searchGate) await this.searchGate;
      const terms = parsed.data.query
        .toLowerCase()
        .split(/\s+/)
        .filter((term) => term.length > 0);
      const hits = [...this.documents.values()]
        .map((document) => {
          const haystack = `${document.title}\n${document.text}`.toLowerCase();
          const score = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
          return {
            ref: document.ref,
            version: document.version,
            title: document.title,
            ...(document.page ? { page: document.page } : {}),
            ...(document.section ? { section: document.section } : {}),
            excerpt: excerpt(document.text, terms, parsed.data.maxExcerptChars),
            score,
          };
        })
        .filter((hit) => hit.score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, parsed.data.limit);
      const result: L4PluginSearchResponse = { hits };
      json(response, 200, result);
      return;
    }
    if (request.method === "POST" && url.pathname === "/pifv-l4/v1/read") {
      const parsed = L4PluginReadRequestSchema.safeParse(JSON.parse((await bodyOf(request)) || "{}"));
      if (!parsed.success) {
        json(response, 400, { error: { code: "BAD_REQUEST", message: "Invalid read request" } });
        return;
      }
      const document = this.documents.get(parsed.data.ref);
      if (!document) {
        json(response, 404, { error: { code: "REF_NOT_INDEXED", message: "Reference is not indexed" } });
        return;
      }
      if (document.version !== parsed.data.version) {
        json(response, 409, { error: { code: "VERSION_MISMATCH", message: "Version changed" } });
        return;
      }
      const result: L4PluginReadResponse = {
        ref: document.ref,
        version: document.version,
        title: document.title,
        text: document.text.slice(0, parsed.data.maxChars),
        truncated: document.text.length > parsed.data.maxChars,
        ...(parsed.data.page !== undefined ? { page: parsed.data.page } : {}),
        ...(parsed.data.section ? { section: parsed.data.section } : {}),
      };
      json(response, 200, result);
      return;
    }
    json(response, 404, { error: { code: "NOT_FOUND", message: `No route ${url.pathname}` } });
  }

  private indexStatus(): L4IndexStatus {
    return {
      state: this.indexState,
      documents: this.documents.size,
      indexedDocuments: this.indexState === "ready" ? this.documents.size : 0,
      updatedAt: Date.now(),
      progress: this.indexState === "ready" ? 1 : 0.5,
    };
  }
}
