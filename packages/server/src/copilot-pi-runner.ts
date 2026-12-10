import { existsSync } from "node:fs";
import path from "node:path";

import type { AnyL3ToolDefinition, L3ConfirmDetails } from "@pifv/pi-file-tools";
import type { PipelineRuntime } from "@pifv/pipeline";
import type { createPiSdkSessionFactory, PiSessionHandle } from "@pifv/pi-bridge";

import { toPiToolDefinitions } from "./copilot-l3.js";
import type { InternalSession } from "./copilot-session.js";
import type { CopilotSessionMeta, CopilotSessionStore } from "./copilot-store.js";

export interface PiTurnRunnerOptions {
  getRuntime: () => PipelineRuntime;
  getPiFactory: () => ReturnType<typeof createPiSdkSessionFactory>;
  l3Tools: readonly AnyL3ToolDefinition[];
  store?: CopilotSessionStore;
  metaFor: (sessionId: string) => CopilotSessionMeta;
  requestApproval: (
    internal: InternalSession,
    toolName: string,
    reason: string,
    input: Record<string, unknown>,
    details?: L3ConfirmDetails,
  ) => Promise<boolean>;
  saveSession: (sessionId: string) => Promise<void>;
  scheduleSave: (sessionId: string) => void;
  evictIdleHandles: (reserve?: number) => void;
}

/** Owns lazy pi handle creation, prompting and transcript-file write-back. */
export class PiTurnRunner {
  private readonly options: PiTurnRunnerOptions;

  constructor(options: PiTurnRunnerOptions) {
    this.options = options;
  }

  async run(internal: InternalSession, content: string): Promise<{ waitingApproval: boolean; text: string }> {
    const handle = await this.ensureHandle(internal);
    const approval = new Promise<"approval">((resolve) => {
      internal.approvalSignal = () => resolve("approval");
    });
    const prompt = handle.prompt(content, []);
    let winner: "done" | "approval";
    try {
      winner = await Promise.race([prompt.then(() => "done" as const), approval]);
    } finally {
      internal.approvalSignal = undefined;
    }
    if (winner === "approval" || internal.pendingActions.size > 0) {
      void this.finish(internal, prompt);
      return { waitingApproval: true, text: internal.currentAssistant().content };
    }
    if (internal.abortRequested) {
      return { waitingApproval: false, text: internal.currentAssistant().content };
    }
    const final = internal.currentAssistant();
    if (!final.content) {
      if (internal.piErrorMessage) throw new Error(internal.piErrorMessage);
      const fallback = "pi returned no assistant text.";
      internal.streamText(fallback);
      return { waitingApproval: false, text: fallback };
    }
    return { waitingApproval: false, text: final.content };
  }

  async ensureHandle(internal: InternalSession): Promise<PiSessionHandle> {
    if (internal.piHandle) return internal.piHandle;
    this.options.evictIdleHandles(1);
    const runtime = this.options.getRuntime();
    const factory = this.options.getPiFactory();
    const snapshot = await runtime.context.snapshot({ maxReviewItems: 8, maxCorrections: 8 });
    const workspace = path.join(runtime.config.agent.sandbox.root, runtime.config.agent.sandbox.workspaceDir);
    const libraryContext = internal.public.context;
    const tools =
      libraryContext?.kind === "project-library"
        ? this.options.l3Tools.filter((tool) => tool.scope === "library")
        : this.options.l3Tools.filter((tool) => tool.scope !== "library");
    const systemPrompt = [
      runtime.context.renderSystemPrompt(snapshot, { maxChars: 20_000 }),
      "",
      ...(libraryContext?.kind === "project-library"
        ? [
            "You are the PiFileVault project-library Copilot. Only library_* tools are available.",
            "Draft executable rules (allow/exclude paths or types, categories, category target directories) with a human reason for every rule. Explicit exclusion wins; uncertain files stay needs_confirmation.",
            "Discovery and preview are read-only. Use library_commit_preview to open the approval card; never claim a library, rule version or file changed unless the tool result says so.",
          ]
        : [
            "You are the PiFileVault L3 Web Copilot. Use the PiFileVault tools to search the index, preview batches, resolve _Review items, evolve rules, and inspect caches. Skills under extensions/skills are loaded and may be invoked by name.",
            "Every mutating tool asks the user for approval in the web UI. Wait for the tool result; never claim a file changed or a rule was promoted unless the tool result says so.",
          ]),
    ].join("\n");
    const meta = this.options.metaFor(internal.public.id);
    const stored = meta.piSessionFile;
    const transcriptFile = stored && existsSync(stored) ? stored : undefined;
    if (stored && !transcriptFile) delete meta.piSessionFile;
    const handle = await factory({
      roots: [workspace],
      tools: false,
      customTools: toPiToolDefinitions(tools, {
        cwd: runtime.config.repoRoot,
        sessionId: internal.public.id,
        confirm: (toolName, title, message, details) =>
          this.options.requestApproval(
            internal,
            toolName,
            `${title}\n\n${message}`,
            { title, message },
            details,
          ),
      }),
      systemPrompt,
      ...(this.options.store
        ? {
            session: {
              dir: this.options.store.transcriptsDir,
              ...(transcriptFile ? { file: transcriptFile } : {}),
            },
          }
        : {}),
    });
    internal.piHandle = handle;
    handle.subscribe((event) => internal.handlePiEvent(event));
    return handle;
  }

  syncSessionFile(internal: InternalSession): void {
    const file = internal.piHandle?.getSessionFile?.();
    if (!file) return;
    const meta = this.options.metaFor(internal.public.id);
    if (meta.piSessionFile !== file) meta.piSessionFile = file;
  }

  private async finish(internal: InternalSession, prompt: Promise<void>): Promise<void> {
    try {
      await prompt;
      if (internal.abortRequested) return;
      const final = internal.currentAssistant();
      if (!final.content && internal.piErrorMessage) throw new Error(internal.piErrorMessage);
      const text = final.content || "pi returned no assistant text.";
      if (!final.content) internal.streamText(text);
      this.syncSessionFile(internal);
      internal.completeAssistant(text);
      this.options.scheduleSave(internal.public.id);
    } catch (error) {
      if (!internal.abortRequested) internal.failSession(error);
    }
  }
}
