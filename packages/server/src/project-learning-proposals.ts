import path from "node:path";

import type { ProjectLibraryRulesInput } from "@pifv/api-contract";
import type { ProjectProposalSink } from "@pifv/pipeline";
import { deriveNamePattern, learnedRuleId, toPosixPath } from "@pifv/shared";

import type { ProjectLibraryService } from "./project-library-service.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

export interface ProjectProposalOptions {
  service: ProjectLibraryService;
  store: ProjectLibraryStore;
  workspaceDir(): string;
}

function relativeToLibrary(
  workspaceDir: string,
  targetDir: string,
  correctedDir: string,
): string | undefined {
  const root = toPosixPath(path.posix.join(workspaceDir, targetDir));
  const corrected = toPosixPath(correctedDir);
  const rootLower = root.toLowerCase();
  const correctedLower = corrected.toLowerCase();
  if (correctedLower !== rootLower && !correctedLower.startsWith(`${rootLower}/`)) return undefined;
  const relative = corrected.slice(root.length).replace(/^\/+/, "");
  return relative || undefined;
}

/**
 * Turns a repeated correction into a project-scoped rule preview. The global
 * `rules.proposed.yaml` path is only used when no active binding owns the
 * correction's source and destination.
 */
export function createProjectProposalSink(options: ProjectProposalOptions): ProjectProposalSink {
  return {
    async propose(input) {
      const sourceIds = [
        ...new Set(input.samples.map((sample) => sample.sourceId).filter((id): id is string => Boolean(id))),
      ];
      if (sourceIds.length === 0) return { handled: false };
      const states = await options.store.readAllStates();
      const workspaceDir = options.workspaceDir();
      for (const state of states) {
        const record = state.stored.record;
        if (record.status !== "active" || state.drift.length > 0) continue;
        if (!record.bindings.some((binding) => sourceIds.includes(binding.sourceId))) continue;
        const relative = relativeToLibrary(workspaceDir, record.targetDir, input.preference.correctedDir);
        if (!relative) continue;
        const ruleId = learnedRuleId(input.preference);
        const namePattern = deriveNamePattern(input.samples.map((sample) => sample.fileName));
        const categoryId = "learned";
        const rule = {
          id: ruleId,
          effect: "include" as const,
          reason: `Learned from ${input.samples.length} correction(s) in this project`,
          ...(input.preference.fileExt ? { extensions: [input.preference.fileExt] } : {}),
          ...(namePattern ? { names: [`${namePattern}*`] } : {}),
          category: categoryId,
        };
        if (!rule.extensions && !rule.names) continue;
        const rules: ProjectLibraryRulesInput = {
          rules: [...record.rules.rules.filter((entry) => entry.id !== ruleId), rule].slice(0, 80),
          categories: [
            ...record.rules.categories.filter((category) => category.id !== categoryId),
            {
              id: categoryId,
              label: input.preference.category ?? "Learned",
              targetDir: relative,
            },
          ],
          defaultCategory: record.rules.defaultCategory,
          uncertain: "needs_confirmation",
        };
        const preview = await options.service.createRulesPreview(record.id, {
          rules,
          note: `Learning proposal for ${ruleId}`,
          derivedFrom: {
            sampleCount: input.samples.length,
            sampleFileNames: input.samples.map((sample) => sample.fileName),
            signature: input.preference.signature,
          },
        });
        return {
          handled: true,
          file: `project-library:${record.id}/${preview.previewId}`,
          ruleId,
        };
      }
      return { handled: false };
    },
  };
}
