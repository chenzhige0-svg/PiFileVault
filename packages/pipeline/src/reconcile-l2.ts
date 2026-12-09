import path from "node:path";

import type { SourcePolicy } from "@pifv/shared";
import { pathExists, type FileIndexRow, type Ledger } from "@pifv/fs-guard";

import type { ReconcileChange } from "./reconcile.js";

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Index-only L2 sources keep their files in place. A deleted library item must
 * disappear from search and its source fingerprint must stop suppressing a
 * future re-ingest. Runs only after Workspace review/move reconciliation.
 */
export async function pruneL2DeadLinks(input: {
  ledger: Ledger;
  indexOnlySources: SourcePolicy[];
  missingSourceFiles: FileIndexRow[];
  dryRun: boolean;
  changes: ReconcileChange[];
}): Promise<void> {
  const { ledger, indexOnlySources, missingSourceFiles, dryRun, changes } = input;
  for (const row of missingSourceFiles) {
    if (!dryRun) {
      ledger.removeFileById(row.id);
      if (row.sourceId) ledger.markSourceFingerprintMissing(row.sourceId, row.path);
    }
    changes.push({
      kind: "source_pruned",
      from: row.path,
      ...(row.lastTxId ? { txId: row.lastTxId } : {}),
    });
  }

  if (dryRun || indexOnlySources.length === 0) return;
  const seen = new Set(missingSourceFiles.map((row) => `${row.sourceId ?? ""}:${pathKey(row.path)}`));
  for (const fingerprint of ledger.listSourceFingerprints({ status: "ingested", limit: 1_000 })) {
    if (!indexOnlySources.some((source) => source.id === fingerprint.sourceId)) continue;
    const key = `${fingerprint.sourceId}:${pathKey(fingerprint.sourcePath)}`;
    if (seen.has(key)) continue;
    if (await pathExists(fingerprint.sourcePath)) continue;
    ledger.markSourceFingerprintMissing(fingerprint.sourceId, fingerprint.sourcePath);
    changes.push({ kind: "source_pruned", from: fingerprint.sourcePath });
  }
}
