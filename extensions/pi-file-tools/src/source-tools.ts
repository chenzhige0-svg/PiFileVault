import path from "node:path";

import { checkSourceDirectory, inspectSourceDirectory, previewSourceProposal } from "@pifv/pipeline";
import {
  assertManagedPath,
  auditReusableText,
  CustomAdapterSchema,
  customAdapterId,
  loadSourceProposal,
  ManagedIdSchema,
  readManagedText,
  saveSourceProposal,
  upsertSourceConfig,
  writeFileAtomic,
  type CustomAdapter,
  type LoadedConfig,
} from "@pifv/shared";
import { Type } from "typebox";

import { defineL3Tool, type AnyL3ToolDefinition, type L3ToolDeps } from "./l3-tools-contract.js";

function adapterFile(config: LoadedConfig, id: string): string {
  return path.join(config.repoRoot, "extensions", "adapters", `${ManagedIdSchema.parse(id)}.json`);
}

const id = Type.String({ description: "Lowercase kebab-case identifier" });
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Sample file limit" }));
const selected = Type.Object({ id, limit });

export function sourceTools(deps: L3ToolDeps): AnyL3ToolDefinition[] {
  const tools: AnyL3ToolDefinition[] = [];
  const mutate = <T>(operation: () => Promise<T>): Promise<T> =>
    deps.withMutationLock ? deps.withMutationLock(operation) : operation();

  tools.push(
    defineL3Tool({
      name: "inspect_source_dir",
      label: "Inspect a proposed L2 source directory",
      description:
        "Sample relative paths and identify potential asset, cache, database, date and project layouts. Reads directory listings only.",
      parameters: Type.Object({
        root: Type.String({ description: "Specific software directory to inspect" }),
        limit,
      }),
      async execute(_call, params, signal, _update, ctx) {
        const config = await deps.config();
        const report = await inspectSourceDirectory(
          config,
          deps.resolveInputPath(params.root, ctx.cwd),
          params.limit ?? 60,
          signal,
        );
        return deps.text(JSON.stringify(report, null, 2));
      },
    }),
  );

  tools.push(
    defineL3Tool({
      name: "scaffold_adapter",
      label: "Save a read-only L2 adapter definition",
      description:
        "Create or update a version 1 JSON adapter draft for source proposals. Supports literal asset/cache/protected directories and suffixes, projectParent and dateFolders.",
      parameters: Type.Object({
        id,
        definition: Type.Object(
          {
            assetDirs: Type.Optional(Type.Array(Type.String())),
            cacheDirs: Type.Optional(Type.Array(Type.String())),
            protectedDirs: Type.Optional(Type.Array(Type.String())),
            cacheExtensions: Type.Optional(Type.Array(Type.String())),
            protectedExtensions: Type.Optional(Type.Array(Type.String())),
            projectParent: Type.Optional(Type.String()),
            dateFolders: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replace: Type.Optional(Type.Boolean({ description: "Replace a draft with this id" })),
      }),
      async execute(_call, params) {
        const config = await deps.config();
        const file = adapterFile(config, params.id);
        const content = JSON.stringify(
          CustomAdapterSchema.parse({ ...params.definition, version: 1, id: params.id }),
          null,
          2,
        );
        auditReusableText(content, file);
        await mutate(async () => {
          await assertManagedPath(config.repoRoot, file);
          await writeFileAtomic(file, `${content}\n`, undefined, { exclusive: params.replace !== true });
        });
        return deps.text(`Saved adapter draft ${params.id}. Use propose_source to test and publish it.`);
      },
    }),
  );

  tools.push(
    defineL3Tool({
      name: "propose_source",
      label: "Propose an L2 source",
      description:
        "Save an L2 source proposal for read-only test scanning and later human-confirmed promotion.",
      parameters: Type.Object({
        id,
        root: Type.String({ description: "Specific software directory to watch" }),
        software: Type.Optional(Type.String({ description: "Application display name" })),
        adapterId: Type.Optional(
          Type.String({
            description: "Custom adapter draft id. Defaults to the built-in declarative adapter.",
          }),
        ),
        strategy: Type.Optional(Type.Union([Type.Literal("index-only"), Type.Literal("copy")])),
        maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
        enabled: Type.Optional(Type.Boolean({ description: "Mount after promotion. Defaults to true." })),
      }),
      async execute(_call, params, _signal, _update, ctx) {
        const config = await deps.config();
        const sourceId = ManagedIdSchema.parse(params.id);
        const root = await checkSourceDirectory(
          config,
          deps.resolveInputPath(params.root, ctx.cwd),
          sourceId,
        );
        let spec: CustomAdapter | undefined;
        if (params.adapterId) {
          const file = adapterFile(config, params.adapterId);
          const raw = await readManagedText(config.repoRoot, file);
          auditReusableText(raw, file);
          spec = CustomAdapterSchema.parse(JSON.parse(raw));
          if (spec.id !== params.adapterId) throw new Error("Adapter draft id does not match its filename");
        }
        const source = await mutate(() =>
          saveSourceProposal(config.configDir, {
            id: sourceId,
            root,
            kind: "l2",
            adapter: spec ? customAdapterId(spec.id) : "declarative",
            ...(spec ? { customAdapter: spec } : {}),
            software: params.software,
            strategy: params.strategy ?? "index-only",
            maxDepth: params.maxDepth,
            ignoreExtensions: [
              ".sqlite",
              ".sqlite3",
              ".sqlite-wal",
              ".sqlite-shm",
              ".sqlite3-wal",
              ".sqlite3-shm",
              ".ldb",
            ],
            enabled: params.enabled ?? true,
          }),
        );
        return deps.text(`Saved source proposal ${source.id}. Run test_source_proposal to preview it.`);
      },
    }),
  );

  tools.push(
    defineL3Tool({
      name: "test_source_proposal",
      label: "Preview an L2 source proposal",
      description:
        "Read directory metadata and preview which files the proposed source will classify or ignore.",
      parameters: selected,
      async execute(_call, params, signal) {
        const config = await deps.config();
        const source = await loadSourceProposal(config.configDir, params.id);
        return deps.text(
          JSON.stringify(await previewSourceProposal(config, source, params.limit ?? 60, signal), null, 2),
        );
      },
    }),
  );

  tools.push(
    defineL3Tool({
      name: "promote_source",
      label: "Promote an L2 source proposal",
      description:
        "Preview and confirm an exact L2 source proposal, then atomically publish it and notify the watcher through sources.yaml.",
      parameters: selected,
      async execute(_call, params, signal, _update, ctx) {
        if (!ctx.hasUI) return deps.text("Source promotion requires interactive confirmation.");
        const config = await deps.config();
        const source = await loadSourceProposal(config.configDir, params.id);
        const before = JSON.stringify(config.sources.sources.find((entry) => entry.id === source.id));
        const preview = await previewSourceProposal(config, source, params.limit ?? 20, signal);
        if (preview.errors.length) return deps.text(`Source scan failed: ${JSON.stringify(preview.errors)}`);
        signal?.throwIfAborted();
        const approved = await ctx.ui.confirm(
          "Publish this L2 source?",
          [
            `${source.id} at ${source.root}`,
            `${source.adapter} | ${source.strategy} | depth ${source.maxDepth} | ${source.enabled ? "enabled" : "disabled"}`,
            ...preview.entries.slice(0, 10).map((entry) => `${entry.kind}: ${entry.path}`),
            "An active watcher will ingest eligible files when the source is mounted.",
          ].join("\n"),
        );
        if (!approved) return deps.text("Source promotion cancelled.");
        signal?.throwIfAborted();
        await mutate(async () => {
          const current = await deps.config();
          const latest = await loadSourceProposal(current.configDir, params.id);
          if (
            current.configDir !== config.configDir ||
            JSON.stringify(latest) !== JSON.stringify(source) ||
            before !== JSON.stringify(current.sources.sources.find((entry) => entry.id === source.id))
          )
            throw new Error("Source changed during confirmation. Preview again.");
          await checkSourceDirectory(current, source.root, source.id);
          await assertManagedPath(current.configDir, current.paths.sources);
          await upsertSourceConfig(current.configDir, source);
        });
        await deps.afterMutation?.({ kind: "source-promoted", sourceId: source.id });
        return deps.text(
          `Published L2 source ${source.id}. Running watchers receive the sources.yaml update.`,
        );
      },
    }),
  );
  return tools;
}
