import type { WorkflowRunner } from "./workflow-runner.js";

export function startWorkflowWorker(runner: WorkflowRunner, report: (message: string) => void) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  const tick = () => {
    if (active || controller.signal.aborted) return;
    active = runner
      .tick(controller.signal)
      .then((messages) => {
        for (const message of messages) report(message);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) report(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        active = undefined;
      });
  };
  const timer = setInterval(tick, 5_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    controller.abort(new Error("Workflow worker stopping"));
    await active;
  };
}
