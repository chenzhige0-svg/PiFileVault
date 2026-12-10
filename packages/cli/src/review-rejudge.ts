import type { Command } from "commander";

import { loadProjectConfig, type LoadedConfig, type RouterMode } from "@pifv/shared";
import { createRuntime, type RejudgeApplyResult, type RejudgePreview } from "@pifv/pipeline";

interface GlobalOptions {
  configDir?: string;
  root?: string;
  db?: string;
  router?: string;
  json?: boolean;
}

function asGlobal(command: Command): GlobalOptions {
  return command.optsWithGlobals<GlobalOptions>();
}

function routerMode(value: string | undefined, config: LoadedConfig): RouterMode {
  if (!value) return config.agent.router.mode;
  if (value === "mock" || value === "pi") return value;
  throw new Error(`Unknown router "${value}". Use mock or pi.`);
}

async function loadConfig(options: GlobalOptions): Promise<LoadedConfig> {
  return loadProjectConfig({
    ...(options.configDir ? { configDir: options.configDir } : {}),
    overrides: {
      ...(options.root ? { sandboxRoot: options.root } : {}),
      ...(options.db ? { databasePath: options.db } : {}),
    },
  });
}

function output(value: unknown, asJson: boolean, human: () => void): void {
  if (asJson) console.log(JSON.stringify(value, null, 2));
  else human();
}

function clip(value: string | undefined, maxLength: number): string {
  const oneLine = (value ?? "").replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength - 3)}...` : oneLine;
}

function printPreview(previews: readonly RejudgePreview[]): void {
  console.log(`Rejudge preview: ${previews.length} selected transaction(s)`);
  for (const preview of previews) {
    console.log(`\n  ${preview.txId}  [${preview.status}]`);
    if (preview.currentPath) console.log(`    file: ${preview.currentPath}`);
    if (preview.originalName) console.log(`    original: ${preview.originalName}`);
    if (preview.originalReason) {
      console.log(`    original-reason: ${clip(preview.originalReason, 420)}`);
    }
    if (preview.targetDir) {
      const name = preview.suggestedName ?? preview.originalName ?? "";
      console.log(`    new-target: ${preview.targetDir}${name ? ` / ${name}` : ""}`);
    }
    if (preview.targetPath) console.log(`    new-path: ${preview.targetPath}`);
    if (preview.confidence !== undefined) {
      console.log(
        `    confidence: ${preview.confidence.toFixed(2)}${preview.category ? `  category=${preview.category}` : ""}`,
      );
    }
    if (preview.message) console.log(`    note: ${clip(preview.message, 420)}`);
    if (preview.reasons.length > 0) console.log(`    reasons: ${clip(preview.reasons.join(" | "), 500)}`);
  }
}

function printApply(results: readonly RejudgeApplyResult[]): void {
  console.log(`\nRejudge apply: ${results.length} selected transaction(s)`);
  for (const result of results) {
    const target = result.targetPath ? ` -> ${result.targetPath}` : "";
    console.log(`  ${result.txId}  [${result.status}]${target}`);
    if (result.message) console.log(`    ${clip(result.message, 500)}`);
  }
}

/** `pifv review rejudge <txIds...> [--apply]` reuses the live classifier and resolver. */
export function registerReviewRejudgeCommand(review: Command): void {
  review
    .command("rejudge <txIds...>")
    .description(
      "re-classify selected pending _Review transactions with the current directory tree; preview by default",
    )
    .option("--apply", "confirm the selected items after revalidation and archive them", false)
    .option("--reason <text>", "note stored with the approval feedback")
    .action(async (txIds: string[], local: { apply: boolean; reason?: string }, command: Command) => {
      const options = asGlobal(command);
      const config = await loadConfig(options);
      const runtime = await createRuntime(config, {
        routerMode: routerMode(options.router, config),
      });
      try {
        const previews = await runtime.rejudge.preview(txIds);
        if (!local.apply) {
          output(previews, options.json ?? false, () => {
            printPreview(previews);
            const ready = previews.filter((preview) => preview.status === "ready");
            if (ready.length > 0) {
              console.log(
                `\nConfirm the selected item(s) with:\n  pifv review rejudge ${ready
                  .map((preview) => preview.txId)
                  .join(" ")} --apply`,
              );
            }
          });
          return;
        }

        const results = await runtime.rejudge.apply(previews, {
          ...(local.reason ? { reason: local.reason } : {}),
        });
        output({ previews, results }, options.json ?? false, () => {
          printPreview(previews);
          printApply(results);
        });
        if (results.some((result) => result.status !== "applied")) process.exitCode = 1;
      } finally {
        await runtime.close();
      }
    });
}
