// Derived Index SQLite DDL — EXACT 15 tables (13 normal + 2 external-content FTS5) per docs/carbon-v1-refactor-spec.md §2.2

export const INDEX_NORMAL_TABLES = Object.freeze([
  'index_meta',
  'file_fingerprints',
  'entries',
  'entry_claims',
  'graph_edges',
  'claim_evidence_links',
  'observation_events',
  'observation_uses',
  'verification_projections',
  'review_cases',
  'passages',
  'corpus_records',
  'ingest_cursors',
]);

export const INDEX_FTS_TABLES = Object.freeze([
  'passages_fts',
  'corpus_fts',
]);

export const INDEX_TABLE_NAMES = Object.freeze([
  ...INDEX_NORMAL_TABLES,
  ...INDEX_FTS_TABLES,
]);

export const INDEX_DDL_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 16777216;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;
PRAGMA temp_store = MEMORY;

-- 1. 派生索引元数据（snapshot_id, materialized_feedback_epoch, alias_epoch, tokenizer_ver）
CREATE TABLE IF NOT EXISTS index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 2. 权威文件指纹缓存表
CREATE TABLE IF NOT EXISTS file_fingerprints (
  rel_path TEXT PRIMARY KEY,
  file_kind TEXT NOT NULL,
  mtime_ns INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  last_verified_at INTEGER NOT NULL
);

-- 3. 三形态知识对象物化表
CREATE TABLE IF NOT EXISTS entries (
  space TEXT NOT NULL DEFAULT 'main',
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  publication TEXT NOT NULL,
  form TEXT NOT NULL,
  mem_type TEXT,
  cognition_kind TEXT,
  knowledge_kind TEXT,
  rule_kind TEXT,
  strength TEXT,
  principle_scope TEXT,
  verification TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  title TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  body TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  applicability_json TEXT NOT NULL DEFAULT '[]',
  parameters_json TEXT NOT NULL DEFAULT '{}',
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  memberships_json TEXT NOT NULL DEFAULT '[]',
  basis_json TEXT NOT NULL DEFAULT '[]',
  claim_lineage_json TEXT,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  skill_manifest_json TEXT,
  base_version TEXT,
  previous_version TEXT,
  historical INTEGER NOT NULL DEFAULT 0,
  current_id TEXT,
  session_injection INTEGER NOT NULL DEFAULT 0,
  event_at TEXT,
  outcome TEXT,
  authority_quote TEXT,
  hold_reasons_json TEXT,
  zone TEXT,
  track TEXT,
  project_status TEXT,
  timeline_module TEXT,
  idea_status TEXT,
  privacy TEXT,
  current_stage TEXT,
  next_step TEXT,
  user_maintained INTEGER NOT NULL DEFAULT 0,
  self_kind TEXT,
  craft_kind TEXT,
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  falsified_reason TEXT,
  rel_path TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space, id, version)
);
CREATE INDEX IF NOT EXISTS idx_entries_head ON entries(space, publication, lifecycle, form, mem_type);
CREATE INDEX IF NOT EXISTS idx_entries_lookup ON entries(space, id, publication);

-- 4. 独立版本化判断表（携带独立 claim_version 与绑定参数 parameters_json）
CREATE TABLE IF NOT EXISTS entry_claims (
  space TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  entry_version TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  claim_version TEXT NOT NULL,
  claim_kind TEXT,
  statement TEXT NOT NULL,
  subject TEXT,
  metric TEXT,
  result TEXT,
  unit TEXT,
  valid_from TEXT,
  valid_to TEXT,
  conditions_json TEXT NOT NULL DEFAULT '{}',
  parameters_json TEXT NOT NULL DEFAULT '{}',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (space, entry_id, entry_version, claim_id)
);
CREATE INDEX IF NOT EXISTS idx_claims_ver ON entry_claims(entry_id, claim_id, claim_version);

-- 5. 规范化有向图关系边表
CREATE TABLE IF NOT EXISTS graph_edges (
  edge_key TEXT PRIMARY KEY,
  space TEXT NOT NULL DEFAULT 'main',
  from_id TEXT NOT NULL,
  from_version TEXT NOT NULL,
  to_id TEXT NOT NULL,
  to_version TEXT,
  rel_type TEXT NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON graph_edges(space, from_id, from_version);
CREATE INDEX IF NOT EXISTS idx_edges_to ON graph_edges(space, to_id);

-- 6. 判断级多区间证据关联表
CREATE TABLE IF NOT EXISTS claim_evidence_links (
  link_id INTEGER PRIMARY KEY,
  space TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  entry_version TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT NOT NULL,
  evidence_key TEXT NOT NULL,
  source_space TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  part_name TEXT NOT NULL DEFAULT 'body',
  start_cp INTEGER,
  end_cp INTEGER,
  link_kind TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_claim_ev_owner ON claim_evidence_links(space, entry_id, claim_id, claim_version);
CREATE INDEX IF NOT EXISTS idx_claim_ev_source ON claim_evidence_links(source_space, source_id, source_version);

-- 7. 因果 DAG 反馈事件投影表（索引严格对齐 is_leaf、claim_id 与 claim_version）
CREATE TABLE IF NOT EXISTS observation_events (
  event_id TEXT PRIMARY KEY,
  legacy_feedback_job_id TEXT,
  feedback_id TEXT NOT NULL,
  parent_event_ids_json TEXT NOT NULL DEFAULT '[]',
  feedback_revision INTEGER NOT NULL,
  bound_commit_id TEXT,
  is_leaf INTEGER NOT NULL DEFAULT 1,
  is_resolved INTEGER NOT NULL DEFAULT 0,
  resolved_by_claim_version TEXT,
  device_id TEXT NOT NULL,
  evidence_key TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT NOT NULL,
  task_id TEXT,
  short_ref TEXT,
  verdict TEXT NOT NULL,
  method TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  parameters_json TEXT NOT NULL DEFAULT '{}',
  evidence TEXT NOT NULL,
  source_record TEXT,
  source_revision TEXT,
  adopted_for TEXT,
  user_quote TEXT,
  signature TEXT NOT NULL,
  authority TEXT NOT NULL DEFAULT 'legacy_unknown',
  root_evidence_keys_json TEXT NOT NULL DEFAULT '[]',
  is_derived_echo INTEGER NOT NULL DEFAULT 0,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_leaf ON observation_events(id, claim_id, is_leaf, is_resolved);
CREATE INDEX IF NOT EXISTS idx_obs_claim_ver ON observation_events(id, claim_id, claim_version, is_leaf);

-- 8. 实际采用记录投影表（补齐 claim_id、claim_version 与未观察结果状态 outcome_state）
CREATE TABLE IF NOT EXISTS observation_uses (
  use_key TEXT PRIMARY KEY,
  event_id TEXT,
  device_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT NOT NULL,
  task_id TEXT NOT NULL,
  short_ref TEXT,
  adopted_for TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  outcome_state TEXT NOT NULL DEFAULT 'unobserved',
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uses_claim ON observation_uses(id, claim_id, claim_version);

-- 9. 判断级独立验证状态投影表（以 id + claim_id + claim_version 为主键，跨文档修订自动延续）
CREATE TABLE IF NOT EXISTS verification_projections (
  id TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT NOT NULL,
  event_id TEXT NOT NULL,
  bound_commit_id TEXT,
  state TEXT NOT NULL,
  method TEXT NOT NULL,
  evidence TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id, claim_id, claim_version)
);

-- 10. 待裁决冲突与审查表
CREATE TABLE IF NOT EXISTS review_cases (
  review_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  bound_commit_id TEXT,
  task_id TEXT,
  id TEXT,
  existing_version TEXT,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT,
  flag_type TEXT NOT NULL,
  evidence TEXT NOT NULL,
  direction TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  case_version INTEGER NOT NULL DEFAULT 1,
  escalation_kind TEXT,
  target_ids_json TEXT NOT NULL DEFAULT '[]',
  existing_versions_json TEXT NOT NULL DEFAULT '{}',
  proposed_ops_json TEXT NOT NULL DEFAULT '[]',
  dependency_impact_json TEXT NOT NULL DEFAULT '{}',
  six_elements_json TEXT,
  adjudication_outcome TEXT,
  adjudicated_by TEXT,
  resolution TEXT,
  resolution_reason TEXT,
  resolved_version TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reviews_open ON review_cases(id, status);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON review_cases(status, created_at);

-- 11. 码点段落与结构化参数切分表（含独立 param_tokens 列支撑 K=5000 精确绑定检索）
CREATE TABLE IF NOT EXISTS passages (
  passage_id INTEGER PRIMARY KEY,
  space TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  version TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  publication TEXT NOT NULL,
  start_cp INTEGER NOT NULL,
  end_cp INTEGER NOT NULL,
  snippet TEXT NOT NULL,
  parameters_json TEXT NOT NULL DEFAULT '{}',
  entities_json TEXT NOT NULL DEFAULT '[]',
  models_json TEXT NOT NULL DEFAULT '[]',
  measurements_json TEXT NOT NULL DEFAULT '[]',
  title_tokens TEXT NOT NULL,
  alias_tokens TEXT NOT NULL,
  concept_tokens TEXT NOT NULL,
  param_tokens TEXT NOT NULL,
  tag_tokens TEXT NOT NULL,
  purpose_tokens TEXT NOT NULL,
  body_tokens TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_passages_owner ON passages(space, entry_id, version);

-- 12. 记忆外部内容 FTS5 表（rowid === passages.passage_id，校验必传 rank = 1）
CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
  title_tokens,
  alias_tokens,
  concept_tokens,
  param_tokens,
  tag_tokens,
  purpose_tokens,
  body_tokens,
  content='passages',
  content_rowid='passage_id',
  tokenize="unicode61 tokenchars '_-./:@='"
);

-- 13. 原始语料整数主键映射表
CREATE TABLE IF NOT EXISTS corpus_records (
  record_id INTEGER PRIMARY KEY,
  corpus_id TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  project_confidence TEXT NOT NULL DEFAULT 'high',
  project_name TEXT,
  project_path TEXT,
  turn_kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  part_rel_path TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  user_tokens TEXT NOT NULL,
  assistant_tokens TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corpus_proj_time ON corpus_records(project_key, completed_at);
CREATE INDEX IF NOT EXISTS idx_corpus_session_time ON corpus_records(platform, session_id, completed_at, record_id);

-- 14. 语料外部内容 FTS5 表（rowid === corpus_records.record_id，校验必传 rank = 1）
CREATE VIRTUAL TABLE IF NOT EXISTS corpus_fts USING fts5(
  user_tokens,
  assistant_tokens,
  content='corpus_records',
  content_rowid='record_id',
  tokenize="unicode61 tokenchars '_-./:@='"
);

-- 15. 增量采集游标表
CREATE TABLE IF NOT EXISTS ingest_cursors (
  source_path TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  session_id TEXT,
  project_path TEXT,
  bytes INTEGER NOT NULL,
  modified_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL,
  anchor_sha256 TEXT,
  partial INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;
