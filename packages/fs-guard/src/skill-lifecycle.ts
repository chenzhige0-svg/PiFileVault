import { lstat, mkdir, rename } from "node:fs/promises";
import path from "node:path";

import { assertManagedPath, isMissingFile, ManagedIdSchema } from "@pifv/shared";

export type SkillState = "active" | "disabled" | "deleted";

export function skillStateRoot(repoRoot: string, state: SkillState): string {
  return state === "active"
    ? path.join(repoRoot, "extensions", "skills")
    : path.join(repoRoot, "extensions", ".skill-state", state);
}

export async function moveManagedSkill(repoRoot: string, rawId: string, from: SkillState, to: SkillState) {
  if (from === to) throw new Error("Choose a different skill state");
  const id = ManagedIdSchema.parse(rawId);
  const source = path.join(skillStateRoot(repoRoot, from), id);
  const target = path.join(skillStateRoot(repoRoot, to), id);
  await assertManagedPath(repoRoot, source);
  await assertManagedPath(repoRoot, target);
  if (!(await lstat(source)).isDirectory()) throw new Error(`Missing skill directory: ${source}`);
  const occupied = await lstat(target).catch((error: unknown) => {
    if (!isMissingFile(error)) throw error;
    return undefined;
  });
  if (occupied) throw new Error(`Skill already exists in state ${to}: ${id}`);
  await mkdir(path.dirname(target), { recursive: true });
  await rename(source, target);
  return target;
}
