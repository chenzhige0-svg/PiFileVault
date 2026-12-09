import { lstat } from "node:fs/promises";
import path from "node:path";

import { resolveDirectPath, type VaultFileAction } from "@pifv/fs-guard";
import {
  assertManagedPath,
  auditReusableText,
  defaultSkillsRoot,
  joinUnderRoot,
  ManagedIdSchema,
  readManagedText,
  sandboxPaths,
  SkillScriptArgsSchema,
  SkillScriptSchema,
  validateSkillDirectory,
  type LoadedConfig,
  type SkillScript,
} from "@pifv/shared";

export function scriptPath(repoRoot: string, id: string, script: string): string {
  return path.join(
    defaultSkillsRoot(repoRoot),
    ManagedIdSchema.parse(id),
    "scripts",
    `${ManagedIdSchema.parse(script)}.json`,
  );
}

export function parseSkillScript(raw: string, file: string): SkillScript {
  if (Buffer.byteLength(raw) > 64 * 1024) throw new Error("Skill scripts are limited to 64 KiB");
  auditReusableText(raw, file);
  return SkillScriptSchema.parse(JSON.parse(raw));
}

function matches(keywords: string[], text: string): string[] {
  const lower = text.toLowerCase();
  return keywords.filter((keyword) => lower.includes(keyword.toLowerCase()));
}

export async function runManagedSkillScript(
  config: LoadedConfig,
  id: string,
  script: string,
  input: unknown,
  test = false,
) {
  const dir = path.join(defaultSkillsRoot(config.repoRoot), ManagedIdSchema.parse(id));
  await assertManagedPath(config.repoRoot, path.join(dir, "SKILL.md"));
  const audit = await validateSkillDirectory(dir);
  if (!audit.valid) {
    throw new Error(
      `Skill did not pass validate_skill: ${audit.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => issue.code)
        .join(", ")}`,
    );
  }
  const file = scriptPath(config.repoRoot, id, script);
  const spec = parseSkillScript(await readManagedText(config.repoRoot, file), file);
  const args = SkillScriptArgsSchema.parse(input);
  if (spec.operation === "match-text") {
    const examples = test
      ? spec.examples.map((example, index) => ({
          example: index + 1,
          passed: JSON.stringify(matches(spec.keywords, example.text)) === JSON.stringify(example.matches),
        }))
      : [];
    if (args.text === undefined && (!test || !examples.length))
      throw new Error("Pass text or add a replay example");
    if (args.paths) throw new Error("match-text accepts text only");
    return {
      dryRun: test,
      matches: args.text === undefined ? undefined : matches(spec.keywords, args.text),
      examples,
    };
  }
  if (!args.paths || args.text !== undefined)
    throw new Error("Pass paths relative to Workspace for this script");
  const { workspace } = sandboxPaths(config.agent);
  const files = await Promise.all(
    args.paths.map(async (relativePath) => {
      const sourcePath = await resolveDirectPath(joinUnderRoot(workspace, relativePath), [workspace]);
      const info = await lstat(sourcePath);
      if (!info.isFile()) throw new Error(`Expected a regular Workspace file: ${relativePath}`);
      return { sourcePath, relativePath, size: info.size, mtimeMs: info.mtimeMs };
    }),
  );
  if (spec.operation === "inspect-files") {
    return {
      dryRun: test,
      files: files.map(({ relativePath, size, mtimeMs }) => ({ relativePath, size, mtimeMs })),
    };
  }
  const target = joinUnderRoot(workspace, spec.targetDir);
  const actions: VaultFileAction[] = files.map(({ sourcePath }) => ({
    action: spec.action,
    sourcePath,
    targetPath: path.join(target, path.basename(sourcePath)),
    reason: spec.reason,
  }));
  return { dryRun: true, nextTool: "stage_custom_plan", actions };
}
