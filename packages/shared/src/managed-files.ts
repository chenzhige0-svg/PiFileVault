import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import { isInsideRoot } from "./paths.js";

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function assertManagedPath(root: string, target: string): Promise<void> {
  const base = path.resolve(root);
  const file = path.resolve(target);
  if (!isInsideRoot(base, file)) throw new Error(`Path outside managed directory: ${target}`);
  for (let cursor = file; ; cursor = path.dirname(cursor)) {
    const info = await lstat(cursor).catch((error: unknown) => {
      if (!isMissingFile(error)) throw error;
      return undefined;
    });
    if (info && (info.isSymbolicLink() || path.relative(cursor, await realpath(cursor)) !== "")) {
      throw new Error(`Linked managed path: ${cursor}`);
    }
    if (cursor === base) break;
  }
}

export async function readManagedText(root: string, file: string, maxBytes = 64 * 1024): Promise<string> {
  await assertManagedPath(root, file);
  if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular file: ${file}`);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes)
      throw new Error(`Expected a file of at most ${maxBytes} bytes: ${file}`);
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new Error(`File exceeds ${maxBytes} bytes: ${file}`);
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
