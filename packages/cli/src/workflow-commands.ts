import type { Command } from "commander";
import { createRuntime, listWorkflows, scaffoldWorkflow, validateWorkflow } from "@pifv/pipeline";
import type { LoadedConfig } from "@pifv/shared";

interface RunFlags {
  tx?: string;
  job?: string;
  dryRun?: boolean;
  approve?: string;
}

export function registerWorkflowCommands(
  program: Command,
  configFor: (command: Command) => Promise<LoadedConfig>,
): void {
  const workflows = program.command("workflows").description("manage and run personal domain workflows");
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  workflows
    .command("scaffold <id>")
    .description("create a disabled workflow definition")
    .action(async (id: string, _options, command: Command) => {
      print({ path: scaffoldWorkflow((await configFor(command)).repoRoot, id) });
    });
  workflows
    .command("validate <id>")
    .description("validate an executable workflow")
    .action(async (id: string, _options, command: Command) => {
      print(validateWorkflow((await configFor(command)).repoRoot, id));
    });
  workflows
    .command("list")
    .description("list workflow definitions and validation errors")
    .action(async (_options, command: Command) => {
      const result = await listWorkflows((await configFor(command)).repoRoot);
      print(result);
      if (result.errors.length) process.exitCode = 1;
    });
  workflows
    .command("jobs")
    .description("list recent workflow jobs and failures")
    .action(async (_options, command: Command) => {
      const runtime = await createRuntime(await configFor(command), { routerMode: "mock" });
      try {
        print(runtime.workflows.jobs());
      } finally {
        await runtime.close();
      }
    });
  workflows
    .command("run <id>")
    .description("preview, approve or retry one workflow")
    .option("--tx <id>", "archived input transaction")
    .option("--job <id>", "existing workflow job")
    .option("--dry-run", "preview the inputs, steps and output paths")
    .option("--approve <token>", "apply the approved preview")
    .action(async (id: string, flags: RunFlags, command: Command) => {
      const runtime = await createRuntime(await configFor(command), { routerMode: "mock" });
      try {
        const result = await runtime.workflows.run(id, {
          ...(flags.tx ? { sourceTx: flags.tx } : {}),
          ...(flags.job ? { jobId: flags.job } : {}),
          ...(flags.approve ? { approve: flags.approve } : {}),
          ...(flags.dryRun ? { dryRun: true } : {}),
        });
        print(result);
        if ("error" in result && result.error) process.exitCode = 1;
      } finally {
        await runtime.close();
      }
    });
}
