/**
 * Ownership is deliberately separate from classification. The pipeline only
 * asks which project contract (if any) already owns this source path; it never
 * guesses ownership from extensions or directories.
 */
export type ProjectOwnership =
  | { kind: "none" }
  | { kind: "owned"; libraryId: string; contractVersion: number; subdir: string }
  | { kind: "ambiguous"; candidates: Array<{ libraryId: string; subdir: string }> };

export interface ProjectOwnershipResolver {
  resolve(input: { sourceId: string; filePath: string }): Promise<ProjectOwnership>;
}
