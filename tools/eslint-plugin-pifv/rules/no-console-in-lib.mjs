import { formatPromptError, isTestFile, repoRelativePath } from "./utils.mjs";

function isConsoleShadowed(context, node) {
  const sourceCode = context.sourceCode ?? context.getSourceCode?.();
  if (!sourceCode?.getScope) return false;
  let scope = sourceCode.getScope(node);
  while (scope) {
    if (scope.type !== "global" && scope.set.has("console")) {
      return true;
    }
    scope = scope.upper;
  }
  return false;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow console.* calls in library packages outside CLI and tests",
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (!relPath) return {};
    if (relPath.startsWith("packages/cli/src/") || isTestFile(relPath)) return {};
    if (
      !relPath.startsWith("packages/") &&
      !relPath.startsWith("extensions/") &&
      !relPath.startsWith(".pi/")
    ) {
      return {};
    }

    return {
      MemberExpression(node) {
        if (node.object.type !== "Identifier" || node.object.name !== "console") return;
        if (isConsoleShadowed(context, node)) return;

        const method = !node.computed && node.property.type === "Identifier" ? node.property.name : "log";
        context.report({
          node,
          message: formatPromptError({
            ruleId: "PIFV-NO-CONSOLE",
            summary: `禁止在非 CLI 库源码中调用 console.${method}()`,
            why: "库模块直接写 stdout/stderr 会污染 JSON 输出、MCP/RPC 协议流并破坏可测试性。",
            fix: "1. 改为在返回值中携带 warnings / diagnostics；2. 或在 options 中注入 logger/onEvent 回调，由 @pifv/cli 或 @pifv/server 决定如何输出。",
            ref: "packages/cli/src/index.ts",
          }),
        });
      },
    };
  },
};
