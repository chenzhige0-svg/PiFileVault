import { describe, expect, it } from "vitest";

import type { RouterInput } from "../src/index.js";
import { MockRouter } from "../src/index.js";

function input(overrides: Partial<RouterInput["profile"]> = {}): RouterInput {
  return {
    profile: {
      path: "D:\\PiFileVault\\_Inbox_Test\\payload.zip",
      name: "payload.zip",
      ext: ".zip",
      mime: "application/zip",
      size: 2048,
      sha256: "c".repeat(64),
      textPreview: "",
      metadata: {},
      warnings: [],
      ...overrides,
    },
    taxonomy: "Test taxonomy",
    existingDirs: [{ path: "Workspace", fileCount: 0, sampleFiles: [] }],
  };
}

describe("MockRouter metadata evidence", () => {
  it("routes a code project archive to Code instead of Archives", async () => {
    const plan = await new MockRouter().classify(
      input({
        metadata: {
          archive: "zip",
          entries: ["package.json", "src/index.ts", "README.md"],
        },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Code");
    expect(plan.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("finds invoice keywords inside archive entry names", async () => {
    const plan = await new MockRouter().classify(
      input({
        metadata: { archive: "zip", entries: ["2026-11-发票.pdf", "报销明细.xlsx"] },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Finance");
  });

  it("keeps a plain image in Media/Images", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "photo.png",
        ext: ".png",
        mime: "image/png",
        metadata: { imageWidth: 100, imageHeight: 100 },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Media/Images");
  });

  it("reuses a positive correction when a meaningful filename token matches", async () => {
    const plan = await new MockRouter().classify({
      ...input({ name: "invoice-2026.pdf", ext: ".pdf", mime: "application/pdf" }),
      feedback: [
        {
          createdAt: 1,
          kind: "manual_move",
          fileName: "invoice-2025.pdf",
          fileExt: ".pdf",
          mime: "application/pdf",
          correctedDir: "Workspace/Finance",
          category: "Finance",
          reason: "invoices belong in Finance",
        },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Finance");
    expect(plan.reasons.join(" ")).toContain("correction");
  });

  it("treats undo as a negative signal, not a destination", async () => {
    const plan = await new MockRouter().classify({
      ...input({ name: "report-2026.pdf", ext: ".pdf", mime: "application/pdf" }),
      feedback: [
        {
          createdAt: 1,
          kind: "undo",
          fileName: "report-2025.pdf",
          fileExt: ".pdf",
          mime: "application/pdf",
          predictedDir: "Workspace/Finance",
          correctedDir: "_Inbox_Test",
          reason: "wrong folder",
        },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Documents/PDF");
  });

  it("uses source context sidecars as offline classification evidence", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "微信图片_20260101.jpg",
        ext: ".jpg",
        mime: "image/jpeg",
        sourceContext: {
          software: "WeChat",
          channelOrProject: "ProjectA",
          inferredDate: "2026-01-01",
          entryClass: "cache",
          sidecarMetadata: { title: "Taxi receipt ACME", token: "[redacted]" },
        },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Finance");
    expect(plan.targetName).toBe("Taxi_receipt_ACME.jpg");
    expect(plan.reasons.join(" ")).toContain("source context");
  });

  it("builds a stable targetName for low-information names from channel and date", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "IMG_0001.jpg",
        ext: ".jpg",
        mime: "image/jpeg",
        sourceContext: {
          software: "WeChat",
          channelOrProject: "ProjectA",
          inferredDate: "2026-01-15",
          entryClass: "asset",
        },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Media/Images");
    expect(plan.targetName).toBe("ProjectA_2026-01-15.jpg");
  });

  it("keeps a meaningful filename even when source context is present", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "quarterly-budget.xlsx",
        ext: ".xlsx",
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sourceContext: {
          software: "Feishu",
          channelOrProject: "ProjectA",
          inferredDate: "2026-01-15",
        },
      }),
    );
    expect(plan.targetName).toBeUndefined();
  });

  it("reuses matching existing second-level directories from input.existingDirs", async () => {
    const plan = await new MockRouter().classify({
      ...input({
        name: "acme-q4-invoice.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "ACME billing invoice amount due 1200 USD",
      }),
      existingDirs: [
        { path: "Workspace", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Finance", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Finance/Invoices", fileCount: 3, sampleFiles: ["acme-q3-invoice.pdf"] },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Finance/Invoices");
    expect(plan.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it("matches feedback on extracted textPreview content for generic filenames", async () => {
    const plan = await new MockRouter().classify({
      ...input({
        name: "未命名.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "Tenant and landlord rental contract agreement term 24 months",
      }),
      feedback: [
        {
          createdAt: 1,
          kind: "manual_move",
          fileName: "未命名_2.pdf",
          fileExt: ".pdf",
          mime: "application/pdf",
          correctedDir: "Workspace/Documents/Contracts",
          category: "Documents/Contracts",
          summary: "Lease contract agreement",
          tags: ["contract"],
          reason: "rental contracts belong under Contracts",
        },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Documents/Contracts");
  });

  it("marks a missing destination as a new directory instead of pretending it exists", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "photo.png",
        ext: ".png",
        mime: "image/png",
        metadata: { imageWidth: 100, imageHeight: 100 },
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Media/Images");
    expect(plan.isNewDir).toBe(true);
  });

  it("does not match a short keyword inside a longer word", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "format-sample.txt",
        ext: ".txt",
        mime: "text/plain",
        textPreview: "This document specifies an Internet standards track protocol.",
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Documents/Text");
    expect(plan.reasons.join(" ")).not.toContain('"nda"');
  });

  it("still matches NDA when it is a standalone token", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "agreement.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "Mutual NDA between the parties.",
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Documents/Contracts");
  });

  it("matches a doi prefix that is followed by an identifier", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "paper.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "doi:10.1000/xyz123 and references",
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Documents/Papers");
  });

  it("matches a plural keyword form", async () => {
    const plan = await new MockRouter().classify(
      input({
        name: "invoices-2026.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "Monthly invoices for the quarter",
      }),
    );
    expect(plan.targetDir).toBe("Workspace/Finance");
  });

  it("keeps an invoice PDF out of the existing Documents/PDF container", async () => {
    const plan = await new MockRouter().classify({
      ...input({
        name: "acme-invoice-2026.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        textPreview: "Invoice total due 1200 USD",
      }),
      existingDirs: [
        { path: "Workspace", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Documents", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Documents/PDF", fileCount: 5, sampleFiles: ["old.pdf"] },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Finance");
  });

  it("routes a source file to Code even when Media/Video exists", async () => {
    const plan = await new MockRouter().classify({
      ...input({
        name: "video-player.ts",
        ext: ".ts",
        mime: "video/mp2t",
        textPreview: "export function playVideo(video: string) { return video; }",
      }),
      existingDirs: [
        { path: "Workspace", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Media", fileCount: 0, sampleFiles: [] },
        { path: "Workspace/Media/Video", fileCount: 3, sampleFiles: ["clip.mp4"] },
      ],
    });
    expect(plan.targetDir).toBe("Workspace/Code");
  });
});
