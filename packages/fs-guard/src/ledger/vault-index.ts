import { FsGuardError } from "../errors.js";
import type { SqliteConnection, SqlValue } from "./driver.js";
import type { Ledger } from "./ledger.js";

type IndexedFile = Parameters<Ledger["recordFile"]>[0];
export interface VaultIndexChange {
  path: string;
  replace?: IndexedFile;
}

export function captureVaultIndex(
  connection: SqliteConnection,
  ledger: Ledger,
  txId: string,
  changes: VaultIndexChange[],
): void {
  for (const change of changes) {
    const row = connection.prepare("SELECT * FROM files WHERE path = ?").get(change.path) as
      ({ id: number } & Record<string, SqlValue>) | undefined;
    connection
      .prepare("INSERT INTO vault_batch_index_undo (tx_id, path, previous_row) VALUES (?, ?, ?)")
      .run(txId, change.path, row ? JSON.stringify(row) : null);
    if (row) ledger.removeFileById(row.id);
    if (change.replace) ledger.recordFile(change.replace);
  }
}

export function restoreVaultIndex(
  connection: SqliteConnection,
  ledger: Ledger,
  txId: string,
  refresh: (id: number) => void,
): void {
  const snapshots = connection
    .prepare("SELECT path, previous_row FROM vault_batch_index_undo WHERE tx_id = ?")
    .all(txId) as Array<{ path: string; previous_row: string | null }>;

  for (const snapshot of snapshots) {
    const current = connection
      .prepare("SELECT id, last_tx_id FROM files WHERE path = ?")
      .get(snapshot.path) as { id: number; last_tx_id: string | null } | undefined;
    if (current && current.last_tx_id !== txId) {
      throw new FsGuardError("SOURCE_CHANGED", `The file index changed after the batch: ${snapshot.path}`);
    }
    if (current) ledger.removeFileById(current.id);
    if (!snapshot.previous_row) continue;
    const row = JSON.parse(snapshot.previous_row) as Record<string, SqlValue>;
    const columns = [
      "id",
      "path",
      "sha256",
      "size",
      "mime",
      "ext",
      "category",
      "tags",
      "summary",
      "display_title",
      "project",
      "original_name",
      "first_seen_at",
      "last_seen_at",
      "last_tx_id",
      "source_id",
      "source_path",
      "source_context",
    ];
    const result = connection
      .prepare(`INSERT INTO files (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...columns.map((column) => row[column] ?? null));
    refresh(result.lastInsertRowid);
  }
  connection.prepare("DELETE FROM vault_batch_index_undo WHERE tx_id = ?").run(txId);
}
