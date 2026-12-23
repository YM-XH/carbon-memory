import fs from 'node:fs';
import path from 'node:path';
import { normalizePosixRel, resolveLayout, sha256Text } from '../core/constants.mjs';
import { appendJsonlSynced, ensureDir, statSafe } from '../core/fs-atomic.mjs';
import { tokenizeForFts } from '../search/tokenizer.mjs';
import { hashObject, validateCorpusRecord } from './schema.mjs';

const MAX_PART_BYTES = 16 * 1024 * 1024;

export function appendCorpusRecord(root, stateDb, indexDb, record, opts = {}) {
  validateCorpusRecord(record);
  const layout = resolveLayout(root, opts);
  // Use canonical 64-char session directory hash matching v0.10.2 corpus/<platform>/sessions/<hash>/
  const sessionHash = hashObject([record.source.platform, record.source.sessionId]);
  const sessionDir = path.join(layout.corpusDir, record.source.platform, 'sessions', sessionHash);

  const userText = record.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  const assistantText = record.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
  const userTokens = tokenizeForFts(userText);
  const assistantTokens = tokenizeForFts(assistantText);

  // Deduplicate via indexDb (by exact contentHash OR identical message tokens for existing corpus_id so metadata-only schema updates never duplicate or reset learned turns!)
  if (indexDb) {
    const prev = indexDb.prepare('SELECT content_hash, user_tokens, assistant_tokens FROM corpus_records WHERE corpus_id = ?').get(record.corpusId);
    if (prev && (prev.content_hash === record.contentHash || (prev.user_tokens === userTokens && prev.assistant_tokens === assistantTokens))) {
      return { appended: false, duplicate: true, corpusId: record.corpusId };
    }
  }
  if (stateDb) {
    const prevProg = stateDb.prepare('SELECT content_hash, learned_hash, learn_status FROM corpus_progress WHERE corpus_id = ?').get(record.corpusId);
    if (prevProg && (prevProg.content_hash === record.contentHash || prevProg.learned_hash === record.contentHash)) {
      return { appended: false, duplicate: true, corpusId: record.corpusId };
    }
  }

  ensureDir(sessionDir);

  const existingParts = fs
    .readdirSync(sessionDir)
    .filter((f) => /^part-\d{6}\.jsonl$/.test(f))
    .sort();
  let partName = existingParts.at(-1) ?? 'part-000001.jsonl';
  let partFile = path.join(sessionDir, partName);
  const st = statSafe(partFile);
  if (st && st.size >= MAX_PART_BYTES) {
    const nextNo = Number.parseInt(partName.slice(5, 11), 10) + 1;
    partName = `part-${String(nextNo).padStart(6, '0')}.jsonl`;
    partFile = path.join(sessionDir, partName);
  }

  const byteOffset = statSafe(partFile)?.size ?? 0;
  const serialized = JSON.stringify(record) + '\n';
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  appendJsonlSynced(partFile, record);

  const relPath = normalizePosixRel(root, partFile);
  const now = Date.now();
  const projectKey = record.project?.key ?? 'unassigned';
  const projectConfidence = record.project?.confidence ?? (record.project?.path ? 'high' : 'unassigned');

  if (indexDb) {
    const prev = indexDb
      .prepare('SELECT record_id, user_tokens, assistant_tokens FROM corpus_records WHERE corpus_id = ?')
      .get(record.corpusId);
    if (prev) {
      indexDb
        .prepare("INSERT INTO corpus_fts(corpus_fts, rowid, user_tokens, assistant_tokens) VALUES ('delete', ?, ?, ?)")
        .run(Number(prev.record_id), prev.user_tokens ?? '', prev.assistant_tokens ?? '');
    }
    const res = indexDb.prepare(`
      INSERT OR REPLACE INTO corpus_records (
        corpus_id, platform, session_id, turn_id, project_key, project_confidence,
        project_name, project_path, turn_kind, started_at, completed_at,
        part_rel_path, byte_offset, byte_length, content_hash, user_tokens, assistant_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.corpusId,
      record.source.platform,
      record.source.sessionId,
      record.source.turnId,
      projectKey,
      projectConfidence,
      record.project?.name ?? null,
      record.project?.path ?? null,
      record.turnKind ?? 'dialogue',
      Date.parse(record.time.startedAt),
      Date.parse(record.time.completedAt),
      relPath,
      byteOffset,
      byteLength,
      record.contentHash,
      userTokens,
      assistantTokens,
    );
    indexDb.prepare('INSERT INTO corpus_fts(rowid, user_tokens, assistant_tokens) VALUES (?, ?, ?)').run(
      Number(res.lastInsertRowid),
      userTokens,
      assistantTokens,
    );
  }

  if (stateDb) {
    stateDb.prepare(`
      INSERT INTO corpus_progress (
        corpus_id, content_hash, project_key, project_confidence, learn_status, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(corpus_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        project_key = excluded.project_key,
        project_confidence = excluded.project_confidence,
        learn_status = CASE
          WHEN corpus_progress.learned_hash = excluded.content_hash
            OR corpus_progress.learn_status IN ('learned', 'no_change', 'skipped', 'insufficient_evidence')
          THEN corpus_progress.learn_status
          ELSE 'pending'
        END,
        updated_at = excluded.updated_at
    `).run(record.corpusId, record.contentHash, projectKey, projectConfidence, now);
  }

  return { appended: true, corpusId: record.corpusId, relPath, byteOffset, byteLength };
}

export function bulkAppendCorpusRecords(root, stateDb, indexDb, records, opts = {}) {
  const {
    host,
    runtimeDir,
    targetProjectId = null,
    autoTriage = false,
    triageRuleVer = 3,
    triageFn = null,
  } = opts;
  const layout = resolveLayout(root, { host, runtimeDir });
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) {
    return { importedTurns: 0, duplicateTurns: 0, skippedByTriage: 0 };
  }

  const getIdxPrev = indexDb
    ? indexDb.prepare('SELECT record_id, content_hash, user_tokens, assistant_tokens FROM corpus_records WHERE corpus_id = ?')
    : null;
  const getStatePrev = stateDb
    ? stateDb.prepare('SELECT content_hash, learned_hash, learn_status FROM corpus_progress WHERE corpus_id = ?')
    : null;

  const seenBatch = new Set();
  const bySession = new Map();
  let duplicateTurns = 0;

  for (const record of list) {
    validateCorpusRecord(record);
    if (seenBatch.has(record.corpusId)) {
      duplicateTurns++;
      continue;
    }
    seenBatch.add(record.corpusId);

    const userText = record.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const assistantText = record.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
    const userTokens = tokenizeForFts(userText);
    const assistantTokens = tokenizeForFts(assistantText);

    const prevIdx = getIdxPrev ? getIdxPrev.get(record.corpusId) : null;
    if (prevIdx && (prevIdx.content_hash === record.contentHash || (prevIdx.user_tokens === userTokens && prevIdx.assistant_tokens === assistantTokens))) {
      duplicateTurns++;
      continue;
    }
    const prevProg = getStatePrev ? getStatePrev.get(record.corpusId) : null;
    if (prevProg && (prevProg.content_hash === record.contentHash || prevProg.learned_hash === record.contentHash)) {
      duplicateTurns++;
      continue;
    }

    const sessionHash = hashObject([record.source.platform, record.source.sessionId]);
    const sessionDir = path.join(layout.corpusDir, record.source.platform, 'sessions', sessionHash);
    if (!bySession.has(sessionDir)) bySession.set(sessionDir, []);
    bySession.get(sessionDir).push({ record, userTokens, assistantTokens, prevIdx });
  }

  const written = [];
  for (const [sessionDir, items] of bySession) {
    ensureDir(sessionDir);
    const existingParts = fs
      .readdirSync(sessionDir)
      .filter((f) => /^part-\d{6}\.jsonl$/.test(f))
      .sort();
    let partName = existingParts.at(-1) ?? 'part-000001.jsonl';
    let partNo = Number.parseInt(partName.slice(5, 11), 10) || 1;
    let partFile = path.join(sessionDir, partName);
    let curSize = statSafe(partFile)?.size ?? 0;
    if (curSize >= MAX_PART_BYTES) {
      partNo++;
      partName = `part-${String(partNo).padStart(6, '0')}.jsonl`;
      partFile = path.join(sessionDir, partName);
      curSize = 0;
    }

    let chunks = [];
    let chunkBytes = 0;
    const flushPart = () => {
      if (chunks.length === 0) return;
      const fd = fs.openSync(partFile, 'a');
      try {
        const buf = Buffer.concat(chunks);
        let writtenPos = 0;
        while (writtenPos < buf.length) {
          writtenPos += fs.writeSync(fd, buf, writtenPos, buf.length - writtenPos);
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      chunks = [];
      chunkBytes = 0;
    };

    for (const item of items) {
      const serialized = JSON.stringify(item.record) + '\n';
      const lineBuf = Buffer.from(serialized, 'utf8');
      if (curSize >= MAX_PART_BYTES && chunks.length > 0) {
        flushPart();
        partNo++;
        partName = `part-${String(partNo).padStart(6, '0')}.jsonl`;
        partFile = path.join(sessionDir, partName);
        curSize = 0;
      }
      const relPath = normalizePosixRel(root, partFile);
      const byteOffset = curSize;
      const byteLength = lineBuf.length;
      chunks.push(lineBuf);
      chunkBytes += byteLength;
      curSize += byteLength;
      written.push({ ...item, relPath, byteOffset, byteLength });
      if (chunkBytes >= MAX_PART_BYTES) {
        flushPart();
      }
    }
    flushPart();
  }

  const now = Date.now();
  let skippedByTriage = 0;

  if (indexDb && written.length > 0) {
    const delFts = indexDb.prepare("INSERT INTO corpus_fts(corpus_fts, rowid, user_tokens, assistant_tokens) VALUES ('delete', ?, ?, ?)");
    const insRec = indexDb.prepare(`
      INSERT OR REPLACE INTO corpus_records (
        corpus_id, platform, session_id, turn_id, project_key, project_confidence,
        project_name, project_path, turn_kind, started_at, completed_at,
        part_rel_path, byte_offset, byte_length, content_hash, user_tokens, assistant_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = indexDb.prepare('INSERT INTO corpus_fts(rowid, user_tokens, assistant_tokens) VALUES (?, ?, ?)');
    indexDb.exec('BEGIN IMMEDIATE');
    try {
      for (const w of written) {
        const rec = w.record;
        if (w.prevIdx) {
          delFts.run(Number(w.prevIdx.record_id), w.prevIdx.user_tokens ?? '', w.prevIdx.assistant_tokens ?? '');
        }
        const projectKey = rec.project?.key ?? 'unassigned';
        const projectConfidence = rec.project?.confidence ?? (rec.project?.path ? 'high' : 'unassigned');
        const res = insRec.run(
          rec.corpusId,
          rec.source.platform,
          rec.source.sessionId,
          rec.source.turnId,
          projectKey,
          projectConfidence,
          rec.project?.name ?? null,
          rec.project?.path ?? null,
          rec.turnKind ?? 'dialogue',
          Date.parse(rec.time.startedAt),
          Date.parse(rec.time.completedAt),
          w.relPath,
          w.byteOffset,
          w.byteLength,
          rec.contentHash,
          w.userTokens,
          w.assistantTokens,
        );
        insFts.run(Number(res.lastInsertRowid), w.userTokens, w.assistantTokens);
      }
      indexDb.exec('COMMIT');
    } catch (err) {
      indexDb.exec('ROLLBACK');
      throw err;
    }
  }

  if (stateDb && written.length > 0) {
    const upsertProg = stateDb.prepare(`
      INSERT INTO corpus_progress (
        corpus_id, content_hash, project_key, project_confidence, learn_status, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(corpus_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        project_key = excluded.project_key,
        project_confidence = excluded.project_confidence,
        learn_status = CASE
          WHEN corpus_progress.learned_hash = excluded.content_hash
            OR corpus_progress.learn_status IN ('learned', 'no_change', 'skipped', 'insufficient_evidence')
          THEN corpus_progress.learn_status
          ELSE 'pending'
        END,
        updated_at = excluded.updated_at
    `);
    const stampProj = stateDb.prepare(
      'UPDATE corpus_progress SET target_project_id = ?, project_key = ?, project_confidence = ?, updated_at = ? WHERE corpus_id = ?'
    );
    const markTriageSkip = stateDb.prepare(`
      UPDATE corpus_progress
      SET learn_status = 'skipped',
          target_zone = 'cold',
          category_id = 'cold',
          value_level = ?,
          sensitivity = 'standard',
          classified_hash = content_hash,
          classified_at = ?,
          triage_reason = ?,
          triage_rule_ver = ?,
          updated_at = ?
      WHERE corpus_id = ? AND learn_status = 'pending'
    `);
    stateDb.exec('BEGIN IMMEDIATE');
    try {
      for (const w of written) {
        const rec = w.record;
        const projectKey = rec.project?.key ?? 'unassigned';
        const projectConfidence = rec.project?.confidence ?? (rec.project?.path ? 'high' : 'unassigned');
        upsertProg.run(rec.corpusId, rec.contentHash, projectKey, projectConfidence, now);
        if (targetProjectId) {
          stampProj.run(targetProjectId, targetProjectId, 'high', now, rec.corpusId);
        }
        if (autoTriage && typeof triageFn === 'function') {
          const tr = triageFn(rec, { triageRuleVer });
          if (tr && (tr.decision === 'cold_archive' || tr.decision === 'skip' || tr.decision === 'context_only')) {
            skippedByTriage++;
            markTriageSkip.run(
              tr.decision === 'cold_archive' ? 'cold_archive' : 'skip',
              now,
              tr.reason,
              tr.triageRuleVer ?? triageRuleVer,
              now,
              rec.corpusId,
            );
          }
        }
      }
      stateDb.exec('COMMIT');
    } catch (err) {
      stateDb.exec('ROLLBACK');
      throw err;
    }
  }

  return { importedTurns: written.length, duplicateTurns, skippedByTriage };
}
