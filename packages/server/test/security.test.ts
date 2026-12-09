import path from "node:path";
import { writeFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { AuthService } from "../src/auth.js";
import {
  createServerFixture,
  jsonBody,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  type ServerFixture,
} from "./helpers.js";

describe("server security boundaries", () => {
  let fixture: ServerFixture;

  beforeEach(async () => {
    fixture = await createServerFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("keeps health public and rejects missing/bad bearer tokens", async () => {
    const health = await fixture.request("/api/v1/health");
    expect(health.status).toBe(200);
    expect((await jsonData(health)).authRequired).toBe(true);

    const missing = await fixture.request("/api/v1/status");
    expect(missing.status).toBe(401);
    expect((await jsonError(missing)).code).toBe("UNAUTHORIZED");

    const wrong = await fixture.request("/api/v1/status", {
      headers: { Authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);
    expect((await jsonError(wrong)).code).toBe("INVALID_TOKEN");
  });

  it("rejects non-whitelisted CORS origins and non-loopback Host headers", async () => {
    const cors = await fixture.authed("/api/v1/status", {
      headers: { Origin: "https://evil.example" },
    });
    expect(cors.status).toBe(403);
    expect((await jsonError(cors)).code).toBe("FORBIDDEN_ORIGIN");

    const host = await fixture.app.request("http://evil.example/api/v1/status", {
      headers: { Authorization: `Bearer ${fixture.token}` },
    });
    expect(host.status).toBe(403);
    expect((await jsonError(host)).code).toBe("FORBIDDEN_HOST");
  });

  it("answers allowed preflight requests without auth", async () => {
    const response = await fixture.request("/api/v1/files", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("allows the Vite preview origin and explicit --cors-origin overrides", async () => {
    const previewTicket = await fixture.authed("/api/v1/auth/stream-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:4173" },
      body: JSON.stringify({ scope: "events" }),
    });
    expect(previewTicket.status).toBe(201);
    expect(previewTicket.headers.get("access-control-allow-origin")).toBe("http://localhost:4173");

    const customApp = createApp({ host: fixture.host, corsOrigins: ["http://localhost:5174/"] });
    const customTicket = await customApp.request("http://127.0.0.1/api/v1/auth/stream-ticket", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fixture.token}`,
        "Content-Type": "application/json",
        Origin: "http://localhost:5174",
      },
      body: JSON.stringify({ scope: "events" }),
    });
    expect(customTicket.status).toBe(201);
    expect(customTicket.headers.get("access-control-allow-origin")).toBe("http://localhost:5174");
  });

  it("refuses to mutate protected config fields", async () => {
    const response = await fixture.authed("/api/v1/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sandbox: { root: "C:/elsewhere" } }),
    });
    expect(response.status).toBe(403);
    const errorPayload = await jsonError(response);
    expect(errorPayload.code).toBe("FORBIDDEN_CONFIG_FIELD");

    const pi = await fixture.authed("/api/v1/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ router: { pi: { command: "calc.exe" } } }),
    });
    expect(pi.status).toBe(403);
    expect((await jsonError(pi)).code).toBe("FORBIDDEN_CONFIG_FIELD");
  });

  it("binds stream tickets to scope and to one file id", async () => {
    const filePath = path.join(fixture.tempDir, "outside.txt");
    await writeFile(filePath, "outside", "utf8");
    fixture.host.runtime.ledger.recordFile({
      path: filePath,
      sha256: "a".repeat(64),
      size: 7,
      mime: "text/plain",
      ext: ".txt",
      tags: [],
    });
    const indexed = fixture.host.runtime.ledger.searchFiles({ query: "outside" })[0];
    expect(indexed?.id).toBeTruthy();
    if (!indexed?.id) throw new Error("Expected indexed file id");
    const fileId = indexed.id;

    const ticketResponse = await fixture.authed("/api/v1/auth/stream-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "file-preview", fileId }),
    });
    expect(ticketResponse.status).toBe(201);
    const ticket = jsonStr(await jsonData(ticketResponse), "ticket");

    const preview = await fixture.request(`/api/v1/files/${fileId}/preview?ticket=${ticket}`);
    expect(preview.status).toBe(403);
    expect((await jsonError(preview)).code).toBe("PATH_OUTSIDE_SANDBOX");

    const wrongScope = await fixture.authed("/api/v1/auth/stream-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "events" }),
    });
    const eventTicket = jsonStr(await jsonData(wrongScope), "ticket");
    const mismatch = await fixture.request(`/api/v1/files/${fileId}/preview?ticket=${eventTicket}`);
    expect(mismatch.status).toBe(401);
    expect((await jsonError(mismatch)).code).toBe("INVALID_TICKET");
  });

  it("expires stream tickets deterministically", () => {
    let now = 1_000_000;
    const auth = new AuthService({ token: "secret", required: true, now: () => now });
    const ticket = auth.issueTicket("events");
    expect(auth.verifyTicket(ticket.ticket, "events")).toBe("ok");
    now += 60_001;
    expect(auth.verifyTicket(ticket.ticket, "events")).toBe("expired");
  });

  it("serves the OpenAPI 3.1 document behind auth", async () => {
    const response = await fixture.authed("/api/v1/openapi.json");
    expect(response.status).toBe(200);
    const spec = await jsonBody(response);
    expect(spec.openapi).toBe("3.1.0");
    expect(jsonProp(spec, "paths")["/api/v1/health"]).toBeTruthy();
  });
});
