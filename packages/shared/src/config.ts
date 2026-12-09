import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ZodError, z } from "zod";

import { adapterPreset } from "./adapter-presets.js";
import {
  AgentConfigSchema,
  DirectoryGovernanceSchema,
  LearningConfigSchema,
  PromptBudgetConfigSchema,
  RouterModeSchema,
  RuleConfigSchema,
  RulesFileSchema,
  SourcePolicySchema,
  SourcesFileSchema,
  WatcherConfigSchema,
  type AgentConfig,
  type ConcreteSourceStrategy,
  type DirectoryGovernanceConfig,
  type LearningConfig,
  type PiRouterConfig,
  type RuleConfig,
  type RulesFile,
  type RouterMode,
  type SourcePolicy,
  type SourcesFile,
  type WatcherConfig,
} from "./schemas.js";
import { isWorkspaceTargetDir } from "./learning.js";
import { isSafeRelativePath, isInsideRoot } from "./paths.js";
import { renameTemplateIssues } from "./rules.js";

export type ConfigErrorCode =
  | "CONFIG_ERROR"
  | "FORBIDDEN_CONFIG_FIELD"
  | "INVALID_CONFIG"
  | "NOT_FOUND"
  | "CONFLICT";

export class ConfigError extends Error {
  readonly file?: string;
  readonly code?: ConfigErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    file?: string,
    options?: { cause?: unknown; code?: ConfigErrorCode; details?: Record<string, unknown> },
  ) {
    super(file ? `${message} (${file})` : message, options);
    this.name = "ConfigError";
    this.file = file;
    if (options?.code) this.code = options.code;
    if (options?.details) this.details = options.details;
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

/** Expands leading `~/` and `%VAR%` references in configured filesystem paths. */
export function expandUserPath(value: string): string {
  const trimmed = value.trim();
  const home = os.homedir();
  const envExpanded = trimmed.replace(/%([^%]+)%/g, (full, name: string) => process.env[name] ?? full);
  if (envExpanded === "~") return home;
  if (envExpanded.startsWith("~/") || envExpanded.startsWith("~\\")) {
    return path.join(home, envExpanded.slice(2));
  }
  return envExpanded;
}

function resolveFrom(repoRoot: string, value: string): string {
  const expanded = expandUserPath(value);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(repoRoot, expanded);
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

function validateCacheGovernance(agent: AgentConfig): void {
  const cache = agent.cacheGovernance;
  validateSafeSubdir(cache.observationDir, "cacheGovernance.observationDir");
  for (const [field, patterns] of [
    ["protectedNamePatterns", cache.protectedNamePatterns],
    ["protectedPathPatterns", cache.protectedPathPatterns],
  ] as const) {
    for (const pattern of patterns) {
      try {
        new RegExp(pattern, "i");
      } catch (cause) {
        throw new ConfigError(
          `cacheGovernance.${field} contains an invalid regex: ${JSON.stringify(pattern)}`,
          undefined,
          { cause },
        );
      }
    }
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
    workspaceDir: agent.sandbox.workspaceDir,
  });

  validateSafeSubdir(agent.sandbox.workspaceDir, "sandbox.workspaceDir");
  validateSafeSubdir(agent.sandbox.reviewDir, "sandbox.reviewDir");
  validateSafeSubdir(agent.sandbox.trashDir, "sandbox.trashDir");
  validateDirectoryGovernance(agent);
  validateCacheGovernance(agent);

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

  const sourceCacheDefaults = {
    bloatWarnThresholdMb: Math.max(1, Math.round(agent.cacheGovernance.bloatThresholdBytes / (1024 * 1024))),
    coldCacheDays: agent.cacheGovernance.coldAfterDays,
    softDeleteObservationDays: agent.cacheGovernance.observationDays,
  };
  const resolvedSources: SourcesFile = {
    sources: sources.sources.map((source) => {
      const resolved = resolveSource(repoRoot, source, {
        from: originalRoot,
        to: root,
        remap: Boolean(overrideRoot),
      });
      return resolved.cacheGovernance
        ? resolved
        : { ...resolved, cacheGovernance: sourceCacheDefaults };
    }),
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

export function validateSources(sources: SourcePolicy[]): void {
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.has(source.id)) {
      throw new ConfigError(`Duplicate source id: ${source.id}`);
    }
    ids.add(source.id);
    if (source.kind === "l2" && source.strategy === "move") {
      throw new ConfigError(
        `Source ${source.id}: L2 sources must use copy, hardlink, index-only or lifecycle-archive; move is not allowed`,
      );
    }
    const preset = adapterPreset(source.adapter);
    if (preset?.forcedStrategy && source.strategy !== preset.forcedStrategy) {
      throw new ConfigError(
        `Source ${source.id}: adapter "${source.adapter}" forces strategy "${preset.forcedStrategy}" (got "${source.strategy}")`,
      );
    }
    if (source.adapter === "cache-store" && source.role !== "cache") {
      throw new ConfigError(
        `Source ${source.id}: cache-store sources are audit-only and must use role "cache" (got "${source.role}")`,
      );
    }
    if (source.adapter === "knowledge-vault" && source.role === "cache") {
      throw new ConfigError(
        `Source ${source.id}: knowledge-vault sources are indexed in place, not treated as disposable cache; use role "asset" or "mixed"`,
      );
    }
    if (source.kind === "l1" && source.role !== "asset") {
      throw new ConfigError(
        `Source ${source.id}: L1 inboxes are asset sources; role must be "asset" (got "${source.role}")`,
      );
    }
    if (source.kind === "l1" && source.strategy === "lifecycle-archive") {
      throw new ConfigError(
        `Source ${source.id}: lifecycle-archive is an L2 cache policy; use copy or index-only for an L1 inbox`,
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
    for (const pattern of source.includeNamePatterns ?? []) {
      try {
        new RegExp(pattern, "i");
      } catch (cause) {
        throw new ConfigError(`Invalid includeNamePatterns regex in source ${source.id}: ${pattern}`, undefined, {
          cause,
        });
      }
    }
    for (const pattern of source.ignorePathPatterns ?? []) {
      try {
        new RegExp(pattern, "i");
      } catch (cause) {
        throw new ConfigError(`Invalid ignorePathPatterns regex in source ${source.id}: ${pattern}`, undefined, {
          cause,
        });
      }
    }
    if (
      source.minSizeBytes !== undefined &&
      source.maxSizeBytes !== undefined &&
      source.minSizeBytes > source.maxSizeBytes
    ) {
      throw new ConfigError(`Source ${source.id}: minSizeBytes is greater than maxSizeBytes`);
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

export interface ValidateRulesOptions {
  sourceIds?: readonly string[];
  workspaceDir?: string;
}

export function validateRules(
  rules: RulesFile,
  sourceIdsOrOptions?: readonly string[] | ValidateRulesOptions,
): void {
  const options: ValidateRulesOptions =
    sourceIdsOrOptions === undefined
      ? {}
      : Array.isArray(sourceIdsOrOptions)
        ? { sourceIds: sourceIdsOrOptions as readonly string[] }
        : (sourceIdsOrOptions as ValidateRulesOptions);
  const knownSourceIds = options.sourceIds;
  const workspaceDir = options.workspaceDir ?? "Workspace";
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
    if (!isWorkspaceTargetDir(rule.action.targetDir, workspaceDir)) {
      throw new ConfigError(
        `Rule ${rule.id}: targetDir must live under ${workspaceDir}/..., got ${JSON.stringify(rule.action.targetDir)}`,
      );
    }
    if (rule.match.namePattern) {
      validateRulePattern(rule.id, "namePattern", rule.match.namePattern);
    }
    for (const pattern of rule.match.excludeNamePatterns ?? []) {
      validateRulePattern(rule.id, "excludeNamePatterns", pattern);
    }
    if (rule.match.contentPattern) {
      validateRulePattern(rule.id, "contentPattern", rule.match.contentPattern);
    }
    for (const pattern of rule.match.excludeContentPatterns ?? []) {
      validateRulePattern(rule.id, "excludeContentPatterns", pattern);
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
  /** Configured workspace directory name (defaults to "Workspace"). */
  workspaceDir?: string;
}

/** Reads one rules file and applies every validation the pipeline relies on. */
export function loadRulesFile(file: string, options: LoadRulesOptions = {}): RulesFile {
  const raw = parseYamlFile(file);
  const rules = parseWithSchema(RulesFileSchema, raw, file);
  validateRules(rules, {
    ...(options.sourceIds ? { sourceIds: options.sourceIds } : {}),
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
  });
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
  /** Higher priority evaluates earlier; defaults to 0 (YAML order). */
  priority?: number;
  /** Extension matchers, with or without a leading dot. */
  extensions?: string[];
  /** Case-insensitive filename regex. */
  namePattern?: string;
  /** MIME prefixes; `application/pdf` matches `application/pdf; charset=...`. */
  mimePrefixes?: string[];
  excludeNamePatterns?: string[];
  /** Source ids the rule is scoped to (L2 cache, download site, etc.). */
  sourceIds?: string[];
  /** Tier-1.5 archive entry patterns (e.g. `package.json`, `pyproject.toml`). */
  archiveEntries?: string[];
  /** Tier-1.5 content regex matched against extracted preview text. */
  contentPattern?: string;
  excludeContentPatterns?: string[];
  minSizeBytes?: number;
  maxSizeBytes?: number;
  targetDir: string;
  category: string;
  strategy?: ConcreteSourceStrategy;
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
  if (!isSafeRelativePath(input.targetDir) || !isWorkspaceTargetDir(input.targetDir)) {
    throw new ConfigError(`Proposed rule targetDir must live under Workspace/: ${input.targetDir}`);
  }
  const normalizedExtensions = (input.extensions ?? [])
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
  const normalizedMimePrefixes = (input.mimePrefixes ?? [])
    .map((prefix) => prefix.trim().toLowerCase())
    .filter(Boolean);
  const normalizedSourceIds = (input.sourceIds ?? []).map((sourceId) => sourceId.trim()).filter(Boolean);
  const normalizedArchiveEntries = (input.archiveEntries ?? []).map((entry) => entry.trim()).filter(Boolean);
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
  const contentPattern = input.contentPattern?.trim();
  if (contentPattern) {
    try {
      new RegExp(contentPattern, "i");
    } catch (cause) {
      throw new ConfigError(`Proposed rule contentPattern is not a valid regex: ${contentPattern}`, undefined, {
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
    normalizedArchiveEntries.length === 0 &&
    !contentPattern &&
    input.minSizeBytes === undefined &&
    input.maxSizeBytes === undefined
  ) {
    throw new ConfigError(
      "A proposed rule needs at least one matcher: extensions, namePattern, mimePrefixes, sourceIds, archiveEntries, contentPattern or a size range",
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
  const excludeContentPatterns = (input.excludeContentPatterns ?? []).map((pattern) => pattern.trim()).filter(Boolean);
  for (const pattern of excludeContentPatterns) {
    try {
      new RegExp(pattern, "i");
    } catch (cause) {
      throw new ConfigError(`Proposed rule excludeContentPatterns is not a valid regex: ${pattern}`, undefined, {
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
    archiveEntries?: string[];
    contentPattern?: string;
    excludeContentPatterns?: string[];
    minSizeBytes?: number;
    maxSizeBytes?: number;
  } = {};
  if (normalizedExtensions.length > 0) match.extensions = normalizedExtensions;
  if (normalizedMimePrefixes.length > 0) match.mimePrefixes = normalizedMimePrefixes;
  if (namePattern) match.namePattern = namePattern;
  if (excludeNamePatterns.length > 0) match.excludeNamePatterns = excludeNamePatterns;
  if (normalizedSourceIds.length > 0) match.sourceIds = [...new Set(normalizedSourceIds)];
  if (normalizedArchiveEntries.length > 0) match.archiveEntries = [...new Set(normalizedArchiveEntries)];
  if (contentPattern) match.contentPattern = contentPattern;
  if (excludeContentPatterns.length > 0) match.excludeContentPatterns = excludeContentPatterns;
  if (input.minSizeBytes !== undefined) match.minSizeBytes = input.minSizeBytes;
  if (input.maxSizeBytes !== undefined) match.maxSizeBytes = input.maxSizeBytes;

  const rule = RuleConfigSchema.parse({
    id: input.id,
    description: input.description,
    enabled: true,
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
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
  /** Insertion position inside rules.yaml; defaults to "append". */
  position?: "append" | "prepend";
  /** Insert before a specific existing active rule id in rules.yaml. */
  beforeRuleId?: string;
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
 * Inserts rules into YAML text without reserialising the whole file, so the
 * hand-written comments at the top of rules.yaml survive promotion.
 */
function insertRulesIntoYamlText(
  text: string,
  rules: RuleConfig[],
  options: { position?: "append" | "prepend"; beforeRuleId?: string } = {},
): string {
  if (rules.length === 0) return text;
  const block = stringifyYaml({ rules }).trimEnd();
  const body = block.replace(/^rules:\s*\n/, "").trimEnd();
  const emptyRules = /^rules:\s*\[\s*\](?=\s*(?:#.*)?$)/m;
  if (emptyRules.test(text)) {
    return text.replace(emptyRules, `rules:\n${body}`);
  }
  const rulesHeader = /^rules\s*:.*(?:\r?\n|$)/m;
  const headerMatch = rulesHeader.exec(text);
  if (!headerMatch) {
    throw new ConfigError("rules.yaml has no top-level 'rules:' key");
  }
  if (options.beforeRuleId) {
    const escaped = options.beforeRuleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const targetRule = new RegExp(`^([ \\t]*-\\s+id:\\s*['"]?${escaped}['"]?\\b)`, "m");
    const match = targetRule.exec(text);
    if (match && match.index !== undefined) {
      return `${text.slice(0, match.index)}${body}\n${text.slice(match.index)}`;
    }
  }
  if (options.position === "prepend") {
    const insertAt = headerMatch.index + headerMatch[0].length;
    return `${text.slice(0, insertAt)}${body}\n${text.slice(insertAt)}`;
  }
  return `${text.replace(/\s+$/, "")}\n${body}\n`;
}

export async function writeFileAtomic(
  file: string,
  content: string,
  verify?: (readBack: string) => void,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    const readBack = await readFile(temporary, "utf8");
    if (readBack !== content) {
      throw new ConfigError("Atomic write verification failed: content mismatch after write", file, {
        code: "CONFIG_ERROR",
      });
    }
    verify?.(readBack);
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

  const insertIndex = options.beforeRuleId
    ? active.rules.findIndex((rule) => rule.id === options.beforeRuleId)
    : -1;
  const mergedRules =
    insertIndex >= 0
      ? [...active.rules.slice(0, insertIndex), ...promoted, ...active.rules.slice(insertIndex)]
      : options.position === "prepend"
        ? [...promoted, ...active.rules]
        : [...active.rules, ...promoted];
  const merged: RulesFile = { rules: mergedRules };
  validateRules(merged, options.sourceIds);
  if (promoted.length > 0) {
    const mergedText = insertRulesIntoYamlText(await readFile(activeFile, "utf8"), promoted, {
      ...(options.position ? { position: options.position } : {}),
      ...(options.beforeRuleId ? { beforeRuleId: options.beforeRuleId } : {}),
    });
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

// ---------------------------------------------------------------------------
// Safe atomic configuration writers
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergePartialRecord(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete next[key];
      continue;
    }
    if (isPlainRecord(value) && isPlainRecord(next[key])) {
      next[key] = mergePartialRecord(next[key], value);
    } else {
      next[key] = value;
    }
  }
  return next;
}

function leadingYamlComments(text: string): string {
  const lines = text.split(/\r?\n/);
  const commentLines: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      commentLines.push(line);
      continue;
    }
    break;
  }
  while (commentLines.length > 0 && commentLines[commentLines.length - 1]?.trim() === "") {
    commentLines.pop();
  }
  return commentLines.length > 0 ? `${commentLines.join("\n")}\n\n` : "";
}

function readRuleValidationContext(configDir: string): ValidateRulesOptions {
  const result: ValidateRulesOptions = {};
  const sourcesFile = path.join(configDir, "sources.yaml");
  if (existsSync(sourcesFile)) {
    const raw = parseYamlFile(sourcesFile);
    const parsed = parseWithSchema(SourcesFileSchema, raw, sourcesFile);
    result.sourceIds = parsed.sources.map((source) => source.id);
  }
  const agentFile = path.join(configDir, "agent.yaml");
  if (existsSync(agentFile)) {
    const raw = parseYamlFile(agentFile);
    const parsed = parseWithSchema(AgentConfigSchema, raw, agentFile);
    result.workspaceDir = parsed.sandbox.workspaceDir;
  }
  return result;
}

export interface AgentSafeConfigPatch {
  dryRun?: boolean;
  confidenceThreshold?: number;
  directoryGovernance?: Partial<DirectoryGovernanceConfig>;
  watcher?: Partial<WatcherConfig>;
  learning?: Partial<LearningConfig>;
  router?: {
    mode?: RouterMode;
    pi?: Partial<Omit<PiRouterConfig, "command" | "args">> & {
      provider?: string | null;
      model?: string | null;
      contendedTimeoutMs?: number | null;
      resetSessionPerFile?: boolean | null;
      tools?: boolean | null;
      maxToolCalls?: number | null;
      hardMaxToolCalls?: number | null;
      promptBudget?: NonNullable<PiRouterConfig["promptBudget"]> | null;
      concurrency?: number | null;
      images?: boolean | null;
    };
  };
}

const SAFE_AGENT_TOP_LEVEL_KEYS = new Set([
  "dryRun",
  "confidenceThreshold",
  "directoryGovernance",
  "watcher",
  "learning",
  "router",
]);

export const PROTECTED_CONFIG_FIELDS = [
  "sandbox.root",
  "sandbox.allowedRoots",
  "sandbox.workspaceDir",
  "sandbox.reviewDir",
  "sandbox.trashDir",
  "database.path",
  "database.driver",
  "extraction.enabled",
  "extraction.command",
  "extraction.pythonCommand",
  "extraction.projectDir",
  "extraction.timeoutMs",
  "extraction.maxPreviewChars",
  "extraction.concurrency",
  "router.pi.command",
  "router.pi.args",
  "cacheGovernance",
] as const;

const PROTECTED_CONFIG_FIELD_SET = new Set<string>(PROTECTED_CONFIG_FIELDS);

const PROTECTED_AGENT_TOP_LEVEL_KEYS = new Set([
  "sandbox",
  "database",
  "extraction",
  "cacheGovernance",
]);

const SAFE_ROUTER_KEYS = new Set(["mode", "pi"]);
const PROTECTED_PI_KEYS = new Set(["command", "args"]);

const AgentSafePatchValidationSchema = z
  .object({
    dryRun: z.boolean().optional(),
    confidenceThreshold: z.number().min(0).max(1).optional(),
    directoryGovernance: DirectoryGovernanceSchema.unwrap().partial().strict().optional(),
    watcher: WatcherConfigSchema.unwrap().partial().strict().optional(),
    learning: LearningConfigSchema.unwrap().partial().strict().optional(),
    router: z
      .object({
        mode: RouterModeSchema.optional(),
        pi: z
          .object({
            provider: z.string().min(1).nullable().optional(),
            model: z.string().min(1).nullable().optional(),
            timeoutMs: z.number().int().min(1_000).optional(),
            contendedTimeoutMs: z.number().int().min(1_000).max(600_000).nullable().optional(),
            resetSessionPerFile: z.boolean().nullable().optional(),
            tools: z.boolean().nullable().optional(),
            maxToolCalls: z.number().int().min(1).max(30).nullable().optional(),
            hardMaxToolCalls: z.number().int().min(2).max(50).nullable().optional(),
            promptBudget: PromptBudgetConfigSchema.unwrap().nullable().optional(),
            concurrency: z.number().int().min(1).max(8).nullable().optional(),
            images: z.boolean().nullable().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function assertSafeAgentPatchShape(patch: unknown, file: string): AgentSafeConfigPatch {
  if (!isPlainRecord(patch)) {
    throw new ConfigError("Agent config patch must be a plain object", file, {
      code: "INVALID_CONFIG",
    });
  }

  for (const key of Object.keys(patch)) {
    if (PROTECTED_AGENT_TOP_LEVEL_KEYS.has(key) || PROTECTED_CONFIG_FIELD_SET.has(key)) {
      const value = patch[key];
      const subKeys = isPlainRecord(value) ? Object.keys(value) : [];
      const detailField = subKeys.length > 0 ? `${key}.${subKeys[0]}` : key;
      throw new ConfigError(
        `Protected configuration field "${detailField}" cannot be modified via safe config update`,
        file,
        { code: "FORBIDDEN_CONFIG_FIELD", details: { field: detailField } },
      );
    }
    if (!SAFE_AGENT_TOP_LEVEL_KEYS.has(key)) {
      throw new ConfigError(`Unknown or disallowed configuration field: ${key}`, file, {
        code: "INVALID_CONFIG",
        details: { field: key },
      });
    }
  }

  if ("router" in patch && patch.router !== undefined) {
    if (!isPlainRecord(patch.router)) {
      throw new ConfigError("router must be an object", file, { code: "INVALID_CONFIG" });
    }
    for (const key of Object.keys(patch.router)) {
      if (!SAFE_ROUTER_KEYS.has(key)) {
        throw new ConfigError(`Unknown router configuration field: router.${key}`, file, {
          code: "INVALID_CONFIG",
          details: { field: `router.${key}` },
        });
      }
    }
    if ("pi" in patch.router && patch.router.pi !== undefined) {
      if (!isPlainRecord(patch.router.pi)) {
        throw new ConfigError("router.pi must be an object", file, { code: "INVALID_CONFIG" });
      }
      for (const key of Object.keys(patch.router.pi)) {
        if (PROTECTED_PI_KEYS.has(key)) {
          throw new ConfigError(
            `Protected configuration field "router.pi.${key}" cannot be modified via safe config update`,
            file,
            { code: "FORBIDDEN_CONFIG_FIELD", details: { field: `router.pi.${key}` } },
          );
        }
      }
    }
  }

  return parseWithSchema(AgentSafePatchValidationSchema, patch, file) as AgentSafeConfigPatch;
}

/**
 * Updates only safe operational fields in `agent.yaml` (`dryRun`,
 * `confidenceThreshold`, `directoryGovernance`, `watcher`, `learning`,
 * `router.mode`, and safe `router.pi` fields), rejecting any protected field
 * (`sandbox`, `database`, `extraction`, `cacheGovernance`, `router.pi.command`,
 * `router.pi.args`) with `ConfigError` (`FORBIDDEN_CONFIG_FIELD`).
 */
export async function updateAgentSafeConfig(
  configDir: string,
  patch: unknown,
): Promise<{ file: string; agent: AgentConfig }> {
  const file = path.join(configDir, "agent.yaml");
  const validatedPatch = assertSafeAgentPatchShape(patch, file);
  const raw = parseYamlFile(file);
  if (!isPlainRecord(raw)) {
    throw new ConfigError("Existing agent.yaml must be a YAML mapping", file, {
      code: "INVALID_CONFIG",
    });
  }
  parseWithSchema(AgentConfigSchema, raw, file);

  const mergedRaw = mergePartialRecord(raw, validatedPatch as Record<string, unknown>);
  const validated = parseWithSchema(AgentConfigSchema, mergedRaw, file);
  validateSafeSubdir(validated.sandbox.workspaceDir, "sandbox.workspaceDir");
  validateSafeSubdir(validated.sandbox.reviewDir, "sandbox.reviewDir");
  validateSafeSubdir(validated.sandbox.trashDir, "sandbox.trashDir");
  validateDirectoryGovernance(validated);
  validateCacheGovernance(validated);

  const existingText = await readFile(file, "utf8");
  const header = leadingYamlComments(existingText);
  const yamlText = `${header}${stringifyYaml(mergedRaw)}`;

  const verify = (text: string): void => {
    const reparsed = parseWithSchema(AgentConfigSchema, parseYaml(text), file);
    validateSafeSubdir(reparsed.sandbox.workspaceDir, "sandbox.workspaceDir");
    validateSafeSubdir(reparsed.sandbox.reviewDir, "sandbox.reviewDir");
    validateSafeSubdir(reparsed.sandbox.trashDir, "sandbox.trashDir");
    validateDirectoryGovernance(reparsed);
    validateCacheGovernance(reparsed);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  return { file, agent: validated };
}

function readRawSourcesArray(file: string): { rawEntries: Record<string, unknown>[]; header: string } {
  if (!existsSync(file)) {
    return { rawEntries: [], header: "" };
  }
  const text = requireRead(file);
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(text);
  } catch (cause) {
    throw new ConfigError("Invalid YAML", file, { cause, code: "INVALID_CONFIG" });
  }
  const parsedFile = parseWithSchema(SourcesFileSchema, parsedYaml, file);
  validateSources(parsedFile.sources);
  const rawRoot = parsedYaml as { sources: unknown[] };
  return {
    rawEntries: rawRoot.sources.map((entry) => (isPlainRecord(entry) ? entry : {})),
    header: leadingYamlComments(text),
  };
}

/**
 * Validates and atomically inserts or replaces one source entry in `sources.yaml`.
 */
export async function upsertSourceConfig(
  configDir: string,
  sourceInput: unknown,
): Promise<{ file: string; source: SourcePolicy; sources: SourcePolicy[]; created: boolean }> {
  const file = path.join(configDir, "sources.yaml");
  if (!isPlainRecord(sourceInput)) {
    throw new ConfigError("Source config must be an object", file, { code: "INVALID_CONFIG" });
  }
  const parsedSource = parseWithSchema(SourcePolicySchema, sourceInput, file);
  const { rawEntries, header } = readRawSourcesArray(file);

  const existingIndex = rawEntries.findIndex((entry) => entry.id === parsedSource.id);
  const created = existingIndex < 0;
  const nextRawEntries = [...rawEntries];
  if (created) {
    nextRawEntries.push(sourceInput);
  } else {
    nextRawEntries[existingIndex] = sourceInput;
  }

  const nextCandidate = parseWithSchema(SourcesFileSchema, { sources: nextRawEntries }, file);
  validateSources(nextCandidate.sources);

  const yamlText = `${header}${stringifyYaml({ sources: nextRawEntries })}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(SourcesFileSchema, parseYaml(text), file);
    validateSources(reparsed.sources);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  return {
    file,
    source: nextCandidate.sources.find((entry) => entry.id === parsedSource.id) ?? parsedSource,
    sources: nextCandidate.sources,
    created,
  };
}

/**
 * Validates and atomically updates an existing source entry in `sources.yaml`.
 */
export async function updateSourceConfig(
  configDir: string,
  sourceId: string,
  patch: unknown,
): Promise<{ file: string; source: SourcePolicy; sources: SourcePolicy[] }> {
  const file = path.join(configDir, "sources.yaml");
  if (!existsSync(file)) {
    throw new ConfigError("sources.yaml does not exist", file, { code: "NOT_FOUND" });
  }
  if (!isPlainRecord(patch)) {
    throw new ConfigError("Source update patch must be an object", file, {
      code: "INVALID_CONFIG",
    });
  }
  if ("id" in patch && patch.id !== undefined && patch.id !== sourceId) {
    throw new ConfigError(`Cannot rename source id ${sourceId} to ${String(patch.id)}`, file, {
      code: "INVALID_CONFIG",
    });
  }

  const { rawEntries, header } = readRawSourcesArray(file);
  const existingIndex = rawEntries.findIndex((entry) => entry.id === sourceId);
  if (existingIndex < 0) {
    throw new ConfigError(`Source not found: ${sourceId}`, file, { code: "NOT_FOUND" });
  }

  const mergedEntry = mergePartialRecord(rawEntries[existingIndex]!, patch);
  mergedEntry.id = sourceId;
  const nextRawEntries = [...rawEntries];
  nextRawEntries[existingIndex] = mergedEntry;

  const nextCandidate = parseWithSchema(SourcesFileSchema, { sources: nextRawEntries }, file);
  validateSources(nextCandidate.sources);

  const yamlText = `${header}${stringifyYaml({ sources: nextRawEntries })}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(SourcesFileSchema, parseYaml(text), file);
    validateSources(reparsed.sources);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  const updated = nextCandidate.sources[existingIndex]!;
  return { file, source: updated, sources: nextCandidate.sources };
}

export interface ActiveRulePatch {
  description?: string | null;
  enabled?: boolean;
  priority?: number | null;
  match?: Record<string, unknown>;
  action?: Record<string, unknown>;
}

/**
 * Edits or toggles an existing rule in `rules.yaml` after full schema and
 * business validation, writing atomically via temp file + read-back + rename.
 */
export async function updateActiveRule(
  configDir: string,
  ruleId: string,
  patch: unknown,
  options: LoadRulesOptions = {},
): Promise<{ file: string; rule: RuleConfig; rules: RuleConfig[] }> {
  const file = path.join(configDir, "rules.yaml");
  if (!existsSync(file)) {
    throw new ConfigError("rules.yaml does not exist", file, { code: "NOT_FOUND" });
  }
  if (!isPlainRecord(patch)) {
    throw new ConfigError("Rule update patch must be an object", file, { code: "INVALID_CONFIG" });
  }
  if ("id" in patch && patch.id !== undefined && patch.id !== ruleId) {
    throw new ConfigError(`Cannot rename rule id ${ruleId} to ${String(patch.id)}`, file, {
      code: "INVALID_CONFIG",
    });
  }
  for (const key of Object.keys(patch)) {
    if (!["id", "description", "enabled", "priority", "match", "action"].includes(key)) {
      throw new ConfigError(`Unknown rule field: ${key}`, file, { code: "INVALID_CONFIG" });
    }
  }

  const contextDefaults = readRuleValidationContext(configDir);
  const validationOptions: ValidateRulesOptions = {
    ...(options.sourceIds ?? contextDefaults.sourceIds
      ? { sourceIds: options.sourceIds ?? contextDefaults.sourceIds }
      : {}),
    ...(options.workspaceDir ?? contextDefaults.workspaceDir
      ? { workspaceDir: options.workspaceDir ?? contextDefaults.workspaceDir }
      : {}),
  };

  const existingText = await readFile(file, "utf8");
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(existingText);
  } catch (cause) {
    throw new ConfigError("Invalid YAML", file, { cause, code: "INVALID_CONFIG" });
  }
  const existingFile = parseWithSchema(RulesFileSchema, parsedYaml, file);
  validateRules(existingFile, validationOptions);

  const rawRules = (parsedYaml as { rules: unknown[] }).rules.map((entry) =>
    isPlainRecord(entry) ? entry : {},
  );
  const index = rawRules.findIndex((entry) => entry.id === ruleId);
  if (index < 0) {
    throw new ConfigError(`Rule not found: ${ruleId}`, file, { code: "NOT_FOUND" });
  }

  const mergedRuleRaw = mergePartialRecord(rawRules[index]!, patch);
  mergedRuleRaw.id = ruleId;
  parseWithSchema(RuleConfigSchema, mergedRuleRaw, file);

  const nextRawRules = [...rawRules];
  nextRawRules[index] = mergedRuleRaw;
  const nextValidated = parseWithSchema(RulesFileSchema, { rules: nextRawRules }, file);
  validateRules(nextValidated, validationOptions);

  const header = leadingYamlComments(existingText);
  const yamlText = `${header}${stringifyYaml({ rules: nextRawRules })}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(RulesFileSchema, parseYaml(text), file);
    validateRules(reparsed, validationOptions);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  return { file, rule: nextValidated.rules[index]!, rules: nextValidated.rules };
}

/**
 * Removes a proposed rule from `rules.proposed.yaml` atomically.
 */
export async function deleteProposedRule(
  configDir: string,
  ruleId: string,
  options: LoadRulesOptions = {},
): Promise<{ file: string; deleted: RuleConfig; remaining: RuleConfig[] }> {
  const file = path.join(configDir, "rules.proposed.yaml");
  if (!existsSync(file)) {
    throw new ConfigError(`Proposed rule not found: ${ruleId}`, file, { code: "NOT_FOUND" });
  }
  const contextDefaults = readRuleValidationContext(configDir);
  const validationOptions: ValidateRulesOptions = {
    ...(options.sourceIds ?? contextDefaults.sourceIds
      ? { sourceIds: options.sourceIds ?? contextDefaults.sourceIds }
      : {}),
    ...(options.workspaceDir ?? contextDefaults.workspaceDir
      ? { workspaceDir: options.workspaceDir ?? contextDefaults.workspaceDir }
      : {}),
  };

  const existing = loadRulesFile(file, validationOptions);
  const deleted = existing.rules.find((rule) => rule.id === ruleId);
  if (!deleted) {
    throw new ConfigError(`Proposed rule not found: ${ruleId}`, file, { code: "NOT_FOUND" });
  }

  const remaining = existing.rules.filter((rule) => rule.id !== ruleId);
  const nextFile: RulesFile = { rules: remaining };
  validateRules(nextFile, validationOptions);

  const yamlText = `# Proposed rules not yet promoted. Run \`pifv rules test\`, then \`pifv rules promote\`.\n${stringifyYaml(nextFile)}`;
  const verify = (text: string): void => {
    const reparsed = parseWithSchema(RulesFileSchema, parseYaml(text), file);
    validateRules(reparsed, validationOptions);
  };
  verify(yamlText);
  await writeFileAtomic(file, yamlText, verify);

  return { file, deleted, remaining };
}

/**
 * Validates and atomically writes `taxonomy.md`.
 */
export async function writeTaxonomyFile(
  configDir: string,
  content: string,
): Promise<{ file: string; content: string; bytes: number }> {
  const file = path.join(configDir, "taxonomy.md");
  if (typeof content !== "string" || content.includes("\0") || content.trim().length === 0) {
    throw new ConfigError("Taxonomy content must be a non-empty UTF-8 string", file, {
      code: "INVALID_CONFIG",
    });
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > 1_048_576) {
    throw new ConfigError("Taxonomy content exceeds 1 MiB limit", file, {
      code: "INVALID_CONFIG",
    });
  }
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  await writeFileAtomic(file, normalized);
  return { file, content: normalized, bytes: Buffer.byteLength(normalized, "utf8") };
}
