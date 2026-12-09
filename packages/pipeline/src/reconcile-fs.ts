import { readdir } from "node:fs/promises";
import path from "node:path";

import { ignoreExpectedError } from "@pifv/shared";
import { pathExists } from "@pifv/fs-guard";

export function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function collectFilesUnder(rootDir: string, maxFiles = 50_000): Promise<string[]> {
  const results: string[] = [];
  if (!(await pathExists(rootDir))) return results;
  const queue = [path.resolve(rootDir)];

  let current: string | undefined;
  while (results.length < maxFiles && (current = queue.shift()) !== undefined) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (readError) {
      ignoreExpectedError(readError);
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        results.push(full);
        if (results.length >= maxFiles) break;
      }
    }
  }
  return results;
}
