// Authoritative State SQLite DDL — v0.16.0 (25 base tables + learning_receipts + maintenance_audits)

export const STATE_TABLE_NAMES = Object.freeze([
  'schema_migrations',
  'visibility_state',
  'runtime_kv',
  'leases',
  'tx_journal',
  'usage_operations',
  'usage_attempts',
  'token_calibrators',
  'corpus_progress',
  'feedback_jobs',
  'recent_feedback_buffer',
  'learning_tasks',
  'learning_targets',
  'learning_units',
  'learning_sessions',
  'conversation_segments',
  'preknowledge_runs',
  'deferred_gaps',
  'work_checkpoints',
  'work_tasks',
  'task_refs',
  'delivery_ranges',
  'access_cursors',
  'retrieval_feedback',
  'memory_value_telemetry',
  'learning_receipts',
  'maintenance_audits',
  'session_drafts',
]);

export const STATE_DDL_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 16777216;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

-- 1. Schema 迁移版本表
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

-- 2. 单行跨进程统一可见性向量表（前后双检核心锚点）
CREATE TABLE IF NOT EXISTS visibility_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  snapshot_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  indexed_snapshot_id TEXT NOT NULL,
  feedback_epoch INTEGER NOT NULL DEFAULT 0,
  materialized_feedback_epoch INTEGER NOT NULL DEFAULT 0,
  policy_epoch INTEGER NOT NULL DEFAULT 0,
  alias_epoch INTEGER NOT NULL DEFAULT 0,
  work_epoch INTEGER NOT NULL DEFAULT 0,
  ledger_watermarks_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

-- 3. 运行态键值配置与退出水位表
CREATE TABLE IF NOT EXISTS runtime_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 4. 跨进程与跨分区并发租约表
CREATE TABLE IF NOT EXISTS leases (
  lease_scope TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  writer_epoch INTEGER NOT NULL DEFAULT 1,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 5. 两阶段原子快照切换事务日志表
CREATE TABLE IF NOT EXISTS tx_journal (
  commit_id TEXT PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  task_id TEXT,
  tx_kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  parent_snapshot_id TEXT,
  target_snapshot_id TEXT NOT NULL,
  plan_json TEXT,
  summary_json TEXT,
  prepared_at INTEGER NOT NULL,
  committed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tx_phase ON tx_journal(phase, prepared_at);

-- 6. 逻辑学习计费操作表
CREATE TABLE IF NOT EXISTS usage_operations (
  operation_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT,
  batch_id TEXT,
  origin TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  recoverable_response_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ops_fp ON usage_operations(fingerprint, status);

-- 7. 外部付费请求尝试表（六态确定性恢复状态机，字段与索引 100% 对齐 lifecycle_state）
CREATE TABLE IF NOT EXISTS usage_attempts (
  attempt_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES usage_operations(operation_id),
  attempt_no INTEGER NOT NULL,
  idempotency_key TEXT,
  budget_key TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  provider_request_id TEXT,
  lifecycle_state TEXT NOT NULL,
  retry_eligibility TEXT NOT NULL,
  price_snapshot_json TEXT NOT NULL,
  cost_source TEXT NOT NULL,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  reserved_micros INTEGER NOT NULL DEFAULT 0,
  settled_micros INTEGER,
  persisted_response_json TEXT,
  http_status INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  settled_at INTEGER,
  committed_at INTEGER,
  UNIQUE (operation_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_attempts_budget ON usage_attempts(budget_key, created_at, lifecycle_state);
CREATE INDEX IF NOT EXISTS idx_attempts_hold ON usage_attempts(lifecycle_state) WHERE lifecycle_state IN ('created_not_sent', 'dispatched_unconfirmed', 'response_persisted', 'settled_uncommitted');

-- 8. EMA Token 校准器持久化表
CREATE TABLE IF NOT EXISTS token_calibrators (
  calibrator_key TEXT PRIMARY KEY,
  ema_ratio REAL NOT NULL DEFAULT 1.0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 9. 语料分类与学习权威水位表
CREATE TABLE IF NOT EXISTS corpus_progress (
  corpus_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  project_key TEXT NOT NULL,
  project_confidence TEXT NOT NULL DEFAULT 'high',
  triage_reason TEXT,
  triage_rule_ver INTEGER NOT NULL DEFAULT 1,
  category_id TEXT,
  target_zone TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'standard',
  target_project_id TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  value_level TEXT,
  classified_hash TEXT,
  classified_at INTEGER,
  learn_status TEXT NOT NULL DEFAULT 'pending',
  learn_outcome TEXT,
  learned_hash TEXT,
  learned_at INTEGER,
  prelearned_run_id TEXT,
  prelearned_hash TEXT,
  zones_json TEXT NOT NULL DEFAULT '[]',
  target_project_ids_json TEXT NOT NULL DEFAULT '[]',
  domain_hints_json TEXT NOT NULL DEFAULT '[]',
  needs_prelearning INTEGER NOT NULL DEFAULT 0,
  needs_session_context INTEGER NOT NULL DEFAULT 0,
  learned_model_id TEXT,
  fail_fingerprint TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corpus_prog_sched ON corpus_progress(learn_status, project_key, category_id);

-- 10. 反馈学习队列表（完整映射新全局 event_id 与存量 legacy_feedback_job_id）
CREATE TABLE IF NOT EXISTS feedback_jobs (
  event_id TEXT PRIMARY KEY,
  legacy_feedback_job_id TEXT UNIQUE,
  feedback_id TEXT NOT NULL,
  feedback_revision INTEGER NOT NULL,
  target_id TEXT NOT NULL,
  target_version TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error TEXT,
  last_task_id TEXT,
  last_request_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fb_jobs_status ON feedback_jobs(status, created_at);

-- 11. 即时反馈跨进程未物化缓冲表（支撑 materialized_feedback_epoch < feedback_epoch 时零延迟补读）
CREATE TABLE IF NOT EXISTS recent_feedback_buffer (
  feedback_epoch INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  event_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 12. 学习任务主表
CREATE TABLE IF NOT EXISTS learning_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT,
  purpose TEXT,
  subtask TEXT,
  scope_json TEXT,
  model_version TEXT,
  policy_epoch INTEGER,
  mode TEXT NOT NULL,
  origin TEXT NOT NULL,
  profile_id TEXT,
  include_memory_context INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  memory_ops_json TEXT NOT NULL DEFAULT '{}',
  applied_requests_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_learning_tasks_status ON learning_tasks(status, created_at);

-- 13. 学习任务逐目标状态表（完整纳入 unconfirmed_hold 与 isolated）
CREATE TABLE IF NOT EXISTS learning_targets (
  task_id TEXT NOT NULL REFERENCES learning_tasks(task_id),
  target_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_version TEXT,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  outcome TEXT,
  receipt_id TEXT,
  error_detail TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, target_id)
);

-- 14. 学习单元断点恢复表
CREATE TABLE IF NOT EXISTS learning_units (
  unit_id TEXT PRIMARY KEY,
  conv_id TEXT NOT NULL,
  seg_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  write_space TEXT NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  stalls INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL,
  final_plan_json TEXT,
  request_id TEXT,
  payload_hash TEXT,
  receipt_id TEXT,
  recovery_stage TEXT,
  settled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 15. 连续学习会话主表
CREATE TABLE IF NOT EXISTS learning_sessions (
  conv_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  project_key TEXT NOT NULL,
  category_id TEXT,
  active_seg_id TEXT NOT NULL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  access_state_json TEXT NOT NULL DEFAULT '{}',
  token_watermark INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_ns ON learning_sessions(namespace, project_key, status);

-- 16. 连续学习会话段落与 APEC/PEC 压缩状态表
CREATE TABLE IF NOT EXISTS conversation_segments (
  seg_id TEXT PRIMARY KEY,
  conv_id TEXT NOT NULL REFERENCES learning_sessions(conv_id),
  ordinal INTEGER NOT NULL,
  frozen_prefix_json TEXT NOT NULL,
  apec_draft_json TEXT,
  pec_summary_json TEXT,
  committed_turns_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);

-- 17. 预知识运行空间生命周期与退出登记表
CREATE TABLE IF NOT EXISTS preknowledge_runs (
  run_id TEXT PRIMARY KEY,
  task_id TEXT,
  status TEXT NOT NULL,
  source_hashes_json TEXT NOT NULL,
  scope_hash TEXT,
  sealed_at INTEGER,
  coverage_json TEXT,
  gaps_json TEXT,
  created_at INTEGER NOT NULL,
  retired_at INTEGER,
  purged_at INTEGER
);

-- 18. 缺证等待与事件驱动唤醒表
CREATE TABLE IF NOT EXISTS deferred_gaps (
  gap_key TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version TEXT NOT NULL,
  related_entry_id TEXT,
  related_claim_id TEXT,
  missing_condition TEXT NOT NULL,
  wake_terms_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gaps_wake ON deferred_gaps(status, project_key, related_entry_id);

-- 19. 时效工作进度物化表（对应 memory/work/<projectId>.json）
CREATE TABLE IF NOT EXISTS work_checkpoints (
  project_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  goal TEXT NOT NULL,
  completed_json TEXT NOT NULL DEFAULT '[]',
  pending_json TEXT NOT NULL DEFAULT '[]',
  blocked_by_json TEXT NOT NULL DEFAULT '[]',
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  related_refs_json TEXT NOT NULL DEFAULT '[]',
  next_action TEXT NOT NULL DEFAULT '',
  last_confirmed_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, work_id)
);
CREATE INDEX IF NOT EXISTS idx_work_active ON work_checkpoints(project_id, is_active, last_confirmed_at);

-- 20. 工作端检索/读取会话任务表
CREATE TABLE IF NOT EXISTS work_tasks (
  task_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'work',
  platform TEXT,
  host_instance TEXT,
  session_id TEXT,
  turn_id TEXT,
  session_status TEXT,
  conditions_json TEXT NOT NULL DEFAULT '{}',
  next_refs_json TEXT NOT NULL DEFAULT '{}',
  projections_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 21. 任务内短引用（M#/C#/F#）精确版本绑定表
CREATE TABLE IF NOT EXISTS task_refs (
  task_id TEXT NOT NULL REFERENCES work_tasks(task_id),
  short_ref TEXT NOT NULL,
  space TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version TEXT NOT NULL,
  delivered_level TEXT NOT NULL,
  full_parts_json TEXT NOT NULL DEFAULT '[]',
  body_total INTEGER,
  bound_meta_json TEXT,
  delivered_at INTEGER,
  PRIMARY KEY (task_id, short_ref)
);

-- 22. 任务阅读码点半开区间覆盖记录表
CREATE TABLE IF NOT EXISTS delivery_ranges (
  task_id TEXT NOT NULL,
  short_ref TEXT NOT NULL,
  part_name TEXT NOT NULL,
  start_cp INTEGER NOT NULL,
  end_cp INTEGER NOT NULL,
  PRIMARY KEY (task_id, short_ref, part_name, start_cp),
  FOREIGN KEY (task_id, short_ref) REFERENCES task_refs(task_id, short_ref)
);

-- 23. 紧凑分页续读游标表
CREATE TABLE IF NOT EXISTS access_cursors (
  cursor_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 24. 检索偏差与轻量过时线索反馈表
CREATE TABLE IF NOT EXISTS retrieval_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  lookup_id TEXT NOT NULL,
  short_ref TEXT,
  entry_id TEXT,
  query_text TEXT,
  issue TEXT NOT NULL,
  detail TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolved_at INTEGER,
  resolved_by TEXT,
  promoted_to_aliases INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 25. 判断级记忆价值漏斗与系统错误交付监控表
CREATE TABLE IF NOT EXISTS memory_value_telemetry (
  entry_id TEXT NOT NULL,
  claim_id TEXT NOT NULL DEFAULT '',
  claim_version TEXT NOT NULL,
  retrieved_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  adopted_unobserved_count INTEGER NOT NULL DEFAULT 0,
  adopted_supported_count INTEGER NOT NULL DEFAULT 0,
  adopted_refuted_count INTEGER NOT NULL DEFAULT 0,
  system_stale_delivery_count INTEGER NOT NULL DEFAULT 0,
  total_delivered_tokens INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  PRIMARY KEY (entry_id, claim_id, claim_version)
);

-- 26. 逻辑学习提交回执表（v0.16.0: 支持纯无变化零快照事务落盘，commit_id 可空）
CREATE TABLE IF NOT EXISTS learning_receipts (
  receipt_id TEXT PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  payload_hash TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT NOT NULL,
  unit_id TEXT,
  commit_id TEXT,
  results_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_task ON learning_receipts(task_id);
CREATE INDEX IF NOT EXISTS idx_receipts_run ON learning_receipts(run_id);

-- 27. 用户与工作模型显式维护审计表（v0.16.0: 支撑即时维护追溯、事后语料审计与按操作号选择性回退）
CREATE TABLE IF NOT EXISTS maintenance_audits (
  op_id TEXT PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  directive_ref TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  prev_version TEXT,
  next_version TEXT,
  commit_id TEXT,
  snapshot_id TEXT,
  patch_summary_json TEXT NOT NULL,
  original_expression TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending_corpus_audit',
  platform TEXT,
  host_instance TEXT,
  session_id TEXT,
  turn_id TEXT,
  corpus_id TEXT,
  audit_detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_maint_entry ON maintenance_audits(entry_id, created_at);
CREATE INDEX IF NOT EXISTS idx_maint_status ON maintenance_audits(verification_status, created_at);

-- 28. 跨会话未确认探索草稿缓冲表（隔离于 main 正式库与 FTS 检索，支持 30 天 TTL 过期与晋升核销）
CREATE TABLE IF NOT EXISTS session_drafts (
  draft_id TEXT PRIMARY KEY,
  platform TEXT,
  session_id TEXT,
  project_key TEXT NOT NULL DEFAULT 'unassigned',
  zone TEXT NOT NULL DEFAULT 'knowledge',
  target_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL,
  source_corpus_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  promoted_entry_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_drafts_lookup ON session_drafts(status, platform, session_id, project_key, expires_at);
`;
