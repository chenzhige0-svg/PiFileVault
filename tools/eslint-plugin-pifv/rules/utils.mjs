import path from "node:path";
import { existsSync } from "node:fs";

const rootCache = new Map();

export function findWorkspaceRoot(filePath) {
  const dir = path.dirname(path.resolve(filePath));
  if (rootCache.has(dir)) return rootCache.get(dir);
  let cursor = dir;
  for (;;) {
    if (existsSync(path.join(cursor, "pnpm-workspace.yaml"))) {
      rootCache.set(dir, cursor);
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const fallback = process.cwd();
  rootCache.set(dir, fallback);
  return fallback;
}

export function toPosix(value) {
  return value.replace(/\\/g, "/");
}

export function repoRelativePath(context) {
  const filename = context.filename ?? context.getFilename?.() ?? "";
  if (!filename || filename === "<input>" || filename === "<text>") return "";
  const root = findWorkspaceRoot(filename);
  return toPosix(path.relative(root, path.resolve(filename)));
}

export function isTestFile(relPath) {
  return /(?:^|\/)test\/|\.test\.[cm]?[jt]s$/i.test(relPath);
}

export function unwrapParens(node) {
  let current = node;
  while (current && current.type === "ParenthesizedExpression") {
    current = current.expression;
  }
  return current;
}

export function formatPromptError({ ruleId, summary, why, fix, ref }) {
  return `[${ruleId}] ${summary} | Why: ${why} | Fix: ${fix} | Ref: ${ref}`;
}
