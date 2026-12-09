import { z } from "zod";

import { ManagedIdSchema } from "./adapter-contract.js";
import { isSafeRelativePath } from "./paths.js";

const literalText = z.string().min(1).max(200);
const fileName = z
  .string()
  .max(240)
  .refine(
    (value) =>
      isSafeRelativePath(value) &&
      !/[<>:"|?*\p{Cc}]/u.test(value) &&
      value
        .split(/[\\/]/u)
        .every(
          (part) =>
            part.length > 0 &&
            !part.startsWith(".") &&
            !/[. ]$/u.test(part) &&
            !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
        ),
  );

export const SkillScriptSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    version: z.literal(1),
    operation: z.literal("match-text"),
    keywords: z.array(literalText).min(1).max(30),
    examples: z
      .array(
        z.strictObject({
          text: z.string().max(4000),
          matches: z.array(literalText).max(30),
        }),
      )
      .max(20)
      .default([]),
  }),
  z.strictObject({
    version: z.literal(1),
    operation: z.literal("inspect-files"),
  }),
  z.strictObject({
    version: z.literal(1),
    operation: z.literal("plan-files"),
    action: z.enum(["copy", "move"]),
    targetDir: fileName,
    reason: z.string().min(1).max(500),
  }),
]);
export type SkillScript = z.infer<typeof SkillScriptSchema>;

export const SkillScriptArgsSchema = z.strictObject({
  text: z.string().max(32_000).optional(),
  paths: z.array(fileName).min(1).max(50).optional(),
});
export type SkillScriptArgs = z.infer<typeof SkillScriptArgsSchema>;

export const UserExtensionSchema = z
  .strictObject({
    version: z.literal(1),
    id: ManagedIdSchema,
    description: z.string().trim().min(1).max(240),
    target: z.enum(["skill", "workflow"]),
    targetId: ManagedIdSchema,
    script: ManagedIdSchema.optional(),
    argumentHint: z.string().trim().min(1).max(120).optional(),
    requireArgs: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .refine((value) => !value.script || value.target === "skill", "A JSON script must target a skill");
