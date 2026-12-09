import { describe, expect, it } from "vitest";

import { Ledger } from "../src/ledger/ledger.js";

describe("cross-source index queries", () => {
  it("filters files by source and reports index counts per source", async () => {
    const ledger = await Ledger.open(":memory:", "auto");
    try {
      ledger.createTransaction({
        txId: "tx_source_a",
        createdAt: 1,
        status: "applied",
        dryRun: false,
        sourceId: "source-a",
        operations: [],
      });
      ledger.createTransaction({
        txId: "tx_source_b",
        createdAt: 2,
        status: "applied",
        dryRun: false,
        sourceId: "source-b",
        operations: [],
      });
      ledger.recordFile({
        path: "D:\\Vault\\Workspace\\Documents\\a.pdf",
        sha256: "a".repeat(64),
        size: 10,
        mime: "application/pdf",
        ext: ".pdf",
        txId: "tx_source_a",
      });
      ledger.recordFile({
        path: "D:\\Vault\\Workspace\\Media\\b.jpg",
        sha256: "b".repeat(64),
        size: 20,
        mime: "image/jpeg",
        ext: ".jpg",
        txId: "tx_source_b",
      });

      const all = ledger.searchFiles({ limit: 10 });
      expect(all).toHaveLength(2);
      expect(all.map((row) => row.sourceId).sort()).toEqual(["source-a", "source-b"]);

      const onlyA = ledger.searchFiles({ sourceIds: ["source-a"], limit: 10 });
      expect(onlyA).toHaveLength(1);
      expect(onlyA[0]?.path).toContain("a.pdf");
      expect(onlyA[0]?.sourceId).toBe("source-a");

      const summary = ledger.listFileSources();
      expect(summary).toEqual(
        expect.arrayContaining([
          { sourceId: "source-a", files: 1, bytes: 10 },
          { sourceId: "source-b", files: 1, bytes: 20 },
        ]),
      );
    } finally {
      ledger.close();
    }
  });
});
