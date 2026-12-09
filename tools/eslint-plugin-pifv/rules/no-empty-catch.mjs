import { formatPromptError } from "./utils.mjs";

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow silent empty catch blocks",
    },
    schema: [],
  },
  create(context) {
    function report(node, label) {
      context.report({
        node,
        message: formatPromptError({
          ruleId: "PIFV-EMPTY-CATCH",
          summary: `禁止静默吞错的空 ${label}`,
          why: "空的 catch {}（即使包含注释）会掩盖真实故障并让控制流在不透明状态下继续运行。",
          fix: "1. 若确实为预期可忽略的探测/清理失败，抽取语义明确的辅助函数（如 tryCleanup() / probeOrFallback() / ignoreExpectedError()）；2. 否则将错误写入 warnings、返回结构化错误或向上抛出。",
          ref: "packages/shared/src/async.ts",
        }),
      });
    }

    return {
      CatchClause(node) {
        if (node.body.body.length === 0) {
          report(node, "catch {}");
        }
      },
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "catch" &&
          node.arguments.length >= 1
        ) {
          const handler = node.arguments[0];
          if (
            (handler?.type === "ArrowFunctionExpression" || handler?.type === "FunctionExpression") &&
            handler.body.type === "BlockStatement" &&
            handler.body.body.length === 0
          ) {
            report(handler, ".catch(() => {})");
          }
        }
      },
    };
  },
};
