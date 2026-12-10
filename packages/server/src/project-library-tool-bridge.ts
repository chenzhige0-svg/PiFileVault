import {
  ProjectLibraryCreatePreviewRequestSchema,
  ProjectLibraryIdeaPreviewRequestSchema,
  ProjectLibraryImportPreviewRequestSchema,
  ProjectLibraryIntakePreviewRequestSchema,
  ProjectLibraryRulesPreviewRequestSchema,
  type ProjectLibraryPreview,
  type ProjectLibraryRecord,
} from "@pifv/api-contract";
import type { ProjectLibraryToolBridge } from "@pifv/pi-file-tools";

import type { ProjectLibraryService } from "./project-library-service.js";
import type { ProjectLibraryStore } from "./project-library-store.js";

function compactPreview(preview: ProjectLibraryPreview): Record<string, unknown> {
  return {
    previewId: preview.previewId,
    kind: preview.kind,
    status: preview.status,
    approvable: preview.approvable,
    conflicts: preview.conflicts.slice(0, 20),
    createdAt: preview.createdAt,
    expiresAt: preview.expiresAt,
    ...(preview.libraryId ? { libraryId: preview.libraryId } : {}),
    ...(preview.sourceId ? { sourceId: preview.sourceId } : {}),
    ...(preview.projectPath ? { projectPath: preview.projectPath } : {}),
    ...(preview.targetDir ? { targetDir: preview.targetDir } : {}),
    ruleVersion: preview.ruleVersion,
    ...(preview.baseRuleVersion !== undefined ? { baseRuleVersion: preview.baseRuleVersion } : {}),
    ...(preview.summary ? { summary: preview.summary } : {}),
    ...(preview.directoryTree ? { directoryTree: preview.directoryTree } : {}),
    ...(preview.accepts ? { accepts: preview.accepts } : {}),
    ...(preview.sources ? { sources: preview.sources } : {}),
    ...(preview.confirmations ? { confirmations: preview.confirmations } : {}),
    ...(preview.examples ? { examples: preview.examples } : {}),
    ...(preview.derivedFrom ? { derivedFrom: preview.derivedFrom } : {}),
    ...(preview.impact ? { impact: preview.impact } : {}),
    execution: preview.execution,
    ...(preview.items
      ? {
          items: preview.items.slice(0, 40).map((item) => ({
            path: item.path,
            verdict: item.verdict,
            action: item.action,
            matchedRules: item.matchedRules,
            ...(item.category ? { category: item.category } : {}),
            ...(item.targetPath ? { targetPath: item.targetPath } : {}),
            reason: item.reason,
            ...(item.conflict ? { conflict: item.conflict } : {}),
          })),
          itemCount: preview.items.length,
        }
      : {}),
  };
}

function compactRecord(record: ProjectLibraryRecord): Record<string, unknown> {
  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    ...(record.purpose ? { purpose: record.purpose } : {}),
    status: record.status,
    ...(record.sourceId ? { sourceId: record.sourceId } : {}),
    ...(record.sourceRoot ? { sourceRoot: record.sourceRoot } : {}),
    ...(record.projectPath ? { projectPath: record.projectPath } : {}),
    targetDir: record.targetDir,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.note ? { note: record.note } : {}),
    directories: record.directories,
    bindings: record.bindings,
    conflictPolicy: record.conflictPolicy,
    ...(record.provenance ? { provenance: record.provenance } : {}),
    rules: record.rules,
  };
}

/** Adapts the HTTP-facing service to the transport-neutral L3 tool bridge. */
export function createProjectLibraryToolBridge(
  service: ProjectLibraryService,
  store: ProjectLibraryStore,
): ProjectLibraryToolBridge {
  return {
    async discover(input) {
      const context = await service.assertToolAccess(input.sessionId, {});
      const discovery = await service.discover({
        ...(context?.sourceId
          ? { sourceId: context.sourceId }
          : input.sourceId
            ? { sourceId: input.sourceId }
            : {}),
        maxCandidates: 8,
      });
      const candidates = context
        ? discovery.candidates.filter((candidate) => candidate.projectPath === context.projectPath)
        : discovery.candidates;
      return {
        scannedAt: discovery.scannedAt,
        truncated: discovery.truncated,
        scannedRoots: discovery.scannedRoots,
        candidates: candidates.map((candidate) => ({
          candidateId: candidate.candidateId,
          sourceId: candidate.sourceId,
          projectPath: candidate.projectPath,
          name: candidate.name,
          proposedTargetDir: candidate.proposedTargetDir,
          confidence: candidate.confidence,
          score: candidate.score,
          fileCount: candidate.fileCount,
          markers: candidate.markers,
          extensions: candidate.extensions.slice(0, 6),
          samplePaths: candidate.samplePaths.slice(0, 12),
          reasons: candidate.reasons,
          target: candidate.target,
        })),
      };
    },
    async scanProject(input) {
      await service.assertToolAccess(input.sessionId, {
        sourceId: input.sourceId,
        projectPath: input.projectPath,
      });
      return service.scanProject({ sourceId: input.sourceId, projectPath: input.projectPath });
    },
    async read(input) {
      await service.assertToolAccess(input.sessionId, { libraryId: input.libraryId });
      const library = await service.get(input.libraryId);
      const [rules, results, target] = await Promise.all([
        service.rules(input.libraryId),
        service.results(input.libraryId, 10),
        store.inspectTarget(library.targetDir, await service.list()),
      ]);
      return {
        library: compactRecord(library),
        rulesVersion: rules.version,
        rulePath: rules.rulePath,
        target,
        results: results.items.map((transaction) => ({
          txId: transaction.txId,
          status: transaction.status,
          createdAt: transaction.createdAt,
          operations: transaction.operations.length,
          notes: transaction.notes?.slice(0, 300),
        })),
      };
    },
    async previewCreate(input) {
      const request = ProjectLibraryCreatePreviewRequestSchema.parse({
        ...input,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return compactPreview(await service.createPreview(request));
    },
    async previewRules(input) {
      const request = ProjectLibraryRulesPreviewRequestSchema.parse({
        rules: input.rules,
        ...(input.note ? { note: input.note } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return compactPreview(await service.createRulesPreview(input.libraryId, request));
    },
    async previewImport(input) {
      const request = ProjectLibraryImportPreviewRequestSchema.parse({
        ...(input.includePaths ? { includePaths: input.includePaths } : {}),
        ...(input.excludePaths ? { excludePaths: input.excludePaths } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return compactPreview(await service.createImportPreview(input.libraryId, request));
    },
    async previewIdea(input) {
      const request = ProjectLibraryIdeaPreviewRequestSchema.parse({
        name: input.name,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        targetDir: input.targetDir,
        ...(input.directories ? { directories: input.directories } : {}),
        rules: input.rules,
        ...(input.note ? { note: input.note } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return compactPreview(await service.createIdeaPreview(request));
    },
    async previewIntake(input) {
      await service.assertToolAccess(input.sessionId, { libraryId: input.libraryId });
      const request = ProjectLibraryIntakePreviewRequestSchema.parse({
        ...(input.note ? { note: input.note } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return compactPreview(await service.createIntakePreview(input.libraryId, request));
    },
    async getPreview(input) {
      const preview = service.getPreview(input.previewId);
      await service.assertToolAccess(input.sessionId, {
        ...(preview.sourceId ? { sourceId: preview.sourceId } : {}),
        ...(preview.projectPath ? { projectPath: preview.projectPath } : {}),
        ...((preview.kind === "rules" ||
          preview.kind === "binding" ||
          preview.kind === "intake" ||
          preview.kind === "import") &&
        preview.libraryId
          ? { libraryId: preview.libraryId }
          : {}),
      });
      return compactPreview(preview);
    },
    async commit(input) {
      const preview = service.getPreview(input.previewId);
      await service.assertToolAccess(input.sessionId, {
        ...(preview.sourceId ? { sourceId: preview.sourceId } : {}),
        ...(preview.projectPath ? { projectPath: preview.projectPath } : {}),
        ...((preview.kind === "rules" ||
          preview.kind === "binding" ||
          preview.kind === "intake" ||
          preview.kind === "import") &&
        preview.libraryId
          ? { libraryId: preview.libraryId }
          : {}),
      });
      const response = await service.approvePreview(input.previewId, {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
      return {
        preview: compactPreview(response.preview),
        ...(response.library ? { library: compactRecord(response.library) } : {}),
        ...(response.transaction
          ? {
              transaction: {
                txId: response.transaction.txId,
                status: response.transaction.status,
                operations: response.transaction.operations.length,
                notes: response.transaction.notes?.slice(0, 300),
              },
            }
          : {}),
      };
    },
  };
}
