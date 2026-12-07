import { describe, expect, it } from "vitest";

import { PlanStore, type PlannedFile } from "../plan-store.js";

function entry(name: string): PlannedFile {
  return {
    sourcePath: `/inbox/${name}`,
    profile: { path: `/inbox/${name}` },
    plan: { targetDir: "Workspace/Documents", targetName: name },
    policy: { id: "manual" },
    targetPath: `/vault/Workspace/Documents/${name}`,
  } as unknown as PlannedFile;
}

describe("PlanStore", () => {
  it("returns a staged plan by id", () => {
    const store = new PlanStore();
    const plan = store.add({ routerMode: "mock", files: [entry("a.pdf")], skipped: [] });
    expect(store.get(plan.id)).toBe(plan);
    expect(plan.applied).toBe(false);
  });

  it("expires stale plans", () => {
    let now = 1_000;
    const store = new PlanStore({ ttlMs: 100, now: () => now });
    const plan = store.add({ routerMode: "mock", files: [entry("a.pdf")], skipped: [] });
    now += 101;
    expect(store.get(plan.id)).toBeUndefined();
  });

  it("evicts the oldest plan when the store is full", () => {
    const store = new PlanStore({ maxEntries: 2 });
    const first = store.add({ routerMode: "mock", files: [entry("a.pdf")], skipped: [] });
    store.add({ routerMode: "mock", files: [entry("b.pdf")], skipped: [] });
    store.add({ routerMode: "mock", files: [entry("c.pdf")], skipped: [] });
    expect(store.get(first.id)).toBeUndefined();
  });

  it("marks an applied plan", () => {
    const store = new PlanStore();
    const plan = store.add({ routerMode: "mock", files: [entry("a.pdf")], skipped: [] });
    store.markApplied(plan.id);
    expect(store.get(plan.id)?.applied).toBe(true);
  });
});
