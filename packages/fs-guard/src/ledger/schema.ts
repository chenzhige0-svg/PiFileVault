/** Base ledger schema; provenance tables live in ./provenance.ts. */
export const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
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
);
CREATE INDEX IF NOT EXISTS idx_files_path ON files(path);
CREATE INDEX IF NOT EXISTS idx_files_ext ON files(ext);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(sha256, size);

CREATE TABLE IF NOT EXISTS transactions (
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
  tags TEXT,
  summary TEXT,
  display_title TEXT,
  project TEXT,
  original_name TEXT,
  mime TEXT,
  router TEXT,
  text_preview TEXT,
  source_context TEXT,
  target_dir TEXT,
  suggested_dir TEXT,
  suggested_name TEXT,
  review INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  resolution TEXT,
  resolution_tx_id TEXT,
  undone_at INTEGER,
  tier REAL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cost_usd REAL,
  tool_calls INTEGER,
  latency_ms INTEGER
);

CREATE TABLE IF NOT EXISTS operations_log (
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
  PRIMARY KEY (tx_id, seq),
  FOREIGN KEY (tx_id) REFERENCES transactions(tx_id)
);
CREATE INDEX IF NOT EXISTS idx_operations_tx ON operations_log(tx_id);

CREATE TABLE IF NOT EXISTS vault_batch_index_undo (
  tx_id TEXT NOT NULL REFERENCES transactions(tx_id),
  path TEXT NOT NULL,
  previous_row TEXT,
  PRIMARY KEY (tx_id, path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_batch_active ON transactions(adapter_id)
  WHERE adapter_id = 'l3-vault-batch' AND status = 'pending';

CREATE TABLE IF NOT EXISTS task_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(path, source_id)
);
CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status);

CREATE TABLE IF NOT EXISTS feedback_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tx_id TEXT,
  source_id TEXT,
  file_name TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  software TEXT,
  channel_or_project TEXT,
  size INTEGER,
  sha256 TEXT,
  predicted_dir TEXT,
  predicted_path TEXT,
  corrected_dir TEXT,
  corrected_path TEXT,
  category TEXT,
  tags TEXT,
  summary TEXT,
  reason TEXT,
  retracted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feedback_tx ON feedback_events(tx_id);
CREATE INDEX IF NOT EXISTS idx_feedback_ext ON feedback_events(file_ext);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback_events(created_at);

CREATE TABLE IF NOT EXISTS preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL UNIQUE,
  file_ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  corrected_dir TEXT NOT NULL,
  category TEXT,
  sample_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  proposed_at INTEGER,
  last_evaluated_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_preferences_promotable ON preferences(proposed_at, sample_count);

CREATE TABLE IF NOT EXISTS cache_observations (
  tx_id TEXT PRIMARY KEY,
  source_ids TEXT NOT NULL,
  observation_dir TEXT NOT NULL,
  manifest_path TEXT,
  created_at INTEGER NOT NULL,
  release_after INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'observing',
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  released_at INTEGER,
  restored_at INTEGER,
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_cache_observations_status
  ON cache_observations(status, release_after);
`;
