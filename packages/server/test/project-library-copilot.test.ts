import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  createPiSdkSessionFactory,
  PiSessionEvent,
  PiSessionFactory,
  PiSessionHandle,
  PiSessionRequest,
} from "@pifv/pi-bridge";

import { createServerFixture, jsonArr, jsonData, jsonProp, jsonStr, type ServerFixture } from "./helpers.js";

const HEADERS = { "Content-Type": "application/json" };

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) result[key] = entry;
  return result;
}

function toolText(value: unknown): string {
  const content = asRecord(value).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) => {
      const record = asRecord(block);
      return typeof record.text === "string" ? record.text : "";
    })
    .join("");
}

function findTool(request: PiSessionRequest, name: string) {
  return request.customTools?.find((tool) => tool.name === name);
}

async function callTool(
  request: PiSessionRequest,
  name: string,
  params: Record<string, unknown>,
): Promise<string> {
  const tool = findTool(request, name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  const execute = tool.execute.bind(tool);
  const result: unknown = await Promise.resolve(
    Reflect.apply(execute, tool, ["call_library", params, undefined, undefined, undefined]),
  );
  return toolText(result);
}

interface FakeState {
  previewId?: string;
  libraryId?: string;
  requests: PiSessionRequest[];
  toolNames: string[][];
}

function fakePiFactory(state: FakeState): typeof createPiSdkSessionFactory {
  const creator = () => {
    const factory: PiSessionFactory = async (request) => {
      state.requests.push(request);
      state.toolNames.push((request.customTools ?? []).map((tool) => tool.name));
      let listener: ((event: PiSessionEvent) => void) | undefined;
      const handle: PiSessionHandle = {
        async prompt(message: string) {
          if (message.includes("draft")) {
            const text = await callTool(request, "library_preview_create", {
              sourceId: "test-source",
              projectPath: "project-beta",
              targetDir: "Projects/lib-beta",
              rules: {
                rules: [
                  {
                    id: "include-docs",
                    effect: "include",
                    reason: "Project documentation",
                    extensions: [".md"],
                    category: "docs",
                  },
                ],
                categories: [{ id: "docs", label: "Docs", targetDir: "docs" }],
                defaultCategory: "docs",
              },
            });
            const preview = asRecord(JSON.parse(text));
            state.previewId = typeof preview.previewId === "string" ? preview.previewId : undefined;
            state.libraryId = typeof preview.libraryId === "string" ? preview.libraryId : undefined;
            listener?.({ message: { role: "assistant", content: `preview ${state.previewId ?? ""}` } });
            return;
          }
          if (message.includes("commit")) {
            if (!state.previewId) throw new Error("preview id is not set");
            const text = await callTool(request, "library_commit_preview", {
              previewId: state.previewId,
            });
            listener?.({ message: { role: "assistant", content: text.slice(0, 1000) } });
            return;
          }
          if (message.includes("import")) {
            if (!state.libraryId) throw new Error("library id is not set");
            const text = await callTool(request, "library_preview_import", {
              libraryId: state.libraryId,
            });
            const preview = asRecord(JSON.parse(text));
            state.previewId = typeof preview.previewId === "string" ? preview.previewId : undefined;
            listener?.({ message: { role: "assistant", content: `import ${state.previewId ?? ""}` } });
            return;
          }
          listener?.({ message: { role: "assistant", content: "library ready" } });
        },
        subscribe(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        abort() {
          return Promise.resolve();
        },
        dispose() {},
      };
      return Promise.resolve(handle);
    };
    factory.close = () => Promise.resolve();
    return factory;
  };
  return creator;
}

function eventData(stream: string, type: string): Record<string, unknown> | undefined {
  for (const line of stream.split(/\r?\n/)) {
    if (!line.startsWith("data: ")) continue;
    const parsed = asRecord(JSON.parse(line.slice("data: ".length)));
    if (parsed.type === type) return parsed;
  }
  return undefined;
}

async function waitForIdle(fixture: ServerFixture, sessionId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const session = await jsonData(await fixture.authed(`/api/v1/copilot/sessions/${sessionId}`));
    const status = jsonStr(session, "status");
    if (status === "idle" || status === "error") return session;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Copilot session did not become idle");
}

describe("project library Copilot and SSE flow", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it("runs discover → preview → approval → import over HTTP/SSE with a fake pi session", async () => {
    const state: FakeState = { requests: [], toolNames: [] };
    fixture = await createServerFixture({ piSessionFactory: fakePiFactory(state) });
    const active = fixture;
    const projectRoot = path.join(active.sourceRoot, "project-beta");
    await mkdir(path.join(projectRoot, "docs"), { recursive: true });
    await writeFile(path.join(projectRoot, "README.md"), "# beta\n", "utf8");
    await writeFile(path.join(projectRoot, "docs", "guide.md"), "# guide\n", "utf8");

    const created = await active.authed("/api/v1/copilot/sessions", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        driver: "pi",
        title: "project beta library",
        context: { kind: "project-library", sourceId: "test-source", projectPath: "project-beta" },
      }),
    });
    expect(created.status).toBe(201);
    const session = await jsonData(created);
    const sessionId = jsonStr(session, "id");
    expect(jsonStr(jsonProp(session, "context"), "kind")).toBe("project-library");

    const draft = await active.authed(`/api/v1/copilot/sessions/${sessionId}/messages?stream=true`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ content: "draft the rules" }),
    });
    expect(draft.status).toBe(200);
    const draftStream = await draft.text();
    expect(draftStream).toContain("message.completed");
    expect(state.previewId).toBeTruthy();
    expect(state.libraryId).toBeTruthy();
    expect(state.toolNames[0] ?? []).toContain("library_preview_create");
    expect(state.toolNames[0] ?? []).not.toContain("plan_batch");
    expect(state.toolNames[0] ?? []).not.toContain("apply_plan");

    const commit = await active.authed(`/api/v1/copilot/sessions/${sessionId}/messages?stream=true`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ content: "commit this preview" }),
    });
    expect(commit.status).toBe(200);
    const commitStream = await commit.text();
    const approvalEvent = eventData(commitStream, "approval.requested");
    expect(approvalEvent).toBeDefined();
    const approval = jsonProp(asRecord(approvalEvent), "approval");
    const approvalId = jsonStr(approval, "id");
    const context = jsonProp(approval, "context");
    expect(jsonStr(context, "previewId")).toBe(state.previewId);
    expect(jsonStr(context, "libraryId")).toBe(state.libraryId);
    expect(jsonStr(context, "action")).toBe("create");

    const other = await active.authed("/api/v1/copilot/sessions", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        driver: "mock",
        context: { kind: "project-library", sourceId: "test-source", projectPath: "project-beta" },
      }),
    });
    const otherSessionId = jsonStr(await jsonData(other), "id");
    const wrongSession = await active.authed(
      `/api/v1/copilot/sessions/${otherSessionId}/approvals/${approvalId}`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({ approved: true }) },
    );
    expect(wrongSession.status).toBe(404);

    const approved = await active.authed(`/api/v1/copilot/sessions/${sessionId}/approvals/${approvalId}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ approved: true }),
    });
    expect(approved.status).toBe(200);
    await waitForIdle(active, sessionId);
    const library = await jsonData(await active.authed(`/api/v1/libraries/${state.libraryId}`));
    expect(jsonStr(library, "id")).toBe(state.libraryId);
    const libraryRules = jsonProp(library, "rules");
    expect(libraryRules.version).toBe(1);

    const importMessage = await active.authed(`/api/v1/copilot/sessions/${sessionId}/messages?stream=true`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ content: "import the docs" }),
    });
    expect(importMessage.status).toBe(200);
    const importStream = await importMessage.text();
    expect(importStream).toContain("message.completed");
    expect(state.previewId).toBeTruthy();

    const importCommit = await active.authed(`/api/v1/copilot/sessions/${sessionId}/messages?stream=true`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ content: "commit the import" }),
    });
    const importCommitStream = await importCommit.text();
    const importApprovalEvent = eventData(importCommitStream, "approval.requested");
    const importApproval = jsonProp(asRecord(importApprovalEvent), "approval");
    const importContext = jsonProp(importApproval, "context");
    expect(jsonStr(importContext, "action")).toBe("import");
    expect(jsonStr(importContext, "libraryId")).toBe(state.libraryId);

    const importApproved = await active.authed(
      `/api/v1/copilot/sessions/${sessionId}/approvals/${jsonStr(importApproval, "id")}`,
      { method: "POST", headers: HEADERS, body: JSON.stringify({ approved: true }) },
    );
    expect(importApproved.status).toBe(200);
    await waitForIdle(active, sessionId);

    const copied = path.join(active.sandboxRoot, "Workspace", "Projects", "lib-beta", "docs", "guide.md");
    const copy = await readFile(copied, "utf8");
    expect(copy).toBe("# guide\n");
    const preview = await jsonData(await active.authed(`/api/v1/libraries/previews/${state.previewId}`));
    expect(jsonStr(preview, "status")).toBe("applied");
    expect(jsonStr(jsonProp(preview, "execution"), "state")).toBe("applied");
    const results = jsonArr(
      await jsonData(await active.authed(`/api/v1/libraries/${state.libraryId}/results`)),
      "items",
    );
    expect(
      results.filter((entry) => typeof entry.notes === "string" && entry.notes.includes(":import")),
    ).toHaveLength(1);
  });

  it("keeps old Copilot clients working without a library context", async () => {
    fixture = await createServerFixture();
    const active = fixture;
    const created = await active.authed("/api/v1/copilot/sessions", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const session = await jsonData(created);
    expect(session.context).toBeUndefined();
    const sessionId = jsonStr(session, "id");
    const reply = await active.authed(`/api/v1/copilot/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ content: "hello" }),
    });
    expect(reply.status).toBe(200);
    const data = await jsonData(reply);
    expect(jsonStr(jsonProp(data, "reply"), "role")).toBe("assistant");
    const restored = await active.authed(`/api/v1/copilot/sessions/${sessionId}`);
    expect(restored.status).toBe(200);
  });
});
