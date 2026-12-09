import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Ledger } from "../src/ledger/ledger.js";
import { openDatabase } from "../src/ledger/driver.js";
import { FileExecutor } from "../src/executor.js";
import { initSandbox } from "../src/paths.js";

describe("ledger feedback memory", () => {
  let tempDir: string;
  let root: string;
  let ledger: Ledger;
  let executor: FileExecutor;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-feedback-"));
    root = path.join(tempDir, "sandbox");
    await initSandbox(root);
    ledger = await Ledger.open(path.join(tempDir, "ledger.db"), "auto");
    executor = new FileExecutor({
      ledger,
      allowedRoots: [root],
      allowedSourceRoots: [root],
      sandboxRoot: root,
    });
  });

  afterEach(async () => {
    ledger.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("records raw feedback and aggregates repeated positive corrections", () => {
    const first = ledger.recordFeedback({
      kind: "manual_move",
      txId: "tx_review_1",
      fileName: "invoice-2026.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Finance",
      category: "Finance",
      tags: ["invoice"],
      reason: "invoices belong in Finance",
    });
    expect(first.id).toBeGreaterThan(0);
    expect(first.kind).toBe("manual_move");

    ledger.recordFeedback({
      kind: "review_resolve",
      txId: "tx_review_2",
      fileName: "invoice-2027.pdf",
      fileExt: ".pdf",
      mime: "application/pdf",
      predictedDir: "Workspace/Documents/PDF",
      correctedDir: "Workspace/Finance",
      category: "Finance",
    });

    const preferences = ledger.listPromotablePreferences(2);
    expect(preferences).toHaveLength(1);
    expect(preferences[0]).toMatchObject({
      fileExt: ".pdf",
      mime: "application/pdf",
      correctedDir: "Workspace/Finance",
      sampleCount: 2,
    });
    expect(ledger.stats()).toMatchObject({ feedback: 2, preferences: 1 });

    const recalled = ledger.recallFeedback(
      { name: "invoice-2028.pdf", ext: ".pdf", mime: "application/pdf" },
      5,
    );
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled[0]?.correctedDir).toBe("Workspace/Finance");
    expect(recalled.some((entry) => entry.reason === "invoices belong in Finance")).toBe(true);
  });

  it("retracts a positive preference when its move is undone", () => {
    for (const name of ["invoice-a.pdf", "invoice-b.pdf"]) {
      ledger.recordFeedback({
        kind: "manual_move",
        fileName: name,
        fileExt: ".pdf",
        mime: "application/pdf",
        predictedDir: "Workspace/Documents/PDF",
        correctedDir: "Workspace/Finance",
      });
    }
    expect(ledger.listPreferences()).toMatchObject([{ sampleCount: 2 }]);

    expect(
      ledger.retractPreferenceForUndo({
        fileName: "invoice-a.pdf",
        fileExt: ".pdf",
        mime: "application/pdf",
        correctedDir: "Workspace/Finance",
      }),
    ).toBe(true);
    expect(ledger.listPreferences()).toMatchObject([{ sampleCount: 1 }]);
    const recalled = ledger.recallFeedback(
      { name: "invoice-c.pdf", ext: ".pdf", mime: "application/pdf" },
      5,
    );
    expect(recalled.some((entry) => entry.fileName === "invoice-a.pdf")).toBe(false);
    expect(recalled.some((entry) => entry.fileName === "invoice-b.pdf")).toBe(true);

    expect(
      ledger.retractPreferenceForUndo({
        fileName: "invoice-b.pdf",
        fileExt: ".pdf",
        mime: "application/pdf",
        correctedDir: "Workspace/Finance",
      }),
    ).toBe(true);
    expect(ledger.listPreferences()).toHaveLength(0);
    expect(
      ledger.recallFeedback({ name: "invoice-d.pdf", ext: ".pdf", mime: "application/pdf" }, 5),
    ).toHaveLength(0);
  });

  it("does not turn undo into a positive preference", () => {
    const feedback = ledger.recordFeedback({
      kind: "undo",
      fileName: "photo.png",
      fileExt: ".png",
      mime: "image/png",
      predictedDir: "Workspace/Media/Images",
      correctedDir: "_Inbox_Test",
      reason: "screenshots belong in a project folder",
    });

    expect(feedback.reason).toBe("screenshots belong in a project folder");
    expect(ledger.listPromotablePreferences(1)).toHaveLength(0);
    expect(ledger.stats()).toMatchObject({ feedback: 1, preferences: 0 });
  });

  it("persists routing metadata and records negative feedback on undo", async () => {
    const source = path.join(root, "_Inbox_Test", "invoice-42.txt");
    const target = path.join(root, "Workspace", "Finance", "invoice-42.txt");
    await writeFile(source, "invoice total 42 CNY", "utf8");

    const result = await executor.execute({
      sourcePath: source,
      targetPath: target,
      strategy: "move",
      mime: "text/plain",
      category: "Finance",
      tags: ["invoice", "finance"],
      summary: "invoice total 42 CNY",
      originalName: "invoice-42.txt",
      router: "pi",
      textPreview: "invoice total 42 CNY",
      targetDir: "Workspace/Finance",
      suggestedDir: "Workspace/Finance",
      review: false,
    });

    const transaction = ledger.requireTransaction(result.record.txId);
    expect(transaction).toMatchObject({
      category: "Finance",
      tags: ["invoice", "finance"],
      summary: "invoice total 42 CNY",
      originalName: "invoice-42.txt",
      mime: "text/plain",
      router: "pi",
      targetDir: "Workspace/Finance",
      suggestedDir: "Workspace/Finance",
    });

    const indexed = ledger.findByPath(target);
    expect(indexed).toMatchObject({
      category: "Finance",
      tags: ["invoice", "finance"],
      summary: "invoice total 42 CNY",
      originalName: "invoice-42.txt",
    });

    const undo = await executor.undo(result.record.txId, {
      reason: "this invoice belongs to the client folder",
    });
    expect(undo.restored).toEqual([source]);
    expect(undo.feedback).toHaveLength(1);
    expect(undo.feedback[0]).toMatchObject({
      kind: "undo",
      predictedDir: "Workspace/Finance",
      correctedDir: "_Inbox_Test",
      reason: "this invoice belongs to the client folder",
    });
    expect(ledger.listPromotablePreferences(1)).toHaveLength(0);
    expect(ledger.requireTransaction(result.record.txId)).toMatchObject({
      status: "undone",
      resolution: "undone",
    });
    await expect(stat(target)).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("invoice total 42 CNY");
  });

  it("lists only unresolved review transactions", async () => {
    const reviewFile = path.join(root, "_Review", "mystery.bin");
    await writeFile(reviewFile, "binary", "utf8");
    const txId = "tx_review_pending";
    ledger.createTransaction({
      txId,
      createdAt: Date.now(),
      status: "applied",
      dryRun: false,
      category: "Review",
      review: true,
      suggestedDir: "Workspace/Unsorted",
      originalName: "mystery.bin",
      mime: "application/octet-stream",
      operations: [
        {
          seq: 0,
          type: "move",
          strategy: "move",
          status: "done",
          srcPath: path.join(root, "_Inbox_Test", "mystery.bin"),
          dstPath: reviewFile,
          createdAt: Date.now(),
        },
      ],
    });

    expect(ledger.listReviewTransactions()).toHaveLength(1);
    ledger.markTransactionResolved(txId, { resolution: "moved", resolutionTxId: "tx_moved" });
    expect(ledger.listReviewTransactions()).toHaveLength(0);
  });

  it("migrates a pre-feedback ledger without losing existing transactions", async () => {
    const legacyFile = path.join(tempDir, "legacy.db");
    const opened = await openDatabase({ file: legacyFile, driver: "auto" });
    opened.connection.exec(`
      CREATE TABLE files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL,
        ext TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_tx_id TEXT,
        UNIQUE(sha256, size)
      );
      CREATE TABLE transactions (
        tx_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        source_id TEXT,
        adapter_id TEXT,
        confidence REAL,
        rule_id TEXT,
        notes TEXT,
        category TEXT,
        undone_at INTEGER
      );
      CREATE TABLE operations_log (
        tx_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        op_type TEXT NOT NULL,
        strategy TEXT NOT NULL,
        status TEXT NOT NULL,
        src_path TEXT,
        dst_path TEXT,
        hash_before TEXT,
        hash_after TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tx_id, seq)
      );
    `);
    opened.connection
      .prepare(
        `INSERT INTO transactions (tx_id, created_at, status, dry_run, category)
         VALUES (?, ?, 'applied', 0, 'Review')`,
      )
      .run("tx_legacy", Date.now());
    opened.connection.close();

    const migrated = await Ledger.open(legacyFile, "auto");
    try {
      const record = migrated.requireTransaction("tx_legacy");
      expect(record.category).toBe("Review");
      expect(record.review).toBe(true);
      migrated.recordFile({
        path: path.join(root, "Workspace", "Finance", "legacy.pdf"),
        sha256: "b".repeat(64),
        size: 9,
        mime: "application/pdf",
        ext: ".pdf",
        category: "Finance",
        tags: ["legacy"],
        summary: "migrated row",
        originalName: "legacy.pdf",
      });
      expect(migrated.findByPath(path.join(root, "Workspace", "Finance", "legacy.pdf"))).toMatchObject({
        category: "Finance",
        tags: ["legacy"],
        summary: "migrated row",
        originalName: "legacy.pdf",
      });
    } finally {
      migrated.close();
    }
  });
});
