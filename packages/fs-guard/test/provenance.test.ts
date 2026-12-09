import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { openDatabase } from "../src/ledger/driver.js";
import { Ledger } from "../src/ledger/ledger.js";

const HASH = "a".repeat(64);

describe("L2 provenance ledger", () => {
  it("keeps identical content from two source paths instead of overwriting one row", async () => {
    const ledger = await Ledger.open(":memory:", "auto");
    try {
      for (const filePath of ["D:\\WeChat\\a.pdf", "D:\\Zotero\\a.pdf"]) {
        ledger.recordFile({
          path: filePath,
          sha256: HASH,
          size: 100,
          mime: "application/pdf",
          ext: ".pdf",
          sourceId: filePath.includes("WeChat") ? "wechat" : "zotero",
          sourcePath: filePath,
          category: "Documents",
        });
      }
      expect(ledger.findByPath("D:\\WeChat\\a.pdf")).toBeDefined();
      expect(ledger.findByPath("D:\\Zotero\\a.pdf")).toBeDefined();
      expect(ledger.searchFiles({ query: "a.pdf" })).toHaveLength(2);
      expect(ledger.findByHash(HASH, 100)?.sha256).toBe(HASH);
    } finally {
      ledger.close();
    }
  });

  it("rebuilds a legacy UNIQUE(sha256,size) files table without losing rows", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pifv-ledger-migrate-"));
    const dbPath = path.join(tempDir, "ledger.db");
    const raw = await openDatabase({ file: dbPath, driver: "auto" });
    raw.connection.exec(`
      CREATE TABLE files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL,
        ext TEXT NOT NULL,
        category TEXT,
        tags TEXT,
        summary TEXT,
        original_name TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_tx_id TEXT,
        source_id TEXT,
        source_path TEXT,
        source_context TEXT,
        UNIQUE(sha256, size)
      );
      INSERT INTO files (path, sha256, size, mime, ext, first_seen_at, last_seen_at)
      VALUES ('D:/legacy/a.pdf', '${HASH}', 100, 'application/pdf', '.pdf', 1, 1);
    `);
    raw.connection.close();

    const ledger = await Ledger.open(dbPath, "auto");
    try {
      expect(ledger.findByPath("D:/legacy/a.pdf")).toBeDefined();
      ledger.recordFile({
        path: "D:/legacy/b.pdf",
        sha256: HASH,
        size: 100,
        mime: "application/pdf",
        ext: ".pdf",
        sourceId: "second",
      });
      expect(ledger.findByPath("D:/legacy/b.pdf")).toBeDefined();
      expect(ledger.searchFiles({ query: "legacy" })).toHaveLength(2);
    } finally {
      ledger.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("tracks source fingerprints and cache patrol snapshots", async () => {
    const ledger = await Ledger.open(":memory:", "auto");
    try {
      ledger.recordSourceFingerprint({
        sourceId: "zotero",
        sourcePath: "D:\\Zotero\\Deep Work.epub",
        sha256: HASH,
        size: 42,
        mtimeMs: 1_000,
        status: "ingested",
        txId: "tx_1",
      });
      expect(ledger.getSourceFingerprint("zotero", "D:\\Zotero\\Deep Work.epub")).toMatchObject({
        status: "ingested",
        txId: "tx_1",
        size: 42,
      });
      expect(ledger.markSourceFingerprintMissing("zotero", "D:\\Zotero\\Deep Work.epub")).toBe(true);
      expect(ledger.getSourceFingerprint("zotero", "D:\\Zotero\\Deep Work.epub")?.status).toBe("missing");
      expect(ledger.listSourceFingerprints({ status: "missing" })).toHaveLength(1);

      ledger.recordCachePatrol({
        sourceId: "wechat-cache",
        software: "WeChat",
        checkedAt: 2_000,
        files: 10,
        bytes: 2048,
        thresholdBytes: 1024,
        overThreshold: true,
        alert: "over threshold",
      });
      expect(ledger.listCachePatrol()[0]).toMatchObject({
        sourceId: "wechat-cache",
        overThreshold: true,
        alert: "over threshold",
      });
      ledger.recordCachePatrol({
        sourceId: "wechat-cache",
        checkedAt: 3_000,
        files: 2,
        bytes: 100,
        thresholdBytes: 1024,
        overThreshold: false,
      });
      expect(ledger.listCachePatrol()).toHaveLength(1);
      expect(ledger.listCachePatrol()[0]?.overThreshold).toBe(false);
    } finally {
      ledger.close();
    }
  });
});
