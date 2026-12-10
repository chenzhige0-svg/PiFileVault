import { z } from "zod";

export const ProjectLibraryKindSchema = z
  .enum(["source", "idea"])
  .default("source")
  .describe("source: bound to a discovered project; idea: created from a one-line description");

export const ProjectLibraryStatusSchema = z
  .enum(["active", "suspended"])
  .default("active")
  .describe("Only active contracts participate in ownership and intake decisions");

export const ProjectLibraryDirectorySchema = z.object({
  path: z.string().min(1).max(300).describe("Workspace-relative directory below the library target"),
  purpose: z.string().min(1).max(500).describe("Why this directory exists"),
});

export const ProjectLibraryBindingSchema = z.object({
  sourceId: z.string().min(1).max(160).describe("Source that was explicitly bound to this project"),
  subdir: z.string().min(1).max(600).describe("POSIX subdirectory; . means the whole source root"),
  mode: z.literal("copy").default("copy").describe("Intake is copy-only; originals stay in place"),
  contractVersion: z.number().int().positive().describe("Contract version that approved this binding"),
  txId: z.string().min(1).describe("fs-guard transaction that approved the binding"),
  approvedAt: z.number().int().min(0).describe("Binding approval epoch ms"),
});

export const ProjectLibraryConflictPolicySchema = z
  .object({
    duplicateTarget: z.literal("ask").default("ask"),
    ambiguousBinding: z.literal("ask").default("ask"),
    protectedSource: z.literal("refuse").default("refuse"),
  })
  .default({ duplicateTarget: "ask", ambiguousBinding: "ask", protectedSource: "refuse" })
  .describe("Fixed v1 conflict behavior; surfaced in previews so the user sees it before approval");

export const ProjectLibraryProvenanceSchema = z.object({
  previewId: z.string().min(1).describe("Immutable preview that produced this contract version"),
  txId: z.string().min(1).describe("fs-guard transaction that wrote this version"),
  approvedAt: z.number().int().min(0).describe("Approval epoch ms"),
  contractSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe("SHA-256 of the contract with this field omitted (self-hash field)"),
});

export const ProjectLibraryDirectoryNodeSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative path"),
  kind: z.enum(["file", "directory"]),
  origin: z.enum(["contract", "declared", "rules"]),
  purpose: z.string().optional(),
});

export const ProjectLibraryAcceptSchema = z.object({
  category: z.string().min(1),
  label: z.string().min(1),
  targetDir: z.string().min(1),
  ruleIds: z.array(z.string()),
  conditions: z.array(z.string()).describe("Human-readable extensions, globs or names"),
});

export const ProjectLibraryExampleSchema = z.object({
  inputPath: z.string().min(1),
  verdict: z.enum(["included", "excluded", "needs_confirmation"]),
  matchedRules: z.array(z.string()),
  reason: z.string(),
  targetPath: z.string().optional(),
});

export const ProjectLibraryConfirmationSchema = z.object({
  code: z.string().min(1),
  behavior: z.string().min(1),
  detail: z.string().min(1),
});

export const ProjectLibraryImpactChangeSchema = z.object({
  file: z.string().min(1),
  oldVerdict: z.enum(["included", "excluded", "needs_confirmation"]),
  newVerdict: z.enum(["included", "excluded", "needs_confirmation"]),
  oldTargetPath: z.string().optional(),
  newTargetPath: z.string().optional(),
  oldMatchedRules: z.array(z.string()),
  newMatchedRules: z.array(z.string()),
});

export const ProjectLibraryImpactSchema = z.object({
  changed: z.array(ProjectLibraryImpactChangeSchema),
  stats: z.object({
    total: z.number().int().min(0),
    changed: z.number().int().min(0),
    unchanged: z.number().int().min(0),
  }),
});

export type ProjectLibraryKind = z.infer<typeof ProjectLibraryKindSchema>;
export type ProjectLibraryStatus = z.infer<typeof ProjectLibraryStatusSchema>;
export type ProjectLibraryDirectory = z.infer<typeof ProjectLibraryDirectorySchema>;
export type ProjectLibraryBinding = z.infer<typeof ProjectLibraryBindingSchema>;
export type ProjectLibraryConflictPolicy = z.infer<typeof ProjectLibraryConflictPolicySchema>;
export type ProjectLibraryProvenance = z.infer<typeof ProjectLibraryProvenanceSchema>;
export type ProjectLibraryDirectoryNode = z.infer<typeof ProjectLibraryDirectoryNodeSchema>;
export type ProjectLibraryAccept = z.infer<typeof ProjectLibraryAcceptSchema>;
export type ProjectLibraryExample = z.infer<typeof ProjectLibraryExampleSchema>;
export type ProjectLibraryConfirmation = z.infer<typeof ProjectLibraryConfirmationSchema>;
export type ProjectLibraryImpact = z.infer<typeof ProjectLibraryImpactSchema>;
