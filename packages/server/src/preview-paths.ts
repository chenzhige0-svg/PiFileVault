import { realpath } from "node:fs/promises";

import { isInsideRoot } from "@pifv/shared";

import { ServerError } from "./errors.js";
import type { ServerHost } from "./host.js";

function allowedPreviewRoots(host: ServerHost): string[] {
  const roots = new Set<string>([
    ...host.config.agent.sandbox.allowedRoots,
    ...host.config.sources.sources.filter((source) => source.enabled).map((source) => source.root),
  ]);
  return [...roots];
}

export async function assertPreviewPathAllowed(host: ServerHost, filePath: string): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(filePath);
  } catch {
    throw new ServerError(404, "NOT_FOUND", `File is no longer present: ${filePath}`);
  }
  const roots = allowedPreviewRoots(host);
  if (!roots.some((root) => isInsideRoot(root, resolved))) {
    throw new ServerError(403, "PATH_OUTSIDE_SANDBOX", `Preview path escapes allowed roots: ${filePath}`);
  }
}
