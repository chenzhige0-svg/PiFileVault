import { Type } from "typebox";

export const SubmitPlanSchema = Type.Object({
  targetDir: Type.String({
    minLength: 1,
    maxLength: 400,
    description:
      "Forward-slash relative destination directory under Workspace, for example Workspace/Documents/PDF. A missing allow-listed top-level or a new second-level directory may be proposed.",
  }),
  targetName: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description: "Optional new bare file name; keep the original extension",
    }),
  ),
  category: Type.String({ minLength: 1, maxLength: 200 }),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  isNewDir: Type.Optional(
    Type.Boolean({ description: "True only when targetDir does not exist and you propose creating it" }),
  ),
  strategy: Type.Optional(
    Type.Union(
      [Type.Literal("move"), Type.Literal("copy"), Type.Literal("hardlink"), Type.Literal("index-only")],
      {
        description: "Advisory; the pipeline enforces the source policy",
      },
    ),
  ),
  reasons: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 12 })),
  tags: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 20 })),
  displayTitle: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description:
        "Human-readable semantic title for binary/unreadable/index-only assets; the ledger shows it in search",
    }),
  ),
  project: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 160,
      description: "Project or channel ownership from SOURCE CONTEXT CLUES; do not invent it",
    }),
  ),
  summary: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 500,
      description: "One-line purpose/summary when no text preview exists",
    }),
  ),
});
