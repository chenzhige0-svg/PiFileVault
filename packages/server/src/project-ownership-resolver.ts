import path from "node:path";

import type { ProjectOwnership, ProjectOwnershipResolver } from "@pifv/pipeline";
import { isInsideRoot, type SourcePolicy } from "@pifv/shared";

import type { ProjectLibraryStore } from "./project-library-store.js";

export interface ProjectOwnershipOptions {
  store: ProjectLibraryStore;
  sources(): readonly SourcePolicy[];
  now?: () => number;
  cacheMs?: number;
}

/**
 * Server-side implementation injected into @pifv/pipeline. Ownership comes only
 * from active, non-drifted bindings; extensions and directory names are never
 * used as a fallback. L1 never calls this resolver.
 */
export function createProjectOwnershipResolver(options: ProjectOwnershipOptions): ProjectOwnershipResolver {
  const cacheMs = options.cacheMs ?? 1_000;
  const now = options.now ?? (() => Date.now());
  let cachedAt = 0;
  let cached: Awaited<ReturnType<ProjectLibraryStore["readAllStates"]>> | undefined;

  async function states(): Promise<NonNullable<typeof cached>> {
    if (cached && now() - cachedAt < cacheMs) return cached;
    cached = await options.store.readAllStates();
    cachedAt = now();
    return cached;
  }

  return {
    async resolve(input): Promise<ProjectOwnership> {
      const source = options.sources().find((entry) => entry.id === input.sourceId);
      if (!source) return { kind: "none" };
      const candidates: Array<{ libraryId: string; subdir: string; contractVersion: number }> = [];
      for (const state of await states()) {
        const record = state.stored.record;
        if (record.status !== "active" || state.drift.length > 0) continue;
        for (const binding of record.bindings) {
          if (binding.sourceId !== input.sourceId) continue;
          const root =
            binding.subdir === "." ? source.root : path.join(source.root, ...binding.subdir.split("/"));
          if (!isInsideRoot(root, input.filePath)) continue;
          candidates.push({
            libraryId: record.id,
            subdir: binding.subdir,
            contractVersion: binding.contractVersion,
          });
        }
      }
      // Nested bindings of the same project are one authorization, not an
      // ambiguity. Keep the most specific subdir and the newest approval.
      const byLibrary = new Map<string, { libraryId: string; subdir: string; contractVersion: number }>();
      for (const candidate of candidates) {
        const existing = byLibrary.get(candidate.libraryId);
        if (
          !existing ||
          candidate.subdir.length > existing.subdir.length ||
          (candidate.subdir.length === existing.subdir.length &&
            candidate.contractVersion > existing.contractVersion)
        ) {
          byLibrary.set(candidate.libraryId, candidate);
        }
      }
      const libraries = [...byLibrary.values()];
      if (libraries.length === 0) return { kind: "none" };
      if (libraries.length > 1) {
        return {
          kind: "ambiguous",
          candidates: libraries.map((candidate) => ({
            libraryId: candidate.libraryId,
            subdir: candidate.subdir,
          })),
        };
      }
      const only = libraries[0];
      if (!only) return { kind: "none" };
      return {
        kind: "owned",
        libraryId: only.libraryId,
        contractVersion: only.contractVersion,
        subdir: only.subdir,
      };
    },
  };
}
