import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveLayout, sha256Text } from '../core/constants.mjs';
import { appendJsonlSynced, ensureDir, statSafe, writeBytesAtomic } from '../core/fs-atomic.mjs';

const SNAPSHOT_TABLES = [
  'visibility_state',
  'runtime_kv',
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
  'learning_receipts',
  'maintenance_audits',
  'preknowledge_runs',
  'deferred_gaps',
  'work_checkpoints',
];

export function appendRecoveryJournal(root, event, opts = {}) {
  const layout = resolveLayout(root, opts);
  ensureDir(layout.recoveryJournalDir);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const journalFile = path.join(layout.recoveryJournalDir, `wal-${day}.jsonl`);
  const record = {
    ts: Date.now(),
    ...event,
  };
  appendJsonlSynced(journalFile, record);
  return journalFile;
}

export const DEFAULT_MAX_RECOVERY_SNAPSHOTS = 20;

const RECOVERY_SNAPSHOT_RE = /^snap-.*\.json\.br$/;

function resolveMaxRecoverySnapshots(maxSnapshots) {
  if (typeof maxSnapshots === 'number' && Number.isFinite(maxSnapshots) && maxSnapshots > 0) {
    return Math.max(1, Math.floor(maxSnapshots));
  }
  const envRaw = process.env.YM_RECOVERY_SNAPSHOT_KEEP;
  if (envRaw !== undefined && envRaw !== '') {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, parsed);
    }
  }
  return DEFAULT_MAX_RECOVERY_SNAPSHOTS;
}

export function pruneRecoverySnapshots(root, { keep = DEFAULT_MAX_RECOVERY_SNAPSHOTS, host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  if (!statSafe(layout.recoverySnapshotsDir)?.isDirectory()) {
    return { kept: 0, deleted: 0, freedBytes: 0 };
  }
  const maxKeep = Math.max(1, Math.floor(Number(keep) || DEFAULT_MAX_RECOVERY_SNAPSHOTS));
  const files = fs
    .readdirSync(layout.recoverySnapshotsDir)
    .filter((f) => RECOVERY_SNAPSHOT_RE.test(f))
    .sort();
  if (files.length <= maxKeep) {
    return { kept: files.length, deleted: 0, freedBytes: 0 };
  }
  const toDelete = files.slice(0, files.length - maxKeep);
  let deleted = 0;
  let freedBytes = 0;
  for (const name of toDelete) {
    const fullPath = path.join(layout.recoverySnapshotsDir, name);
    try {
      const st = fs.statSync(fullPath);
      fs.unlinkSync(fullPath);
      deleted++;
      freedBytes += st.size;
    } catch {
      // Ignore concurrent deletion races
    }
  }
  return { kept: files.length - deleted, deleted, freedBytes };
}

export function writeRecoverySnapshot(root, stateDb, { reason = 'checkpoint', host, runtimeDir, maxSnapshots } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  ensureDir(layout.recoverySnapshotsDir);
  const tables = {};
  for (const name of SNAPSHOT_TABLES) {
    tables[name] = stateDb.prepare(`SELECT * FROM ${name}`).all();
  }
  const payload = {
    schema: 'ym-recovery-snapshot-v1',
    createdAt: Date.now(),
    reason,
    tables,
  };
  const raw = JSON.stringify(payload);
  const hash = sha256Text(raw).slice(0, 12);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(layout.recoverySnapshotsDir, `snap-${ts}-${hash}.json.br`);
  const compressed = zlib.brotliCompressSync(Buffer.from(raw, 'utf8'), {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
  });
  writeBytesAtomic(filePath, compressed);
  const pruned = pruneRecoverySnapshots(root, {
    keep: resolveMaxRecoverySnapshots(maxSnapshots),
    host,
    runtimeDir,
  });
  return { filePath, hash, createdAt: payload.createdAt, rawBytes: raw.length, compressedBytes: compressed.length, pruned };
}

export function readLatestRecoverySnapshot(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.recoverySnapshotsDir)?.isDirectory()) return null;
  const files = fs
    .readdirSync(layout.recoverySnapshotsDir)
    .filter((f) => f.endsWith('.json.br'))
    .sort();
  if (files.length === 0) return null;
  const latest = path.join(layout.recoverySnapshotsDir, files.at(-1));
  const raw = zlib.brotliDecompressSync(fs.readFileSync(latest)).toString('utf8');
  return { filePath: latest, snapshot: JSON.parse(raw) };
}

export function readRecoveryJournalSince(root, sinceTs = 0, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.recoveryJournalDir)?.isDirectory()) return [];
  const files = fs
    .readdirSync(layout.recoveryJournalDir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
  const events = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(layout.recoveryJournalDir, f), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if ((obj.ts ?? 0) >= sinceTs) events.push(obj);
      } catch {
        // Ignore truncated trailing journal line after power cut
      }
    }
  }
  return events;
}
