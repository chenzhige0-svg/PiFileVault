import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ZodError } from "zod";

import {
  AgentConfigSchema,
  RuleConfigSchema,
  RulesFileSchema,
  SourcesFileSchema,
  type AgentConfig,
  type RuleConfig,
  type RulesFile,
  type RouterMode,
  type SourcePolicy,
  type SourceStrategy,
  type SourcesFile,
} from "./schemas.js";
import { isSafeRelativePath, isInsideRoot } from "./paths.js";
import { renameTemplateIssues } from "./rules.js";

export class ConfigError extends Error {
  readonly file?: string;

  constructor(message: string, file?: string, options?: { cause?: unknown }) {
    super(file ? `${message} (${file})` : message, options);
    this.name = "ConfigError";
    this.file = file;
  }
}

export interface ConfigOverrides {
  sandboxRoot?: string;
  databasePath?: string;
  routerMode?: RouterMode;
}

export interface LoadConfigOptions {
  configDir?: string;
  cwd?: string;
  overrides?: ConfigOverrides;
}

export interface LoadedConfig {
  repoRoot: string;
  configDir: string;
  agent: AgentConfig;
  sources: SourcesFile;
  rules: RulesFile;
  taxonomy: string;
  paths: {
    agent: string;
    sources: string;
    rules: string;
    taxonomy: string;
    database: string;
    extractorProject: string;
  };
}

export function findRepoRoot(startDir = process.cwd()): string {
  const envRoot = process.env.PIFV_REPO_ROOT;
  if (envRoot && existsSync(path.join(envRoot, "pnpm-workspace.yaml"))) {
    return path.resolve(envRoot);
  }

  let current = path.resolve(startDir);
  for (;;) {
    if (
      existsSync(path.join(current, "pnpm-workspace.yaml")) &&
      existsSync(path.join(current, "config", "agent.yaml"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new ConfigError("Could not find the PiFileVault repository root (pnpm-workspace.yaml + config/agent.yaml)");
    }
    current = parent;
  }
}

function resolveFrom(repoRoot: string, value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(repoRoot, value);
}

function parseYamlFile(file: string): unknown {
  let text: string;
  try {
    text = requireRead(file);
  } catch (cause) {
    throw new ConfigError("Failed to read config file", file, { cause });
  }
  try {
    return parseYaml(text);
  } catch (cause) {
    throw new ConfigError("Invalid YAML", file, { cause });
  }
}

function requireRead(file: string): string {
  return readFileSync(file, "utf8");
}

function formatZodError(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

function parseWithSchema<T>(
  schema: { parse: (input: unknown) => T },
  raw: unknown,
  file: string,
): T {
  try {
    return schema.parse(raw);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ConfigError(`Invalid configuration: ${formatZodError(error)}`, file, { cause: error });
    }
    throw error;
  }
}

function validateSafeSubdir(value: string, label: string): void {
  if (!isSafeRelativePath(value)) {
    throw new ConfigError(`${label} must be a safe relative path, got ${JSON.stringify(value)}`);
  }
}

function validateDirectoryGovernance(agent: AgentConfig): void {
  const seen = new Set<string>();
  for (const name of agent.directoryGovernance.topLevelAllowlist) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) {
      throw new ConfigError(
        `directoryGovernance.topLevelAllowlist entry must start with a letter and contain only ASCII letters/digits: ${JSON.stringify(name)}`,
      );
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new ConfigError(`Duplicate directoryGovernance.topLevelAllowlist entry: ${name}`);
    }
    seen.add(key);
  }
}

/**
 * Loads and normalises all project configuration. Relative paths in YAML are
 * resolved against the repository root; environment variables are applied last
 * so tests and CI can redirect every writable location.
 */
export async function loadProjectConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const explicitConfigDir = options.configDir ?? process.env.PIFV_CONFIG_DIR;
  let configDir: string;
  let repoRoot: string;

  if (explicitConfigDir) {
    configDir = path.resolve(explicitConfigDir);
    repoRoot = path.resolve(path.dirname(configDir));
  } else {
    repoRoot = findRepoRoot(options.cwd);
    configDir = path.join(repoRoot, "config");
  }

  const files = {
    agent: path.join(configDir, "agent.yaml"),
    sources: path.join(configDir, "sources.yaml"),
    rules: path.join(configDir, "rules.yaml"),
    taxonomy: path.join(configDir, "taxonomy.md"),
  };

  const agentRaw = parseYamlFile(files.agent);
  const sourcesRaw = parseYamlFile(files.sources);

  let taxonomy: string;
  try {
    taxonomy = await readFile(files.taxonomy, "utf8");
  } catch (cause) {
    throw new ConfigError("Failed to read taxonomy", files.taxonomy, { cause });
  }

  const agent = parseWithSchema(AgentConfigSchema, agentRaw, files.agent);
  const sources = parseWithSchema(SourcesFileSchema, sourcesRaw, files.sources);
  const rules = loadRulesFile(files.rules, {
    sourceIds: sources.sources.map((source) => source.id),
  });

  validateSafeSubdir(agent.sandbox.workspaceDir, "sandbox.workspaceDir");
  validateSafeSubdir(agent.sandbox.reviewDir, "sandbox.reviewDir");
  validateSafeSubdir(agent.sandbox.trashDir, "sandbox.trashDir");
  validateDirectoryGovernance(agent);

  const overrideRoot = options.overrides?.sandboxRoot ?? process.env.PIFV_SANDBOX_ROOT;
  const originalRoot = resolveFrom(repoRoot, agent.sandbox.root);
  const root = isSafeRootInput(overrideRoot) ? resolveFrom(repoRoot, overrideRoot) : originalRoot;

  const allowedRoots = overrideRoot
    ? [root]
    : uniquePaths([root, ...agent.sandbox.allowedRoots.map((entry) => resolveFrom(repoRoot, entry))]);

  const databasePath = resolveFrom(
    repoRoot,
    options.overrides?.databasePath ??
      process.env.PIFV_DB_PATH ??
      agent.database.path,
  );
  const extractorProject = resolveFrom(repoRoot, agent.extraction.projectDir);

  const routerMode =
    options.overrides?.routerMode ??
    (process.env.PIFV_ROUTER === "pi" ? "pi" : process.env.PIFV_ROUTER === "mock" ? "mock" : agent.router.mode);

  const resolvedAgent: AgentConfig = {
    ...agent,
    sandbox: {
      ...agent.sandbox,
      root,
      allowedRoots,
    },
    database: { ...agent.database, path: databasePath },
    extraction: { ...agent.extraction, projectDir: extractorProject },
    router: { ...agent.router, mode: routerMode },
  };

  const resolvedSources: SourcesFile = {
    sources: sources.sources.map((source) =>
      resolveSource(repoRoot, source, {
        from: originalRoot,
        to: root,
        remap: Boolean(overrideRoot),
      }),
    ),
  };
  validateSources(resolvedSources.sources);

  return {
    repoRoot,
    configDir,
    agent: resolvedAgent,
    sources: resolvedSources,
    rules,
    taxonomy,
    paths: {
      agent: files.agent,
      sources: files.sources,
      rules: files.rules,
      taxonomy: files.taxonomy,
      database: databasePath,
      extractorProject,
    },
  };
}

function isSafeRootInput(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function uniquePaths(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = process.platform === "win32" ? value.toLowerCase() : value;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}

function resolveSource(
  repoRoot: string,
  source: SourcePolicy,
  remap?: { from: string; to: string; remap: boolean },
): SourcePolicy {
  let root = resolveFrom(repoRoot, source.root);
  if (remap?.remap && isInsideRoot(remap.from, root)) {
    root = path.resolve(remap.to, path.relative(remap.from, root));
  }
  return { ...source, root };
}

function validateSources(sources: SourcePolicy[]): void {
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.has(source.id)) {
      throw new ConfigError(`Duplicate source id: ${source.id}`);
    }
    ids.add(source.id);
    if (source.kind === "l2" && source.strategy === "move") {
      throw new ConfigError(
        `Source ${source.id}: L2 sources must use copy, hardlink or index-only; move is not allowed`,
      );
    }
    if (source.kind === "l1" && source.strategy === "move" && source.maxDepth > 0) {
      throw new ConfigError(
        `Source ${source.id}: L1 move sources must use maxDepth: 0 until directory-level transactions exist; nested files cannot be moved individually without dismantling their folder`,
      );
    }
    for (const pattern of source.ignoreNamePatterns) {
      try {
        new RegExp(pattern);
      } catch (cause) {
        throw new ConfigError(`Invalid ignoreNamePatterns regex in source ${source.id}: ${pattern}`, undefined, {
          cause,
        });
      }
    }
  }
}

function validateRulePattern(ruleId: string, field: string, pattern: string): void {
  try {
    // Filename matching is case-insensitive, matching Windows semantics.
    new RegExp(pattern, "i");
  } catch (cause) {
    throw new ConfigError(
      `Rule ${ruleId}: invalid ${field} ${JSON.stringify(pattern)}`,
      undefined,
      { cause },
    );
  }
}

export function validateRules(rules: RulesFile, knownSourceIds?: readonly string[]): void {
  const ids = new Set<string>();
  const sourceIds = knownSourceIds ? new Set(knownSourceIds) : undefined;
  for (const rule of rules.rules) {
    if (ids.has(rule.id)) {
      throw new ConfigError(`Duplicate rule id: ${rule.id}`);
    }
    ids.add(rule.id);
    if (!isSafeRelativePath(rule.action.targetDir)) {
      throw new ConfigError(`Rule ${rule.id}: targetDir must be a safe relative path, got ${JSON.stringify(rule.action.targetDir)}`);
    }
    if (rule.match.namePattern) {
      validateRulePattern(rule.id, "namePattern", rule.match.namePattern);
    }
    for (const pattern of rule.match.excludeNamePatterns ?? []) {
      validateRulePattern(rule.id, "excludeNamePatterns", pattern);
    }
    if (
      rule.match.minSizeBytes !== undefined &&
      rule.match.maxSizeBytes !== undefined &&
      rule.match.minSizeBytes > rule.match.maxSizeBytes
    ) {
      throw new ConfigError(`Rule ${rule.id}: minSizeBytes is greater than maxSizeBytes`);
    }
    const matchedSources = rule.match.sourceIds ?? [];
    if (matchedSources.length > 0) {
      if (sourceIds) {
        for (const sourceId of matchedSources) {
          if (!sourceIds.has(sourceId)) {
            throw new ConfigError(
              `Rule ${rule.id}: sourceIds contains unknown source id ${JSON.stringify(sourceId)}`,
            );
          }
        }
      }
    }
    if (rule.action.renameTemplate) {
      const issues = renameTemplateIssues(rule.action.renameTemplate);
      if (issues.length > 0) {
        throw new ConfigError(`Rule ${rule.id}: ${issues.join("; ")}`);
      }
    }
  }
}

export interface LoadRulesOptions {
  /** When provided, sourceIds entries must refer to a configured source. */
  sourceIds?: readonly string[];
}

/** Reads one rules file and applies every validation the pipeline relies on. */
export function loadRulesFile(file: string, options: LoadRulesOptions = {}): RulesFile {
  const raw = parseYamlFile(file);
  const rules = parseWithSchema(RulesFileSchema, raw, file);
  validateRules(rules, options.sourceIds);
  return rules;
}

/** Reads `rules.proposed.yaml`; a missing file means "no proposals". */
export function loadProposedRulesFile(
  configDir: string,
  options: LoadRulesOptions = {},
): RulesFile & { file: string } {
  const file = path.join(configDir, "rules.proposed.yaml");
  if (!existsSync(file)) return { rules: [], file };
  return { ...loadRulesFile(file, options), file };
}

export interface ProposedRuleInput {
  id: string;
  description: string;
  /** Extension matchers, with or without a leading dot. */
  extensions?: string[];
  /** Case-insensitive filename regex. */
  namePattern?: string;
  /** MIME prefixes; `application/pdf` matches `application/pdf; charset=...`. */
  mimePrefixes?: string[];
  excludeNamePatterns?: string[];
  /** Source ids the rule is scoped to (L2 cache, download site, etc.). */
  sourceIds?: string[];
  minSizeBytes?: number;
  maxSizeBytes?: number;
  targetDir: string;
  category: string;
  strategy?: SourceStrategy;
  /** Deterministic rename template, for example `{date}_{name}`. */
  renameTemplate?: string;
  confidence?: number;
}

function validateProposedSize(field: string, value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError(`Proposed rule ${field} must be a non-negative integer`);
  }
}

/**
 * Writes a *proposal* to `rules.proposed.yaml`. It never edits the active
 * rules.yaml, so an L3 agent cannot silently change routing policy.
 *
 * Proposals may combine extensions, namePattern, excludeNamePatterns,
 * mimePrefixes, min/max size and sourceIds; at least one matcher is required.
 */
export async function appendProposedRule(
  configDir: string,
  input: ProposedRuleInput,
): Promise<{ file: string; rule: RuleConfig }> {
  if (!isSafeRelativePath(input.targetDir)) {
    throw new ConfigError(`Proposed rule targetDir must be a safe relative path: ${input.targetDir}`);
  }
  const normalizedExtensions = (input.extensions ?? [])
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
  const normalizedMimePrefixes = (input.mimePrefixes ?? [])
    .map((prefix) => prefix.trim().toLowerCase())
    .filter(Boolean);
  const normalizedSourceIds = (input.sourceIds ?? []).map((sourceId) => sourceId.trim()).filter(Boolean);
  const namePattern = input.namePattern?.trim();
  if (namePattern) {
    try {
      new RegExp(namePattern, "i");
    } catch (cause) {
      throw new ConfigError(`Proposed rule namePattern is not a valid regex: ${namePattern}`, undefined, {
        cause,
      });
    }
  }
  validateProposedSize("minSizeBytes", input.minSizeBytes);
  validateProposedSize("maxSizeBytes", input.maxSizeBytes);
  if (
    input.minSizeBytes !== undefined &&
    input.maxSizeBytes !== undefined &&
    input.minSizeBytes > input.maxSizeBytes
  ) {
    throw new ConfigError("Proposed rule minSizeBytes is greater than maxSizeBytes");
  }
  if (
    normalizedExtensions.length === 0 &&
    !namePattern &&
    normalizedMimePrefixes.length === 0 &&
    normalizedSourceIds.length === 0 &&
    input.minSizeBytes === undefined &&
    input.maxSizeBytes === undefined
  ) {
    throw new ConfigError(
      "A proposed rule needs at least one matcher: extensions, namePattern, mimePrefixes, sourceIds or a size range",
    );
  }
  const excludeNamePatterns = (input.excludeNamePatterns ?? []).map((pattern) => pattern.trim()).filter(Boolean);
  for (const pattern of excludeNamePatterns) {
    try {
      new RegExp(pattern, "i");
    } catch (cause) {
      throw new ConfigError(`Proposed rule excludeNamePatterns is not a valid regex: ${pattern}`, undefined, {
        cause,
      });
    }
  }
  const renameTemplate = input.renameTemplate?.trim();
  if (renameTemplate) {
    const issues = renameTemplateIssues(renameTemplate);
    if (issues.length > 0) {
      throw new ConfigError(`Proposed rule renameTemplate is invalid: ${issues.join("; ")}`);
    }
  }

  const match: {
    extensions?: string[];
    mimePrefixes?: string[];
    namePattern?: string;
    excludeNamePatterns?: string[];
    sourceIds?: string[];
    minSizeBytes?: number;
    maxSizeBytes?: number;
  } = {};
  if (normalizedExtensions.length > 0) match.extensions = normalizedExtensions;
  if (normalizedMimePrefixes.length > 0) match.mimePrefixes = normalizedMimePrefixes;
  if (namePattern) match.namePattern = namePattern;
  if (excludeNamePatterns.length > 0) match.excludeNamePatterns = excludeNamePatterns;
  if (normalizedSourceIds.length > 0) match.sourceIds = [...new Set(normalizedSourceIds)];
  if (input.minSizeBytes !== undefined) match.minSizeBytes = input.minSizeBytes;
  if (input.maxSizeBytes !== undefined) match.maxSizeBytes = input.maxSizeBytes;

  const rule = RuleConfigSchema.parse({
    id: input.id,
    description: input.description,
    enabled: true,
    match,
    action: {
      category: input.category,
      targetDir: input.targetDir,
      ...(input.strategy ? { strategy: input.strategy } : {}),
      ...(renameTemplate ? { renameTemplate } : {}),
      confidence: input.confidence ?? 0.8,
    },
  });

  const file = path.join(configDir, "rules.proposed.yaml");
  let existing: RulesFile = { rules: [] };
  if (existsSync(file)) {
    try {
      existing = RulesFileSchema.parse(parseYaml(await readFile(file, "utf8")));
      validateRules(existing);
    } catch (cause) {
      throw new ConfigError("Existing rules.proposed.yaml is invalid; refusing to overwrite it", file, { cause });
    }
  }

  if (existing.rules.some((entry) => entry.id === rule.id)) {
    throw new ConfigError(`A proposed rule with id ${rule.id} already exists`, file);
  }

  const next: RulesFile = { rules: [...existing.rules, rule] };
  await mkdir(configDir, { recursive: true });
  await writeFile(
    file,
    `# Proposed by the L3 agent. Test with \`pifv rules test\`, then merge with \`pifv rules promote\`.\n${stringifyYaml(next)}`,
    "utf8",
  );
  return { file, rule };
}

export interface MergeProposedRulesOptions {
  /** Promote only these ids; omit to promote every valid proposal. */
  ids?: string[];
  /** Validate and report without touching either file. */
  dryRun?: boolean;
  /** When provided, sourceIds entries must refer to a configured source. */
  sourceIds?: readonly string[];
}

export interface MergeProposedRulesResult {
  file: string;
  proposedFile: string;
  promoted: RuleConfig[];
  /** Proposals whose identical rule was already merged earlier. */
  alreadyActive: string[];
  remaining: RuleConfig[];
  dryRun: boolean;
}

function sameRule(left: RuleConfig, right: RuleConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Appends rules to YAML text without reserialising the whole file, so the
 * hand-written comments at the top of rules.yaml survive promotion.
 */
function appendRulesToYamlText(text: string, rules: RuleConfig[]): string {
  if (rules.length === 0) return text;
  const block = stringifyYaml({ rules }).trimEnd();
  const body = block.replace(/^rules:\s*\n/, "").trimEnd();
  const emptyRules = /^rules:\s*\[\s*\](?=\s*(?:#.*)?$)/m;
  if (emptyRules.test(text)) {
    return text.replace(emptyRules, `rules:\n${body}`);
  }
  if (!/^rules\s*:/m.test(text)) {
    throw new ConfigError("rules.yaml has no top-level 'rules:' key");
  }
  return `${text.replace(/\s+$/, "")}\n${body}\n`;
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Atomically merges selected proposals into rules.yaml, then removes them
 * from rules.proposed.yaml. The operation is idempotent: a proposal already
 * present in the active file with identical content is treated as promoted
 * and cleaned up.
 */
export async function mergeProposedRules(
  configDir: string,
  options: MergeProposedRulesOptions = {},
): Promise<MergeProposedRulesResult> {
  const activeFile = path.join(configDir, "rules.yaml");
  const proposed = loadProposedRulesFile(configDir, { sourceIds: options.sourceIds });
  const active = loadRulesFile(activeFile, { sourceIds: options.sourceIds });
  const activeById = new Map(active.rules.map((rule) => [rule.id, rule]));
  const proposedById = new Map(proposed.rules.map((rule) => [rule.id, rule]));

  const requested = options.ids ? [...new Set(options.ids)] : proposed.rules.map((rule) => rule.id);
  for (const id of requested) {
    if (!proposedById.has(id) && !activeById.has(id)) {
      throw new ConfigError(`No proposed or active rule with id ${id}`, proposed.file);
    }
  }
  const requestedSet = new Set(requested);

  const promoted: RuleConfig[] = [];
  const alreadyActive: string[] = [];
  const keep: RuleConfig[] = [];

  for (const rule of proposed.rules) {
    if (!requestedSet.has(rule.id)) {
      keep.push(rule);
      continue;
    }
    const existing = activeById.get(rule.id);
    if (!existing) {
      promoted.push(rule);
      continue;
    }
    if (!sameRule(existing, rule)) {
      throw new ConfigError(
        `Rule id ${rule.id} exists in rules.yaml with different content; resolve the proposal manually`,
        activeFile,
      );
    }
    alreadyActive.push(rule.id);
  }

  // An id that is active but no longer present in rules.proposed.yaml was
  // promoted by an earlier run. Treat it as a no-op so `promote --id` is
  // idempotent after a crash between the two file writes.
  for (const id of requested) {
    if (!proposedById.has(id) && activeById.has(id) && !alreadyActive.includes(id)) {
      alreadyActive.push(id);
    }
  }

  const result: MergeProposedRulesResult = {
    file: activeFile,
    proposedFile: proposed.file,
    promoted,
    alreadyActive,
    remaining: keep,
    dryRun: options.dryRun ?? false,
  };
  if (result.dryRun || (promoted.length === 0 && alreadyActive.length === 0)) return result;

  const merged: RulesFile = { rules: [...active.rules, ...promoted] };
  validateRules(merged, options.sourceIds);
  if (promoted.length > 0) {
    const mergedText = appendRulesToYamlText(await readFile(activeFile, "utf8"), promoted);
    // Reparse before the rename so a YAML/comment bug cannot corrupt the active
    // file even though the writer is atomic.
    parseWithSchema(RulesFileSchema, parseYaml(mergedText), activeFile);
    await writeFileAtomic(activeFile, mergedText);
  }
  if (keep.length !== proposed.rules.length) {
    await writeFileAtomic(
      proposed.file,
      `# Proposed rules not yet promoted. Run \`pifv rules test\`, then \`pifv rules promote\`.\n${stringifyYaml({ rules: keep })}`,
    );
  }

  return result;
}

export interface SandboxPaths {
  root: string;
  workspace: string;
  review: string;
  trash: string;
  inbox: string;
}

export function sandboxPaths(agent: AgentConfig): SandboxPaths {
  return {
    root: agent.sandbox.root,
    workspace: path.join(agent.sandbox.root, agent.sandbox.workspaceDir),
    review: path.join(agent.sandbox.root, agent.sandbox.reviewDir),
    trash: path.join(agent.sandbox.root, agent.sandbox.trashDir),
    inbox: path.join(agent.sandbox.root, "_Inbox_Test"),
  };
}
