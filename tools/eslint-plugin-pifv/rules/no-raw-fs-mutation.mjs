import { formatPromptError, isTestFile, repoRelativePath } from "./utils.mjs";

const BANNED_FS_MUTATIONS = new Set([
  "unlink",
  "unlinkSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "rename",
  "renameSync",
  "copyFile",
  "copyFileSync",
  "writeFile",
  "writeFileSync",
]);

const FS_MODULE_PATTERN = /^(?:node:)?fs(?:\/promises)?$/;
const FS_NAMESPACE_HINTS = new Set(["fs", "fsp", "fsPromises", "promises"]);

function isExempt(relPath) {
  if (!relPath) return true;
  if (isTestFile(relPath)) return true;
  if (relPath.startsWith("packages/fs-guard/src/")) return true;
  if (relPath === "packages/shared/src/atomic-write.ts") return true;
  // Cross-process coordination: atomic lock files and daemon handoff markers.
  if (relPath === "packages/shared/src/process-lock.ts") return true;
  if (relPath === "packages/shared/src/daemon-control.ts") return true;
  return false;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow raw filesystem mutation calls outside @pifv/fs-guard",
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (isExempt(relPath)) return {};

    const fsNamespaceBindings = new Set();
    const directBannedBindings = new Set();

    function report(node, methodName) {
      context.report({
        node,
        message: formatPromptError({
          ruleId: "PIFV-FS",
          summary: `禁止在 @pifv/fs-guard 之外直接调用原生文件系统写删 API (${methodName})`,
          why: "所有用户/沙盒文件移动、写入与软删除必须经过 @pifv/fs-guard 校验 allowedRoots、SHA-256 与 SQLite 账本以保障原子性与可回滚。",
          fix: "1. 用户数据或沙盒文件变更改用 @pifv/fs-guard（FileExecutor / 沙盒原子辅助函数）；2. 若为配置/Skill/JSON 缓存原子写入，改用 @pifv/shared 的 writeFileAtomic/writeFileAtomicSync。",
          ref: "packages/fs-guard/src/executor.ts",
        }),
      });
    }

    return {
      ImportDeclaration(node) {
        const source = node.source?.value;
        if (typeof source !== "string" || !FS_MODULE_PATTERN.test(source)) return;

        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportNamespaceSpecifier") {
            fsNamespaceBindings.add(specifier.local.name);
            continue;
          }
          if (specifier.type === "ImportSpecifier") {
            const importedName = specifier.imported.type === "Identifier" ? specifier.imported.name : "";
            if (importedName === "promises") {
              fsNamespaceBindings.add(specifier.local.name);
            } else if (BANNED_FS_MUTATIONS.has(importedName)) {
              directBannedBindings.add(specifier.local.name);
              report(specifier, importedName);
            }
          }
        }
      },
      CallExpression(node) {
        const { callee } = node;
        if (callee.type === "Identifier") {
          if (directBannedBindings.has(callee.name)) {
            report(callee, callee.name);
          }
          return;
        }
        if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
          const methodName = callee.property.name;
          if (!BANNED_FS_MUTATIONS.has(methodName)) return;

          if (callee.object.type === "Identifier") {
            const objName = callee.object.name;
            if (fsNamespaceBindings.has(objName) || FS_NAMESPACE_HINTS.has(objName)) {
              report(callee, `${objName}.${methodName}`);
            }
            return;
          }
          if (
            callee.object.type === "MemberExpression" &&
            !callee.object.computed &&
            callee.object.property.type === "Identifier" &&
            callee.object.property.name === "promises"
          ) {
            report(callee, `promises.${methodName}`);
          }
        }
      },
    };
  },
};
