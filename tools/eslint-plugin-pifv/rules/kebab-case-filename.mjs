import path from "node:path";

import { formatPromptError, repoRelativePath } from "./utils.mjs";

const KEBAB_TS_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.test)?\.ts$/;
const KEBAB_JS_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:js|mjs)$/;

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Enforce pure kebab-case filenames without compound suffixes like .extension.ts",
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (!relPath) return {};
    if (
      !relPath.startsWith("packages/") &&
      !relPath.startsWith("extensions/") &&
      !relPath.startsWith(".pi/")
    ) {
      return {};
    }

    const base = path.posix.basename(relPath);
    const isTs = base.endsWith(".ts");
    const valid = isTs ? KEBAB_TS_PATTERN.test(base) : KEBAB_JS_PATTERN.test(base);
    if (valid) return {};

    return {
      Program(node) {
        context.report({
          node,
          message: formatPromptError({
            ruleId: "PIFV-FILENAME",
            summary: `文件名 "${base}" 不符合纯 kebab-case 规范`,
            why: "禁止驼峰命名、下划线以及 .extension.ts 等多段复合后缀，以保持全仓模块路径一致可预测。",
            fix: `1. 将文件重命名为纯小写连字符格式（源码 <name>.ts，测试 <name>.test.ts）；2. 同步更新所有导入路径与 package.json / tsconfig 引用。`,
            ref: "packages/pi-bridge/src/router-tools.ts",
          }),
        });
      },
    };
  },
};
