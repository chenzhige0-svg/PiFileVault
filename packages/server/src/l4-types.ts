import type { L4FileKind } from "@pifv/api-contract";

export interface L4LibraryScanStatus {
  status: "idle" | "scanning" | "complete" | "failed";
  scanId?: string;
  startedAt?: number;
  completedAt?: number;
  files: number;
  error?: string;
}

export interface L4LibraryStatus {
  authorization: {
    workspaceSubdirs: string[];
    generation: number;
    updatedAt: number;
  };
  scan: L4LibraryScanStatus;
  authorizationError?: string;
}

export interface L4ContentData {
  ref: string;
  version: string;
  relativePath: string;
  kind: L4FileKind;
  mime: string;
  size: number;
  encoding: "utf8" | "base64";
  content: string;
  truncated: boolean;
}
