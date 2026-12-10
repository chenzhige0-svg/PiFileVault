import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { LoadedConfig } from "@pifv/shared";
import { createRuntime, type PipelineRuntime, type RuntimeOptions } from "@pifv/pipeline";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createServerFixture,
  jsonData,
  jsonProp,
  jsonStr,
  type JsonObject,
  type ServerFixture,
} from "./helpers.js";

type RuntimeFactory = (config: LoadedConfig, options: RuntimeOptions) => Promise<PipelineRuntime>;

/**
 * Keeps the real ledger/executor pipeline but swaps the router id, so mode
 * transitions are observable without constructing a pi model session.
 */
function controllableRuntimeFactory(): RuntimeFactory {
  return async (config, options) => {
    const runtime = await createRuntime(config, { routerMode: "mock" });
    const original = runtime.router;
    const mode = options.routerMode ?? config.agent.router.mode;
    runtime.router = {
      id: mode,
      classify: (input, classifyOptions) => original.classify(input, classifyOptions),
    };
    return runtime;
  };
}

async function post(fixture: ServerFixture, url: string, payload?: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
}

async function patch(fixture: ServerFixture, url: string, payload: unknown): Promise<Response> {
  return fixture.authed(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function waitForJob(fixture: ServerFixture, jobId: string): Promise<JsonObject> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await fixture.authed(`/api/v1/jobs/${jobId}`);
    expect(response.status).toBe(200);
    const job = await jsonData(response);
    if (job.status !== "queued" && job.status !== "running") return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("server host router reload", () => {
  let fixture: ServerFixture | undefined;

  afterEach(async () => {
    if (fixture) {
      await fixture.close();
      fixture = undefined;
    }
  });

  it("applies the latest router.mode to runtime, watcher and scans", async () => {
    fixture = await createServerFixture({ runtimeFactory: controllableRuntimeFactory() });
    const initialRuntime = fixture.host.runtime;
    expect(initialRuntime.router.id).toBe("mock");

    const started = await post(fixture, "/api/v1/watcher/start", { dryRun: true });
    expect(started.status).toBe(200);
    expect((await jsonData(started)).running).toBe(true);

    const patched = await patch(fixture, "/api/v1/config", { router: { mode: "pi" } });
    expect(patched.status).toBe(200);

    const reloaded = fixture.host.runtime;
    expect(reloaded).not.toBe(initialRuntime);
    expect(reloaded.router.id).toBe("pi");
    expect(fixture.host.watcher.status()).toMatchObject({
      running: true,
      watchedRoots: [fixture.sourceRoot],
    });

    const status = await fixture.authed("/api/v1/status");
    expect(status.status).toBe(200);
    expect((await jsonData(status)).router).toBe("pi");

    const stopped = await post(fixture, "/api/v1/watcher/stop");
    expect((await jsonData(stopped)).running).toBe(false);

    const source = path.join(fixture.sourceRoot, "invoice_switch.txt");
    await writeFile(source, "invoice total 42", "utf8");
    const processSpy = vi.spyOn(reloaded.pipeline, "process");

    const scan = await post(fixture, "/api/v1/scans", {
      sourceId: "test-source",
      dryRun: true,
    });
    expect(scan.status).toBe(202);
    const job = await waitForJob(fixture, jsonStr(await jsonData(scan), "id"));
    expect(job.status).toBe("completed");
    expect(processSpy).toHaveBeenCalled();

    const sessionResponse = await post(fixture, "/api/v1/copilot/sessions", {});
    expect(sessionResponse.status).toBe(201);
    const session = await jsonData(sessionResponse);
    expect(session.driver).toBe("mock");

    const messageResponse = await post(
      fixture,
      `/api/v1/copilot/sessions/${jsonStr(session, "id")}/messages`,
      { content: "status after router switch" },
    );
    expect(messageResponse.status).toBe(200);
    const reply = jsonProp(await jsonData(messageResponse), "reply");
    expect(jsonStr(reply, "content")).toContain("mock copilot");
  });

  it("derives new Copilot sessions from the reloaded router mode", async () => {
    fixture = await createServerFixture({
      copilotDriver: null,
      runtimeFactory: controllableRuntimeFactory(),
    });

    const initial = await post(fixture, "/api/v1/copilot/sessions", {});
    expect((await jsonData(initial)).driver).toBe("mock");

    const patched = await patch(fixture, "/api/v1/config", { router: { mode: "pi" } });
    expect(patched.status).toBe(200);

    const afterReload = await post(fixture, "/api/v1/copilot/sessions", {});
    expect((await jsonData(afterReload)).driver).toBe("pi");

    const pinned = await post(fixture, "/api/v1/copilot/sessions", { driver: "mock" });
    expect((await jsonData(pinned)).driver).toBe("mock");
  });

  it("keeps an explicit router override above PATCH /config changes", async () => {
    fixture = await createServerFixture({
      routerMode: "mock",
      overrides: { routerMode: "mock" },
      runtimeFactory: controllableRuntimeFactory(),
    });

    const patched = await patch(fixture, "/api/v1/config", { router: { mode: "pi" } });
    expect(patched.status).toBe(200);
    expect(fixture.host.runtime.router.id).toBe("mock");

    const status = await fixture.authed("/api/v1/status");
    expect((await jsonData(status)).router).toBe("mock");

    const config = await fixture.authed("/api/v1/config");
    const configData = await jsonData(config);
    expect(jsonProp(configData, "agent").router).toMatchObject({ mode: "mock" });
  });

  it("keeps the old runtime and watcher when replacement construction fails", async () => {
    let builds = 0;
    const factory: RuntimeFactory = async (config, options) => {
      builds += 1;
      if (builds > 1) throw new Error("synthetic runtime construction failure");
      return controllableRuntimeFactory()(config, options);
    };
    fixture = await createServerFixture({ runtimeFactory: factory });
    const before = fixture.host.runtime;

    const started = await post(fixture, "/api/v1/watcher/start", { dryRun: true });
    expect(started.status).toBe(200);

    const patched = await patch(fixture, "/api/v1/config", { router: { mode: "pi" } });
    expect(patched.status).toBe(500);
    expect(fixture.host.runtime).toBe(before);
    expect(fixture.host.watcher.status().running).toBe(true);

    const status = await fixture.authed("/api/v1/status");
    expect(status.status).toBe(200);
    expect((await jsonData(status)).router).toBe("mock");

    const source = path.join(fixture.sourceRoot, "invoice_after_failure.txt");
    await writeFile(source, "invoice still processable", "utf8");
    const processed = await post(fixture, "/api/v1/process", { path: source, dryRun: true });
    expect(processed.status).toBe(200);
    expect((await jsonData(processed)).status).toBe("planned");
  });
});
