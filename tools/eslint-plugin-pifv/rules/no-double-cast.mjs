import { formatPromptError, unwrapParens } from "./utils.mjs";

function isAssertionNode(node) {
  return node?.type === "TSAsExpression" || node?.type === "TSTypeAssertion";
}

function isUnknownOrAnyAnnotation(typeAnnotation) {
  return typeAnnotation?.type === "TSUnknownKeyword" || typeAnnotation?.type === "TSAnyKeyword";
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow double type casts such as `as unknown as T` or `as any as T`",
    },
    schema: [],
  },
  create(context) {
    function checkAssertion(node) {
      const inner = unwrapParens(node.expression);
      if (!isAssertionNode(inner)) return;

      const innerKind = isUnknownOrAnyAnnotation(inner.typeAnnotation)
        ? inner.typeAnnotation.type === "TSUnknownKeyword"
          ? "as unknown as"
          : "as any as"
        : "chained type assertion";

      context.report({
        node,
        message: formatPromptError({
          ruleId: "PIFV-DOUBLE-CAST",
          summary: `禁止双重类型断言 (${innerKind})`,
          why: "as unknown as / 链式强转会彻底绕过 TypeScript 结构类型检查，隐藏运行期崩溃与契约漂移风险。",
          fix: "1. 为外部输入或 JSON 数据使用 Zod schema.parse() 或显式类型守卫函数 (x is T)；2. 若对接第三方 SDK 类型不匹配，编写窄接口 Adapter 或工厂函数替代强转。",
          ref: "packages/shared/src/schemas.ts",
        }),
      });
    }

    return {
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion,
    };
  },
};
