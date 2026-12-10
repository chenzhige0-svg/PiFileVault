import type { RouterMode, LoadedConfig } from "@pifv/shared";
import type { PipelineRuntime, PlanStore } from "@pifv/pipeline";
import {
  errorText as l3ErrorText,
  resolveInputPath as l3ResolveInputPath,
  toolText as l3Text,
  type L3Mutation,
  type L3ToolDeps,
  type L4ToolBridge,
  type ProjectLibraryToolBridge,
} from "@pifv/pi-file-tools";

export interface HostL3DepsSource {
  config: LoadedConfig;
  runtime: PipelineRuntime;
  runtimeFor(mode: RouterMode): Promise<PipelineRuntime>;
  planStore: PlanStore;
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  afterMutation(mutation: L3Mutation): Promise<void>;
  l4: L4ToolBridge;
  guardWorkspaceTargets(paths: string[]): Promise<void>;
  assertUndoAllowed(input: { txId?: string; last?: boolean }): Promise<void>;
  library: ProjectLibraryToolBridge;
}

/** Binds the server's live runtime, lock and bridges to the L3 tool contract. */
export function buildHostL3Deps(source: HostL3DepsSource): L3ToolDeps {
  return {
    config: () =>
      Promise.resolve({
        ...source.config,
        agent: {
          ...source.config.agent,
          router: { ...source.config.agent.router, mode: source.runtime.router.id },
        },
      }),
    runtimeFor: (mode) => source.runtimeFor(mode),
    planStore: source.planStore,
    text: l3Text,
    errorText: l3ErrorText,
    resolveInputPath: l3ResolveInputPath,
    withMutationLock: (operation) => source.runExclusive(operation),
    afterMutation: (mutation) => source.afterMutation(mutation),
    l4: source.l4,
    guardWorkspaceTargets: (paths) => source.guardWorkspaceTargets(paths),
    assertUndoAllowed: (input) => source.assertUndoAllowed(input),
    library: source.library,
  };
}
