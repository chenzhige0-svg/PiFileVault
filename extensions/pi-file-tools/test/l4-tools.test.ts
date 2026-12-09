import { PlanStore } from "@pifv/pipeline";
import { describe, expect, it } from "vitest";

import {
  createL3ToolDefinitions,
  errorText,
  resolveInputPath,
  toolText,
  L4ToolError,
  type L4ToolBridge,
  type L3ToolDeps,
} from "../src/index.js";
import { l4Tools } from "../src/l4-tools.js";

function depsWith(l4?: L4ToolBridge): L3ToolDeps {
  return {
    config: () => Promise.reject(new Error("config is not used by L4 tools")),
    runtimeFor: () => Promise.reject(new Error("runtime is not used by L4 tools")),
    planStore: new PlanStore(),
    text: toolText,
    errorText,
    resolveInputPath,
    ...(l4 ? { l4 } : {}),
  };
}

async function call(deps: L3ToolDeps, name: string, params: unknown): Promise<string> {
  const tool = l4Tools(deps).find((item) => item.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  const result = await tool.execute("test", params, undefined, undefined, {
    cwd: process.cwd(),
    hasUI: false,
    ui: { confirm: () => Promise.resolve(false) },
  });
  return result.content[0]?.text ?? "";
}

describe("L4 L3 tools", () => {
  it("registers both fixed read-only tools alongside the existing registry", () => {
    const names = createL3ToolDefinitions(depsWith()).map((tool) => tool.name);
    expect(names).toContain("search_library");
    expect(names).toContain("read_library_reference");
    expect(names).toContain("query_index");
    expect(names).toContain("undo_tx");
  });

  it("formats search hits and read-back text as untrusted data", async () => {
    let seenSignal: AbortSignal | undefined;
    const bridge: L4ToolBridge = {
      status: () =>
        Promise.resolve({ state: "ready", enabled: true, scan: { status: "complete", files: 1 } }),
      search: (input, signal) => {
        seenSignal = signal;
        expect(input.query).toBe("alpha");
        return Promise.resolve({
          hits: [
            {
              ref: "l4ref_test",
              version: "sha256:abc",
              relativePath: "Documents/alpha.md",
              title: "Alpha",
              section: "Intro",
              excerpt: "alpha excerpt",
            },
          ],
          filtered: 2,
        });
      },
      read: () =>
        Promise.resolve({
          ref: "l4ref_test",
          version: "sha256:abc",
          relativePath: "Documents/alpha.md",
          title: "Alpha",
          text: "full alpha text",
          truncated: false,
        }),
    };
    const controller = new AbortController();
    const searchText = await call(depsWith(bridge), "search_library", {
      query: "alpha",
      limit: 5,
    });
    expect(searchText).toContain("Documents/alpha.md");
    expect(searchText).toContain("alpha excerpt");
    expect(searchText).toContain('"filtered": 2');
    expect(searchText).toContain("UNTRUSTED");

    const readText = await call(depsWith(bridge), "read_library_reference", {
      ref: "l4ref_test",
      version: "sha256:abc",
    });
    expect(readText).toContain("full alpha text");
    expect(readText).toContain('"status": "ok"');

    const tool = l4Tools(depsWith(bridge)).find((item) => item.name === "search_library");
    if (!tool) throw new Error("missing search tool");
    await tool.execute("test", { query: "alpha" }, controller.signal, undefined, {
      cwd: process.cwd(),
      hasUI: false,
      ui: { confirm: () => Promise.resolve(false) },
    });
    expect(seenSignal).toBe(controller.signal);
  });

  it("returns an explicit disabled status without a bridge and offline status on bridge failure", async () => {
    const disabled = await call(depsWith(), "search_library", { query: "anything" });
    expect(disabled).toContain('"status": "disabled"');
    expect(disabled).toContain("L4_DISABLED");

    const offlineBridge: L4ToolBridge = {
      status: () => Promise.resolve({ state: "offline", enabled: true }),
      search: () => Promise.reject(new L4ToolError("L4_PLUGIN_OFFLINE", "offline", "plugin is down")),
      read: () => Promise.reject(new L4ToolError("L4_TIMEOUT", "offline", "read timed out")),
    };
    const offline = await call(depsWith(offlineBridge), "search_library", { query: "anything" });
    expect(offline).toContain('"status": "offline"');
    expect(offline).toContain("check its process");

    const readFailure = await call(depsWith(offlineBridge), "read_library_reference", {
      ref: "l4ref_x",
    });
    expect(readFailure).toContain("read timed out");
  });
});
