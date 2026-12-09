import { formatPromptError, repoRelativePath } from "./utils.mjs";

function isDescribeCallWithNonEmptyString(callNode) {
  if (
    callNode?.type !== "CallExpression" ||
    callNode.callee?.type !== "MemberExpression" ||
    callNode.callee.computed ||
    callNode.callee.property?.type !== "Identifier" ||
    callNode.callee.property.name !== "describe"
  ) {
    return false;
  }
  const arg = callNode.arguments?.[0];
  return arg?.type === "Literal" && typeof arg.value === "string" && arg.value.trim().length > 0;
}

function hasDescribeInChain(expr) {
  let cursor = expr;
  while (cursor) {
    if (cursor.type === "CallExpression") {
      if (isDescribeCallWithNonEmptyString(cursor)) return true;
      if (cursor.callee?.type === "MemberExpression") {
        cursor = cursor.callee.object;
        continue;
      }
      break;
    }
    if (cursor.type === "MemberExpression") {
      cursor = cursor.object;
      continue;
    }
    break;
  }
  return false;
}

function isZodObjectCall(node) {
  return (
    node?.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object?.type === "Identifier" &&
    node.callee.object.name === "z" &&
    node.callee.property?.type === "Identifier" &&
    node.callee.property.name === "object" &&
    node.arguments?.[0]?.type === "ObjectExpression"
  );
}

function propKeyName(prop) {
  if (prop.key?.type === "Identifier") return prop.key.name;
  if (prop.key?.type === "Literal") return String(prop.key.value);
  return "(field)";
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: 'Require .describe("...") on every field of exported Zod z.object({...}) schemas',
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (relPath !== "packages/shared/src/schemas.ts") return {};

    function inspectNodeForZodObjects(node, schemaName) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) inspectNodeForZodObjects(item, schemaName);
        return;
      }

      if (isZodObjectCall(node)) {
        const objExpr = node.arguments[0];
        for (const prop of objExpr.properties) {
          if (prop.type !== "Property") continue;
          const field = propKeyName(prop);
          if (!hasDescribeInChain(prop.value)) {
            context.report({
              node: prop,
              message: formatPromptError({
                ruleId: "PIFV-SCHEMA-DESCRIBE",
                summary: `${schemaName}.${field} 缺少 .describe("...") 说明`,
                why: "packages/shared/src/schemas.ts 是配置与契约的唯一真相源（Single Source of Truth），字段文档必须内嵌在 Zod Schema 中以便自文档化与 JSON/OpenAPI 导出。",
                fix: `在 ${schemaName}.${field} 的链式调用中补充 .describe("简明字段含义与约束")，并移除上方重复的块注释。`,
                ref: "packages/shared/src/schemas.ts",
              }),
            });
          }
          inspectNodeForZodObjects(prop.value, `${schemaName}.${field}`);
        }
        return;
      }

      for (const [key, value] of Object.entries(node)) {
        if (key === "parent") continue;
        if (value && typeof value === "object") {
          inspectNodeForZodObjects(value, schemaName);
        }
      }
    }

    return {
      ExportNamedDeclaration(node) {
        if (node.declaration?.type !== "VariableDeclaration") return;
        for (const declarator of node.declaration.declarations) {
          if (declarator.id.type === "Identifier" && declarator.init) {
            inspectNodeForZodObjects(declarator.init, declarator.id.name);
          }
        }
      },
    };
  },
};
