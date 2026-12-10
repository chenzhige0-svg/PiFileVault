import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PiRouterConfig } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import { withRouterRoots } from "../src/router-roots.js";
import { readTextFile } from "../src/router-tools.js";

import {
  PiRuntimeHost,
  type PiSessionEvent,
  type PiSessionFactory,
  type PiSessionHandle,
  type PiSessionRequest,
  type PiSessionStats,
  type RouterInput,
} from "../src/index.js";
import { buildRouterScope } from "../src/router-scope.js";

function input(name = "doc.pdf"): RouterInput {
  return {
    profile: {
      path: `D:\\PiFileVault\\_Inbox_Test\\${name}`,
      name,
      ext: ".pdf",
      mime: "application/pdf",
      size: 1234,
      sha256: "b".repeat(64),
      textPreview: "user manual for a widget",
      metadata: {},
      warnings: [],
    },
    taxonomy: "Archive PDFs under Workspace/Documents/PDF.",
    existingDirs: [
      { path: "Workspace", fileCount: 2, sampleFiles: [] },
      { path: "Workspace/Documents", fileCount: 1, sampleFiles: ["manual.pdf"] },
    ],
    sandboxRoot: "D:\\PiFileVault",
    sourceRoots: ["D:\\PiFileVault\\_Inbox_Test"],
  };
}

function config(overrides: Partial<PiRouterConfig> = {}): PiRouterConfig {
  return {
    command: "pi",
    args: [],
    timeoutMs: 5_000,
    tools: false,
    images: false,
    concurrency: 2,
    ...overrides,
  };
}

const VALID_PLAN = {
  targetDir: "Workspace/Documents/PDF",
  targetName: "widget-manual.pdf",
  category: "Documents/PDF",
  confidence: 0.91,
  isNewDir: false,
  strategy: "move",
  reasons: ["fake session"],
};

class FakeSession implements PiSessionHandle {
  readonly listeners = new Set<(event: PiSessionEvent) => void>();
  images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  disposed = false;
  aborted = false;

  readonly steerMessages: string[] = [];

  constructor(
    private readonly options: {
      text?: string;
      submittedPlan?: unknown;
      delayMs?: number;
      hang?: boolean;
      toolStarts?: number;
      stats?: PiSessionStats;
    } = {},
  ) {}

  steer(message: string): Promise<void> {
    this.steerMessages.push(message);
    return Promise.resolve();
  }

  async prompt(
    _message: string,
    images: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void> {
    this.images = images;
    if (this.options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.options.delayMs));
    }
    for (let index = 0; index < (this.options.toolStarts ?? 0); index += 1) {
      this.emit({ type: "tool_execution_start", toolName: `probe_${index}` });
    }
    if (this.options.hang) return;
    if (this.options.text) {
      this.emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: this.options.text }] },
      });
    }
    this.emit({ type: "agent_settled", aborted: false });
  }

  subscribe(listener: (event: PiSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  abort(): void {
    this.aborted = true;
    this.emit({ type: "agent_settled", aborted: true });
  }

  getSubmittedPlan(): unknown {
    return this.options.submittedPlan;
  }

  getStats(): PiSessionStats {
    return (
      this.options.stats ?? {
        tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 },
        cost: 0.001,
      }
    );
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private emit(event: PiSessionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function factoryFor(create: (request: PiSessionRequest, index: number) => FakeSession): {
  factory: PiSessionFactory;
  sessions: FakeSession[];
} {
  const sessions: FakeSession[] = [];
  const factory: PiSessionFactory = (request) => {
    const session = create(request, sessions.length);
    sessions.push(session);
    return Promise.resolve(session);
  };
  factory.close = () => Promise.resolve();
  return { factory, sessions };
}

function validText(): string {
  return `\`\`\`json\n${JSON.stringify(VALID_PLAN)}\n\`\`\``;
}

describe("PiRuntimeHost", () => {
  it("runs one fresh session per file and accumulates token usage", async () => {
    const { factory, sessions } = factoryFor(() => new FakeSession({ text: validText() }));
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    expect(host.supportsTools).toBe(false);
    try {
      const plan = await host.classify(input());
      expect(plan.targetDir).toBe("Workspace/Documents/PDF");
      expect(plan.router).toBe("pi");
      expect(plan.tier).toBe(2);
      expect(plan.metrics?.totalTokens).toBe(12);
      expect(plan.metrics?.costUsd).toBeCloseTo(0.001);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.disposed).toBe(true);

      const stats = host.stats();
      expect(stats.started).toBe(1);
      expect(stats.completed).toBe(1);
      expect(stats.sessions).toBe(1);
      expect(stats.tokens).toEqual({ input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 });
      expect(stats.cost).toBeCloseTo(0.001);
    } finally {
      await host.close();
    }
  });

  it("prefers the structured submission over assistant prose", async () => {
    const submittedPlan = {
      targetDir: "Workspace/Code",
      category: "Code",
      confidence: 0.95,
      isNewDir: false,
      strategy: "move",
    };
    const { factory } = factoryFor(
      () => new FakeSession({ text: "I will submit the plan now.", submittedPlan }),
    );
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    try {
      const plan = await host.classify(input());
      expect(plan.targetDir).toBe("Workspace/Code");
      expect(plan.category).toBe("Code");
    } finally {
      await host.close();
    }
  });

  it("passes the runtime workspace policy to the SDK session", async () => {
    let request: PiSessionRequest | undefined;
    const { factory } = factoryFor((sessionRequest) => {
      request = sessionRequest;
      return new FakeSession({ text: validText() });
    });
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    try {
      await host.classify(input());
      expect(request?.targetPolicy).toEqual({ workspaceDir: "Workspace" });
    } finally {
      await host.close();
    }
  });

  it("rejects a text fallback that points at _Review", async () => {
    const invalidPlan = { ...VALID_PLAN, targetDir: "_Review", confidence: 0.35 };
    const { factory } = factoryFor(
      () => new FakeSession({ text: `\`\`\`json\n${JSON.stringify(invalidPlan)}\n\`\`\`` }),
    );
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    try {
      await expect(host.classify(input())).rejects.toThrow(/outside the configured workspace/);
    } finally {
      await host.close();
    }
  });

  it("queues classifications above the concurrency limit", async () => {
    let active = 0;
    let maxActive = 0;
    const { factory } = factoryFor(() => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const session = new FakeSession({ text: validText(), delayMs: 40 });
      const originalPrompt = session.prompt.bind(session);
      session.prompt = async (message, images) => {
        try {
          await originalPrompt(message, images);
        } finally {
          active -= 1;
        }
      };
      return session;
    });
    const host = new PiRuntimeHost(config({ concurrency: 2 }), {
      cwd: "C:\\repo",
      createSession: factory,
    });
    try {
      const plans = await Promise.all([
        host.classify(input("a.pdf")),
        host.classify(input("b.pdf")),
        host.classify(input("c.pdf")),
        host.classify(input("d.pdf")),
      ]);
      expect(plans).toHaveLength(4);
      expect(maxActive).toBeLessThanOrEqual(2);
      expect(host.stats().completed).toBe(4);
      expect(host.stats().queued).toBe(0);
    } finally {
      await host.close();
    }
  });

  it("aborts a running classification through AbortSignal", async () => {
    const { factory, sessions } = factoryFor(() => new FakeSession({ hang: true }));
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    const controller = new AbortController();
    try {
      const pending = host.classify(input(), { signal: controller.signal });
      controller.abort(new Error("user cancelled"));
      await expect(pending).rejects.toThrow(/aborted/);
      expect(host.stats().aborted).toBe(1);
      expect(sessions[0]?.aborted).toBe(true);
      expect(sessions[0]?.disposed).toBe(true);
    } finally {
      await host.close();
    }
  });

  it("reports a timeout instead of hanging forever", async () => {
    const { factory } = factoryFor(() => new FakeSession({ hang: true }));
    const host = new PiRuntimeHost(config({ timeoutMs: 100 }), {
      cwd: "C:\\repo",
      createSession: factory,
    });
    try {
      await expect(host.classify(input())).rejects.toThrow(/timed out/);
      expect(host.stats().timedOut).toBe(1);
    } finally {
      await host.close();
    }
  });

  it("steers at the soft probe budget and aborts only at the hard limit", async () => {
    const { factory, sessions } = factoryFor(() => new FakeSession({ toolStarts: 10, hang: true }));
    const host = new PiRuntimeHost(config({ maxToolCalls: 2, hardMaxToolCalls: 4, timeoutMs: 5_000 }), {
      cwd: "C:\\repo",
      createSession: factory,
    });
    try {
      await expect(host.classify(input())).rejects.toThrow(/hard limit/);
      expect(sessions[0]?.steerMessages).toHaveLength(1);
      expect(sessions[0]?.steerMessages[0]).toContain("Probe budget (2)");
      expect(sessions[0]?.aborted).toBe(true);
    } finally {
      await host.close();
    }
  });

  it("caps a running session when another file is already queued", async () => {
    const { factory } = factoryFor((_request, index) =>
      index === 0 ? new FakeSession({ hang: true }) : new FakeSession({ text: validText() }),
    );
    const host = new PiRuntimeHost(config({ concurrency: 1, timeoutMs: 5_000, contendedTimeoutMs: 120 }), {
      cwd: "C:\\repo",
      createSession: factory,
    });
    try {
      const started = Date.now();
      const results = await Promise.allSettled([
        host.classify(input("blocked.pdf")),
        host.classify(input("queued.pdf")),
      ]);
      expect(results[0]?.status).toBe("rejected");
      expect(results[1]?.status).toBe("fulfilled");
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(host.stats().timedOut).toBe(1);
      expect(host.stats().completed).toBe(1);
    } finally {
      await host.close();
    }
  });

  it("scopes read roots per session instead of sharing process env", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pifv-host-root-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "pifv-host-outside-"));
    try {
      const insideFile = path.join(root, "inside.txt");
      const outsideFile = path.join(outside, "outside.txt");
      await writeFile(insideFile, "inside root", "utf8");
      await writeFile(outsideFile, "outside root", "utf8");

      await expect(withRouterRoots([root], () => readTextFile(insideFile))).resolves.toContain("inside root");
      await expect(withRouterRoots([root], () => readTextFile(outsideFile))).rejects.toThrow(/outside/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("lets pi read adapter-vetted directory records inside the source root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pifv-host-records-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "pifv-host-records-outside-"));
    try {
      const projectDir = path.join(root, "BrandX");
      await mkdir(projectDir, { recursive: true });
      const file = path.join(projectDir, "clip.mp4");
      const record = path.join(projectDir, "draft_meta_info.json");
      const outsideRecord = path.join(outside, "manifest.json");
      await writeFile(file, "video", "utf8");
      await writeFile(record, "{}", "utf8");
      await writeFile(outsideRecord, "{}", "utf8");

      const base = input("clip.mp4");
      const scope = buildRouterScope(
        {
          ...base,
          profile: {
            ...base.profile,
            path: file,
            name: "clip.mp4",
            ext: ".mp4",
            mime: "video/mp4",
            sourceContext: {
              companionFiles: [record, outsideRecord],
              entryClass: "asset",
            },
          },
          sourcePolicy: {
            id: "app-export",
            kind: "l2",
            adapter: "app-export",
            strategy: "copy",
            role: "asset",
            root,
          },
        },
        [root],
      );
      expect(scope.readableFiles).toContain(path.resolve(record));
      expect(scope.readableFiles).not.toContain(path.resolve(outsideRecord));
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("keeps batch order and reports per-file parse failures", async () => {
    const { factory } = factoryFor(
      (_request, index) => new FakeSession({ text: index === 1 ? "not a plan" : validText() }),
    );
    const host = new PiRuntimeHost(config(), { cwd: "C:\\repo", createSession: factory });
    try {
      const results = await host.classifyBatch([input("a.pdf"), input("b.pdf"), input("c.pdf")]);
      expect(results.map((result) => result.status)).toEqual(["ok", "error", "ok"]);
      expect(results[1]).toMatchObject({ index: 1, status: "error" });
      if (results[1]?.status === "error") {
        expect(results[1].error).toMatch(/no parseable JSON/);
      }
    } finally {
      await host.close();
    }
  });
});
