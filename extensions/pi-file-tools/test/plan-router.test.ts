import { loadProjectConfig, type RouterMode } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import {
  resolveInputPath,
  resolvePlanRouterMode,
  toolText,
  type L3ToolDeps,
} from "../src/l3-tools-contract.js";
import { planTools } from "../src/l3-tools-plan.js";
import { PlanStore } from "../src/plan-store.js";

describe("L3 plan router selection", () => {
  it("follows the configured router when the caller omits router", () => {
    expect(resolvePlanRouterMode("mock", undefined)).toBe("mock");
    expect(resolvePlanRouterMode("pi", undefined)).toBe("pi");
  });

  it("lets plan_batch explicitly override the configured router", () => {
    expect(resolvePlanRouterMode("mock", "pi")).toBe("pi");
    expect(resolvePlanRouterMode("pi", "mock")).toBe("mock");
  });

  it("resolves the default from config and honors an explicit router argument", async () => {
    const config = await loadProjectConfig();
    const modes: RouterMode[] = [];
    const deps: L3ToolDeps = {
      config: () => Promise.resolve(config),
      runtimeFor: (mode) => {
        modes.push(mode);
        return Promise.reject(new Error("stop before runtime creation"));
      },
      planStore: new PlanStore(),
      text: toolText,
      errorText: (error) => String(error),
      resolveInputPath,
    };
    const tool = planTools(deps).find((entry) => entry.name === "plan_batch");
    if (!tool) throw new Error("plan_batch tool is missing");
    const ctx = { cwd: process.cwd(), hasUI: false, ui: { confirm: () => Promise.resolve(false) } };

    await expect(tool.execute("call", { paths: ["x"] }, undefined, undefined, ctx)).rejects.toThrow(
      "stop before runtime creation",
    );
    const override: RouterMode = config.agent.router.mode === "mock" ? "pi" : "mock";
    await expect(
      tool.execute("call", { paths: ["x"], router: override }, undefined, undefined, ctx),
    ).rejects.toThrow("stop before runtime creation");
    expect(modes).toEqual([config.agent.router.mode, override]);
  });
});
