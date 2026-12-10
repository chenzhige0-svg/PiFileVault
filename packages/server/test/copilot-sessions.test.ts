import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  asJsonObject,
  createServerFixture,
  jsonArr,
  jsonData,
  jsonError,
  jsonProp,
  jsonStr,
  type JsonObject,
  type ServerFixture,
} from "./helpers.js";

const HEADERS = { "Content-Type": "application/json" };

async function createSession(
  fixture: ServerFixture,
  body: Record<string, unknown> = {},
): Promise<JsonObject> {
  const response = await fixture.authed("/api/v1/copilot/sessions", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return jsonData(response);
}

async function sendMessage(fixture: ServerFixture, sessionId: string, content: string): Promise<JsonObject> {
  const response = await fixture.authed(`/api/v1/copilot/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ content }),
  });
  expect(response.status).toBe(200);
  return jsonData(response);
}

async function runCommand(
  fixture: ServerFixture,
  sessionId: string,
  name: string,
  args?: string,
  force?: boolean,
): Promise<Response> {
  return fixture.authed(`/api/v1/copilot/sessions/${sessionId}/commands`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ name, ...(args !== undefined ? { args } : {}), ...(force ? { force } : {}) }),
  });
}

describe("Copilot session repository", () => {
  it("restores projections and keeps appending after a restart", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-copilot-restart-"));
    const first = await createServerFixture({ tempDir, cleanup: false });
    let sessionId = "";
    try {
      const created = await createSession(first);
      sessionId = jsonStr(created, "id");
      await sendMessage(first, sessionId, "hello persistence");
      expect(
        jsonArr(await jsonData(await first.authed(`/api/v1/copilot/sessions/${sessionId}`)), "messages"),
      ).toHaveLength(2);
    } finally {
      await first.close();
    }

    const second = await createServerFixture({ tempDir });
    try {
      const list = await jsonData(await second.authed("/api/v1/copilot/sessions"));
      const ids = jsonArr(list, "items").map((item) => jsonStr(item, "id"));
      expect(ids).toContain(sessionId);

      const restored = await jsonData(await second.authed(`/api/v1/copilot/sessions/${sessionId}`));
      expect(jsonArr(restored, "messages")).toHaveLength(2);
      expect(jsonArr(restored, "pendingApprovals")).toHaveLength(0);

      await sendMessage(second, sessionId, "second turn");
      const resumed = await jsonData(await second.authed(`/api/v1/copilot/sessions/${sessionId}`));
      expect(jsonArr(resumed, "messages")).toHaveLength(4);
    } finally {
      await second.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("never persists pending approvals", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture);
      const sessionId = jsonStr(created, "id");
      const waiting = await sendMessage(fixture, sessionId, "/apply plan_missing");
      expect(jsonProp(waiting, "pendingApproval").status).toBe("pending");

      const file = path.join(fixture.tempDir, "copilot", "sessions", `${sessionId}.json`);
      const record = asJsonObject(JSON.parse(await readFile(file, "utf8")), "session record");
      expect(jsonArr(jsonProp(record, "session"), "pendingApprovals")).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it("/clear switches to a new session and leaves the old one readable", async () => {
    const fixture = await createServerFixture();
    try {
      const oldSession = await createSession(fixture);
      const oldId = jsonStr(oldSession, "id");
      await sendMessage(fixture, oldId, "old transcript");

      const response = await sendMessage(fixture, oldId, "/clear");
      const command = jsonProp(response, "command");
      expect(command.ok).toBe(true);
      const action = jsonProp(command, "action");
      expect(action.type).toBe("switch");
      const newId = jsonStr(action, "sessionId");
      expect(newId).not.toBe(oldId);

      const oldState = await jsonData(await fixture.authed(`/api/v1/copilot/sessions/${oldId}`));
      expect(jsonArr(oldState, "messages")).toHaveLength(2);
      expect(jsonArr(oldState, "pendingApprovals")).toHaveLength(0);

      const state = await jsonData(await fixture.authed("/api/v1/copilot/state"));
      expect(jsonStr(state, "activeSessionId")).toBe(newId);
    } finally {
      await fixture.close();
    }
  });

  it("persists a user title and never overwrites it with the auto title", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture);
      const sessionId = jsonStr(created, "id");
      const patched = await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`, {
        method: "PATCH",
        headers: HEADERS,
        body: JSON.stringify({ title: "Quarterly report" }),
      });
      expect(patched.status).toBe(200);
      expect(jsonStr(await jsonData(patched), "title")).toBe("Quarterly report");

      await sendMessage(fixture, sessionId, "this must not become the title");
      const state = await jsonData(await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`));
      expect(jsonStr(state, "title")).toBe("Quarterly report");
    } finally {
      await fixture.close();
    }
  });

  it("keeps /help and /status out of the model and lets unknown commands through", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture);
      const sessionId = jsonStr(created, "id");

      const help = await sendMessage(fixture, sessionId, "/help");
      expect(help.command).toBeDefined();
      expect(help.reply).toBeUndefined();

      const status = await runCommand(fixture, sessionId, "status");
      expect(status.status).toBe(200);
      const statusBody = await jsonData(status);
      expect(jsonProp(statusBody, "result").ok).toBe(true);

      const state = await jsonData(await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`));
      expect(jsonArr(state, "messages")).toHaveLength(0);

      const unknown = await sendMessage(fixture, sessionId, "/foo");
      expect(unknown.command).toBeUndefined();
      expect(jsonStr(jsonProp(unknown, "reply"), "content")).toContain("You said: /foo");

      const missing = await runCommand(fixture, sessionId, "missing");
      expect(missing.status).toBe(404);
      expect(jsonStr(await jsonError(missing), "code")).toBe("COPILOT_COMMAND_NOT_FOUND");
    } finally {
      await fixture.close();
    }
  });

  it("soft-deletes a session while keeping evidence under deleted/", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture);
      const sessionId = jsonStr(created, "id");
      const deleted = await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`, { method: "DELETE" });
      expect(deleted.status).toBe(200);

      const list = await jsonData(await fixture.authed("/api/v1/copilot/sessions"));
      expect(jsonArr(list, "items").map((item) => jsonStr(item, "id"))).not.toContain(sessionId);

      const deletedDir = path.join(fixture.tempDir, "copilot", "deleted");
      const entries = await readdir(deletedDir);
      expect(entries.some((entry) => entry.startsWith(sessionId))).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it("reports /compact as unsupported for the mock driver", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture);
      const sessionId = jsonStr(created, "id");
      const response = await runCommand(fixture, sessionId, "compact");
      expect(response.status).toBe(409);
      expect(jsonStr(await jsonError(response), "code")).toBe("COPILOT_COMMAND_UNSUPPORTED");
    } finally {
      await fixture.close();
    }
  });

  it("lists sessions for /resume and never switches on an ambiguous title", async () => {
    const fixture = await createServerFixture();
    try {
      const first = await createSession(fixture, { title: "Alpha one" });
      const second = await createSession(fixture, { title: "Alpha two" });
      const current = await createSession(fixture, { title: "Current work" });
      const currentId = jsonStr(current, "id");

      const listing = await runCommand(fixture, currentId, "resume");
      expect(listing.status).toBe(200);
      const listResult = jsonProp(await jsonData(listing), "result");
      expect(jsonArr(jsonProp(listResult, "data"), "sessions").length).toBeGreaterThanOrEqual(3);

      const ambiguous = await runCommand(fixture, currentId, "resume", "Alpha");
      expect(ambiguous.status).toBe(200);
      const ambiguousResult = jsonProp(await jsonData(ambiguous), "result");
      expect(ambiguousResult.action).toBeUndefined();
      expect(jsonArr(jsonProp(ambiguousResult, "data"), "candidates").length).toBe(2);

      const state = await jsonData(await fixture.authed("/api/v1/copilot/state"));
      expect(jsonStr(state, "activeSessionId")).toBe(currentId);

      const resolved = await runCommand(fixture, currentId, "resume", jsonStr(first, "id"));
      expect(resolved.status).toBe(200);
      const resolvedResult = jsonProp(await jsonData(resolved), "result");
      expect(jsonProp(resolvedResult, "action").type).toBe("switch");
      const switched = await jsonData(await fixture.authed("/api/v1/copilot/state"));
      expect(jsonStr(switched, "activeSessionId")).toBe(jsonStr(first, "id"));
      expect(jsonStr(second, "title")).toBe("Alpha two");
    } finally {
      await fixture.close();
    }
  });

  it("returns repository metadata from list and patch without dropping session fields", async () => {
    const fixture = await createServerFixture();
    try {
      const created = await createSession(fixture, { title: "Metadata session" });
      const sessionId = jsonStr(created, "id");
      await sendMessage(fixture, sessionId, "summarize this for the rail");

      const list = await jsonData(await fixture.authed("/api/v1/copilot/sessions"));
      const item = jsonArr(list, "items").find((entry) => jsonStr(entry, "id") === sessionId);
      expect(item).toBeDefined();
      if (!item) throw new Error("session missing from list");
      expect(item.pinned).toBe(false);
      expect(item.archived).toBe(false);
      expect(item.titleSource).toBe("user");
      expect(item.origin).toBe("web");
      expect(item.messageCount).toBe(2);
      const listedMessages = jsonArr(item, "messages");
      expect(listedMessages).toHaveLength(2);
      const lastContent = jsonStr(listedMessages[listedMessages.length - 1] ?? {}, "content");
      expect(jsonStr(item, "lastMessagePreview")).toBe(lastContent.replace(/\s+/g, " ").trim().slice(0, 160));

      const patched = await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`, {
        method: "PATCH",
        headers: HEADERS,
        body: JSON.stringify({ title: "Renamed metadata", pinned: true, archived: true }),
      });
      expect(patched.status).toBe(200);
      const summary = await jsonData(patched);
      expect(jsonStr(summary, "title")).toBe("Renamed metadata");
      expect(summary.pinned).toBe(true);
      expect(summary.archived).toBe(true);
      expect(summary.titleSource).toBe("user");
      expect(summary.origin).toBe("web");
      expect(summary.messageCount).toBe(2);
      expect(jsonArr(summary, "messages")).toHaveLength(2);

      const after = await jsonData(await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`));
      expect(jsonStr(after, "title")).toBe("Renamed metadata");
      expect(jsonArr(after, "messages")).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  });

  it("filters and paginates sessions by query, pin and archive", async () => {
    const fixture = await createServerFixture();
    try {
      const pinned = await createSession(fixture, { title: "Pinned notes" });
      const pinnedId = jsonStr(pinned, "id");
      await fixture.authed(`/api/v1/copilot/sessions/${pinnedId}`, {
        method: "PATCH",
        headers: HEADERS,
        body: JSON.stringify({ pinned: true }),
      });
      const archived = await createSession(fixture, { title: "Archived notes" });
      const archivedId = jsonStr(archived, "id");
      await fixture.authed(`/api/v1/copilot/sessions/${archivedId}`, {
        method: "PATCH",
        headers: HEADERS,
        body: JSON.stringify({ archived: true }),
      });

      const all = await jsonData(await fixture.authed("/api/v1/copilot/sessions"));
      expect(jsonStr(jsonArr(all, "items")[0] ?? {}, "id")).toBe(pinnedId);

      const pinnedList = await jsonData(await fixture.authed("/api/v1/copilot/sessions?pinned=true"));
      expect(jsonArr(pinnedList, "items").map((item) => jsonStr(item, "id"))).toEqual([pinnedId]);

      const archivedList = await jsonData(await fixture.authed("/api/v1/copilot/sessions?archived=true"));
      expect(jsonArr(archivedList, "items").map((item) => jsonStr(item, "id"))).toEqual([archivedId]);

      const search = await jsonData(await fixture.authed("/api/v1/copilot/sessions?q=notes&limit=1"));
      expect(search.total).toBeGreaterThanOrEqual(2);
      expect(jsonArr(search, "items")).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
});
