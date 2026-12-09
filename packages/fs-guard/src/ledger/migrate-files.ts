import type { SqliteConnection } from "./driver.js";

const FILES_TABLE = `CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  category TEXT,
  tags TEXT,
  summary TEXT,
  display_title TEXT,
  project TEXT,
  original_name TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_tx_id TEXT,
  source_id TEXT,
  source_path TEXT,
  source_context TEXT,
  UNIQUE(path)
)`;

const INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_files_path ON files(path)",
  "CREATE INDEX IF NOT EXISTS idx_files_ext ON files(ext)",
  "CREATE INDEX IF NOT EXISTS idx_files_hash ON files(sha256, size)",
  "CREATE INDEX IF NOT EXISTS idx_files_source ON files(source_id)",
];

function hasLegacyContentUnique(connection: SqliteConnection): boolean {
  const indexes = connection.prepare("PRAGMA index_list(files)").all() as Array<{
    name: string;
    unique: number;
  }>;
  return indexes.some((index) => {
    if (index.unique !== 1 || !/^[A-Za-z0-9_]+$/.test(index.name)) return false;
    const columns = connection.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{
      name: string | null;
    }>;
    const names = new Set(columns.map((column) => column.name));
    return names.has("sha256") && names.has("size");
  });
}

/**
 * Early databases used `UNIQUE(sha256, size)`, which made two different L2
 * sources with identical bytes overwrite each other's index row. Rebuild once
 * to `UNIQUE(path)`; content is still indexed by `idx_files_hash` so Tier-0
 * dedupe keeps working.
 */
export function migrateFileUniqueness(connection: SqliteConnection): void {
  if (!hasLegacyContentUnique(connection)) return;
  connection.exec("BEGIN IMMEDIATE");
  try {
    for (const name of ["idx_files_path", "idx_files_ext", "idx_files_hash", "idx_files_source"]) {
      connection.exec(`DROP INDEX IF EXISTS ${name}`);
    }
    connection.exec("ALTER TABLE files RENAME TO files_legacy");
    connection.exec(FILES_TABLE);
    connection.exec(`INSERT INTO files
      (id, path, sha256, size, mime, ext, category, tags, summary, display_title, project,
       original_name, first_seen_at, last_seen_at, last_tx_id, source_id, source_path, source_context)
      SELECT id, path, sha256, size, mime, ext, category, tags, summary, display_title, project,
             original_name, first_seen_at, last_seen_at, last_tx_id, source_id, source_path, source_context
        FROM files_legacy`);
    connection.exec("DROP TABLE files_legacy");
    for (const sql of INDEXES) connection.exec(sql);
    connection.exec("COMMIT");
  } catch (error) {
    connection.exec("ROLLBACK");
    throw error;
  }
}
