import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AnyL3ToolDefinition, L3ConfirmDetails, L3ToolContext } from "@pifv/pi-file-tools";

export interface CopilotToolOptions {
  cwd: string;
  sessionId?: string;
  confirm(toolName: string, title: string, message: string, details?: L3ConfirmDetails): Promise<boolean>;
  signal?: AbortSignal;
}

/**
 * Adapts the transport-neutral L3 registry to pi SDK custom tools. The SDK
 * context is deliberately ignored: cwd and approvals always come from the
 * Copilot session, never from model output or the headless router runtime.
 */
export function toPiToolDefinitions(
  tools: readonly AnyL3ToolDefinition[],
  options: CopilotToolOptions,
): ToolDefinition[] {
  return tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    async execute(toolCallId, params, signal, onUpdate) {
      const activeSignal = signal ?? options.signal;
      const context: L3ToolContext = {
        cwd: options.cwd,
        hasUI: true,
        ui: {
          confirm: (title, message, details) => options.confirm(tool.name, title, message, details),
        },
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(activeSignal ? { signal: activeSignal } : {}),
      };
      return tool.execute(toolCallId, params, signal, onUpdate, context);
    },
  }));
}
