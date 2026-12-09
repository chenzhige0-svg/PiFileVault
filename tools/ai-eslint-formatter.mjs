import path from "node:path";

const RULE_GUIDANCE = {
  "@typescript-eslint/no-explicit-any": {
    code: "TS-NO-ANY",
    why: "严禁使用显式 any 逃生舱绕过静态类型检查，否则会让契约漂移和运行时属性缺失逃脱编译期拦截。",
    fix: "1. 改用 unknown + Zod schema.parse() 或显式类型守卫 (value is T)；2. 对接第三方 SDK 时编写窄接口或泛型参数。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-non-null-assertion": {
    code: "TS-NO-NON-NULL",
    why: "非空断言 (!) 在边界条件或并发变化时会直接变成运行时 TypeError。",
    fix: "1. 使用显式守卫 if (value === undefined) throw/return；2. 或使用 ?? 默认值与 while ((item = queue.shift()) !== undefined) 循环。",
    ref: "packages/fs-guard/src/executor.ts",
  },
  "@typescript-eslint/ban-ts-comment": {
    code: "TS-NO-COMMENT-SUPPRESS",
    why: "禁止使用 @ts-ignore / @ts-nocheck / @ts-expect-error 屏蔽编译器报错。",
    fix: "删除抑制注释，通过调整类型签名、显式 Adapter 或 Zod 校验根治类型不匹配。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/consistent-type-imports": {
    code: "TS-TYPE-IMPORT",
    why: "与 verbatimModuleSyntax 协同，区分纯类型导入和运行时导入可防止打包/运行期意外加载或循环依赖。",
    fix: "将仅作类型使用的导入改写为 `import type { ... }` 或在具名导入中加 `type` 前缀。",
    ref: "tsconfig.base.json",
  },
  "@eslint-community/eslint-comments/no-use": {
    code: "ESLINT-NO-DISABLE",
    why: "全仓禁止 eslint-disable 注释，防止任何护栏规则被静默绕过。",
    fix: "删除 eslint-disable* 注释，按照被触发规则输出的 Fix 指令修复代码。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/no-unsafe-assignment": {
    code: "TS-UNSAFE-ASSIGN",
    why: "把 any 值赋给强类型变量会把未校验数据扩散到下游。",
    fix: "将上游值声明为 unknown，通过 Zod schema.parse() 或 typeof/in 守卫收敛后再赋值。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-unsafe-member-access": {
    code: "TS-UNSAFE-MEMBER",
    why: "在 any 上访问属性不会触发类型错误，极易在运行时抛出 Cannot read properties of undefined。",
    fix: "先对值做 Record<string, unknown> 类型守卫或 Zod 结构解析，再读取字段。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-unsafe-call": {
    code: "TS-UNSAFE-CALL",
    why: "调用 any 函数类型会跳过参数与返回值校验。",
    fix: "为回调函数或模块动态导入补充精确的函数签名类型或 Zod 校验。",
    ref: "packages/pi-bridge/src/pi-sdk-session.ts",
  },
  "@typescript-eslint/no-unsafe-return": {
    code: "TS-UNSAFE-RETURN",
    why: "从强类型函数返回 any 会破坏调用方的静态类型保证。",
    fix: "在 return 前用 Zod parse 或显式类型守卫收窄返回值类型。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-unsafe-argument": {
    code: "TS-UNSAFE-ARG",
    why: "把 any 传入强类型参数会绕过调用契约。",
    fix: "显式收窄实参类型后再传入目标函数。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-floating-promises": {
    code: "TS-FLOATING-PROMISE",
    why: "未等待且未处理拒绝的 Promise 会导致未捕获异常与竞态。",
    fix: "使用 await、return，或在确属后台清理时使用显式 helper 绑定错误处理（禁止空 catch）。",
    ref: "packages/shared/src/async.ts",
  },
  "@typescript-eslint/require-await": {
    code: "TS-REQUIRE-AWAIT",
    why: "没有 await 的 async 函数会包装多余微任务或表明漏写了 await。",
    fix: "补充遗漏的 await，或去掉 async 并在需要时返回 Promise.resolve(value)。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/no-unused-vars": {
    code: "TS-UNUSED-VAR",
    why: "未使用变量/导入会混淆语义并掩盖逻辑缺陷。",
    fix: "删除未使用的变量/导入；若接口回调签名必须占位，命名为 _param。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/no-unnecessary-type-assertion": {
    code: "TS-REDUNDANT-CAST",
    why: "冗余的类型断言（如 `as T` 或 `!`）增加了噪声，并掩盖了类型已经收窄的事实。",
    fix: "直接移除多余的 `as ...` 或 `!` 断言。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/no-base-to-string": {
    code: "TS-BASE-TO-STRING",
    why: "对 unknown 或对象直接调用 String()/模板插值可能静默输出 `[object Object]`。",
    fix: "先用 typeof x === 'string' || typeof x === 'number' 收窄类型，或使用专门的格式化函数（如 formatError(err)）。",
    ref: "packages/shared/src/schemas.ts",
  },
  "@typescript-eslint/no-redundant-type-constituents": {
    code: "TS-REDUNDANT-TYPE",
    why: "联合/交叉类型中包含被 `unknown` 或父类型覆盖的冗余分支，误导阅读者。",
    fix: "简化类型表达式（例如只保留 `unknown` 或收窄到具体允许的联合类型）。",
    ref: "eslint.config.js",
  },
  "@typescript-eslint/prefer-promise-reject-errors": {
    code: "TS-REJECT-ERROR",
    why: "Promise reject 非 Error 值会丢失堆栈信息与 instanceof Error 判断能力。",
    fix: "包装为 `reject(error instanceof Error ? error : new Error(String(error)))`。",
    ref: "packages/server/src/index.ts",
  },
};

function toRepoRelative(filePath, cwd) {
  return path.relative(cwd || process.cwd(), filePath).replace(/\\/g, "/");
}

function parseStructuredMessage(raw) {
  const match = /^\[([A-Z0-9_-]+)\]\s*(.+?)\s*\|\s*Why:\s*(.+?)\s*\|\s*Fix:\s*(.+?)\s*\|\s*Ref:\s*(.+)$/.exec(
    raw,
  );
  if (!match) return null;
  return {
    code: match[1],
    summary: match[2],
    why: match[3],
    fix: match[4],
    ref: match[5],
  };
}

export default function aiEslintFormatter(results, context) {
  const cwd = context?.cwd || process.cwd();
  const blocks = [];
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const result of results) {
    totalErrors += result.errorCount;
    totalWarnings += result.warningCount;
    if (!result.messages.length) continue;

    const relPath = toRepoRelative(result.filePath, cwd);
    for (const msg of result.messages) {
      const severity = msg.severity === 2 ? "ERROR" : "WARN";
      const location = `${relPath}:${msg.line ?? 0}:${msg.column ?? 0}`;
      const ruleId = msg.ruleId ?? "eslint";
      const structured = parseStructuredMessage(msg.message);

      if (structured) {
        blocks.push(
          [
            `[${structured.code}] ${severity} ${location} (${ruleId})`,
            `  Summary: ${structured.summary}`,
            `  Why: ${structured.why}`,
            `  Fix: ${structured.fix}`,
            `  Ref: ${structured.ref}`,
          ].join("\n"),
        );
      } else {
        const guidance = RULE_GUIDANCE[ruleId] ?? {
          code: ruleId
            .replace(/^@typescript-eslint\//, "TS-")
            .replace(/^@eslint-community\/eslint-comments\//, "ESLINT-")
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, "-")
            .replace(/^-+|-+$/g, ""),
          why: "违反仓库 ESLint 静态质量与类型安全门禁。",
          fix: `修复 ${location} 处的 ${ruleId} 问题（严禁添加 eslint-disable 或 any 逃生舱）。`,
          ref: "eslint.config.js",
        };
        blocks.push(
          [
            `[${guidance.code}] ${severity} ${location} (${ruleId})`,
            `  Summary: ${msg.message}`,
            `  Why: ${guidance.why}`,
            `  Fix: ${guidance.fix}`,
            `  Ref: ${guidance.ref}`,
          ].join("\n"),
        );
      }
    }
  }

  if (blocks.length === 0) {
    return `AI Lint: 0 errors, 0 warnings (${results.length} files checked).\n`;
  }

  return `${blocks.join("\n\n")}\n\nAI Lint summary: ${totalErrors} error(s), ${totalWarnings} warning(s) across ${results.length} file(s).\n`;
}
