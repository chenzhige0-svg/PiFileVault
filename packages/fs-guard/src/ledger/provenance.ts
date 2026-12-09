import type { SqliteConnection, SqlValue } from "./driver.js";

/** Derived L2 provenance tables; applied after the base ledger schema. */
export const PROVENANCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS source_fingerprints (
  source_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  sha256 TEXT,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ingested',
  tx_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, source_path)
);
CREATE INDEX IF NOT EXISTS idx_source_fingerprints_hash
  ON source_fingerprints(sha256, size);
CREATE INDEX IF NOT EXISTS idx_source_fingerprints_status
  ON source_fingerprints(source_id, status);

CREATE TABLE IF NOT EXISTS cache_patrol (
  source_id TEXT PRIMARY KEY,
  software TEXT,
  checked_at INTEGER NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  threshold_bytes INTEGER NOT NULL DEFAULT 0,
  over_threshold INTEGER NOT NULL DEFAULT 0,
  alert TEXT
);
`;

export type SourceFingerprintStatus = "ingested" | "deduplicated" | "missing";

export interface SourceFingerprintInput {
  sourceId: string;
  sourcePath: string;
  sha256?: string;
  size: number;
  mtimeMs: number;
  status: SourceFingerprintStatus;
  txId?: string;
  seenAt?: number;
}

export interface SourceFingerprintRecord {
  sourceId: string;
  sourcePath: string;
  sha256?: string;
  size: number;
  mtimeMs: number;
  status: SourceFingerprintStatus;
  txId?: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface CachePatrolInput {
  sourceId: string;
  software?: string;
  checkedAt: number;
  files: number;
  bytes: number;
  thresholdBytes: number;
  overThreshold: boolean;
  alert?: string;
}

export type CachePatrolRecord = CachePatrolInput;

interface SourceFingerprintRow {
  source_id: string;
  source_path: string;
  sha256: string | null;
  size: number;
  mtime_ms: number;
  status: SourceFingerprintStatus;
  tx_id: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

interface CachePatrolRow {
  source_id: string;
  software: string | null;
  checked_at: number;
  files: number;
  bytes: number;
  threshold_bytes: number;
  over_threshold: number;
  alert: string | null;
}

function mapFingerprint(row: SourceFingerprintRow): SourceFingerprintRecord {
  return {
    sourceId: row.source_id,
    sourcePath: row.source_path,
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    size: row.size,
    mtimeMs: row.mtime_ms,
    status: row.status,
    ...(row.tx_id ? { txId: row.tx_id } : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function getSourceFingerprint(
  connection: SqliteConnection,
  sourceId: string,
  sourcePath: string,
): SourceFingerprintRecord | undefined {
  const row = connection
    .prepare("SELECT * FROM source_fingerprints WHERE source_id = ? AND source_path = ?")
    .get(sourceId, sourcePath) as SourceFingerprintRow | undefined;
  return row ? mapFingerprint(row) : undefined;
}

export function recordSourceFingerprint(connection: SqliteConnection, input: SourceFingerprintInput): void {
  const seenAt = input.seenAt ?? Date.now();
  connection
    .prepare(
      `INSERT INTO source_fingerprints
         (source_id, source_path, sha256, size, mtime_ms, status, tx_id, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, source_path) DO UPDATE SET
         sha256 = COALESCE(excluded.sha256, source_fingerprints.sha256),
         size = excluded.size,
         mtime_ms = excluded.mtime_ms,
         status = excluded.status,
         tx_id = COALESCE(excluded.tx_id, source_fingerprints.tx_id),
         last_seen_at = excluded.last_seen_at`,
    )
    .run(
      input.sourceId,
      input.sourcePath,
      input.sha256 ?? null,
      input.size,
      input.mtimeMs,
      input.status,
      input.txId ?? null,
      seenAt,
      seenAt,
    );
}

export function markSourceFingerprintMissing(
  connection: SqliteConnection,
  sourceId: string,
  sourcePath: string,
  at = Date.now(),
): boolean {
  const result = connection
    .prepare(
      `UPDATE source_fingerprints
          SET status = 'missing', last_seen_at = ?
        WHERE source_id = ? AND source_path = ? AND status <> 'missing'`,
    )
    .run(at, sourceId, sourcePath);
  return result.changes > 0;
}

export function listSourceFingerprints(
  connection: SqliteConnection,
  options: { sourceId?: string; status?: SourceFingerprintStatus; limit?: number } = {},
): SourceFingerprintRecord[] {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  if (options.sourceId) {
    clauses.push("source_id = ?");
    params.push(options.sourceId);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = connection
    .prepare(`SELECT * FROM source_fingerprints ${where} ORDER BY last_seen_at DESC LIMIT ?`)
    .all(...params, Math.max(1, Math.min(options.limit ?? 2_000, 50_000))) as SourceFingerprintRow[];
  return rows.map(mapFingerprint);
}

export function recordCachePatrol(connection: SqliteConnection, input: CachePatrolInput): void {
  connection
    .prepare(
      `INSERT INTO cache_patrol
         (source_id, software, checked_at, files, bytes, threshold_bytes, over_threshold, alert)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         software = excluded.software,
         checked_at = excluded.checked_at,
         files = excluded.files,
         bytes = excluded.bytes,
         threshold_bytes = excluded.threshold_bytes,
         over_threshold = excluded.over_threshold,
         alert = excluded.alert`,
    )
    .run(
      input.sourceId,
      input.software ?? null,
      input.checkedAt,
      input.files,
      input.bytes,
      input.thresholdBytes,
      input.overThreshold ? 1 : 0,
      input.alert ?? null,
    );
}

export function listCachePatrol(connection: SqliteConnection): CachePatrolRecord[] {
  const rows = connection
    .prepare("SELECT * FROM cache_patrol ORDER BY over_threshold DESC, bytes DESC")
    .all() as CachePatrolRow[];
  return rows.map((row) => ({
    sourceId: row.source_id,
    ...(row.software ? { software: row.software } : {}),
    checkedAt: row.checked_at,
    files: row.files,
    bytes: row.bytes,
    thresholdBytes: row.threshold_bytes,
    overThreshold: row.over_threshold === 1,
    ...(row.alert ? { alert: row.alert } : {}),
  }));
}
