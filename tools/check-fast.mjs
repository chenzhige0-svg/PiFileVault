import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkPython } from "./check-python.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function getChangedFiles() {
  const res = spawnSync("git", ["status", "--porcelain=v1", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: false,
  });
  if (res.status !== 0) return [];
  const entries = (res.stdout ?? "").split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const status = entry.slice(0, 2);
    if (status.includes("D")) continue;
    let rel = entry.slice(3);
    if (status.startsWith("R") || status.startsWith("C")) {
      // In porcelain -z, rename/copy records the target first or second depending on direction; next token is original.
      i += 1;
    }
    rel = rel.replace(/\\/g, "/");
    if (
      !rel ||
      rel.includes("node_modules/") ||
      rel.includes("/dist/") ||
      rel.startsWith("data/") ||
      rel.startsWith("workers/extractor/.venv/")
    ) {
      continue;
    }
    if (existsSync(path.join(REPO_ROOT, rel))) {
      files.push(rel);
    }
  }
  return [...new Set(files)];
}

function runPnpmExec(cmd, args) {
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const res = spawnSync(pnpmBin, ["exec", cmd, ...args], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  return res.status === 0;
}

function main() {
  const changed = getChangedFiles();
  if (changed.length === 0) {
    process.stdout.write("check:fast — no changed files in git status.\n");
    return;
  }

  const lintFiles = changed.filter(
    (file) =>
      /\.(?:ts|tsx|js|mjs|cjs)$/.test(file) &&
      !file.endsWith(".d.ts") &&
      !file.startsWith("workers/") &&
      !file.startsWith("scripts/"),
  );
  const formatFiles = changed.filter(
    (file) =>
      /\.(?:ts|tsx|js|mjs|cjs|json|md|yaml|yml)$/.test(file) &&
      file !== "pnpm-lock.yaml" &&
      !file.endsWith(".d.ts") &&
      !file.startsWith("workers/") &&
      !file.startsWith("scripts/"),
  );
  const pyFiles = changed
    .filter((file) => file.startsWith("workers/extractor/src/") && file.endsWith(".py"))
    .map((file) => path.join(REPO_ROOT, file));

  let ok = true;

  if (formatFiles.length > 0) {
    if (!runPnpmExec("prettier", ["--check", ...formatFiles])) ok = false;
  }
  if (lintFiles.length > 0) {
    if (
      !runPnpmExec("eslint", [
        "--max-warnings=0",
        "--format",
        "./tools/ai-eslint-formatter.mjs",
        ...lintFiles,
      ])
    ) {
      ok = false;
    }
  }
  if (pyFiles.length > 0) {
    const py = checkPython(pyFiles);
    process.stdout.write(py.output);
    if (!py.ok) ok = false;
  }

  if (!ok) process.exit(1);
  process.stdout.write(`check:fast passed (${changed.length} changed file(s) checked).\n`);
}

main();
