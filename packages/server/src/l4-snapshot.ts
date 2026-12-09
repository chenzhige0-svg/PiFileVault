import path from "node:path";

import type { L4FileEntry } from "@pifv/api-contract";

import { ServerError } from "./errors.js";
import { createFileRef, createManifestCursor, parseFileRef, parseManifestCursor } from "./l4-refs.js";
import type { L4ScannedFile } from "./l4-scan.js";

export interface L4SnapshotFile extends L4ScannedFile {
  ref: string;
}

export interface L4Snapshot {
  scanId: string;
  completedAt: number;
  files: L4SnapshotFile[];
  byPath: Map<string, L4SnapshotFile>;
  byRef: Map<string, L4SnapshotFile>;
  byVersion: Map<string, L4SnapshotFile[]>;
}

export interface L4ManifestPageData {
  protocolVersion: 1;
  scanId: string;
  complete: boolean;
  items: L4FileEntry[];
  total: number;
  generatedAt: number;
  nextCursor?: string;
}

export interface L4PluginHitInput {
  ref: string;
  version: string;
  title: string;
  page?: number;
  section?: string;
  excerpt: string;
  score?: number;
}

export interface L4ValidatedHit {
  ref: string;
  version: string;
  relativePath: string;
  title: string;
  page?: number;
  section?: string;
  excerpt: string;
  score?: number;
}

export function buildSnapshot(
  secret: string,
  authorizationGeneration: number,
  scanId: string,
  files: L4ScannedFile[],
  completedAt: number,
): L4Snapshot {
  const byPath = new Map<string, L4SnapshotFile>();
  const byRef = new Map<string, L4SnapshotFile>();
  const byVersion = new Map<string, L4SnapshotFile[]>();
  for (const file of files) {
    const ref = createFileRef(secret, {
      relativePath: file.relativePath,
      version: file.version,
      authorizationGeneration,
    });
    const stored: L4SnapshotFile = { ...file, ref };
    byPath.set(file.relativePath, stored);
    byRef.set(ref, stored);
    byVersion.set(file.version, [...(byVersion.get(file.version) ?? []), stored]);
  }
  return { scanId, completedAt, files: [...byRef.values()], byPath, byRef, byVersion };
}

export function toFileEntry(file: L4SnapshotFile): L4FileEntry {
  return {
    ref: file.ref,
    relativePath: file.relativePath,
    version: file.version,
    size: file.size,
    modifiedAt: file.modifiedAt,
    kind: file.kind,
    mime: file.mime,
    title: file.title,
    tags: file.tags,
    ...(file.project ? { project: file.project } : {}),
    ...(file.category ? { category: file.category } : {}),
    ...(file.ledgerId ? { ledgerId: file.ledgerId } : {}),
  };
}

export function manifestPage(
  snapshot: L4Snapshot,
  secret: string,
  input: { cursor?: string; limit: number },
): L4ManifestPageData {
  let offset = 0;
  if (input.cursor) {
    const cursor = parseManifestCursor(secret, input.cursor);
    if (!cursor) throw new ServerError(400, "L4_CURSOR_INVALID", "Manifest cursor is invalid");
    if (cursor.scanId !== snapshot.scanId) {
      throw new ServerError(409, "L4_SCAN_CHANGED", "The manifest changed; restart from the first page", {
        scanId: snapshot.scanId,
      });
    }
    offset = cursor.offset;
  }

  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit)));
  const total = snapshot.files.length;
  const slice = snapshot.files.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const complete = nextOffset >= total;
  return {
    protocolVersion: 1,
    scanId: snapshot.scanId,
    complete,
    items: slice.map(toFileEntry),
    total,
    generatedAt: snapshot.completedAt,
    ...(complete
      ? {}
      : { nextCursor: createManifestCursor(secret, { scanId: snapshot.scanId, offset: nextOffset }) }),
  };
}

/**
 * Resolves a reference against the committed snapshot. Disk state is checked by
 * the caller so this helper stays deterministic and easy to unit test.
 */
export function currentSnapshotEntry(
  snapshot: L4Snapshot,
  secret: string,
  authorizationGeneration: number,
  ref: string,
  expectedVersion?: string,
): L4SnapshotFile {
  const payload = parseFileRef(secret, ref);
  if (!payload) throw new ServerError(400, "L4_REF_INVALID", "L4 file reference is invalid");
  if (payload.authorizationGeneration !== authorizationGeneration) {
    throw new ServerError(
      403,
      "L4_AUTHORIZATION_REVOKED",
      "L4 authorization changed after this reference was issued",
      { relativePath: payload.relativePath },
    );
  }
  if (expectedVersion && expectedVersion !== payload.version) {
    throw new ServerError(409, "L4_FILE_CHANGED", "The expected version does not match the reference", {
      relativePath: payload.relativePath,
      expectedVersion,
      referenceVersion: payload.version,
    });
  }

  const atPath = snapshot.byPath.get(payload.relativePath);
  if (atPath) {
    if (atPath.version !== payload.version) {
      throw new ServerError(409, "L4_FILE_CHANGED", "The file changed after this reference was issued", {
        relativePath: payload.relativePath,
        currentRef: atPath.ref,
        currentVersion: atPath.version,
      });
    }
    return atPath;
  }

  const candidates = (snapshot.byVersion.get(payload.version) ?? [])
    .filter((candidate) => candidate.relativePath !== payload.relativePath)
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const sameName = candidates.filter(
    (candidate) => path.basename(candidate.relativePath) === path.basename(payload.relativePath),
  );
  const moved = sameName.length === 1 ? sameName[0] : candidates.length === 1 ? candidates[0] : undefined;
  if (moved) {
    throw new ServerError(409, "L4_FILE_MOVED", "The file moved after this reference was issued", {
      previousRelativePath: payload.relativePath,
      relativePath: moved.relativePath,
      currentRef: moved.ref,
      currentVersion: moved.version,
    });
  }
  throw new ServerError(409, "L4_FILE_DELETED", "The file no longer exists in the authorized snapshot", {
    relativePath: payload.relativePath,
  });
}

export function sanitizeExcerpt(value: string, maxChars: number): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Drops any hit whose ref is not in the current snapshot or whose version changed. */
export function revalidateHits(
  snapshot: L4Snapshot,
  secret: string,
  authorizationGeneration: number,
  hits: readonly L4PluginHitInput[],
  options: { limit: number; maxExcerptChars: number },
): { hits: L4ValidatedHit[]; filtered: number } {
  const validated: L4ValidatedHit[] = [];
  let filtered = 0;
  const limit = Math.max(1, Math.min(20, options.limit));
  const maxExcerpt = Math.max(40, Math.min(600, options.maxExcerptChars));

  for (const hit of hits) {
    if (validated.length >= limit) break;
    const payload = parseFileRef(secret, hit.ref);
    if (!payload || payload.authorizationGeneration !== authorizationGeneration) {
      filtered += 1;
      continue;
    }
    const entry = snapshot.byRef.get(hit.ref);
    if (!entry || entry.version !== hit.version) {
      filtered += 1;
      continue;
    }
    const excerpt = sanitizeExcerpt(hit.excerpt, maxExcerpt);
    if (!excerpt) {
      filtered += 1;
      continue;
    }
    validated.push({
      ref: entry.ref,
      version: entry.version,
      relativePath: entry.relativePath,
      title: hit.title.trim().slice(0, 500) || entry.title,
      ...(hit.page !== undefined ? { page: hit.page } : {}),
      ...(hit.section ? { section: hit.section.trim().slice(0, 300) } : {}),
      excerpt,
      ...(hit.score !== undefined && Number.isFinite(hit.score) ? { score: hit.score } : {}),
    });
  }
  return { hits: validated, filtered };
}
