import path from "node:path";

import { formatPromptError, repoRelativePath, toPosix } from "./utils.mjs";

const LAYER_DAG = {
  "@pifv/shared": [],
  "@pifv/fs-guard": ["@pifv/shared"],
  "@pifv/watcher": ["@pifv/shared"],
  "@pifv/pi-bridge": ["@pifv/shared"],
  "@pifv/api-contract": ["@pifv/shared"],
  "@pifv/pipeline": ["@pifv/shared", "@pifv/fs-guard", "@pifv/pi-bridge", "@pifv/watcher"],
  "@pifv/pi-file-tools": ["@pifv/shared", "@pifv/fs-guard", "@pifv/pipeline"],
  "@pifv/server": [
    "@pifv/shared",
    "@pifv/fs-guard",
    "@pifv/watcher",
    "@pifv/pi-bridge",
    "@pifv/api-contract",
    "@pifv/pipeline",
    "@pifv/pi-file-tools",
  ],
  "@pifv/cli": [
    "@pifv/shared",
    "@pifv/fs-guard",
    "@pifv/watcher",
    "@pifv/pi-bridge",
    "@pifv/api-contract",
    "@pifv/pipeline",
    "@pifv/pi-file-tools",
    "@pifv/server",
  ],
};

function packageInfoForRelPath(relPath) {
  const pkgMatch = /^packages\/([^/]+)(?:\/|$)/.exec(relPath);
  if (pkgMatch) {
    return {
      pkgName: `@pifv/${pkgMatch[1]}`,
      pkgRoot: `packages/${pkgMatch[1]}`,
    };
  }
  const extMatch = /^extensions\/([^/]+)(?:\/|$)/.exec(relPath);
  if (extMatch && extMatch[1] === "pi-file-tools") {
    return {
      pkgName: "@pifv/pi-file-tools",
      pkgRoot: "extensions/pi-file-tools",
    };
  }
  return null;
}

function isInsidePkgRoot(pkgRoot, targetRelPath) {
  return targetRelPath === pkgRoot || targetRelPath.startsWith(`${pkgRoot}/`);
}

function getLiteralSpecifier(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Enforce PiFileVault monorepo package layer DAG and entrypoint-only imports",
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (!relPath) return {};
    const currentPkg = packageInfoForRelPath(relPath);

    function checkSpecifier(node, specifier) {
      if (!specifier) return;

      // .pi/extensions/pifv.ts is the thin loader bridge to extensions/pi-file-tools/index.ts.
      if (relPath === ".pi/extensions/pifv.ts" && specifier === "../../extensions/pi-file-tools/index.ts") {
        return;
      }

      if (specifier.startsWith("@pifv/")) {
        const deepMatch = /^(@pifv\/[^/]+)\/(.+)$/.exec(specifier);
        if (deepMatch) {
          const pkg = deepMatch[1];
          context.report({
            node,
            message: formatPromptError({
              ruleId: "PIFV-LAYER",
              summary: `禁止绕过包入口深导入 "${specifier}"`,
              why: "绕过 package.json exports 直接导入 src/ 或 dist/ 会破坏包封装、构建顺序与类型契约。",
              fix: `1. 在目标包 ${pkg}/src/index.ts 显式导出所需符号；2. 将当前导入改为 "${pkg}"；3. 若修改了导出请运行 pnpm build。`,
              ref: "packages/shared/src/index.ts",
            }),
          });
          return;
        }

        if (currentPkg && specifier !== currentPkg.pkgName) {
          const allowed = LAYER_DAG[currentPkg.pkgName] ?? [];
          if (!allowed.includes(specifier)) {
            context.report({
              node,
              message: formatPromptError({
                ruleId: "PIFV-LAYER",
                summary: `${currentPkg.pkgName} 不允许依赖 ${specifier}`,
                why: `违反分层 DAG（${currentPkg.pkgName} 允许依赖: [${allowed.join(", ") || "无"}]），会导致循环依赖或安全边界泄漏。`,
                fix: `1. 将共享类型/纯函数下沉到 @pifv/shared（或由上层通过依赖注入传入回调）；2. 移除对 ${specifier} 的直接导入。`,
                ref: "eslint.config.js",
              }),
            });
          }
        }
        return;
      }

      if (specifier.startsWith(".") && currentPkg) {
        const dir = path.posix.dirname(relPath);
        const resolved = toPosix(path.posix.normalize(path.posix.join(dir, specifier)));
        if (!isInsidePkgRoot(currentPkg.pkgRoot, resolved)) {
          const targetPkg = packageInfoForRelPath(resolved);
          const suggestion = targetPkg
            ? `请改为通过包入口 "${targetPkg.pkgName}" 导入`
            : "请将该能力迁入本包或 @pifv/shared";
          context.report({
            node,
            message: formatPromptError({
              ruleId: "PIFV-LAYER",
              summary: `禁止跨包相对路径导入 "${specifier}"`,
              why: "跨包相对导入会绕过 workspace 边界、破坏独立 tsc 构建并造成循环引用。",
              fix: `1. 移除相对路径 "${specifier}"；2. ${suggestion}；3. 确认依赖方向符合分层 DAG。`,
              ref: "tsconfig.base.json",
            }),
          });
        }
      }
    }

    return {
      ImportDeclaration(node) {
        checkSpecifier(node.source, getLiteralSpecifier(node.source));
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkSpecifier(node.source, getLiteralSpecifier(node.source));
      },
      ExportAllDeclaration(node) {
        checkSpecifier(node.source, getLiteralSpecifier(node.source));
      },
      ImportExpression(node) {
        checkSpecifier(node.source, getLiteralSpecifier(node.source));
      },
      TSImportType(node) {
        if (node.argument?.type === "TSLiteralType") {
          checkSpecifier(node.argument, getLiteralSpecifier(node.argument.literal));
        }
      },
    };
  },
};
