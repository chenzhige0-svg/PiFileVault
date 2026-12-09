import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { writeTextFile } from "./atomic-write.js";

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1_024;
const MAX_SCAN_FILES = 500;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
]);

const SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".rb",
  ".pl",
]);

const SECRET_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  {
    code: "hardcoded-private-key",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    message: "private key material must not be stored in a skill",
  },
  {
    code: "hardcoded-api-key",
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    message: "looks like a hardcoded API key (sk-...)",
  },
  {
    code: "hardcoded-github-token",
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    message: "looks like a hardcoded GitHub token",
  },
  {
    code: "hardcoded-aws-key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: "looks like a hardcoded AWS access key",
  },
  {
    code: "hardcoded-slack-token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    message: "looks like a hardcoded Slack token",
  },
  {
    code: "hardcoded-google-key",
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/,
    message: "looks like a hardcoded Google API key",
  },
];

const SECRET_ASSIGNMENT =
  /\b(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd)\b\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/gi;

const PLACEHOLDER_SECRET =
  /^(?:<|\$\{|env\.|process\.env|os\.environ|your|example|sample|placeholder|changeme|change-me|xxx|test|dummy|redacted|none|null|undefined)/i;

const DESTRUCTIVE_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  {
    code: "raw-delete",
    regex:
      /\b(?:rm\s+(?:-[^\s]+\s+)*[^\s]|del(?:\s+\/[a-z])?\s+[^\s]|erase\s+[^\s]|rd\s+\/s|rmdir\s+\/s|Remove-Item\b|Clear-Content\b|shutil\.rmtree\b|os\.remove\b|os\.unlink\b|fs\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|rimraf\b|format\s+[a-z]:)/i,
    message: "raw deletion bypasses fs-guard; use undo_tx / pifv undo and let fs-guard move copies to _Trash",
  },
  {
    code: "raw-file-mutation",
    regex:
      /(?:^|[;&|]\s*)(?:mv|cp|move|copy|xcopy|robocopy)\s+|\b(?:Move-Item|Copy-Item|Rename-Item)\b|\bfs\.(?:rename|renameSync|copyFile|copyFileSync)\b|\bshutil\.(?:move|copy|copy2|copyfile)\b/im,
    message: "direct move/copy bypasses fs-guard; use plan_batch/apply_plan or the pifv CLI",
  },
];

export interface SkillIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  file?: string;
  line?: number;
}

export interface SkillValidationResult {
  skillDir: string;
  skillFile: string;
  name?: string;
  description?: string;
  filesChecked: number;
  issues: SkillIssue[];
  valid: boolean;
}

export interface DiscoveredSkill {
  id: string;
  dir: string;
  skillFile: string;
}

export interface ScaffoldSkillOptions {
  description: string;
  title?: string;
}

export interface ScaffoldSkillResult {
  skillDir: string;
  skillFile: string;
  created: string[];
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function frontmatter(text: string): { data?: Record<string, unknown>; body: string; error?: string } {
  const normalized = text.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) {
    return { body: normalized, error: "SKILL.md must start with YAML frontmatter" };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized);
  if (!match) {
    return { body: normalized, error: "SKILL.md frontmatter is not closed with ---" };
  }
  try {
    const parsed: unknown = parseYaml(match[1] ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { body: normalized.slice(match[0].length), error: "SKILL.md frontmatter must be a YAML object" };
    }
    return { data: parsed as Record<string, unknown>, body: normalized.slice(match[0].length) };
  } catch (error) {
    return {
      body: normalized.slice(match[0].length),
      error: `SKILL.md frontmatter is invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function fencedCode(text: string): string {
  const blocks: string[] = [];
  const regex = /```[^\n]*\n([\s\S]*?)```/g;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    blocks.push(match[1] ?? "");
  }
  return blocks.join("\n");
}

function scanSecrets(text: string, file: string, issues: SkillIssue[]): void {
  for (const pattern of SECRET_PATTERNS) {
    const match = pattern.regex.exec(text);
    if (match) {
      issues.push({
        severity: "error",
        code: pattern.code,
        message: pattern.message,
        file,
        line: lineAt(text, match.index),
      });
    }
  }
  SECRET_ASSIGNMENT.lastIndex = 0;
  for (let match = SECRET_ASSIGNMENT.exec(text); match; match = SECRET_ASSIGNMENT.exec(text)) {
    const value = match[1] ?? "";
    if (PLACEHOLDER_SECRET.test(value)) continue;
    issues.push({
      severity: "error",
      code: "hardcoded-credential",
      message: "credential-like assignment with a literal value; read secrets from the environment instead",
      file,
      line: lineAt(text, match.index),
    });
  }
}

/** Keeps line numbers but drops comment-only lines before command scanning. */
function stripCommentLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (/^\s*(?:#|\/\/|;|--|rem\s)/i.test(line) ? "" : line))
    .join("\n");
}

function scanMutations(text: string, file: string, issues: SkillIssue[]): void {
  const code = stripCommentLines(text);
  for (const pattern of DESTRUCTIVE_PATTERNS) {
    const match = pattern.regex.exec(code);
    if (match) {
      issues.push({
        severity: "error",
        code: pattern.code,
        message: pattern.message,
        file,
        line: lineAt(code, match.index),
      });
    }
  }
}

function isText(buffer: Buffer): boolean {
  return !buffer.subarray(0, 4_096).includes(0);
}

async function collectFiles(
  root: string,
  issues: SkillIssue[],
): Promise<Array<{ absolute: string; relative: string; text: string }>> {
  const files: Array<{ absolute: string; relative: string; text: string }> = [];
  let seen = 0;

  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (seen >= MAX_SCAN_FILES) {
        issues.push({
          severity: "warning",
          code: "scan-truncated",
          message: `skill contains more than ${MAX_SCAN_FILES} files; only the first ${MAX_SCAN_FILES} were scanned`,
        });
        return;
      }
      if (entry.isSymbolicLink()) {
        issues.push({
          severity: "warning",
          code: "symlink-skipped",
          message: `symlink is not followed: ${path.join(directory, entry.name)}`,
        });
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
        await walk(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      seen += 1;
      const absolute = path.join(directory, entry.name);
      const info = await stat(absolute);
      if (info.size > MAX_SCAN_BYTES) {
        issues.push({
          severity: "warning",
          code: "file-too-large",
          message: `file is larger than ${MAX_SCAN_BYTES} bytes and was not scanned`,
          file: absolute,
        });
        continue;
      }
      const buffer = await readFile(absolute);
      if (!isText(buffer)) continue;
      files.push({
        absolute,
        relative: path.relative(root, absolute),
        text: buffer.toString("utf8"),
      });
    }
  }

  await walk(root);
  return files;
}

export async function validateSkillDirectory(skillDir: string): Promise<SkillValidationResult> {
  const absoluteDir = path.resolve(skillDir);
  const skillFile = path.join(absoluteDir, "SKILL.md");
  const issues: SkillIssue[] = [];
  const result: SkillValidationResult = {
    skillDir: absoluteDir,
    skillFile,
    filesChecked: 0,
    issues,
    valid: false,
  };

  if (!existsSync(skillFile)) {
    issues.push({
      severity: "error",
      code: "missing-skill-md",
      message: "skill directory must contain SKILL.md",
      file: skillFile,
    });
    return result;
  }

  const text = await readFile(skillFile, "utf8");
  const parsed = frontmatter(text);
  if (parsed.error) {
    issues.push({ severity: "error", code: "invalid-frontmatter", message: parsed.error, file: skillFile });
  }
  const data = parsed.data ?? {};
  const name = typeof data.name === "string" ? data.name.trim() : "";
  const description = typeof data.description === "string" ? data.description.trim() : "";
  if (!name) {
    issues.push({
      severity: "error",
      code: "missing-name",
      message: "frontmatter needs a name",
      file: skillFile,
    });
  } else {
    result.name = name;
    if (!SKILL_NAME.test(name) || name.length > MAX_SKILL_NAME_LENGTH) {
      issues.push({
        severity: "error",
        code: "invalid-name",
        message: "name must be lowercase kebab-case (letters/numbers, single hyphens, at most 64 characters)",
        file: skillFile,
      });
    }
    const directoryName = path.basename(absoluteDir);
    if (name !== directoryName) {
      issues.push({
        severity: "warning",
        code: "name-mismatch",
        message: `frontmatter name "${name}" differs from directory name "${directoryName}"`,
        file: skillFile,
      });
    }
  }
  if (!description) {
    issues.push({
      severity: "error",
      code: "missing-description",
      message: "frontmatter needs a description that says what the skill does and when it applies",
      file: skillFile,
    });
  } else {
    result.description = description;
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      issues.push({
        severity: "error",
        code: "description-too-long",
        message: `description exceeds ${MAX_DESCRIPTION_LENGTH} characters`,
        file: skillFile,
      });
    }
    if (description.length < 40) {
      issues.push({
        severity: "warning",
        code: "description-thin",
        message: "description is short; state both the task and the trigger so the model can route to it",
        file: skillFile,
      });
    }
    if (!/(?:\buse when\b|\bwhen\b|\bfor\b|适用|用于|当)/i.test(description)) {
      issues.push({
        severity: "warning",
        code: "description-no-trigger",
        message: 'description does not name a trigger; add "Use when ..."',
        file: skillFile,
      });
    }
  }

  const files = await collectFiles(absoluteDir, issues);
  result.filesChecked = files.length;
  for (const file of files) {
    scanSecrets(file.text, file.absolute, issues);
    const extension = path.extname(file.absolute).toLowerCase();
    if (SCRIPT_EXTENSIONS.has(extension)) {
      scanMutations(file.text, file.absolute, issues);
    } else if (path.basename(file.absolute).toLowerCase() === "skill.md") {
      scanMutations(fencedCode(file.text), file.absolute, issues);
    }
  }

  result.valid = !issues.some((issue) => issue.severity === "error");
  return result;
}

export async function discoverSkills(skillsRoot: string): Promise<DiscoveredSkill[]> {
  if (!existsSync(skillsRoot)) return [];
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const skills: DiscoveredSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(skillsRoot, entry.name);
    const skillFile = path.join(dir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    skills.push({ id: entry.name, dir, skillFile });
  }
  return skills.sort((left, right) => left.id.localeCompare(right.id));
}

function titleFromId(id: string): string {
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

export async function scaffoldSkill(
  skillsRoot: string,
  id: string,
  options: ScaffoldSkillOptions,
): Promise<ScaffoldSkillResult> {
  const normalizedId = id.trim();
  if (!SKILL_NAME.test(normalizedId) || normalizedId.length > MAX_SKILL_NAME_LENGTH) {
    throw new Error(
      "Skill id must be lowercase kebab-case (letters/numbers, single hyphens, at most 64 characters)",
    );
  }
  const description = options.description.replace(/\s+/g, " ").trim();
  if (!description) throw new Error("A skill needs a description");
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error(`Skill description exceeds ${MAX_DESCRIPTION_LENGTH} characters`);
  }

  const skillDir = path.join(path.resolve(skillsRoot), normalizedId);
  const skillFile = path.join(skillDir, "SKILL.md");
  if (existsSync(skillDir)) {
    throw new Error(`Skill directory already exists: ${skillDir}`);
  }

  const title = options.title?.replace(/\s+/g, " ").trim() || titleFromId(normalizedId);
  const created: string[] = [];
  await mkdir(skillDir, { recursive: true });
  await writeTextFile(
    skillFile,
    `---\nname: ${normalizedId}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${title}\n\n## When to use\n\nDescribe the trigger and the files this skill handles.\n\n## Workflow\n\n1. Preview with \`pifv process <file> --dry-run\` or the \`plan_batch\` tool.\n2. Apply through \`apply_plan\` or the pifv CLI; let fs-guard write the ledger.\n3. If the same pattern repeats, propose a Tier-1 rule instead of editing rules.yaml.\n\n## Safety\n\n- All file mutations go through fs-guard tools or the pifv CLI.\n- Never hard-delete user data; use \`undo_tx\` / \`pifv undo\`.\n- Repeated patterns become \`propose_rule\` proposals, never direct edits to config/rules.yaml.\n- Never hard-code API keys, tokens or passwords; read them from the environment.\n`,
  );
  created.push(skillFile);
  for (const directory of ["references", "scripts"]) {
    const target = path.join(skillDir, directory);
    await mkdir(target, { recursive: true });
    const keep = path.join(target, ".gitkeep");
    await writeTextFile(keep, "");
    created.push(keep);
  }
  return { skillDir, skillFile, created };
}

/** `extensions/skills` is the single in-repo source of truth. */
export function defaultSkillsRoot(repoRoot: string): string {
  return path.join(repoRoot, "extensions", "skills");
}
