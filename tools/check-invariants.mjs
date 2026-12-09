import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkPython } from "./check-python.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = path.join(REPO_ROOT, "tools", "file-budget-baseline.json");
const DEFAULT_MAX_LINES = 450;
const DOC_BUDGETS = [
  { file: "AGENTS.md", maxLines: 120 },
  { file: "README.md", maxLines: 200 },
];
const DOCS_TO_VALIDATE = ["README.md", "AGENTS.md", "extensions/pi-file-tools/README.md"];

const BUILTIN_PNPM_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "exec",
  "run",
  "dlx",
  "update",
  "up",
  "list",
  "ls",
  "why",
  "outdated",
  "store",
  "prune",
  "pack",
  "publish",
  "-r",
  "--filter",
  "--help",
  "-h",
  "-v",
  "--version",
]);

function formatPrompt({ ruleId, location, summary, why, fix, ref }) {
  return [
    `[${ruleId}] ERROR ${location}`,
    `  Summary: ${summary}`,
    `  Why: ${why}`,
    `  Fix: ${fix}`,
    `  Ref: ${ref}`,
  ].join("\n");
}

function collectCodeFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".venv" ||
      entry.name === "__pycache__" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCodeFiles(full, out);
    } else if (
      entry.isFile() &&
      /\.(?:ts|tsx|js|mjs|cjs|py)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

function countLines(filePath) {
  const raw = readFileSync(filePath, "utf8");
  if (!raw) return 0;
  return raw.split(/\r?\n/).length;
}

function checkFileBudgets(errors) {
  if (!existsSync(BASELINE_FILE)) {
    errors.push(
      formatPrompt({
        ruleId: "PIFV-BUDGET-BASELINE",
        location: "tools/file-budget-baseline.json",
        summary: "缺少单文件行数棘轮基线文件 tools/file-budget-baseline.json",
        why: "需要通过棘轮基线限制普通文件 <= 450 行、既有大文件只减不增。",
        fix: "创建 tools/file-budget-baseline.json 记录当前超出 450 行的文件上限。",
        ref: "tools/check-invariants.mjs",
      }),
    );
    return;
  }

  const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
  const defaultLimit = typeof baseline.defaultLimit === "number" ? baseline.defaultLimit : DEFAULT_MAX_LINES;
  const overrides = baseline.overrides ?? {};

  const roots = [
    path.join(REPO_ROOT, "packages"),
    path.join(REPO_ROOT, "extensions"),
    path.join(REPO_ROOT, ".pi"),
    path.join(REPO_ROOT, "workers", "extractor", "src"),
    path.join(REPO_ROOT, "tools"),
  ];
  const files = roots.flatMap((root) => collectCodeFiles(root));

  for (const rel of Object.keys(overrides)) {
    const abs = path.join(REPO_ROOT, rel);
    if (!existsSync(abs)) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-BUDGET-STALE",
          location: "tools/file-budget-baseline.json",
          summary: `基线中的文件已不存在: ${rel}`,
          why: "过时的基线条目会掩盖文件重构与路径迁移结果。",
          fix: `从 tools/file-budget-baseline.json 的 overrides 中移除 "${rel}"。`,
          ref: "tools/file-budget-baseline.json",
        }),
      );
    }
  }

  for (const abs of files) {
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, "/");
    const lines = countLines(abs);
    const override = overrides[rel];
    const limit = typeof override === "number" ? override : defaultLimit;
    if (lines > limit) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-BUDGET",
          location: `${rel}:${lines}`,
          summary: `文件行数 (${lines}) 超出上限 (${limit})`,
          why: "单文件膨胀会削弱模块化边界并显著增加 AI 上下文理解与修改成本。",
          fix: `1. 将 ${rel} 按职责拆分为内聚子模块（目标每个文件 <= ${defaultLimit} 行）；2. 若为既有基线文件缩短后请同步下调 tools/file-budget-baseline.json 中的上限。`,
          ref: "tools/file-budget-baseline.json",
        }),
      );
    }
  }
}

function checkDocs(errors) {
  const pkgJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const scripts = new Set(Object.keys(pkgJson.scripts ?? {}));

  for (const budget of DOC_BUDGETS) {
    const full = path.join(REPO_ROOT, budget.file);
    if (!existsSync(full)) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-DOC-MISSING",
          location: budget.file,
          summary: `缺少必需文档 ${budget.file}`,
          why: "README.md 与 AGENTS.md 是人类与 AI Agent 的唯一起点导航文档。",
          fix: `创建精简的 ${budget.file}（<= ${budget.maxLines} 行），仅保留索引与闭环命令。`,
          ref: "tools/check-invariants.mjs",
        }),
      );
      continue;
    }
    const lines = countLines(full);
    if (lines > budget.maxLines) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-DOC-BUDGET",
          location: `${budget.file}:${lines}`,
          summary: `${budget.file} 行数 (${lines}) 超出体积守卫上限 (${budget.maxLines} 行)`,
          why: "外部文档过度冗长会与 Zod Schema、TypeBox 工具定义和 CLI 帮助文本发生双写漂移。",
          fix: `精简 ${budget.file} 至 <= ${budget.maxLines} 行，把字段与参数细节内嵌回源码 Schema/CLI 描述中。`,
          ref: "packages/shared/src/schemas.ts",
        }),
      );
    }
  }

  for (const docRel of DOCS_TO_VALIDATE) {
    const full = path.join(REPO_ROOT, docRel);
    if (!existsSync(full)) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-DOC-MISSING",
          location: docRel,
          summary: `缺少文档 ${docRel}`,
          why: "索引文档必须真实存在。",
          fix: `恢复或创建 ${docRel}。`,
          ref: "tools/check-invariants.mjs",
        }),
      );
      continue;
    }

    const content = readFileSync(full, "utf8");
    const lines = content.split(/\r?\n/);

    lines.forEach((line, idx) => {
      for (const match of line.matchAll(/\bpnpm\s+(?:run\s+)?([a-z0-9:_-]+)/gi)) {
        const script = match[1];
        if (!script || BUILTIN_PNPM_SUBCOMMANDS.has(script)) continue;
        if (!scripts.has(script)) {
          errors.push(
            formatPrompt({
              ruleId: "PIFV-DOC-SCRIPT",
              location: `${docRel}:${idx + 1}`,
              summary: `文档引用的脚本 "pnpm ${script}" 在根 package.json 中不存在`,
              why: "失效的 CLI/构建命令会直接误导开发者与 AI Agent。",
              fix: `修正 ${docRel} 中的命令或将 "${script}" 添加到 package.json scripts。`,
              ref: "package.json",
            }),
          );
        }
      }

      for (const match of line.matchAll(/`([^`\n]+)`/g)) {
        const token = match[1].trim();
        if (
          !/^(?:packages|extensions|workers|config|tools|\.pi|scripts|openapi)\/[A-Za-z0-9_.\-\/]+$/.test(
            token,
          )
        ) {
          continue;
        }
        const cleaned = token.replace(/\/+$/, "");
        if (cleaned.includes("dist/") || cleaned === "config/rules.proposed.yaml") continue;
        const target = path.join(REPO_ROOT, cleaned);
        if (!existsSync(target)) {
          errors.push(
            formatPrompt({
              ruleId: "PIFV-DOC-PATH",
              location: `${docRel}:${idx + 1}`,
              summary: `文档引用的路径 "${cleaned}" 在仓库中不存在`,
              why: "文档索引与真实目录结构不一致会导致误导航。",
              fix: `更新 ${docRel} 中的路径引用为真实存在的文件/目录。`,
              ref: docRel,
            }),
          );
        }
      }
    });
  }

  // Verify L3 extension loading contract files exist.
  for (const contractPath of [
    ".pi/extensions/pifv.ts",
    "extensions/pi-file-tools/index.ts",
    "extensions/pi-file-tools/src/index.ts",
  ]) {
    if (!existsSync(path.join(REPO_ROOT, contractPath))) {
      errors.push(
        formatPrompt({
          ruleId: "PIFV-EXTENSION-CONTRACT",
          location: contractPath,
          summary: `L3 扩展加载契约文件缺失: ${contractPath}`,
          why: ".pi/extensions/pifv.ts 与 pifv copilot 依赖 extensions/pi-file-tools/index.ts 入口契约。",
          fix: `保留 1 行包装入口 extensions/pi-file-tools/index.ts 并确保 src/index.ts 存在。`,
          ref: ".pi/extensions/pifv.ts",
        }),
      );
    }
  }
}

function main() {
  const errors = [];
  checkFileBudgets(errors);
  checkDocs(errors);
  const py = checkPython();

  if (errors.length > 0) {
    process.stdout.write(`${errors.join("\n\n")}\n\n`);
  }
  process.stdout.write(py.output);

  if (errors.length > 0 || !py.ok) {
    process.stderr.write(
      `Invariants check failed (${errors.length} JS/doc issue(s), python=${py.ok ? "ok" : "failed"}).\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    "Invariants check passed: file budgets, docs consistency, extension contract, and Python sidecar.\n",
  );
}

main();
