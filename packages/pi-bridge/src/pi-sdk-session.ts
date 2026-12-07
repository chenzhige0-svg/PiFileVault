import type {
  AgentSession,
  AgentSessionEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { wrapUntrustedText, type PiRouterConfig } from "@pifv/shared";
import { Type, type Static } from "typebox";

import {
  RouterError,
  type PiSessionEvent,
  type PiSessionFactory,
  type PiSessionHandle,
  type PiSessionStats,
} from "./types.js";
import { ROUTER_SUBMIT_TOOL, ROUTER_TOOL_NAMES } from "./router-tool-names.js";
import {
  listDirectory,
  listZipEntryNames,
  normalizeSubmittedPlan,
  readTextFile,
  readZipEntry,
  type SubmitPlanParameters,
} from "./router-tools.extension.js";
import { withRouterRoots } from "./router-roots.js";

type PiModule = typeof import("@earendil-works/pi-coding-agent");
type ModelRuntimeInstance = Awaited<ReturnType<PiModule["ModelRuntime"]["create"]>>;
type ModelInstance = NonNullable<ReturnType<ModelRuntimeInstance["getModel"]>>;

interface SdkEnvironment {
  pi: PiModule;
  modelRuntime: ModelRuntimeInstance;
  settingsManager: ReturnType<PiModule["SettingsManager"]["create"]>;
  resourceLoader: InstanceType<PiModule["DefaultResourceLoader"]>;
  model?: ModelInstance;
}

let piModulePromise: Promise<PiModule> | undefined;

function loadPiModule(): Promise<PiModule> {
  if (!piModulePromise) {
    piModulePromise = import("@earendil-works/pi-coding-agent").catch((error: unknown) => {
      piModulePromise = undefined;
      throw new RouterError(
        `Could not load @earendil-works/pi-coding-agent. Run pnpm install. (${String(error)})`,
        { cause: error, code: "config" },
      );
    });
  }
  return piModulePromise;
}

async function createEnvironment(config: PiRouterConfig, cwd: string): Promise<SdkEnvironment> {
  const pi = await loadPiModule();
  const agentDir = pi.getAgentDir();
  const settingsManager = pi.SettingsManager.create(cwd, agentDir);
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    // The headless router must never inherit project extensions, skills or
    // context files: the confined custom tools below are its whole surface.
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  const modelRuntime = await pi.ModelRuntime.create({});
  const resolved = pi.resolveCliModel({
    ...(config.provider ? { cliProvider: config.provider } : {}),
    ...(config.model ? { cliModel: config.model } : {}),
    modelRuntime,
  });
  if (resolved.error) {
    throw new RouterError(`pi model configuration error: ${resolved.error}`, { code: "config" });
  }
  return {
    pi,
    modelRuntime,
    settingsManager,
    resourceLoader,
    ...(resolved.model ? { model: resolved.model } : {}),
  };
}

const ListDirSchema = Type.Object({
  path: Type.String({ description: "Absolute directory path inside the sandbox" }),
  maxDepth: Type.Optional(Type.Number({ minimum: 0, maximum: 3, description: "Recursion depth, defaults to 1" })),
});
type ListDirArgs = Static<typeof ListDirSchema>;

const ReadTextSchema = Type.Object({
  path: Type.String({ description: "Absolute file path inside the sandbox" }),
  startLine: Type.Optional(Type.Number({ minimum: 1, description: "1-based first line" })),
  maxLines: Type.Optional(Type.Number({ minimum: 1, maximum: 1000, description: "Line count, defaults to 200" })),
});
type ReadTextArgs = Static<typeof ReadTextSchema>;

const ReadArchiveSchema = Type.Object({
  path: Type.String({ description: "Absolute archive path inside the sandbox" }),
  entry: Type.Optional(Type.String({ description: "Exact entry name; omit to list entries" })),
  maxChars: Type.Optional(Type.Number({ minimum: 1, maximum: 20000, description: "Output character limit" })),
});
type ReadArchiveArgs = Static<typeof ReadArchiveSchema>;

const SubmitPlanSchema = Type.Object({
  targetDir: Type.String({
    minLength: 1,
    maxLength: 400,
    description: "Forward-slash relative destination directory, for example Workspace/Documents/PDF",
  }),
  targetName: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description: "Optional new bare file name; keep the original extension",
    }),
  ),
  category: Type.String({ minLength: 1, maxLength: 200 }),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  isNewDir: Type.Optional(
    Type.Boolean({ description: "True only when targetDir does not exist and you propose creating it" }),
  ),
  strategy: Type.Optional(
    Type.Union([Type.Literal("move"), Type.Literal("copy"), Type.Literal("hardlink"), Type.Literal("index-only")], {
      description: "Advisory; the pipeline enforces the source policy",
    }),
  ),
  reasons: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 12 })),
  tags: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 20 })),
});
type SubmitPlanArgs = Static<typeof SubmitPlanSchema>;

function textResult(value: string): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
} {
  // Tool output is file-derived. Delimit it so a payload cannot pretend to be
  // a new system/developer message or a router instruction.
  return { content: [{ type: "text", text: wrapUntrustedText(value) }], details: {} };
}

interface SubmissionBox {
  plan?: unknown;
}

/**
 * The same confined surface as router-tools.extension.ts, but registered as
 * SDK custom tools so each classification can carry its own read roots.
 */
function createSdkRouterTools(roots: string[], submission: SubmissionBox): ToolDefinition[] {
  return [
    {
      name: "pifv_list_dir",
      label: "List sandbox directory",
      description:
        "List files and subdirectories inside a directory under the PiFileVault sandbox. Read-only. Use it to see existing destination folders and their samples.",
      promptSnippet: "List files inside a sandbox directory.",
      promptGuidelines: [
        "Use pifv_list_dir only when the destination structure or existing samples decide the classification.",
      ],
      parameters: ListDirSchema,
      async execute(_toolCallId, params: ListDirArgs) {
        return textResult(
          await withRouterRoots(roots, () => listDirectory(params.path, params.maxDepth ?? 1)),
        );
      },
    },
    {
      name: "pifv_read_text",
      label: "Read sandbox text file",
      description:
        "Read lines from a UTF-8/UTF-16 text file under the PiFileVault sandbox. Read-only, capped at 512 KB. Use it to inspect a neighbouring README or notes when the profile preview is not enough.",
      promptSnippet: "Read a text file inside the sandbox.",
      promptGuidelines: [
        "Use pifv_read_text for short text context, not for binaries; PDFs and ZIPs are already summarised in the profile.",
      ],
      parameters: ReadTextSchema,
      async execute(_toolCallId, params: ReadTextArgs) {
        return textResult(
          await withRouterRoots(roots, () =>
            readTextFile(params.path, params.startLine ?? 1, params.maxLines ?? 200),
          ),
        );
      },
    },
    {
      name: "pifv_read_archive_entry",
      label: "Inspect a ZIP archive",
      description:
        "Inspect a .zip/.jar/.xpi/.epub archive without extracting it. Omit entry to list entry names; pass an exact entry name to read that text entry.",
      promptSnippet: "List or read one text entry from a ZIP archive.",
      promptGuidelines: [
        "Use pifv_read_archive_entry only when the archive entry names in the profile are not enough to classify the archive.",
        "Call pifv_read_archive_entry without entry to list names, then call it again with one exact name.",
      ],
      parameters: ReadArchiveSchema,
      async execute(_toolCallId, params: ReadArchiveArgs) {
        return textResult(
          await withRouterRoots(roots, () =>
            params.entry
              ? readZipEntry(params.path, params.entry, params.maxChars ?? 5_000)
              : listZipEntryNames(params.path),
          ),
        );
      },
    },
    {
      name: ROUTER_SUBMIT_TOOL,
      label: "Submit routing plan",
      description:
        "Submit the final routing decision. Call this exactly once as your last action. The JSON arguments are validated and returned to the deterministic pipeline, which applies fs-guard and the directory policy. Nothing is moved by this tool.",
      promptSnippet: "Submit the final routing decision as structured JSON.",
      promptGuidelines: [
        "Call pifv_submit_plan exactly once, after at most the allowed number of read-only probes.",
        "Do not print the plan as prose or Markdown after calling it.",
        "targetDir must be a forward-slash relative path under Workspace/ (or _Review when truly unsure).",
      ],
      parameters: SubmitPlanSchema,
      async execute(_toolCallId, params: SubmitPlanArgs) {
        const plan: SubmitPlanParameters = normalizeSubmittedPlan(params);
        submission.plan = plan;
        return {
          content: [{ type: "text", text: JSON.stringify(plan) }],
          details: { submitted: true },
        };
      },
    },
  ];
}

class SdkSessionHandle implements PiSessionHandle {
  private disposed = false;

  constructor(
    private readonly session: AgentSession,
    private readonly submission: SubmissionBox,
  ) {}

  prompt(message: string, images: Array<{ type: "image"; data: string; mimeType: string }>): Promise<void> {
    return this.session.prompt(message, images.length > 0 ? { images } : {});
  }

  subscribe(listener: (event: PiSessionEvent) => void): () => void {
    return this.session.subscribe((event: AgentSessionEvent) => {
      listener(event as PiSessionEvent);
    });
  }

  async abort(): Promise<void> {
    await this.session.abort();
  }

  async steer(message: string): Promise<void> {
    await this.session.steer(message);
  }

  getSubmittedPlan(): unknown {
    return this.submission.plan;
  }

  getStats(): PiSessionStats {
    const stats = this.session.getSessionStats();
    return { tokens: { ...stats.tokens }, cost: stats.cost };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.session.dispose();
  }
}

/**
 * Creates an in-process pi session per classification. The expensive parts
 * (model runtime, settings, resource loader) are shared; only the transcript
 * and tool closures are per file, so no context leaks between files.
 */
export function createPiSdkSessionFactory(config: PiRouterConfig, cwd: string): PiSessionFactory {
  let environment: Promise<SdkEnvironment> | undefined;
  let closed = false;

  const getEnvironment = (): Promise<SdkEnvironment> => {
    environment ??= createEnvironment(config, cwd);
    return environment;
  };

  const factory: PiSessionFactory = async (request) => {
    if (closed) throw new RouterError("pi SDK session factory is closed", { code: "closed" });
    const env = await getEnvironment();
    const submission: SubmissionBox = {};
    const customTools = request.tools ? createSdkRouterTools(request.roots, submission) : undefined;

    const { session } = await env.pi.createAgentSession({
      cwd,
      modelRuntime: env.modelRuntime,
      ...(env.model ? { model: env.model } : {}),
      settingsManager: env.settingsManager,
      resourceLoader: env.resourceLoader,
      sessionManager: env.pi.SessionManager.inMemory(cwd),
      noTools: request.tools ? "builtin" : "all",
      ...(customTools ? { tools: [...ROUTER_TOOL_NAMES], customTools } : {}),
    });

    if (!session.model) {
      session.dispose();
      throw new RouterError(
        "pi SDK has no model configured. Run pi auth/login or set router.pi.provider and router.pi.model.",
        { code: "config" },
      );
    }
    return new SdkSessionHandle(session, submission);
  };

  factory.close = async (): Promise<void> => {
    closed = true;
  };

  return factory;
}
