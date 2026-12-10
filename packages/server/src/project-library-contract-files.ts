import { readdir } from "node:fs/promises";
import path from "node:path";

import type { ProjectLibraryRecord } from "@pifv/api-contract";
import type { VaultArtifactRequest } from "@pifv/fs-guard";
import { toPosixPath } from "@pifv/shared";

import { LIBRARY_RULE_STORE } from "./project-library-rules.js";
import {
  contractDirectories,
  contractJson,
  LIBRARY_CONTRACT_FILE,
  LIBRARY_README_FILE,
  renderProjectReadme,
} from "./project-library-contract.js";

export interface ContractPaths {
  root: string;
  contract: string;
  readme: string;
  rule: string;
  versionedRules: string;
}

export function contractPaths(
  workspaceRoot: string,
  libraryId: string,
  targetDir: string,
  version: number,
): ContractPaths {
  const store = path.join(workspaceRoot, LIBRARY_RULE_STORE, libraryId);
  const target = path.join(workspaceRoot, ...toPosixPath(targetDir).split("/"));
  return {
    root: target,
    contract: path.join(target, LIBRARY_CONTRACT_FILE),
    readme: path.join(target, LIBRARY_README_FILE),
    rule: path.join(store, "rule.json"),
    versionedRules: path.join(store, "rules", `v${version}.json`),
  };
}

/** The four files of one contract version; content is fully deterministic. */
export function contractArtifacts(
  workspaceRoot: string,
  record: ProjectLibraryRecord,
): VaultArtifactRequest[] {
  const files = contractPaths(workspaceRoot, record.id, record.targetDir, record.rules.version);
  const payload = contractJson(record);
  const versioned = `${JSON.stringify(
    { libraryId: record.id, contractVersion: record.rules.version, rules: record.rules },
    null,
    2,
  )}\n`;
  return [
    { targetPath: files.contract, content: payload, reason: `project contract v${record.rules.version}` },
    {
      targetPath: files.readme,
      content: renderProjectReadme(record),
      reason: `rendered README v${record.rules.version}`,
    },
    {
      targetPath: files.versionedRules,
      content: versioned,
      reason: `rules snapshot v${record.rules.version}`,
    },
    { targetPath: files.rule, content: payload, reason: `rule.json mirror v${record.rules.version}` },
  ];
}

export function contractDirectoriesFor(workspaceRoot: string, record: ProjectLibraryRecord): string[] {
  const root = path.join(workspaceRoot, ...toPosixPath(record.targetDir).split("/"));
  return [
    root,
    ...contractDirectories(record).map((node) => path.join(workspaceRoot, ...node.path.split("/"))),
  ];
}

const MAX_ENTRIES = 5_000;
const MAX_DEPTH = 8;

/**
 * Undo pre-check: returns entries below the project (and its rule store) that
 * this transaction did not create. Symlinks are reported, never followed.
 */
export async function unexpectedContractEntries(input: {
  created: ReadonlySet<string>;
  roots: readonly string[];
  workspaceRoot: string;
}): Promise<string[]> {
  const unexpected: string[] = [];
  let visited = 0;
  const queue = input.roots.map((root) => ({ absolute: root, depth: 0 }));
  while (queue.length > 0 && visited < MAX_ENTRIES) {
    const current = queue.shift();
    if (!current) break;
    let entries;
    try {
      entries = await readdir(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_ENTRIES) break;
      const absolute = path.join(current.absolute, entry.name);
      const key =
        process.platform === "win32" ? path.resolve(absolute).toLowerCase() : path.resolve(absolute);
      if (!input.created.has(key)) {
        unexpected.push(toPosixPath(path.relative(input.workspaceRoot, absolute)));
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && current.depth + 1 <= MAX_DEPTH) {
        queue.push({ absolute, depth: current.depth + 1 });
      }
    }
  }
  return unexpected.slice(0, 20);
}
