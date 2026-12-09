import type { DirectoryGovernanceConfig, DirectorySnapshot } from "@pifv/shared";
import { describe, expect, it } from "vitest";

import { areDirectoryNamesEquivalent, evaluateDirectoryTarget } from "../src/governance.js";

const policy: DirectoryGovernanceConfig = {
  enabled: true,
  maxDepth: 3,
  newDirConfidenceThreshold: 0.9,
  requireConfirmationForNewDirs: true,
  topLevelAllowlist: [
    "Documents",
    "Media",
    "Archives",
    "Software",
    "Design",
    "Code",
    "Finance",
    "Career",
    "Personal",
  ],
  synonymGroups: [],
};

const existingDirs: DirectorySnapshot[] = [
  { path: "Workspace", fileCount: 0, sampleFiles: [] },
  { path: "Workspace/Documents", fileCount: 2, sampleFiles: ["a.pdf", "b.txt"] },
  { path: "Workspace/Documents/PDF", fileCount: 5, sampleFiles: ["a.pdf"] },
  { path: "Workspace/Documents/AI", fileCount: 1, sampleFiles: ["notes.md"] },
  { path: "Workspace/Media", fileCount: 0, sampleFiles: [] },
  { path: "Workspace/Media/Images", fileCount: 3, sampleFiles: ["photo.png"] },
  { path: "Workspace/Career", fileCount: 0, sampleFiles: [] },
  { path: "Workspace/Finance", fileCount: 0, sampleFiles: [] },
  { path: "Workspace/Software", fileCount: 0, sampleFiles: [] },
];

function evaluate(targetDir: string, overrides: Partial<Parameters<typeof evaluateDirectoryTarget>[0]> = {}) {
  return evaluateDirectoryTarget({
    targetDir,
    workspaceDir: "Workspace",
    existingDirs,
    confidence: 0.95,
    policy,
    ...overrides,
  });
}

describe("directory governance", () => {
  it("reuses an existing directory at the normal confidence threshold", () => {
    const result = evaluate("Workspace/Documents/PDF", { confidence: 0.7 });
    expect(result.allowed).toBe(true);
    expect(result.review).toBe(false);
    expect(result.isNewDir).toBe(false);
    expect(result.targetDir).toBe("Workspace/Documents/PDF");
  });

  it("canonicalises a case variant instead of creating a sibling", () => {
    const result = evaluate("workspace/documents/pdf", { confidence: 0.71 });
    expect(result.allowed).toBe(true);
    expect(result.isNewDir).toBe(false);
    expect(result.targetDir).toBe("Workspace/Documents/PDF");
  });

  it("parks a new directory in review by default", () => {
    const result = evaluate("Workspace/Documents/Scans", { modelClaimedNewDir: true });
    expect(result.allowed).toBe(false);
    expect(result.review).toBe(true);
    expect(result.isNewDir).toBe(true);
    expect(result.suggestedNewDir).toBe("Workspace/Documents/Scans");
    expect(result.reasons.join(" ")).toContain("requires user confirmation");
  });

  it("allows a high-confidence new directory when confirmation is disabled", () => {
    const result = evaluate("Workspace/Documents/Scans", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(true);
    expect(result.review).toBe(false);
    expect(result.isNewDir).toBe(true);
    expect(result.targetDir).toBe("Workspace/Documents/Scans");
  });

  it("rejects a new directory below the higher confidence threshold", () => {
    const result = evaluate("Workspace/Documents/Scans", {
      modelClaimedNewDir: true,
      confidence: 0.85,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBe("Workspace/Documents/Scans");
    expect(result.reasons.join(" ")).toContain("newDirConfidenceThreshold");
  });

  it("rejects a new top-level domain without offering an approvable suggestion", () => {
    const result = evaluate("Workspace/Papers", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("not in directoryGovernance.topLevelAllowlist");
    expect(result.reasons.join(" ")).toContain("Workspace/Papers");
  });

  it("rejects a directory deeper than maxDepth without an approvable suggestion", () => {
    const result = evaluate("Workspace/Documents/PDF/2026", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("exceeds maxDepth");
    expect(result.reasons.join(" ")).toContain("Workspace/Documents/PDF/2026");
  });

  it("rejects non-ASCII and numeric-only new names without an approvable suggestion", () => {
    const chinese = evaluate("Workspace/Documents/AI资料", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(chinese.allowed).toBe(false);
    expect(chinese.suggestedNewDir).toBeUndefined();
    expect(chinese.reasons.join(" ")).toContain("ASCII letters/digits");

    const numeric = evaluate("Workspace/Documents/2026", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(numeric.allowed).toBe(false);
    expect(numeric.suggestedNewDir).toBeUndefined();
    expect(numeric.reasons.join(" ")).toContain("ASCII letters/digits");
  });

  it("rejects an English translation of an existing sibling", () => {
    const result = evaluate("Workspace/Documents/ArtificialIntelligence", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("near-duplicate");
  });

  it("rejects singular/plural variants of an existing sibling", () => {
    const result = evaluate("Workspace/Media/Image", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("near-duplicate");
  });

  it("rejects a second-level name that duplicates an existing top-level", () => {
    const result = evaluate("Workspace/Documents/Media", {
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("duplicates top-level domain");
  });

  it("allows legitimate subtype directories under a top-level", () => {
    for (const targetDir of [
      "Workspace/Career/Resumes",
      "Workspace/Finance/Invoices",
      "Workspace/Software/Apps",
    ]) {
      const result = evaluate(targetDir, {
        modelClaimedNewDir: true,
        policy: { ...policy, requireConfirmationForNewDirs: false },
      });
      expect(result.allowed, targetDir).toBe(true);
      expect(result.review, targetDir).toBe(false);
      expect(result.isNewDir, targetDir).toBe(true);
    }
  });

  it("requires the model to mark a valid new directory explicitly", () => {
    const result = evaluate("Workspace/Documents/Scans", {
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBe("Workspace/Documents/Scans");
    expect(result.reasons.join(" ")).toContain("must set isNewDir=true");
  });

  it("keeps a missing allow-listed top-level valid and approvable", () => {
    const sparse = [
      { path: "Workspace", fileCount: 0, sampleFiles: [] },
      { path: "Workspace/Code", fileCount: 1, sampleFiles: [] },
    ];
    const secondLevel = evaluate("Workspace/Documents/Text", {
      existingDirs: sparse,
      modelClaimedNewDir: true,
    });
    expect(secondLevel.allowed).toBe(false);
    expect(secondLevel.review).toBe(true);
    expect(secondLevel.isNewDir).toBe(true);
    expect(secondLevel.suggestedNewDir).toBe("Workspace/Documents/Text");
    expect(secondLevel.reasons.join(" ")).toContain("requires user confirmation");

    const topLevel = evaluate("Workspace/Finance", {
      existingDirs: sparse,
      modelClaimedNewDir: true,
    });
    expect(topLevel.allowed).toBe(false);
    expect(topLevel.suggestedNewDir).toBe("Workspace/Finance");
    expect(topLevel.reasons.join(" ")).not.toContain("does not exist yet");
  });

  it("auto-creates a missing allow-listed top-level at high confidence", () => {
    const sparse = [{ path: "Workspace", fileCount: 0, sampleFiles: [] }];
    const child = evaluate("Workspace/Documents/Text", {
      existingDirs: sparse,
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(child.allowed).toBe(true);
    expect(child.review).toBe(false);
    expect(child.isNewDir).toBe(true);
    expect(child.targetDir).toBe("Workspace/Documents/Text");

    const topLevel = evaluate("workspace/finance", {
      existingDirs: sparse,
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(topLevel.allowed).toBe(true);
    expect(topLevel.targetDir).toBe("Workspace/Finance");
  });

  it("still rejects a missing non-allow-listed top-level", () => {
    const sparse = [{ path: "Workspace", fileCount: 0, sampleFiles: [] }];
    const result = evaluate("Workspace/Papers", {
      existingDirs: sparse,
      modelClaimedNewDir: true,
      policy: { ...policy, requireConfirmationForNewDirs: false },
    });
    expect(result.allowed).toBe(false);
    expect(result.suggestedNewDir).toBeUndefined();
    expect(result.reasons.join(" ")).toContain("not in directoryGovernance.topLevelAllowlist");
  });

  it("bypasses the gate when governance is disabled", () => {
    const result = evaluate("Workspace/Documents/Scans", {
      modelClaimedNewDir: true,
      policy: { ...policy, enabled: false },
    });
    expect(result.allowed).toBe(true);
    expect(result.isNewDir).toBe(true);
  });

  it("detects common name variants", () => {
    expect(areDirectoryNamesEquivalent("AI", "ArtificialIntelligence")).toBe(true);
    expect(areDirectoryNamesEquivalent("AI", "AI资料")).toBe(true);
    expect(areDirectoryNamesEquivalent("Image", "Images")).toBe(true);
    expect(areDirectoryNamesEquivalent("Apps", "Applications")).toBe(true);
    expect(areDirectoryNamesEquivalent("Invoices", "发票")).toBe(true);
    expect(areDirectoryNamesEquivalent("Invoices", "Receipts")).toBe(false);
    expect(areDirectoryNamesEquivalent("Document", "DocumentTemplates")).toBe(false);
  });
});
