import type { ProjectLibraryRecord, ProjectLibrarySessionContext } from "@pifv/api-contract";

import { ServerError } from "./errors.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

/** Validates that a Web Copilot session may act on a project or library. */
export class ProjectLibrarySessionGuard {
  constructor(
    private readonly getContext: (sessionId: string) => ProjectLibrarySessionContext | undefined,
    private readonly store: ProjectLibraryStore,
  ) {}

  assertSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    const context = this.getContext(sessionId);
    if (!context || context.kind !== "project-library") {
      throw new ServerError(
        409,
        "LIBRARY_SESSION_MISMATCH",
        `Session ${sessionId} is not bound to a project library`,
      );
    }
  }

  assertRecord(sessionId: string | undefined, record: ProjectLibraryRecord): void {
    if (!sessionId) return;
    const context = this.getContext(sessionId);
    if (!context || context.kind !== "project-library") {
      throw new ServerError(
        409,
        "LIBRARY_SESSION_MISMATCH",
        `Session ${sessionId} is not bound to a project library`,
      );
    }
    if (context.libraryId && context.libraryId !== record.id) {
      throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session is bound to a different library");
    }
    if (
      record.sourceId &&
      record.projectPath &&
      (context.sourceId !== record.sourceId || context.projectPath !== record.projectPath)
    ) {
      throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session project does not match the library");
    }
  }

  async access(
    sessionId: string | undefined,
    input: { libraryId?: string; sourceId?: string; projectPath?: string },
  ): Promise<ProjectLibrarySessionContext | undefined> {
    if (!sessionId) return undefined;
    const context = this.getContext(sessionId);
    if (!context || context.kind !== "project-library") {
      throw new ServerError(
        409,
        "LIBRARY_SESSION_MISMATCH",
        `Session ${sessionId} is not bound to a project library`,
      );
    }
    if (input.sourceId && context.sourceId !== input.sourceId) {
      throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session source does not match this tool call");
    }
    if (input.projectPath && context.projectPath !== input.projectPath) {
      throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session project does not match this tool call");
    }
    if (input.libraryId) {
      const stored = await this.store.readExisting(input.libraryId);
      if (context.libraryId && context.libraryId !== input.libraryId) {
        throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session is bound to a different library");
      }
      if (
        stored.record.sourceId &&
        stored.record.projectPath &&
        (context.sourceId !== stored.record.sourceId || context.projectPath !== stored.record.projectPath)
      ) {
        throw new ServerError(409, "LIBRARY_SESSION_MISMATCH", "Session project does not match the library");
      }
    }
    return context;
  }
}
