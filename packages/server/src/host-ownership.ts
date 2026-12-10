import type { LoadedConfig } from "@pifv/shared";
import type { PipelineRuntime } from "@pifv/pipeline";

import { createProjectOwnershipResolver } from "./project-ownership-resolver.js";
import { createProjectProposalSink } from "./project-learning-proposals.js";
import type { ProjectLibraryService } from "./project-library-service.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

export interface ProjectOwnershipBinding {
  runtime: PipelineRuntime;
  store: ProjectLibraryStore;
  service: ProjectLibraryService;
  getConfig: () => LoadedConfig;
}

/** Reattaches project-library ownership and learning sinks to a new runtime.
 * NEIGHBOR-OVERLAP: assembly seam extracted by the permissions refactor; the
 * project-library wiring is additive and does not touch approval logic.
 */
export function attachProjectOwnership(binding: ProjectOwnershipBinding): PipelineRuntime {
  const { runtime, store, service, getConfig } = binding;
  runtime.pipeline.setProjectOwnershipResolver(
    createProjectOwnershipResolver({
      store,
      sources: () => getConfig().sources.sources,
    }),
  );
  runtime.learning.setProjectProposalSink(
    createProjectProposalSink({
      service,
      store,
      workspaceDir: () => getConfig().agent.sandbox.workspaceDir,
    }),
  );
  return runtime;
}
