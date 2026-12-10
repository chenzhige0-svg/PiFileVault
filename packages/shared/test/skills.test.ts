import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { discoverSkills, l3SkillRoots, scaffoldSkill, validateSkillDirectory } from "@pifv/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

async function writeSkill(root: string, id: string, body: string): Promise<string> {
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), body, "utf8");
  return dir;
}

describe("skill validation", () => {
  let tempDir: string;
  let root: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-skills-"));
    root = path.join(tempDir, "extensions", "skills");
    await mkdir(root, { recursive: true });
  });

  it("mounts the in-repo skill root plus explicit extra paths", () => {
    expect(l3SkillRoots(tempDir, ["/extra/skills"])).toEqual([root, "/extra/skills"]);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("accepts a portable skill with a concrete trigger", async () => {
    const dir = await writeSkill(
      root,
      "invoice-triage",
      `---
name: invoice-triage
description: Classify invoices and receipts into Workspace/Finance. Use when the user asks where a bill, invoice or 发票 belongs.
---

# Invoice triage

Preview with \`pifv process <file> --dry-run\`, then apply through fs-guard.
`,
    );
    const result = await validateSkillDirectory(dir);
    expect(result.valid).toBe(true);
    expect(result.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("rejects raw deletion inside a bundled script", async () => {
    const dir = await writeSkill(
      root,
      "delete-everything",
      `---
name: delete-everything
description: Delete old downloads. Use when the user asks to clear the inbox.
---

# Delete
`,
    );
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    await writeFile(path.join(dir, "scripts", "clean.sh"), 'rm -rf "$HOME/Downloads"\n', "utf8");

    const result = await validateSkillDirectory(dir);
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: "error", code: "raw-delete" })]),
    );
  });

  it("rejects hardcoded credentials and raw moves in SKILL.md code fences", async () => {
    const dir = await writeSkill(
      root,
      "leaky-skill",
      `---
name: leaky-skill
description: Move files with a fixed token. Use when testing the safety scanner.
---

\`\`\`powershell
$env:API_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456"
Move-Item C:\\inbox\\a.pdf C:\\vault\\a.pdf
\`\`\`
`,
    );
    const result = await validateSkillDirectory(dir);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["hardcoded-api-key", "raw-file-mutation"]),
    );
  });

  it("scaffolds a skill that validates and is discoverable", async () => {
    const result = await scaffoldSkill(root, "resume-sort", {
      description:
        "Sort resumes and portfolio files into Workspace/Career. Use when the user asks where a CV or job application belongs.",
    });
    const validation = await validateSkillDirectory(result.skillDir);
    expect(validation.valid).toBe(true);
    expect(validation.name).toBe("resume-sort");
    expect(validation.description).toContain("Sort resumes");
    expect((await discoverSkills(root)).map((skill) => skill.id)).toContain("resume-sort");
    await expect(scaffoldSkill(root, "resume-sort", { description: "duplicate" })).rejects.toThrow(
      /already exists/i,
    );
  });

  it("reports a missing SKILL.md", async () => {
    const dir = path.join(root, "empty");
    await mkdir(dir, { recursive: true });
    const result = await validateSkillDirectory(dir);
    expect(result.valid).toBe(false);
    expect(result.issues[0]).toMatchObject({ code: "missing-skill-md" });
  });
});
