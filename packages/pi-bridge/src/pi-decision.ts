import type { ActionPlan } from "@pifv/shared";
import { z } from "zod";

import type { RouterInput } from "./types.js";
import { RouterError } from "./types.js";
import { validateSubmittedTargetDir } from "./submit-target.js";

/**
 * Wire shape returned by the model. Keep this close to
 * `normalizeSubmittedPlan` in router-tools.ts: the extension
 * validates the structured tool call, while this schema validates the
 * free-form JSON fallback.
 */
export const RouterDecisionSchema = z.object({
  targetDir: z.string().min(1),
  targetName: z.string().min(1).max(200).nullish(),
  category: z.string().min(1),
  confidence: z.number().min(0).max(1),
  /** Self-report only; the pipeline checks the real directory map. */
  isNewDir: z.boolean().nullish(),
  strategy: z.enum(["move", "copy", "hardlink", "index-only"]).optional(),
  reasons: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  displayTitle: z.string().min(1).max(200).nullish(),
  project: z.string().min(1).max(160).nullish(),
  summary: z.string().min(1).max(500).nullish(),
});

export type RouterDecision = z.infer<typeof RouterDecisionSchema>;

export function planFromDecision(input: RouterInput, raw: unknown): ActionPlan {
  const parsed = RouterDecisionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RouterError(
      `pi returned an invalid routing decision: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
      { code: "protocol" },
    );
  }
  const decision: RouterDecision = parsed.data;
  validateSubmittedTargetDir(decision.targetDir, {
    workspaceDir: input.directoryPolicy?.workspaceDir ?? "Workspace",
  });
  return {
    sourcePath: input.profile.path,
    targetDir: decision.targetDir,
    ...(decision.targetName ? { targetName: decision.targetName } : {}),
    category: decision.category,
    confidence: decision.confidence,
    ...(decision.isNewDir !== undefined && decision.isNewDir !== null ? { isNewDir: decision.isNewDir } : {}),
    strategy: decision.strategy ?? "move",
    reasons: decision.reasons ?? ["pi sdk semantic decision"],
    tags: decision.tags ?? [],
    ...(decision.displayTitle ? { displayTitle: decision.displayTitle } : {}),
    ...(decision.project ? { project: decision.project } : {}),
    ...(decision.summary ? { summary: decision.summary } : {}),
    review: false,
    router: "pi",
  };
}
