import { describe, expect, it } from "vitest";

import { l3ToolContext } from "../src/index.js";

const native = {
  cwd: "C:\\repo",
  hasUI: false,
  ui: { confirm: () => Promise.resolve(false) },
};

describe("L3 tool context auto-approval", () => {
  it("auto-approves every L3 confirmation in unrestricted mode", async () => {
    const ctx = l3ToolContext(native, true);
    expect(ctx.cwd).toBe(native.cwd);
    expect(ctx.hasUI).toBe(true);
    await expect(ctx.ui.confirm("Apply plan?", "3 operations")).resolves.toBe(true);
  });

  it("keeps the real dialog and UI flag outside unrestricted mode", async () => {
    const calls: string[] = [];
    const ctx = l3ToolContext(
      {
        cwd: "C:\\repo",
        hasUI: false,
        ui: {
          confirm: (title) => {
            calls.push(title);
            return Promise.resolve(false);
          },
        },
      },
      false,
    );
    expect(ctx.hasUI).toBe(false);
    await expect(ctx.ui.confirm("Apply plan?", "3 operations")).resolves.toBe(false);
    expect(calls).toEqual(["Apply plan?"]);
  });

  it("forwards the abort signal when present", () => {
    const controller = new AbortController();
    const ctx = l3ToolContext({ ...native, signal: controller.signal }, true);
    expect(ctx.signal).toBe(controller.signal);
  });
});
