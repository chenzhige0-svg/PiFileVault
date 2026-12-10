import path from "node:path";

import type * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  AgentSessionEvent,
  ResourceLoader,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PiRouterConfig } from "@pifv/shared";

import {
  RouterError,
  type PiSessionEvent,
  type PiSessionFactory,
  type PiSessionHandle,
  type PiSessionRequest,
  type PiSessionStats,
} from "./types.js";
import { ROUTER_TOOL_NAMES } from "./router-tool-names.js";
import { createRouterTools } from "./router-tools.js";
import { withRouterContext, type RouterToolContext } from "./router-roots.js";
import type { SubmitTargetPolicy } from "./submit-target.js";

type PiModule = typeof PiCodingAgent;
type ModelRuntimeInstance = Awaited<ReturnType<PiModule["ModelRuntime"]["create"]>>;
type ModelInstance = NonNullable<ReturnType<ModelRuntimeInstance["getModel"]>>;

interface SdkEnvironment {
  pi: PiModule;
  modelRuntime: ModelRuntimeInstance;
  settingsManager: ReturnType<PiModule["SettingsManager"]["create"]>;
  resourceLoader: InstanceType<PiModule["DefaultResourceLoader"]>;
  model?: ModelInstance;
}

const MCP_EXCLUDE_PATTERNS = [
  "mcp__*",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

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

/**
 * Builds an isolated in-memory SettingsManager that copies only safe model/
 * transport/retry preferences from the host user while stripping packages,
 * extensions, skills, prompts, themes and MCP settings.
 */
function createIsolatedSettingsManager(pi: PiModule, cwd: string, agentDir: string) {
  const host = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
  return pi.SettingsManager.inMemory(
    {
      ...(host.defaultProvider ? { defaultProvider: host.defaultProvider } : {}),
      ...(host.defaultModel ? { defaultModel: host.defaultModel } : {}),
      ...(host.defaultThinkingLevel ? { defaultThinkingLevel: host.defaultThinkingLevel } : {}),
      ...(host.modelThinkingLevels ? { modelThinkingLevels: host.modelThinkingLevels } : {}),
      ...(host.httpProxy ? { httpProxy: host.httpProxy } : {}),
      ...(host.httpIdleTimeoutMs !== undefined ? { httpIdleTimeoutMs: host.httpIdleTimeoutMs } : {}),
      ...(host.retry ? { retry: host.retry } : {}),
      ...(host.transport ? { transport: host.transport } : {}),
      packages: [],
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
      defaultTools: [],
    },
    { projectTrusted: false },
  );
}

async function createEnvironment(
  config: PiRouterConfig,
  cwd: string,
  skillRoots: readonly string[],
  configDir: string | undefined,
): Promise<SdkEnvironment> {
  const pi = await loadPiModule();
  const agentDir = pi.getAgentDir();
  const settingsManager = createIsolatedSettingsManager(pi, cwd, agentDir);
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    // The headless router must never inherit project extensions, built-in MCP
    // servers or context files: the confined custom tools below are its whole
    // surface. Skill roots are explicit opt-in for the L3/Web Copilot surface.
    noExtensions: true,
    disabledBuiltinExtensions: ["mcp"],
    noSkills: skillRoots.length === 0,
    ...(skillRoots.length > 0 ? { additionalSkillPaths: [...skillRoots] } : {}),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  // Without configDir the runtime keeps reading pi's global models.json. With
  // it, <configDir>/models.json supplies project providers; pi treats a missing
  // file as an empty config, so local pi auth still applies.
  const modelRuntime = await pi.ModelRuntime.create(
    configDir ? { modelsPath: path.join(configDir, "models.json") } : {},
  );
  // A project .env credential must win over whatever pi has stored globally.
  // setRuntimeApiKey installs an in-memory override, so the key is not copied
  // into auth.json or any committed file.
  const runtimeApiKey = process.env.PIFV_PI_API_KEY?.trim();
  if (runtimeApiKey && config.provider) {
    await modelRuntime.setRuntimeApiKey(config.provider, runtimeApiKey);
  }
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

/**
 * Lightweight view over the shared ResourceLoader that supplies a per-session
 * system prompt without re-reading anything from disk.
 */
function withSystemPrompt(base: ResourceLoader, systemPrompt: string | undefined): ResourceLoader {
  if (!systemPrompt) return base;
  return {
    getExtensions: () => base.getExtensions(),
    getSkills: () => base.getSkills(),
    getPrompts: () => base.getPrompts(),
    getThemes: () => base.getThemes(),
    getAgentsFiles: () => base.getAgentsFiles(),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => base.getSystemPromptSource(),
    getAppendSystemPrompt: () => base.getAppendSystemPrompt(),
    getAppendSystemPromptSources: () => base.getAppendSystemPromptSources(),
    extendResources: (paths) => base.extendResources(paths),
    reload: (options) => base.reload(options),
  };
}

interface SubmissionBox {
  plan?: unknown;
}

export interface PiSdkSessionFactoryOptions {
  /** Skill directories loaded into every session's system prompt. */
  skillRoots?: string[];
  /**
   * Project config directory. When set, pi loads <configDir>/models.json so a
   * repository can ship its provider gateway without touching the user's
   * global pi config. Keys stay out of the file via "$ENV_NAME" interpolation.
   */
  configDir?: string;
}

/**
 * The same confined surface as router-tools.ts, scoped per
 * classification so read roots, ledger search and the sidecar pool stay isolated.
 */
function createSdkRouterTools(
  context: RouterToolContext,
  submission: SubmissionBox,
  targetPolicy: SubmitTargetPolicy | undefined,
): ToolDefinition[] {
  return createRouterTools({
    runScoped: (operation) => withRouterContext(context, operation),
    onSubmitPlan: (plan) => {
      submission.plan = plan;
    },
    ...(targetPolicy ? { targetPolicy } : {}),
  });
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
      listener(event);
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

  getSessionFile(): string | undefined {
    return this.session.sessionFile;
  }

  async compact(instructions?: string): Promise<void> {
    await this.session.compact(instructions);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.session.dispose();
  }
}

function buildToolContext(request: PiSessionRequest): RouterToolContext {
  return {
    roots: request.roots,
    ...(request.readableFiles ? { readableFiles: request.readableFiles } : {}),
    ...(request.listOnlyDirs ? { listOnlyDirs: request.listOnlyDirs } : {}),
    ...(request.excludedRoots ? { excludedRoots: request.excludedRoots } : {}),
    ...(request.searchLedger ? { searchLedger: request.searchLedger } : {}),
    ...(request.sidecarPool ? { sidecarPool: request.sidecarPool } : {}),
  };
}

/**
 * Creates an in-process pi session per classification. The expensive parts
 * (model runtime, isolated settings, resource loader) are shared; only the
 * transcript, system prompt view and tool closures are per file, so no context
 * leaks between files.
 */
export function createPiSdkSessionFactory(
  config: PiRouterConfig,
  cwd: string,
  options: PiSdkSessionFactoryOptions = {},
): PiSessionFactory {
  const skillRoots = options.skillRoots ?? [];
  const configDir = options.configDir;
  let environment: Promise<SdkEnvironment> | undefined;
  let closed = false;

  const getEnvironment = (): Promise<SdkEnvironment> => {
    if (!environment) {
      environment = createEnvironment(config, cwd, skillRoots, configDir).catch((error: unknown) => {
        environment = undefined;
        throw error;
      });
    }
    return environment;
  };

  const factory: PiSessionFactory = async (request) => {
    if (closed) throw new RouterError("pi SDK session factory is closed", { code: "closed" });
    const env = await getEnvironment();
    const submission: SubmissionBox = {};
    const toolContext = buildToolContext(request);
    const l3Session = request.customTools !== undefined;
    const customTools = request.tools
      ? createSdkRouterTools(toolContext, submission, request.targetPolicy)
      : request.customTools;
    const sessionManager = request.session?.file
      ? env.pi.SessionManager.open(request.session.file, request.session.dir, cwd)
      : request.session?.dir
        ? env.pi.SessionManager.create(cwd, request.session.dir)
        : env.pi.SessionManager.inMemory(cwd);

    const { session } = await env.pi.createAgentSession({
      cwd,
      modelRuntime: env.modelRuntime,
      ...(env.model ? { model: env.model } : {}),
      settingsManager: env.settingsManager,
      resourceLoader: withSystemPrompt(env.resourceLoader, request.systemPrompt),
      sessionManager,
      noTools: request.tools || l3Session ? "builtin" : "all",
      ...(request.tools ? { tools: [...ROUTER_TOOL_NAMES] } : {}),
      excludeTools: MCP_EXCLUDE_PATTERNS,
      ...(customTools ? { customTools } : {}),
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

  factory.reload = async (): Promise<void> => {
    if (closed || !environment) return;
    const env = await environment;
    await env.resourceLoader.reload();
  };

  factory.close = (): Promise<void> => {
    closed = true;
    return Promise.resolve();
  };

  return factory;
}
