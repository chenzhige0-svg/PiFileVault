import path from "node:path";

import type {
  ProjectLibraryCategory,
  ProjectLibraryRule,
  ProjectLibraryRules,
  ProjectLibraryRulesInput,
  ProjectLibraryVerdict,
} from "@pifv/api-contract";
import { isSafeRelativePath, toPosixPath } from "@pifv/shared";

import { ServerError } from "./errors.js";

export const LIBRARY_RULE_STORE = ".pifv-libraries";

const SKIP_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".nuxt",
  ".cache",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
  ".idea",
  ".vs",
  ".vscode",
  "__pycache__",
  "node_modules",
  "bower_components",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  "venv",
  ".venv",
  "bin",
  "obj",
]);

const SECRET_NAME_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /^id_rsa(?:\.|$)/i,
  /^id_ed25519(?:\.|$)/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
];

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;

export interface RuleEvaluation {
  verdict: ProjectLibraryVerdict;
  matchedRules: string[];
  reason: string;
  categoryId?: string;
  targetDir?: string;
  targetPath?: string;
}

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new ServerError(400, "LIBRARY_RULES_INVALID", message, details);
}

export function isIgnoredSegment(segment: string): boolean {
  return SKIP_SEGMENTS.has(segment.toLowerCase());
}

export function normalizeExtension(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const withoutStar = trimmed.startsWith("*") ? trimmed.slice(1) : trimmed;
  const value = withoutStar.startsWith(".") ? withoutStar : `.${withoutStar}`;
  if (!/^\.[a-z0-9][a-z0-9._+-]{0,20}$/.test(value)) {
    invalid(`Invalid extension condition: ${raw}`);
  }
  return value;
}

function normalizeGlob(raw: string, label: string, basenameOnly: boolean): string {
  const value = toPosixPath(raw.trim()).replace(/^\.\//, "");
  if (
    !value ||
    value.includes("\0") ||
    value.startsWith("/") ||
    /^[a-z]:/i.test(value) ||
    value.split("/").some((segment) => segment === "..")
  ) {
    invalid(`Invalid ${label}: ${raw}`);
  }
  if (basenameOnly && value.includes("/")) {
    invalid(`${label} must match a basename, not a path: ${raw}`);
  }
  if (value.length > 300) invalid(`${label} is too long: ${raw}`);
  return value;
}

function normalizeCategory(category: ProjectLibraryCategory): ProjectLibraryCategory {
  const targetDir = toPosixPath(category.targetDir.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    !isSafeRelativePath(targetDir) ||
    targetDir.split("/")[0] === LIBRARY_RULE_STORE ||
    targetDir.split("/").some((segment) => WINDOWS_RESERVED.test(segment) || /[. ]$/.test(segment))
  ) {
    invalid(`Invalid category targetDir: ${category.targetDir}`, { categoryId: category.id });
  }
  return {
    id: category.id.trim(),
    label: category.label.trim(),
    ...(category.description ? { description: category.description } : {}),
    targetDir,
  };
}

/** Validates and normalizes model/user supplied rules. Never touches disk. */
export function normalizeRulesInput(input: ProjectLibraryRulesInput): ProjectLibraryRulesInput {
  if (input.rules.length === 0) invalid("At least one include rule is required");
  if (!input.rules.some((rule) => rule.effect === "include")) {
    invalid("At least one include rule is required");
  }
  const categories = input.categories.map(normalizeCategory);
  const categoryIds = new Set<string>();
  for (const category of categories) {
    if (categoryIds.has(category.id)) invalid(`Duplicate category id: ${category.id}`);
    categoryIds.add(category.id);
  }
  if (!categoryIds.has(input.defaultCategory)) {
    invalid(`defaultCategory is not defined: ${input.defaultCategory}`);
  }

  const ruleIds = new Set<string>();
  const rules: ProjectLibraryRule[] = input.rules.map((rule) => {
    const id = rule.id.trim();
    if (ruleIds.has(id)) invalid(`Duplicate rule id: ${id}`);
    ruleIds.add(id);
    if (rule.effect === "exclude" && rule.category) {
      invalid("Exclude rules cannot assign a category", { ruleId: id });
    }
    if (rule.effect === "include" && rule.category && !categoryIds.has(rule.category)) {
      invalid(`Rule references an unknown category: ${rule.category}`, { ruleId: id });
    }
    const extensions = rule.extensions?.map(normalizeExtension);
    const pathGlobs = rule.pathGlobs?.map((glob) => normalizeGlob(glob, "pathGlob", false));
    const names = rule.names?.map((glob) => normalizeGlob(glob, "name glob", true));
    if (!extensions?.length && !pathGlobs?.length && !names?.length) {
      invalid("Each rule needs at least one extension, pathGlob or name condition", { ruleId: id });
    }
    return {
      id,
      effect: rule.effect,
      reason: rule.reason.trim(),
      ...(extensions?.length ? { extensions } : {}),
      ...(pathGlobs?.length ? { pathGlobs } : {}),
      ...(names?.length ? { names } : {}),
      ...(rule.effect === "include" && rule.category ? { category: rule.category } : {}),
    };
  });

  return {
    rules,
    categories,
    defaultCategory: input.defaultCategory,
    uncertain: "needs_confirmation",
  };
}

export function finalizeRules(
  input: ProjectLibraryRulesInput,
  version: number,
  updatedAt: number,
): ProjectLibraryRules {
  return { ...normalizeRulesInput(input), version, updatedAt };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

export function globToRegExp(glob: string): RegExp {
  let pattern = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index);
    if (char === "*") {
      if (glob[index + 1] === "*") {
        pattern += ".*";
        index += 1;
        if (glob[index + 1] === "/") {
          pattern += "/?";
          index += 1;
        }
      } else {
        pattern += "[^/]*";
      }
    } else if (char === "?") {
      pattern += "[^/]";
    } else {
      pattern += escapeRegExp(char);
    }
  }
  return new RegExp(`${pattern}$`, "u");
}

function ruleMatches(rule: ProjectLibraryRule, relativePath: string, name: string): boolean {
  if (rule.extensions?.length) {
    const extension = path.posix.extname(relativePath).toLowerCase();
    if (!rule.extensions.includes(extension)) return false;
  }
  if (rule.pathGlobs?.length) {
    if (!rule.pathGlobs.some((glob) => globToRegExp(glob).test(relativePath))) return false;
  }
  if (rule.names?.length) {
    if (!rule.names.some((glob) => globToRegExp(glob).test(name))) return false;
  }
  return true;
}

function builtInExclusion(relativePath: string, name: string): { id: string; reason: string } | undefined {
  const segments = relativePath.split("/");
  const skipped = segments.find((segment) => isIgnoredSegment(segment));
  if (skipped) {
    return {
      id: "builtin:ignored-directory",
      reason: `Built-in exclusion: ${skipped} is a generated, vendor or tool directory`,
    };
  }
  if (SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name))) {
    return {
      id: "builtin:secret",
      reason: "Built-in exclusion: credential or secret-like file is never copied into a library",
    };
  }
  return undefined;
}

function joinTargetDir(libraryTargetDir: string, categoryTargetDir: string): string {
  return path.posix.join(toPosixPath(libraryTargetDir), toPosixPath(categoryTargetDir));
}

/** Applies explicit exclude rules first, then include rules; otherwise ask the user. */
export function evaluateFile(input: {
  relativePath: string;
  name: string;
  rules: ProjectLibraryRules;
  libraryTargetDir: string;
}): RuleEvaluation {
  const relativePath = toPosixPath(input.relativePath);
  const builtIn = builtInExclusion(relativePath, input.name);
  if (builtIn) {
    return {
      verdict: "excluded",
      matchedRules: [builtIn.id],
      reason: builtIn.reason,
    };
  }

  const exclude = input.rules.rules.find(
    (rule) => rule.effect === "exclude" && ruleMatches(rule, relativePath, input.name),
  );
  if (exclude) {
    return {
      verdict: "excluded",
      matchedRules: [exclude.id],
      reason: exclude.reason,
    };
  }

  const include = input.rules.rules.find(
    (rule) => rule.effect === "include" && ruleMatches(rule, relativePath, input.name),
  );
  if (!include) {
    return {
      verdict: "needs_confirmation",
      matchedRules: [],
      reason: "No include rule matched; this file requires a rule change or explicit classification",
    };
  }

  const categoryId = include.category ?? input.rules.defaultCategory;
  const category = input.rules.categories.find((entry) => entry.id === categoryId);
  if (!category) {
    return {
      verdict: "needs_confirmation",
      matchedRules: [include.id],
      reason: `Rule selected an unknown category: ${categoryId}`,
    };
  }
  const targetDir = joinTargetDir(input.libraryTargetDir, category.targetDir);
  return {
    verdict: "included",
    matchedRules: [include.id],
    reason: include.reason,
    categoryId,
    targetDir,
    targetPath: path.posix.join(targetDir, input.name),
  };
}

export function assertSafeTargetDir(targetDir: string): string {
  const value = toPosixPath(targetDir.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    !isSafeRelativePath(value) ||
    value.split("/")[0] === LIBRARY_RULE_STORE ||
    value.split("/").some((segment) => WINDOWS_RESERVED.test(segment) || /[. ]$/.test(segment))
  ) {
    throw new ServerError(400, "LIBRARY_TARGET_INVALID", `Invalid library target directory: ${targetDir}`);
  }
  return value;
}
