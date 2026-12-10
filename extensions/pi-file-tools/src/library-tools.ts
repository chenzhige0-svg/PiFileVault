import { Type, type Static } from "typebox";

import type { AnyL3ToolDefinition, L3ToolDeps, L3ToolResult } from "./l3-tools-contract.js";

const RuleSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 80 }),
  effect: Type.Union([Type.Literal("include"), Type.Literal("exclude")]),
  reason: Type.String({ minLength: 1, maxLength: 500 }),
  extensions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 24 }), { maxItems: 64 })),
  pathGlobs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 64 })),
  names: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 64 })),
  category: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
});

const CategorySchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 80 }),
  label: Type.String({ minLength: 1, maxLength: 120 }),
  description: Type.Optional(Type.String({ maxLength: 500 })),
  targetDir: Type.String({ minLength: 1, maxLength: 300 }),
});

const RulesSchema = Type.Object({
  rules: Type.Array(RuleSchema, { maxItems: 80 }),
  categories: Type.Array(CategorySchema, { maxItems: 40 }),
  defaultCategory: Type.String({ minLength: 1, maxLength: 80 }),
  uncertain: Type.Optional(Type.Literal("needs_confirmation")),
});

const DiscoverSchema = Type.Object({
  sourceId: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
});
type DiscoverArgs = Static<typeof DiscoverSchema>;

const ScanSchema = Type.Object({
  sourceId: Type.String({ minLength: 1, maxLength: 160 }),
  projectPath: Type.String({ minLength: 1, maxLength: 600 }),
});
type ScanArgs = Static<typeof ScanSchema>;

const ReadSchema = Type.Object({
  libraryId: Type.String({ minLength: 1, maxLength: 160 }),
});
type ReadArgs = Static<typeof ReadSchema>;

const PreviewCreateSchema = Type.Object({
  sourceId: Type.String({ minLength: 1, maxLength: 160 }),
  projectPath: Type.String({ minLength: 1, maxLength: 600 }),
  targetDir: Type.String({ minLength: 1, maxLength: 300 }),
  rules: RulesSchema,
  note: Type.Optional(Type.String({ maxLength: 1000 })),
});
type PreviewCreateArgs = Static<typeof PreviewCreateSchema>;

const PreviewIdeaSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 200 }),
  purpose: Type.Optional(Type.String({ maxLength: 1000 })),
  targetDir: Type.String({ minLength: 1, maxLength: 300 }),
  directories: Type.Optional(
    Type.Array(
      Type.Object({
        path: Type.String({ minLength: 1, maxLength: 300 }),
        purpose: Type.String({ minLength: 1, maxLength: 500 }),
      }),
      { maxItems: 32 },
    ),
  ),
  rules: RulesSchema,
  note: Type.Optional(Type.String({ maxLength: 1000 })),
});
type PreviewIdeaArgs = Static<typeof PreviewIdeaSchema>;

const PreviewIntakeSchema = Type.Object({
  libraryId: Type.String({ minLength: 1, maxLength: 160 }),
  note: Type.Optional(Type.String({ maxLength: 1000 })),
});
type PreviewIntakeArgs = Static<typeof PreviewIntakeSchema>;

const PreviewRulesSchema = Type.Object({
  libraryId: Type.String({ minLength: 1, maxLength: 160 }),
  rules: RulesSchema,
  note: Type.Optional(Type.String({ maxLength: 1000 })),
});
type PreviewRulesArgs = Static<typeof PreviewRulesSchema>;

const PreviewImportSchema = Type.Object({
  libraryId: Type.String({ minLength: 1, maxLength: 160 }),
  includePaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 5000 })),
  excludePaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 5000 })),
  note: Type.Optional(Type.String({ maxLength: 1000 })),
});
type PreviewImportArgs = Static<typeof PreviewImportSchema>;

const CommitSchema = Type.Object({
  previewId: Type.String({ minLength: 1, maxLength: 200 }),
});
type CommitArgs = Static<typeof CommitSchema>;

function compact(value: unknown, maxChars = 12_000): string {
  const text = JSON.stringify(value, null, 2);
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... (truncated)` : text;
}

function unavailable(deps: L3ToolDeps): L3ToolResult {
  return deps.text("The project library service is not available in this runtime.");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) result[key] = entry;
  return result;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * These tools are registered with `scope: "library"` and must never be exposed
 * to ordinary Copilot sessions. Mutating commits still go through the shared
 * approval card and the server-side immutable preview.
 */
export function projectLibraryTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const bridge = deps.library;

  return [
    {
      name: "library_discover_projects",
      label: "Discover project-library candidates",
      description:
        "Read-only, bounded scan of authorized source roots. Returns candidate projects, evidence and proposed Workspace targets. Never creates a library.",
      parameters: DiscoverSchema,
      scope: "library",
      async execute(_id, params: DiscoverArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.discover({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              ...(params.sourceId ? { sourceId: params.sourceId } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_scan_project",
      label: "Scan a project for rule drafting",
      description:
        "Read-only metadata summary for one authorized project. Use it to draft allow/exclude rules and category mappings; content is not returned.",
      parameters: ScanSchema,
      scope: "library",
      async execute(_id, params: ScanArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.scanProject({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              sourceId: params.sourceId,
              projectPath: params.projectPath,
            }),
          ),
        );
      },
    },
    {
      name: "library_read",
      label: "Read a project library",
      description:
        "Read the persisted library record, approved rules version and recent fs-guard results. Use this after a restart instead of relying on chat history.",
      parameters: ReadSchema,
      scope: "library",
      async execute(_id, params: ReadArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.read({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              libraryId: params.libraryId,
            }),
          ),
        );
      },
    },
    {
      name: "library_preview_create",
      label: "Preview project-library creation",
      description:
        "Validate a target directory and complete rule set, then return an immutable create preview. Nothing is written until library_commit_preview is approved.",
      parameters: PreviewCreateSchema,
      scope: "library",
      async execute(_id, params: PreviewCreateArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.previewCreate({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              sourceId: params.sourceId,
              projectPath: params.projectPath,
              targetDir: params.targetDir,
              rules: params.rules,
              ...(params.note ? { note: params.note } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_preview_idea",
      label: "Preview a project created from one line of intent",
      description:
        "Build a source-less project contract preview: directory tree, accepted material, empty bindings, confirmation policy and evaluateFile examples. Nothing is written until approval.",
      parameters: PreviewIdeaSchema,
      scope: "library",
      async execute(_id, params: PreviewIdeaArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        if (!bridge.previewIdea) return deps.text("library_preview_idea is not supported by this host.");
        return deps.text(
          compact(
            await bridge.previewIdea({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              name: params.name,
              ...(params.purpose ? { purpose: params.purpose } : {}),
              targetDir: params.targetDir,
              ...(params.directories ? { directories: params.directories } : {}),
              rules: params.rules,
              ...(params.note ? { note: params.note } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_preview_intake",
      label: "Preview finished files for a bound project",
      description:
        "Scan every binding, ignore unfinished downloads and protected sidecars, pair subtitles, and return copy-only verdicts from the project contract.",
      parameters: PreviewIntakeSchema,
      scope: "library",
      async execute(_id, params: PreviewIntakeArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        if (!bridge.previewIntake) return deps.text("library_preview_intake is not supported by this host.");
        return deps.text(
          compact(
            await bridge.previewIntake({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              libraryId: params.libraryId,
              ...(params.note ? { note: params.note } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_preview_rules",
      label: "Preview a library rules update",
      description:
        "Preview the next rules version for one library. Approval writes a new fs-guard artifact and increments the version; old batches keep their bound version.",
      parameters: PreviewRulesSchema,
      scope: "library",
      async execute(_id, params: PreviewRulesArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.previewRules({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              libraryId: params.libraryId,
              rules: params.rules,
              ...(params.note ? { note: params.note } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_preview_import",
      label: "Preview the next library import batch",
      description:
        "Evaluate every scanned file against the library's approved rules and return included, excluded and needs-confirmation verdicts. Copy-only; originals stay in place.",
      parameters: PreviewImportSchema,
      scope: "library",
      async execute(_id, params: PreviewImportArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        return deps.text(
          compact(
            await bridge.previewImport({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              libraryId: params.libraryId,
              ...(params.includePaths ? { includePaths: params.includePaths } : {}),
              ...(params.excludePaths ? { excludePaths: params.excludePaths } : {}),
              ...(params.note ? { note: params.note } : {}),
            }),
          ),
        );
      },
    },
    {
      name: "library_commit_preview",
      label: "Approve and execute a library preview",
      description:
        "Ask the user to approve exactly one immutable preview, then execute it once through fs-guard. The approval card carries previewId, libraryId and action.",
      parameters: CommitSchema,
      scope: "library",
      async execute(_id, params: CommitArgs, _signal, _onUpdate, ctx) {
        if (!bridge) return unavailable(deps);
        const preview = asRecord(
          await bridge.getPreview({
            ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
            previewId: params.previewId,
          }),
        );
        const status = stringField(preview, "status");
        if (status && status !== "pending") {
          return deps.text(`Preview ${params.previewId} is ${status}. Create a new preview to continue.`);
        }
        if (preview.approvable === false) {
          return deps.text(
            `Preview ${params.previewId} is blocked: ${Array.isArray(preview.conflicts) ? preview.conflicts.join("; ") : "conflicts present"}`,
          );
        }
        const kind = stringField(preview, "kind") ?? "import";
        const libraryId = stringField(preview, "libraryId");
        const sourceId = stringField(preview, "sourceId");
        const projectPath = stringField(preview, "projectPath");
        const context: Record<string, unknown> = {
          kind: "project-library",
          ...(sourceId ? { sourceId } : {}),
          ...(projectPath ? { projectPath } : {}),
          ...(libraryId ? { libraryId } : {}),
          previewId: params.previewId,
          action: kind,
        };
        const approved = await ctx.ui.confirm(
          `Apply project library ${kind}?`,
          `Preview ${params.previewId}${libraryId ? ` for ${libraryId}` : ""}.\nNo files change unless you approve.`,
          {
            input: {
              previewId: params.previewId,
              ...(libraryId ? { libraryId } : {}),
              action: kind,
              ruleVersion: preview.ruleVersion,
            },
            context,
          },
        );
        if (!approved) return deps.text("Cancelled. No library changes.");
        return deps.text(
          compact(
            await bridge.commit({
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              previewId: params.previewId,
            }),
          ),
        );
      },
    },
  ];
}
