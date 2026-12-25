import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CARBON_VERSION, compareSemver, INDEX_SCHEMA_VERSION, MIN_WRITER_VERSION, resolveLayout, TOKENIZER_VERSION } from '../core/constants.mjs';
import { ensureDir, statSafe, writeJsonAtomic, readJsonSafe } from '../core/fs-atomic.mjs';
import { STATE_DDL_SQL, STATE_TABLE_NAMES } from './state-ddl.mjs';
import { INDEX_DDL_SQL, INDEX_TABLE_NAMES } from './index-ddl.mjs';
import { DEFAULT_MAX_RECOVERY_SNAPSHOTS, pruneRecoverySnapshots, writeRecoverySnapshot } from './recovery.mjs';

export function parseSqliteVersion(verStr) {
  const parts = String(verStr ?? '').trim().split('.').map((n) => Number.parseInt(n, 10));
  return {
    major: Number.isFinite(parts[0]) ? parts[0] : 0,
    minor: Number.isFinite(parts[1]) ? parts[1] : 0,
    patch: Number.isFinite(parts[2]) ? parts[2] : 0,
    raw: String(verStr ?? '').trim(),
  };
}

// Per Spec §1.4.4: >= 3.51.3, or backports 3.50.x >= 3.50.7, 3.44.x >= 3.44.6
export function isWalResetFixed(verStr) {
  const { major, minor, patch } = parseSqliteVersion(verStr);
  if (major > 3) return true;
  if (major < 3) return false;
  if (minor > 51) return true;
  if (minor === 51) return patch >= 3;
  if (minor === 50) return patch >= 7;
  if (minor === 44) return patch >= 6;
  return false;
}

let cachedRuntimeProbe = null;
export function probeSqliteRuntime({ force = false, overrideVersion = null } = {}) {
  if (cachedRuntimeProbe && !force && !overrideVersion) return cachedRuntimeProbe;
  const mem = new DatabaseSync(':memory:');
  try {
    const version = overrideVersion ?? mem.prepare('SELECT sqlite_version() AS v').get().v;
    const opts = mem.prepare('PRAGMA compile_options').all().map((r) => Object.values(r)[0]);
    const hasFts5 = opts.includes('ENABLE_FTS5');
    const walResetFixed = isWalResetFixed(version);
    const result = {
      version,
      walResetFixed,
      hasFts5,
      concurrencyMode: walResetFixed ? 'concurrent_wal' : 'single_connection_serial',
    };
    if (!overrideVersion) cachedRuntimeProbe = result;
    return result;
  } finally {
    mem.close();
  }
}

export function quarantineDbTriplet(dbPath, quarantineRoot, reason = 'corrupt') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeReason = String(reason || 'unknown').replace(/[^A-Za-z0-9_-]+/g, '_');
  const targetDir = path.join(quarantineRoot, `${ts}-${safeReason}`);
  ensureDir(targetDir);
  const moved = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const src = dbPath + suffix;
    if (statSafe(src)?.isFile()) {
      const dst = path.join(targetDir, path.basename(src));
      fs.renameSync(src, dst);
      moved.push({ from: src, to: dst, suffix: suffix || 'main' });
    }
  }
  const manifest = {
    schema: 'ym-quarantine-v1',
    quarantinedAt: new Date().toISOString(),
    reason,
    originalDbPath: dbPath,
    files: moved,
  };
  writeJsonAtomic(path.join(targetDir, 'quarantine.json'), manifest);
  return { quarantineDir: targetDir, moved, manifest };
}

const CLOUD_CONFLICT_RE = /\s\(\d+\)(?=\.[^.]+$|$)/;

export function scanCloudConflictFiles(dirsToScan, quarantineRoot, { quarantine = false } = {}) {
  const found = [];
  for (const dir of dirsToScan) {
    if (!statSafe(dir)?.isDirectory()) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (CLOUD_CONFLICT_RE.test(ent.name)) {
        const fullPath = path.join(dir, ent.name);
        found.push(fullPath);
      }
    }
  }
  if (!quarantine || found.length === 0) {
    return { conflicts: found, quarantined: [] };
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const qDir = path.join(quarantineRoot, `${ts}-cloud-conflicts`);
  ensureDir(qDir);
  const handled = new Set();
  const quarantined = [];
  for (const filePath of found) {
    if (handled.has(filePath)) continue;
    const baseSqlite = filePath.replace(/-(wal|shm)$/i, '');
    if (/\.sqlite$/i.test(baseSqlite)) {
      for (const suffix of ['', '-wal', '-shm']) {
        const p = baseSqlite + suffix;
        if (statSafe(p)?.isFile() && !handled.has(p)) {
          const dst = path.join(qDir, path.basename(p));
          fs.renameSync(p, dst);
          handled.add(p);
          quarantined.push({ from: p, to: dst });
        }
      }
    } else if (statSafe(filePath)?.isFile()) {
      const dst = path.join(qDir, path.basename(filePath));
      fs.renameSync(filePath, dst);
      handled.add(filePath);
      quarantined.push({ from: filePath, to: dst });
    }
  }
  writeJsonAtomic(path.join(qDir, 'quarantine.json'), {
    schema: 'ym-quarantine-v1',
    quarantinedAt: new Date().toISOString(),
    reason: 'cloud_conflict_copies',
    files: quarantined,
  });
  return { conflicts: found, quarantined, quarantineDir: qDir };
}

const EXTRA_CORPUS_PROGRESS_COLUMNS = [
  ['target_zone', 'TEXT'],
  ['sensitivity', "TEXT NOT NULL DEFAULT 'standard'"],
  ['target_project_id', 'TEXT'],
  ['zones_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['target_project_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['domain_hints_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['needs_prelearning', 'INTEGER NOT NULL DEFAULT 0'],
  ['needs_session_context', 'INTEGER NOT NULL DEFAULT 0'],
  ['learned_model_id', 'TEXT'],
];

const EXTRA_STATE_TABLE_COLUMNS = {
  learning_tasks: [
    ['run_id', 'TEXT'],
    ['purpose', 'TEXT'],
    ['subtask', 'TEXT'],
    ['scope_json', 'TEXT'],
    ['model_version', 'TEXT'],
    ['policy_epoch', 'INTEGER'],
  ],
  learning_targets: [
    ['receipt_id', 'TEXT'],
  ],
  preknowledge_runs: [
    ['scope_hash', 'TEXT'],
    ['sealed_at', 'INTEGER'],
    ['coverage_json', 'TEXT'],
    ['gaps_json', 'TEXT'],
  ],
  learning_units: [
    ['request_id', 'TEXT'],
    ['payload_hash', 'TEXT'],
    ['receipt_id', 'TEXT'],
    ['recovery_stage', 'TEXT'],
  ],
  work_tasks: [
    ['platform', 'TEXT'],
    ['host_instance', 'TEXT'],
    ['session_id', 'TEXT'],
    ['turn_id', 'TEXT'],
    ['session_status', 'TEXT'],
  ],
  task_refs: [
    ['delivered_at', 'INTEGER'],
  ],
  retrieval_feedback: [
    ['entry_id', 'TEXT'],
    ['status', "TEXT NOT NULL DEFAULT 'open'"],
    ['resolved_at', 'INTEGER'],
    ['resolved_by', 'TEXT'],
  ],
};

export function ensureCorpusProgressColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(corpus_progress)').all().map((r) => r.name));
  for (const [col, colDef] of EXTRA_CORPUS_PROGRESS_COLUMNS) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE corpus_progress ADD COLUMN ${col} ${colDef}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_corpus_prog_route ON corpus_progress(learn_status, sensitivity, target_zone);');
}

export function ensureV016StateSchema(db) {
  ensureCorpusProgressColumns(db);
  for (const [tbl, cols] of Object.entries(EXTRA_STATE_TABLE_COLUMNS)) {
    const existing = new Set(db.prepare(`PRAGMA table_info(${tbl})`).all().map((r) => r.name));
    for (const [col, colDef] of cols) {
      if (!existing.has(col)) {
        db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${colDef}`);
      }
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_retrieval_feedback_stale ON retrieval_feedback(issue, status, entry_id);');
  db.exec(`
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
  `);
  const existingMig2 = db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get();
  if (!existingMig2) {
    db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (2, ?, ?)').run(
      'carbon-v0.16.0-state',
      Date.now(),
    );
  }
}

export function ensureV017StateSchema(db) {
  db.exec(`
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
  `);
  const existingMig3 = db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get();
  if (!existingMig3) {
    db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (3, ?, ?)').run(
      'carbon-v0.17.0-np-state',
      Date.now(),
    );
  }
}

export function assertWriterVersionCompatible(indexDb, stateDb, ownVersion = CARBON_VERSION) {
  let minFromIndex = null;
  let minFromState = null;
  if (indexDb) {
    try {
      const row = indexDb.prepare("SELECT value FROM index_meta WHERE key = 'min_writer_version'").get();
      if (row?.value) minFromIndex = String(row.value);
    } catch {}
  }
  if (stateDb) {
    try {
      const row = stateDb.prepare("SELECT value_json FROM runtime_kv WHERE key = 'writer:min_version'").get();
      if (row?.value_json) {
        const parsed = JSON.parse(row.value_json);
        if (typeof parsed === 'string') minFromState = parsed;
      }
    } catch {}
  }
  const required = [minFromIndex, minFromState]
    .filter(Boolean)
    .sort((a, b) => compareSemver(b, a))[0] ?? null;
  if (required && compareSemver(ownVersion, required) < 0) {
    const err = new Error(
      `STALE_WRITER_VERSION_BLOCKED: writer version ${ownVersion} is older than required min_writer_version ${required}. Restart host MCP daemon with ${required}+.`,
    );
    err.code = 'STALE_WRITER_VERSION_BLOCKED';
    err.ownVersion = ownVersion;
    err.minWriterVersion = required;
    throw err;
  }
  return { ok: true, ownVersion, minWriterVersion: required };
}

export function stampWriterVersion(indexDb, stateDb, { version = CARBON_VERSION, schemaVersion = INDEX_SCHEMA_VERSION, minWriterVersion = MIN_WRITER_VERSION, pid = process.pid } = {}) {
  const effectiveMin = compareSemver(version, minWriterVersion) >= 0 ? minWriterVersion : version;
  if (indexDb) {
    setIndexMeta(indexDb, {
      index_schema_version: String(schemaVersion),
      min_writer_version: effectiveMin,
      last_writer_version: String(version),
      last_writer_pid: String(pid),
    });
  }
  if (stateDb) {
    stateDb.prepare(`
      INSERT INTO runtime_kv(key, value_json, updated_at)
      VALUES ('writer:min_version', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(effectiveMin), Date.now());
  }
}

export function openStateDb(root, { host, runtimeDir, readOnly = false, overrideSqliteVersion = null } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  ensureDir(layout.runtimeDir);
  const probe = probeSqliteRuntime({ overrideVersion: overrideSqliteVersion });
  if (!probe.hasFts5) {
    throw new Error('SQLite runtime missing ENABLE_FTS5.');
  }
  const effectiveReadOnly = readOnly && probe.walResetFixed;
  const db = new DatabaseSync(layout.stateDbPath, effectiveReadOnly ? { readOnly: true } : {});
  if (!effectiveReadOnly) {
    db.exec(STATE_DDL_SQL);
    ensureV016StateSchema(db);
    ensureV017StateSchema(db);
    if (!probe.walResetFixed) {
      db.exec('PRAGMA wal_autocheckpoint = 0;');
    }
    const existingMig = db.prepare('SELECT version FROM schema_migrations WHERE version = 1').get();
    if (!existingMig) {
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (1, ?, ?)').run(
        'carbon-v1.0.0-state',
        Date.now(),
      );
    }
    const vis = db.prepare('SELECT singleton_id FROM visibility_state WHERE singleton_id = 1').get();
    if (!vis) {
      db.prepare(`
        INSERT INTO visibility_state (
          singleton_id, snapshot_id, commit_id, indexed_snapshot_id,
          feedback_epoch, materialized_feedback_epoch, policy_epoch,
          alias_epoch, work_epoch, ledger_watermarks_json, updated_at
        ) VALUES (1, 'init', 'init', 'init', 0, 0, 1, 0, 0, '{}', ?)
      `).run(Date.now());
    }
  } else {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
    db._isReadOnly = true;
  }
  return { db, path: layout.stateDbPath, probe, layout, readOnly: effectiveReadOnly };
}

const EXTRA_ENTRY_COLUMNS = [
  ['zone', 'TEXT'],
  ['track', 'TEXT'],
  ['project_status', 'TEXT'],
  ['timeline_module', 'TEXT'],
  ['idea_status', 'TEXT'],
  ['privacy', 'TEXT'],
  ['current_stage', 'TEXT'],
  ['next_step', 'TEXT'],
  ['user_maintained', 'INTEGER NOT NULL DEFAULT 0'],
  ['self_kind', 'TEXT'],
  ['craft_kind', 'TEXT'],
  ['open_questions_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['falsified_reason', 'TEXT'],
];

const EXTRA_INDEX_CLAIM_COLUMNS = [
  ['claim_kind', 'TEXT'],
  ['subject', 'TEXT'],
  ['metric', 'TEXT'],
  ['result', 'TEXT'],
  ['unit', 'TEXT'],
  ['valid_from', 'TEXT'],
  ['valid_to', 'TEXT'],
];

const EXTRA_OBS_COLUMNS = [
  ['authority', "TEXT NOT NULL DEFAULT 'legacy_unknown'"],
  ['root_evidence_keys_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['is_derived_echo', 'INTEGER NOT NULL DEFAULT 0'],
];

export function ensureIndexEntryColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(entries)').all().map((r) => r.name));
  for (const [col, colType] of EXTRA_ENTRY_COLUMNS) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE entries ADD COLUMN ${col} ${colType}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_zone_status ON entries(space, publication, zone, project_status);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_event_at ON entries(space, publication, event_at);');
}

export function ensureV016IndexSchema(db) {
  ensureIndexEntryColumns(db);
  const claimCols = new Set(db.prepare('PRAGMA table_info(entry_claims)').all().map((r) => r.name));
  for (const [col, colType] of EXTRA_INDEX_CLAIM_COLUMNS) {
    if (!claimCols.has(col)) {
      db.exec(`ALTER TABLE entry_claims ADD COLUMN ${col} ${colType}`);
    }
  }
  const obsCols = new Set(db.prepare('PRAGMA table_info(observation_events)').all().map((r) => r.name));
  for (const [col, colType] of EXTRA_OBS_COLUMNS) {
    if (!obsCols.has(col)) {
      db.exec(`ALTER TABLE observation_events ADD COLUMN ${col} ${colType}`);
    }
  }
  // Ensure review_cases allows nullable id/existing_version and includes v0.16 escalation columns
  const revInfo = db.prepare('PRAGMA table_info(review_cases)').all();
  const idCol = revInfo.find((c) => c.name === 'id');
  const verCol = revInfo.find((c) => c.name === 'existing_version');
  const revCols = new Set(revInfo.map((c) => c.name));
  if ((idCol && idCol.notnull === 1) || (verCol && verCol.notnull === 1)) {
    db.exec(`
      DROP TABLE IF EXISTS review_cases_v016;
      CREATE TABLE review_cases_v016 (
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
      INSERT INTO review_cases_v016 (
        review_id, device_id, request_id, bound_commit_id, task_id, id, existing_version,
        claim_id, claim_version, flag_type, evidence, direction, sources_json, status,
        resolution, resolution_reason, resolved_version, created_at, resolved_at
      ) SELECT
        review_id, device_id, request_id, bound_commit_id, task_id, id, existing_version,
        claim_id, claim_version, flag_type, evidence, direction, sources_json, status,
        resolution, resolution_reason, resolved_version, created_at, resolved_at
      FROM review_cases;
      DROP TABLE review_cases;
      ALTER TABLE review_cases_v016 RENAME TO review_cases;
      CREATE INDEX IF NOT EXISTS idx_reviews_open ON review_cases(id, status);
      CREATE INDEX IF NOT EXISTS idx_reviews_status ON review_cases(status, created_at);
    `);
  } else {
    const extraRev = [
      ['case_version', 'INTEGER NOT NULL DEFAULT 1'],
      ['escalation_kind', 'TEXT'],
      ['target_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['existing_versions_json', "TEXT NOT NULL DEFAULT '{}'"],
      ['proposed_ops_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['dependency_impact_json', "TEXT NOT NULL DEFAULT '{}'"],
      ['six_elements_json', 'TEXT'],
      ['adjudication_outcome', 'TEXT'],
      ['adjudicated_by', 'TEXT'],
    ];
    for (const [col, colType] of extraRev) {
      if (!revCols.has(col)) {
        db.exec(`ALTER TABLE review_cases ADD COLUMN ${col} ${colType}`);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_reviews_status ON review_cases(status, created_at);');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_corpus_session_time ON corpus_records(platform, session_id, completed_at, record_id);');
}

export function openIndexDb(root, { host, runtimeDir, readOnly = false, overrideSqliteVersion = null } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  ensureDir(layout.runtimeDir);
  const probe = probeSqliteRuntime({ overrideVersion: overrideSqliteVersion });
  if (!probe.hasFts5) {
    throw new Error('SQLite runtime missing ENABLE_FTS5.');
  }
  const effectiveReadOnly = readOnly && probe.walResetFixed;
  const db = new DatabaseSync(layout.indexDbPath, effectiveReadOnly ? { readOnly: true } : {});
  if (!effectiveReadOnly) {
    db.exec(INDEX_DDL_SQL);
    ensureV016IndexSchema(db);
    if (!probe.walResetFixed) {
      db.exec('PRAGMA wal_autocheckpoint = 0;');
    }
    const setMeta = db.prepare('INSERT OR IGNORE INTO index_meta(key, value) VALUES (?, ?)');
    setMeta.run('tokenizer_ver', TOKENIZER_VERSION);
    setMeta.run('snapshot_id', 'init');
    setMeta.run('materialized_feedback_epoch', '0');
    setMeta.run('alias_epoch', '0');
    setMeta.run('index_schema_version', String(INDEX_SCHEMA_VERSION));
    setMeta.run('min_writer_version', MIN_WRITER_VERSION);
  } else {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');
  }
  return { db, path: layout.indexDbPath, probe, layout, readOnly: effectiveReadOnly };
}

export function listDbTables(db) {
  return db
    .prepare("SELECT name, type FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
}

export function verifyDdlCompleteness(stateDb, indexDb) {
  const stateTables = new Set(listDbTables(stateDb));
  const indexTables = new Set(listDbTables(indexDb));
  const missingState = STATE_TABLE_NAMES.filter((t) => !stateTables.has(t));
  const missingIndex = INDEX_TABLE_NAMES.filter((t) => !indexTables.has(t));
  return {
    ok: missingState.length === 0 && missingIndex.length === 0,
    stateTableCount: STATE_TABLE_NAMES.length,
    indexTableCount: INDEX_TABLE_NAMES.length,
    missingState,
    missingIndex,
  };
}

export function getIndexMeta(indexDb) {
  const rows = indexDb.prepare('SELECT key, value FROM index_meta').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function setIndexMeta(indexDb, pairs) {
  const stmt = indexDb.prepare('INSERT INTO index_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(pairs)) {
    stmt.run(k, String(v));
  }
}

export function runFtsIntegrityCheck(indexDb) {
  const results = { passagesFtsOk: false, corpusFtsOk: false, errors: [] };
  try {
    indexDb.exec("INSERT INTO passages_fts(passages_fts, rank) VALUES('integrity-check', 1);");
    results.passagesFtsOk = true;
  } catch (err) {
    results.errors.push(`passages_fts integrity-check failed: ${err.message}`);
  }
  try {
    indexDb.exec("INSERT INTO corpus_fts(corpus_fts, rank) VALUES('integrity-check', 1);");
    results.corpusFtsOk = true;
  } catch (err) {
    results.errors.push(`corpus_fts integrity-check failed: ${err.message}`);
  }
  return { ok: results.passagesFtsOk && results.corpusFtsOk, ...results };
}

// 7-dimensional index integrity self-check per Spec & Phase 1.1
export function checkIndexIntegrity(indexDb, { root = null, expectedSnapshotId = null, expectedTokenizerVer = TOKENIZER_VERSION, probeQuery = null, skipQuickCheck = false } = {}) {
  const issues = [];
  const meta = getIndexMeta(indexDb);

  // Dim 1: Quick sqlite integrity (skipped only on dashboard fast status checks)
  if (!skipQuickCheck) {
    try {
      const qc = indexDb.prepare('PRAGMA quick_check').get();
      const val = qc ? Object.values(qc)[0] : 'error';
      if (val !== 'ok') issues.push(`sqlite_quick_check:${val}`);
    } catch (err) {
      issues.push(`sqlite_quick_check_error:${err.message}`);
    }
  }

  // Dim 2: Tokenizer version
  if (meta.tokenizer_ver !== expectedTokenizerVer) {
    issues.push(`tokenizer_mismatch:${meta.tokenizer_ver}!=${expectedTokenizerVer}`);
  }

  // Dim 3: Snapshot ID match
  if (expectedSnapshotId && meta.snapshot_id !== expectedSnapshotId) {
    issues.push(`snapshot_mismatch:${meta.snapshot_id}!=${expectedSnapshotId}`);
  }

  // Dim 4 & 5: Bidirectional ID diff & Hash check against manifest.json when root provided
  if (root) {
    const layout = resolveLayout(root);
    const manifest = readJsonSafe(layout.manifestFile, null);
    if (manifest && manifest.committedHeads) {
      const expectedHeads = manifest.committedHeads;
      const indexedActive = indexDb
        .prepare("SELECT id, version, publication FROM entries WHERE space = 'main' AND lifecycle = 'active'")
        .all();
      const idxMap = new Map(indexedActive.map((r) => [`${r.publication}:${r.id}`, r.version]));
      for (const [pubKey, headsObj] of [
        ['published', expectedHeads.verified || {}],
        ['published', expectedHeads.skills || {}],
        ['candidate', expectedHeads.candidate || {}],
      ]) {
        for (const [id, ver] of Object.entries(headsObj)) {
          const got = idxMap.get(`${pubKey}:${id}`);
          if (!got) issues.push(`missing_in_index:${pubKey}:${id}`);
          else if (got !== ver) issues.push(`hash_mismatch:${pubKey}:${id}:${got}!=${ver}`);
          idxMap.delete(`${pubKey}:${id}`);
        }
      }
      for (const [extraKey] of idxMap) {
        issues.push(`extra_in_index:${extraKey}`);
      }
    }
  }

  // Dim 6: External-content FTS5 ('integrity-check', 1) on both passages_fts and corpus_fts
  const fts = runFtsIntegrityCheck(indexDb);
  if (!fts.ok) {
    issues.push(...fts.errors);
  }

  // Dim 7: Probe query & rowid alignment
  try {
    const pCount = indexDb.prepare('SELECT COUNT(*) AS c FROM passages').get().c;
    const fCount = indexDb.prepare('SELECT COUNT(*) AS c FROM passages_fts').get().c;
    if (pCount !== fCount) {
      issues.push(`passages_count_mismatch:${pCount}!=${fCount}`);
    }
    if (pCount > 0 && probeQuery) {
      indexDb.prepare('SELECT rowid FROM passages_fts WHERE passages_fts MATCH ? LIMIT 1').all(probeQuery);
    }
    const cCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;
    const cfCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_fts').get().c;
    if (cCount !== cfCount) {
      issues.push(`corpus_count_mismatch:${cCount}!=${cfCount}`);
    }
  } catch (err) {
    issues.push(`probe_query_error:${err.message}`);
  }

  // Dim 8: v0.14 5+1 schema guard (index_schema_version >= 2, zero NULL zones, zero active legacy topics)
  let nullZoneCount = 0;
  let activeTopicCount = 0;
  try {
    const schemaVer = Number(meta.index_schema_version || 0);
    if (!Number.isFinite(schemaVer) || schemaVer < INDEX_SCHEMA_VERSION) {
      issues.push(`index_schema_version_outdated:${meta.index_schema_version ?? 'missing'}<${INDEX_SCHEMA_VERSION}`);
    }
    nullZoneCount = indexDb.prepare("SELECT COUNT(*) AS c FROM entries WHERE space = 'main' AND lifecycle = 'active' AND zone IS NULL").get()?.c ?? 0;
    if (nullZoneCount > 0) {
      issues.push(`null_zones_present:${nullZoneCount}`);
    }
    activeTopicCount = indexDb.prepare("SELECT COUNT(*) AS c FROM entries WHERE space = 'main' AND lifecycle = 'active' AND cognition_kind = 'topic'").get()?.c ?? 0;
    if (activeTopicCount > 0) {
      issues.push(`legacy_active_topics_present:${activeTopicCount}`);
    }
  } catch (err) {
    issues.push(`v014_schema_check_error:${err.message}`);
  }

  return {
    ok: issues.length === 0,
    issues,
    meta,
    fts,
    nullZoneCount,
    activeTopicCount,
    indexSchemaVersion: Number(meta.index_schema_version || 0),
    minWriterVersion: meta.min_writer_version ?? null,
  };
}

export function readVisibilityState(stateDb) {
  const row = stateDb.prepare('SELECT * FROM visibility_state WHERE singleton_id = 1').get();
  if (!row) {
    return {
      snapshot_id: 'init',
      commit_id: 'init',
      indexed_snapshot_id: 'init',
      feedback_epoch: 0,
      materialized_feedback_epoch: 0,
      policy_epoch: 1,
      alias_epoch: 0,
      work_epoch: 0,
      ledger_watermarks_json: '{}',
      updated_at: 0,
    };
  }
  return row;
}

export function isSameVisibility(a, b) {
  if (!a || !b) return false;
  return (
    a.snapshot_id === b.snapshot_id &&
    a.commit_id === b.commit_id &&
    a.feedback_epoch === b.feedback_epoch &&
    a.policy_epoch === b.policy_epoch &&
    a.alias_epoch === b.alias_epoch &&
    a.work_epoch === b.work_epoch
  );
}

const VALID_WAL_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  const waitMs = Math.max(0, Math.floor(ms));
  if (waitMs <= 0) return;
  Atomics.wait(SLEEP_INT32, 0, 0, waitMs);
}

export function checkpointWal(db, mode = 'TRUNCATE', { retries = 5, retryDelayMs = 150 } = {}) {
  const normalizedMode = String(mode || 'TRUNCATE').toUpperCase();
  if (!VALID_WAL_CHECKPOINT_MODES.has(normalizedMode)) {
    throw new Error(`Invalid WAL checkpoint mode: ${mode}`);
  }
  const maxAttempts = Math.max(1, Math.floor(Number(retries) || 1));
  let last = { busy: 1, log: 0, checkpointed: 0 };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const row = db.prepare(`PRAGMA wal_checkpoint(${normalizedMode})`).get();
    last = {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
    if (last.busy === 0) {
      return { ok: true, mode: normalizedMode, ...last, attempts: attempt };
    }
    if (attempt < maxAttempts) {
      sleepSyncMs(retryDelayMs);
    }
  }
  return { ok: false, mode: normalizedMode, ...last, attempts: maxAttempts };
}

function readDbPageMetrics(db) {
  const pageSize = Number(Object.values(db.prepare('PRAGMA page_size').get() ?? {})[0] ?? 4096);
  const pageCount = Number(Object.values(db.prepare('PRAGMA page_count').get() ?? {})[0] ?? 0);
  const freelistCount = Number(Object.values(db.prepare('PRAGMA freelist_count').get() ?? {})[0] ?? 0);
  return {
    pageSize,
    pageCount,
    freelistCount,
    bytes: pageCount * pageSize,
    freelistBytes: freelistCount * pageSize,
    freelistRatio: pageCount > 0 ? freelistCount / pageCount : 0,
  };
}

export function compactSqliteDb(
  db,
  { forceVacuum = false, freelistRatioThreshold = 0.2, minFreelistBytes = 8 * 1024 * 1024, busyTimeoutMs = 15_000 } = {},
) {
  const prevTimeoutRow = db.prepare('PRAGMA busy_timeout').get();
  const prevTimeout = Number(Object.values(prevTimeoutRow ?? {})[0] ?? 3000);
  db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Math.floor(busyTimeoutMs))};`);
  try {
    const before = readDbPageMetrics(db);
    const checkpointBefore = checkpointWal(db, 'TRUNCATE');
    const shouldVacuum = Boolean(
      forceVacuum || (before.freelistBytes >= minFreelistBytes && before.freelistRatio >= freelistRatioThreshold),
    );
    let vacuumed = false;
    let checkpointAfter = checkpointBefore;
    if (shouldVacuum) {
      db.exec('VACUUM;');
      vacuumed = true;
      checkpointAfter = checkpointWal(db, 'TRUNCATE');
    }
    const after = readDbPageMetrics(db);
    return {
      before,
      after,
      vacuumed,
      checkpointBefore,
      checkpointAfter,
    };
  } finally {
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(prevTimeout))};`);
    } catch {}
  }
}

export function compactRuntimeStorage({
  root,
  stateDb,
  indexDb,
  host,
  runtimeDir,
  keepSnapshots = DEFAULT_MAX_RECOVERY_SNAPSHOTS,
  forceVacuum = false,
  writeFreshSnapshot = false,
} = {}) {
  let cleanedUnits = 0;
  let savedUnitBytes = 0;
  let cleanedSegments = 0;

  if (stateDb && !stateDb._isReadOnly) {
    stateDb.exec('PRAGMA busy_timeout = 15000;');
    const candidates = stateDb
      .prepare('SELECT unit_id, final_plan_json FROM learning_units WHERE final_plan_json IS NOT NULL AND final_plan_json LIKE ?')
      .all('%"aliasResult":%');
    const updateUnit = stateDb.prepare('UPDATE learning_units SET final_plan_json = ? WHERE unit_id = ?');

    stateDb.exec('BEGIN IMMEDIATE');
    try {
      for (const row of candidates) {
        let parsed;
        try {
          parsed = JSON.parse(row.final_plan_json);
        } catch {
          continue;
        }
        if (parsed?.aliasResult && typeof parsed.aliasResult === 'object' && 'doc' in parsed.aliasResult) {
          parsed.aliasResult = {
            changedCount: parsed.aliasResult.changedCount ?? 0,
            aliasEpoch: parsed.aliasResult.aliasEpoch ?? null,
          };
          const compactedJson = JSON.stringify(parsed);
          const beforeBytes = Buffer.byteLength(row.final_plan_json, 'utf8');
          const afterBytes = Buffer.byteLength(compactedJson, 'utf8');
          updateUnit.run(compactedJson, row.unit_id);
          cleanedUnits++;
          savedUnitBytes += Math.max(0, beforeBytes - afterBytes);
        }
      }

      const segInfo = stateDb
        .prepare("UPDATE conversation_segments SET committed_turns_json = '[]', apec_draft_json = NULL WHERE closed_at IS NOT NULL AND (committed_turns_json != '[]' OR apec_draft_json IS NOT NULL)")
        .run();
      cleanedSegments = Number(segInfo?.changes ?? 0);
      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const stateCompact = stateDb && !stateDb._isReadOnly
    ? compactSqliteDb(stateDb, { forceVacuum: forceVacuum || cleanedUnits > 0 || cleanedSegments > 0 })
    : null;
  const indexCompact = indexDb && !indexDb._isReadOnly
    ? compactSqliteDb(indexDb, { forceVacuum })
    : null;

  let freshSnapshot = null;
  if (writeFreshSnapshot && stateDb && !stateDb._isReadOnly) {
    freshSnapshot = writeRecoverySnapshot(root, stateDb, {
      reason: 'compact_runtime',
      host,
      runtimeDir,
      maxSnapshots: keepSnapshots,
    });
  }
  const snapshots = pruneRecoverySnapshots(root, { keep: keepSnapshots, host, runtimeDir });

  return {
    ok: true,
    cleanedUnits,
    savedUnitBytes,
    cleanedSegments,
    stateCompact,
    indexCompact,
    freshSnapshot: freshSnapshot ? {
      filePath: freshSnapshot.filePath,
      hash: freshSnapshot.hash,
      rawBytes: freshSnapshot.rawBytes,
      compressedBytes: freshSnapshot.compressedBytes,
      pruned: freshSnapshot.pruned,
    } : null,
    snapshots,
  };
}
