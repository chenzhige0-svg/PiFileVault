import type { CopilotSession } from "@pifv/api-contract";

import { titleFromMessage } from "./copilot-commands.js";
import type { CopilotSessionMeta } from "./copilot-store.js";

/** Restart projection: stale running states become aborted and empty tails are dropped. */
export function restoreCopilotSession(source: CopilotSession): {
  session: CopilotSession;
  changed: boolean;
} {
  const session = structuredClone(source);
  let changed = false;
  if (
    session.status === "running" ||
    session.status === "waiting_approval" ||
    session.pendingApprovals.length > 0
  ) {
    session.status = "aborted";
    session.lastError = "Server restarted before the turn completed.";
    changed = true;
  }
  if (session.pendingApprovals.length > 0) {
    session.pendingApprovals = [];
    changed = true;
  }
  while (session.messages.length > 0) {
    const last = session.messages.at(-1);
    if (!last || last.role !== "assistant" || last.content.trim().length > 0) break;
    session.messages.pop();
    changed = true;
  }
  return { session, changed };
}

/** Auto-titled sessions take their title from the first user message. */
export function applyAutoTitle(session: CopilotSession, meta: CopilotSessionMeta): void {
  if (meta.titleSource !== "auto") return;
  const firstUser = session.messages.find((message) => message.role === "user");
  if (!firstUser) return;
  const title = titleFromMessage(firstUser.content);
  if (title) session.title = title;
}
