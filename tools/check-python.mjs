import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTRACTOR_DIR = path.join(REPO_ROOT, "workers", "extractor");
const PYPROJECT = path.join(EXTRACTOR_DIR, "pyproject.toml");
const PY_SRC_DIR = path.join(EXTRACTOR_DIR, "src");

function formatPrompt({ ruleId, location, summary, why, fix, ref = "workers/extractor/pyproject.toml" }) {
  return [
    `[${ruleId}] ERROR ${location}`,
    `  Summary: ${summary}`,
    `  Why: ${why}`,
    `  Fix: ${fix}`,
    `  Ref: ${ref}`,
  ].join("\n");
}

function collectPythonFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__" || entry.name.startsWith(".")) continue;
      files.push(...collectPythonFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".py")) {
      files.push(full);
    }
  }
  return files;
}

function commandExists(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: "utf8", shell: false });
  return res.status === 0;
}

function resolveRuffRunner() {
  if (commandExists("ruff")) return { cmd: "ruff", prefix: [] };
  const venvRuff = path.join(EXTRACTOR_DIR, ".venv", "Scripts", "ruff.exe");
  if (existsSync(venvRuff)) return { cmd: venvRuff, prefix: [] };
  if (commandExists("uv")) return { cmd: "uv", prefix: ["run", "--project", EXTRACTOR_DIR, "ruff"] };
  return null;
}

function resolveTypeChecker() {
  const candidates = [
    { cmd: path.join(EXTRACTOR_DIR, ".venv", "Scripts", "pyright.exe"), kind: "pyright" },
    { cmd: path.join(EXTRACTOR_DIR, ".venv", "Scripts", "basedpyright.exe"), kind: "pyright" },
    { cmd: path.join(EXTRACTOR_DIR, ".venv", "Scripts", "mypy.exe"), kind: "mypy" },
    { cmd: "pyright", kind: "pyright" },
    { cmd: "basedpyright", kind: "pyright" },
    { cmd: "mypy", kind: "mypy" },
  ];
  for (const candidate of candidates) {
    if (candidate.cmd.includes(path.sep) ? existsSync(candidate.cmd) : commandExists(candidate.cmd)) {
      return candidate;
    }
  }
  return null;
}

export function checkPython(targetFiles) {
  const errors = [];
  const files = targetFiles && targetFiles.length > 0 ? targetFiles : collectPythonFiles(PY_SRC_DIR);
  if (files.length === 0) {
    return { ok: true, output: "Python check: no Python source files to check.\n" };
  }

  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (/#\s*type:\s*ignore\b/.test(line) || /#\s*noqa\b/.test(line)) {
        errors.push(
          formatPrompt({
            ruleId: "PIFV-PY-ESCAPE",
            location: `${rel}:${index + 1}`,
            summary: "检测到 Python 抑制注释 (# type: ignore 或 # noqa)",
            why: "全仓禁止使用抑制注释绕过 Ruff 或静态类型检查。",
            fix: "移除抑制注释；可选第三方库改用 importlib.import_module + Protocol/TypedDict 窄接口包装，或修复对应 lint 问题。",
            ref: "workers/extractor/src/extractor/parsers.py",
          }),
        );
      }
    });
  }

  const ruff = resolveRuffRunner();
  if (!ruff) {
    errors.push(
      formatPrompt({
        ruleId: "PIFV-PY-TOOL",
        location: "workers/extractor/pyproject.toml",
        summary: "未找到 ruff 可执行文件",
        why: "Python 侧车必须通过 ruff check 与 ruff format --check 门禁。",
        fix: "安装 ruff（或配置 workers/extractor/.venv / uv）后重新运行 pnpm check:py。",
      }),
    );
    return { ok: false, output: `${errors.join("\n\n")}\n` };
  }

  const ruffArgs = (sub) => [...ruff.prefix, ...sub, "--config", PYPROJECT, ...files];

  const lintRes = spawnSync(ruff.cmd, ruffArgs(["check"]), {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: false,
  });
  if (lintRes.status !== 0) {
    const detail = `${lintRes.stdout ?? ""}\n${lintRes.stderr ?? ""}`.trim();
    errors.push(
      formatPrompt({
        ruleId: "PIFV-PY-LINT",
        location: "workers/extractor/src",
        summary: `Ruff lint 检查失败:\n${detail}`,
        why: "Python 侧车代码必须遵守 pyproject.toml 中定义的 ruff lint 规则且禁止 # noqa。",
        fix: "根据上方文件路径与规则编号修复 Python 代码，或运行 `uv run --project workers/extractor ruff check --fix src` 后复查。",
      }),
    );
  }

  const fmtRes = spawnSync(ruff.cmd, ruffArgs(["format", "--check"]), {
    cwd: REPO_ROOT,
    encoding: "utf8",
    shell: false,
  });
  if (fmtRes.status !== 0) {
    const detail = `${fmtRes.stdout ?? ""}\n${fmtRes.stderr ?? ""}`.trim();
    errors.push(
      formatPrompt({
        ruleId: "PIFV-PY-FORMAT",
        location: "workers/extractor/src",
        summary: `Ruff 代码格式不一致:\n${detail}`,
        why: "所有 Python 源码必须符合统一的 ruff format 规范。",
        fix: "运行 `pnpm format`（或 `ruff format --config workers/extractor/pyproject.toml workers/extractor/src`）自动格式化。",
      }),
    );
  }

  const typeChecker = resolveTypeChecker();
  let typeNote = "typecheck skipped (pyright/mypy not installed)";
  if (typeChecker) {
    const args =
      typeChecker.kind === "pyright" ? ["--project", PYPROJECT] : ["--config-file", PYPROJECT, PY_SRC_DIR];
    const typeRes = spawnSync(typeChecker.cmd, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      shell: false,
    });
    if (typeRes.status !== 0) {
      const detail = `${typeRes.stdout ?? ""}\n${typeRes.stderr ?? ""}`.trim();
      errors.push(
        formatPrompt({
          ruleId: "PIFV-PY-TYPE",
          location: "workers/extractor/src",
          summary: `${typeChecker.kind} 类型检查失败:\n${detail}`,
          why: "Python 侧车必须通过严格静态类型检查且禁止 # type: ignore。",
          fix: "为函数补充完整类型注解与 Protocol/TypedDict 收窄，并消除类型不匹配。",
        }),
      );
    } else {
      typeNote = `${typeChecker.kind} passed`;
    }
  }

  if (errors.length > 0) {
    return { ok: false, output: `${errors.join("\n\n")}\n` };
  }
  return {
    ok: true,
    output: `Python check: ruff check & ruff format passed (${files.length} files, ${typeNote}).\n`,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const result = checkPython();
  process.stdout.write(result.output);
  if (!result.ok) process.exit(1);
}
