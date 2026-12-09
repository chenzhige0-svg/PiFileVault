import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openDatabase } from "../src/ledger/driver.js";
import { Ledger } from "../src/ledger/ledger.js";

describe("correction recall", () => {
  let ledger: Ledger | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    ledger?.close();
    ledger = undefined;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("ranks corrections by extension, path and keyword", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    ledger.recordFeedback({
      kind: "manual_move",
      fileName: "invoice-2025.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Finance",
      predictedPath: "D:\\PiFileVault\\Workspace\\Documents\\PDF\\invoice-2025.pdf",
      correctedPath: "D:\\PiFileVault\\Workspace\\Finance\\invoice-2025.pdf",
      category: "Finance",
      reason: "client ACME invoices belong in Finance",
    });
    ledger.recordFeedback({
      kind: "undo",
      fileName: "screenshot.png",
      fileExt: ".png",
      mime: "image/png",
      predictedDir: "Workspace/Media/Images",
      correctedDir: "_Inbox_Test",
      reason: "screenshots belong to a project",
    });

    const byKeyword = ledger.recallFeedback({ keyword: "ACME" }, 5);
    expect(byKeyword).toHaveLength(1);
    expect(byKeyword[0]?.correctedDir).toBe("Workspace/Finance");

    const projected = ledger.connection
      .prepare("SELECT proposed_dir, final_dir, reason FROM corrections WHERE file_name = ?")
      .get("invoice-2025.pdf") as { proposed_dir: string; final_dir: string; reason: string } | undefined;
    expect(projected).toMatchObject({
      proposed_dir: "Workspace/Documents/PDF",
      final_dir: "Workspace/Finance",
      reason: "client ACME invoices belong in Finance",
    });

    const byPath = ledger.recallFeedback(
      { path: "D:\\PiFileVault\\Workspace\\Finance\\invoice-2026.pdf" },
      5,
    );
    expect(byPath[0]?.fileName).toBe("invoice-2025.pdf");

    const recent = ledger.recallFeedback({}, 5);
    expect(recent).toHaveLength(2);
    expect(recent[0]?.fileName).toBe("screenshot.png");
  });

  it("ranks provenance-matching corrections above bare extension matches", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    ledger.recordFeedback({
      kind: "manual_move",
      fileName: "uncategorized.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      software: "WeChat",
      channelOrProject: "BrandX",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Career/BrandX",
      correctedPath: "D:\\PiFileVault\\Workspace\\Career\\BrandX\\uncategorized.pdf",
      category: "Career",
    });
    ledger.recordFeedback({
      kind: "manual_move",
      fileName: "other.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      software: "Snipaste",
      channelOrProject: "Screenshots",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Media/Images",
      category: "Media",
    });

    const matched = ledger.recallFeedback(
      {
        name: "uncategorized.pdf",
        ext: ".pdf",
        software: "wechat",
        channelOrProject: "brandx",
      },
      5,
    );
    // The exact provenance match is ranked first even though the shared
    // extension would otherwise tie both corrections.
    expect(matched[0]?.correctedDir).toBe("Workspace/Career/BrandX");
    expect(matched[0]?.software).toBe("WeChat");
  });

  it("stores overrides as positive samples for rule promotion", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    for (const name of ["invoice-2026.pdf", "invoice-2027.pdf"]) {
      ledger.recordFeedback({
        kind: "override",
        fileName: name,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "Workspace/Documents/PDF",
        correctedDir: "Workspace/Finance",
        category: "Finance",
        reason: "the user moved the whole invoice series",
      });
    }

    const preferences = ledger.listPromotablePreferences(2);
    expect(preferences).toHaveLength(1);
    const firstPreference = preferences[0];
    expect(firstPreference).toBeDefined();
    if (firstPreference) {
      expect(ledger.listFeedbackSamples(firstPreference, 10)).toHaveLength(2);
    }
  });

  it("migrates a legacy feedback table before creating the corrections view", async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-corrections-"));
    const file = path.join(tempDir, "legacy.db");
    const opened = await openDatabase({ file, driver: "auto" });
    opened.connection.exec(`
      CREATE TABLE feedback_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        tx_id TEXT,
        file_name TEXT NOT NULL,
        file_ext TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER,
        sha256 TEXT,
        predicted_dir TEXT,
        predicted_path TEXT,
        corrected_dir TEXT,
        corrected_path TEXT,
        category TEXT,
        tags TEXT,
        summary TEXT,
        reason TEXT
      );
      INSERT INTO feedback_events (created_at, kind, file_name, file_ext, mime,
        predicted_dir, corrected_dir, reason)
      VALUES (1, 'manual_move', 'invoice.pdf', '.pdf', 'application/pdf',
        'Workspace/Documents/PDF', 'Workspace/Finance', 'legacy row');
    `);
    opened.connection.close();

    ledger = await Ledger.open(file, "auto");
    const row = ledger.connection
      .prepare("SELECT proposed_dir, final_dir, reason, retracted_at FROM corrections")
      .get() as { proposed_dir: string; final_dir: string; reason: string; retracted_at: number | null };
    expect(row).toMatchObject({
      proposed_dir: "Workspace/Documents/PDF",
      final_dir: "Workspace/Finance",
      reason: "legacy row",
      retracted_at: null,
    });
  });

  it("ranks semantic filename token and sourceId matches ahead of unrelated ambiguous extensions", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    for (let index = 0; index < 5; index += 1) {
      ledger.recordFeedback({
        kind: "manual_move",
        fileName: `unrelated-${index}.pdf`,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "Workspace/Documents/PDF",
        correctedDir: "Workspace/Documents/Manuals",
        reason: "unrelated manual",
      });
    }
    ledger.recordFeedback({
      kind: "manual_move",
      sourceId: "l2-wechat",
      fileName: "tencent-invoice-jan.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Finance",
      reason: "wechat taxi receipt",
    });

    const recalled = ledger.recallFeedback(
      {
        name: "tencent-invoice-feb.pdf",
        ext: ".pdf",
        mime: "application/pdf",
        sourceId: "l2-wechat",
      },
      3,
    );
    expect(recalled[0]?.fileName).toBe("tencent-invoice-jan.pdf");
    expect(recalled[0]?.correctedDir).toBe("Workspace/Finance");
  });

  it("searches files across category, tags, summary and originalName using FTS5 and LIKE", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    ledger.recordFile({
      path: "D:\\PiFileVault\\Workspace\\Finance\\2026-invoice.pdf",
      sha256: "a".repeat(64),
      size: 1200,
      mime: "application/pdf",
      ext: ".pdf",
      category: "Finance/Invoices",
      tags: ["tax", "acme-corp"],
      summary: "Quarterly cloud billing receipt from ACME",
      originalName: "未命名账单.pdf",
    });

    expect(ledger.searchFiles({ query: "ACME" })).toHaveLength(1);
    expect(ledger.searchFiles({ query: "未命名账单" })).toHaveLength(1);
    expect(ledger.searchFiles({ category: "Invoices" })).toHaveLength(1);
    expect(ledger.searchArchivedRecords({ query: "billing" })).toHaveLength(1);
  });

  it("stores source context and supports sourceId plus cross-source text search", async () => {
    ledger = await Ledger.open(":memory:", "auto");
    ledger.recordFile({
      path: "D:\\PiFileVault\\Workspace\\Finance\\taxi-receipt.pdf",
      sourcePath: "D:\\WeChat\\FileStorage\\2026-01\\ProjectA\\taxi-receipt.pdf",
      sourceId: "l2-wechat",
      sha256: "b".repeat(64),
      size: 100,
      mime: "application/pdf",
      ext: ".pdf",
      category: "Finance",
      originalName: "微信图片_20260101.pdf",
      sourceContext: {
        software: "WeChat",
        channelOrProject: "ProjectA",
        inferredDate: "2026-01-01",
        entryClass: "cache",
      },
    });
    ledger.recordFile({
      path: "D:\\PiFileVault\\Workspace\\Documents\\Text\\notes.txt",
      sourcePath: "D:\\PiFileVault\\_Inbox_Test\\notes.txt",
      sourceId: "l1-inbox",
      sha256: "c".repeat(64),
      size: 42,
      mime: "text/plain",
      ext: ".txt",
    });

    expect(ledger.searchFiles({ query: "ProjectA" })).toHaveLength(1);
    expect(ledger.searchFiles({ query: "微信图片" })).toHaveLength(1);
    expect(ledger.searchFiles({ sourceId: "l2-wechat" })).toHaveLength(1);
    expect(ledger.searchFiles({ sourceId: "l1-inbox" })).toHaveLength(1);
    expect(ledger.searchFiles({ sourceId: "missing" })).toHaveLength(0);
    expect(ledger.searchFiles({ query: "taxi-receipt" })[0]?.sourceContext).toMatchObject({
      software: "WeChat",
      channelOrProject: "ProjectA",
    });
    expect(ledger.searchArchivedRecords({ query: "WeChat" })[0]?.sourcePath).toContain("WeChat");
  });
});
