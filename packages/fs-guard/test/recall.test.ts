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

    const byPath = ledger.recallFeedback({ path: "D:\\PiFileVault\\Workspace\\Finance\\invoice-2026.pdf" }, 5);
    expect(byPath[0]?.fileName).toBe("invoice-2025.pdf");

    const recent = ledger.recallFeedback({}, 5);
    expect(recent).toHaveLength(2);
    expect(recent[0]?.fileName).toBe("screenshot.png");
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
    expect(ledger.listFeedbackSamples(preferences[0]!, 10)).toHaveLength(2);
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
});
