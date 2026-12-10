import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PiSessionEvent, PiSessionFactory, PiSessionHandle, PiSessionRequest } from "@pifv/pi-bridge";
import type { AnyL3ToolDefinition } from "@pifv/pi-file-tools";
import type { createPiSdkSessionFactory } from "@pifv/pi-bridge";
import { writeDaemonReloadEvent, type DaemonReloadReason } from "@pifv/shared";

import { CopilotManager } from "../src/copilot-manager.js";
import { DaemonSync } from "../src/daemon-sync.js";
import { createServerFixture, jsonData, type ServerFixture } from "./helpers.js";

function demoTool(): AnyL3ToolDefinition {
  return {
    name: "demo_mutate",
    label: "Demo mutation",
    description: "Ask for approval and report it",
    parameters: { type: "object", properties: {} },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const approved = await ctx.ui.confirm("Apply demo mutation?", "This writes a demo file.");
      return {
        content: [{ type: "text", text: approved ? "approved by user" : "denied by user" }],
        details: {},
      };
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) result[key] = entry;
  return result;
}

function fakePiFactory(requests: PiSessionRequest[]): PiSessionFactory {
  const factory: PiSessionFactory = (request) => {
    requests.push(request);
    let listener: ((event: PiSessionEvent) => void) | undefined;
    const handle: PiSessionHandle = {
      async prompt() {
        const tool = request.customTools?.[0];
        if (!tool) return;
        const execute = tool.execute.bind(tool);
        const raw = await Promise.resolve<unknown>(
          Reflect.apply(execute, tool, ["call_demo", {}, undefined, undefined, undefined]),
        );
        const content = asRecord(raw).content;
        const text = (Array.isArray(content) ? content : [])
          .map((block: unknown) => {
            const record = asRecord(block);
            return typeof record.text === "string" ? record.text : "";
          })
          .join("");
        listener?.({ message: { role: "assistant", content: text } });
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
}

function fakePiFactoryCreator(
  requests: PiSessionRequest[],
  optionsSeen: Array<{ skillRoots?: string[] }>,
): typeof createPiSdkSessionFactory {
  return (_config, _cwd, options = {}) => {
    optionsSeen.push(options);
    return fakePiFactory(requests);
  };
}

describe("Web Copilot L3 tools", () => {
  it("accepts a daemon hot-reload request", async () => {
    const fixture = await createServerFixture();
    try {
      const response = await fixture.authed("/api/v1/daemon/reload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasons: ["rules", "skills"] }),
      });
      expect(response.status).toBe(200);
      const body = await jsonData(response);
      expect(body.applied).toEqual(["rules", "skills"]);
    } finally {
      await fixture.close();
    }
  });

  it("applies a local event-file reload request", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-daemon-sync-"));
    const databasePath = path.join(tempDir, "ledger.db");
    const seen: DaemonReloadReason[][] = [];
    const sync = new DaemonSync({
      databasePath,
      intervalMs: 0,
      onReload: (reasons) => {
        seen.push([...reasons]);
        return Promise.resolve();
      },
    });
    try {
      await sync.start();
      await writeDaemonReloadEvent(databasePath, ["rules", "sources"], "tui");
      expect(await sync.pollNow()).toBe(true);
      expect(seen).toEqual([["rules", "sources"]]);
      expect(await sync.pollNow()).toBe(false);
    } finally {
      sync.stop();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  let fixture: ServerFixture;
  let manager: CopilotManager;

  it("loads L3 tools and pauses on a Web approval before resuming", async () => {
    fixture = await createServerFixture();
    const requests: PiSessionRequest[] = [];
    const optionsSeen: Array<{ skillRoots?: string[] }> = [];
    manager = new CopilotManager({
      getRuntime: () => fixture.host.runtime,
      events: fixture.host.events,
      defaultDriver: "pi",
      l3Tools: [demoTool()],
      skillRoots: ["/test/skills"],
      piSessionFactory: fakePiFactoryCreator(requests, optionsSeen),
    });
    try {
      const session = await manager.create({ driver: "pi" });
      const pending = await manager.sendMessage(session.id, "please mutate");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.customTools?.map((tool) => tool.name)).toEqual(["demo_mutate"]);
      expect(optionsSeen[0]?.skillRoots).toEqual(["/test/skills"]);
      expect(pending.pendingApproval?.toolName).toBe("demo_mutate");
      expect(manager.get(session.id).status).toBe("waiting_approval");

      await manager.resolveApproval(session.id, pending.pendingApproval?.id ?? "", true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const resumed = manager.get(session.id);
      expect(resumed.status).toBe("idle");
      expect(resumed.messages.at(-1)?.content).toBe("approved by user");
    } finally {
      await manager.close();
      await fixture.close();
    }
  });
});
