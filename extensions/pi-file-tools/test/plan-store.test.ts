import { ActionPlanSchema, FileProfileSchema, SourcePolicySchema } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import { PlanStore, type PlannedFile } from "../src/plan-store.js";

function entry(name: string): PlannedFile {
  const sourcePath = `/inbox/${name}`;
  return {
    sourcePath,
    profile: FileProfileSchema.parse({
      path: sourcePath,
      name,
      ext: ".pdf",
      mime: "application/pdf",
      size: 128,
      sha256: "a".repeat(64),
      textPreview: "",
      metadata: {},
      warnings: [],
    }),
    plan: ActionPlanSchema.parse({
      sourcePath,
      targetDir: "Workspace/Documents",
      targetName: name,
      category: "Documents",
      confidence: 0.9,
      strategy: "move",
      reasons: ["test fixture"],
      tags: [],
      review: false,
      router: "mock",
    }),
    policy: SourcePolicySchema.parse({
      id: "manual",
      kind: "l1",
      adapter: "generic-download",
      root: "/inbox",
    }),
    targetPath: `/vault/Workspace/Documents/${name}`,
    sourceSize: 128,
    sourceMtimeMs: 1_000,
  };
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
