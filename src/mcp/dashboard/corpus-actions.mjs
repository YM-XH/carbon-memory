import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadPolicy, savePolicy } from '../../core/policy.mjs';
import { statSafe, walkFilesRecursive } from '../../core/fs-atomic.mjs';
import { discoverCodex, scanCodexFile } from '../../corpus/adapters/codex.mjs';
import { discoverAntigravity, scanAntigravityFile } from '../../corpus/adapters/antigravity.mjs';
import { buildWebCorpusRecords, parseWebChatExport } from '../../corpus/adapters/web-chat.mjs';
import {
  readRecordedCorpusSources,
  recordDetectedCorpusSource,
  resolvePlatformSource,
  saveLastCollectionState,
} from '../../corpus/source-resolver.mjs';
import { appendCorpusRecord, bulkAppendCorpusRecords } from '../../corpus/store.mjs';
import { correlateMaintenanceAuditsWithCorpus } from '../../governance/evidence-lineage.mjs';
import { triageCorpusRecord } from '../../learning/triage.mjs';
import { materializeIndex } from '../../domain/materializer.mjs';
import {
  CORPUS_PLATFORMS,
  getDashCtx,
  hashObject,
  pageOf,
  sanitizeError,
} from './shared.mjs';

export function discoverSourceFiles(platform, { root = null, host, runtimeDir, homeOverride = null } = {}) {
  const resolved = resolvePlatformSource(platform, { root, host, runtimeDir, homeOverride });
  const baseHome = resolved.home;
  if (!baseHome || !statSafe(baseHome)?.isDirectory()) {
    return { ...resolved, files: [] };
  }
  if (platform === 'codex') {
    const res = discoverCodex(baseHome);
    if (root && !homeOverride && res.files.length > 0) {
      recordDetectedCorpusSource(root, 'codex', res.home, { detectedBy: resolved.detectedBy === 'default' ? 'probe' : resolved.detectedBy, host, runtimeDir });
    }
    return { ...resolved, home: res.home, files: res.files };
  }
  if (platform === 'antigravity') {
    const res = discoverAntigravity(baseHome);
    if (root && !homeOverride && res.files.length > 0) {
      recordDetectedCorpusSource(root, 'antigravity', res.home, { detectedBy: resolved.detectedBy === 'default' ? 'probe' : resolved.detectedBy, host, runtimeDir });
    }
    return { ...resolved, home: res.home, files: res.files };
  }
  return { ...resolved, files: [] };
}

async function ingestLocalFiles({ root, stateDb, indexDb, platform, files, maxFiles = 200, host, runtimeDir }) {
  let scannedFiles = 0;
  let importedTurns = 0;
  let duplicateTurns = 0;
  const errors = [];
  const slice = files.slice(0, maxFiles);

  const policy = loadPolicy(root, { host, runtimeDir });
  const triageRuleVer = policy.learning?.triageRuleVer ?? 3;
  for (const file of slice) {
    const st = statSafe(file);
    if (!st?.isFile()) continue;
    const prev = indexDb.prepare('SELECT bytes, created_ms, byte_offset, modified_ms, anchor_sha256, session_id, project_path, partial FROM ingest_cursors WHERE source_path = ?').get(file);
    if (prev && prev.bytes === st.size && prev.modified_ms === Math.trunc(st.mtimeMs) && (prev.byte_offset >= st.size || prev.partial)) {
      continue; // Unchanged file (same size & mtime); will resume automatically when file grows!
    }
    scannedFiles++;
    const scanner = platform === 'antigravity' ? scanAntigravityFile : scanCodexFile;
    const nowTs = Date.now();
    try {
      const scanRes = await scanner(file, {
        cursor: prev ? {
          bytes: prev.bytes ?? 0,
          modified: prev.modified_ms ?? 0,
          created: prev.created_ms ?? 0,
          offset: prev.byte_offset ?? 0,
          anchor: prev.anchor_sha256 ?? null,
          sessionId: prev.session_id ?? null,
          project: prev.project_path ?? null,
          projectPath: prev.project_path ?? null,
          partial: Boolean(prev.partial),
        } : null,
        onTurn: (rec) => {
          try {
            const res = appendCorpusRecord(root, stateDb, indexDb, rec, { host, runtimeDir });
            if (res.appended) {
              importedTurns++;
              // Automatically apply zero-cost rule triage on newly collected local turns with real session hasPriorTurn
              let hasPriorTurn = false;
              if (rec?.source?.platform && rec?.source?.sessionId) {
                try {
                  const priorRow = indexDb.prepare(
                    'SELECT COUNT(*) AS c FROM corpus_records WHERE platform = ? AND session_id = ? AND corpus_id != ?',
                  ).get(rec.source.platform, rec.source.sessionId, rec.corpusId);
                  hasPriorTurn = Number(priorRow?.c ?? 0) > 0;
                } catch {}
              }
              const tr = triageCorpusRecord(rec, { triageRuleVer, hasPriorTurn });
              if (tr.decision === 'cold_archive') {
                stateDb.prepare(`
                  UPDATE corpus_progress
                  SET learn_status = 'skipped',
                      target_zone = 'cold',
                      category_id = 'cold',
                      value_level = 'cold_archive',
                      sensitivity = 'standard',
                      classified_hash = content_hash,
                      classified_at = ?,
                      triage_reason = ?,
                      triage_rule_ver = ?,
                      updated_at = ?
                  WHERE corpus_id = ? AND learn_status = 'pending'
                `).run(nowTs, tr.reason, tr.triageRuleVer ?? triageRuleVer, nowTs, rec.corpusId);
              } else if (tr.decision === 'skip' || tr.decision === 'context_only') {
                stateDb.prepare(`
                  UPDATE corpus_progress
                  SET learn_status = 'skipped',
                      target_zone = 'cold',
                      category_id = 'cold',
                      value_level = 'skip',
                      classified_hash = content_hash,
                      classified_at = ?,
                      triage_reason = ?,
                      triage_rule_ver = ?,
                      updated_at = ?
                  WHERE corpus_id = ? AND learn_status = 'pending'
                `).run(nowTs, tr.reason, tr.triageRuleVer ?? triageRuleVer, nowTs, rec.corpusId);
              }
            } else {
              duplicateTurns++;
            }
          } catch (e) {
            errors.push({ file, code: 'RECORD_INGEST_ERROR', message: sanitizeError(e) });
          }
        },
      });
      const nextCur = scanRes?.cursor ?? {};
      indexDb.prepare(`
        INSERT OR REPLACE INTO ingest_cursors(source_path, platform, session_id, project_path, bytes, modified_ms, created_ms, byte_offset, anchor_sha256, partial, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        file,
        platform,
        nextCur.sessionId ?? prev?.session_id ?? null,
        nextCur.project ?? nextCur.projectPath ?? prev?.project_path ?? null,
        st.size,
        Math.trunc(st.mtimeMs),
        Math.trunc(st.birthtimeMs || st.mtimeMs),
        Number.isFinite(nextCur.offset) ? nextCur.offset : st.size,
        nextCur.anchor ?? prev?.anchor_sha256 ?? null,
        nextCur.partial ? 1 : 0,
        nowTs,
      );
    } catch (err) {
      const msg = sanitizeError(err);
      errors.push({ file, code: 'SCAN_ERROR', message: msg });
      indexDb.prepare(`
        INSERT OR REPLACE INTO ingest_cursors(source_path, platform, session_id, project_path, bytes, modified_ms, created_ms, byte_offset, anchor_sha256, partial, updated_at)
        VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, NULL, 1, ?)
      `).run(file, platform, st.size, Math.trunc(st.mtimeMs), Math.trunc(st.birthtimeMs || st.mtimeMs), prev?.byte_offset ?? 0, nowTs);
    }
  }

  return { scannedFiles, importedTurns, duplicateTurns, errors };
}

export async function runAutoCollection({
  root,
  stateDb,
  indexDb,
  source = null,
  maxFiles = null,
  onlyRecordedOrConfigured = false,
  host,
  runtimeDir,
} = {}) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const col = policy.dreaming?.collection ?? {};
  const recorded = onlyRecordedOrConfigured ? readRecordedCorpusSources(root, { host, runtimeDir }).sources : null;
  const candidatePlatforms = source && CORPUS_PLATFORMS.includes(source)
    ? [source]
    : CORPUS_PLATFORMS.filter((p) => col.sources?.[p]?.enabled !== false);
  const sourcesToRun = onlyRecordedOrConfigured
    ? candidatePlatforms.filter((p) => Boolean(col.sources?.[p]?.home || recorded?.[p]?.home))
    : candidatePlatforms;

  const perSource = {};
  const detectedHomes = {};
  let totalImported = 0;
  let totalScanned = 0;

  for (const platform of sourcesToRun) {
    const disc = discoverSourceFiles(platform, {
      root,
      host,
      runtimeDir,
      homeOverride: col.sources?.[platform]?.home ?? null,
    });
    detectedHomes[platform] = {
      home: disc.home,
      detectedBy: disc.detectedBy,
      ready: disc.ready,
      discoveredFiles: disc.files.length,
    };
    const res = await ingestLocalFiles({
      root,
      stateDb,
      indexDb,
      platform,
      files: disc.files,
      maxFiles: maxFiles ?? col.maxFilesPerRun ?? 500,
      host,
      runtimeDir,
    });
    perSource[platform] = { ...res, home: disc.home, detectedBy: disc.detectedBy };
    totalImported += res.importedTurns;
    totalScanned += res.scannedFiles;
  }

  const nowMs = Date.now();
  const summaryRun = {
    ok: true,
    sources: sourcesToRun,
    detectedHomes,
    totals: { scanned: totalScanned, imported: totalImported },
    scannedFiles: totalScanned,
    importedTurns: totalImported,
    details: perSource,
    ranAtMs: nowMs,
    ranAt: new Date(nowMs).toISOString(),
  };
  if (sourcesToRun.length > 0) {
    saveLastCollectionState(root, {
      sources: sourcesToRun,
      detectedHomes,
      totals: summaryRun.totals,
      ranAtMs: nowMs,
      ranAt: summaryRun.ranAt,
    }, { host, runtimeDir });
  }
  // Correlate any pending maintenance_audits against newly collected corpus turns (Audit #9)
  try {
    summaryRun.auditCorrelation = correlateMaintenanceAuditsWithCorpus(stateDb, indexDb, root, { now: nowMs });
  } catch {
    summaryRun.auditCorrelation = null;
  }
  return summaryRun;
}

export async function handleCorpusAction(name, args, { root, stateDb, indexDb, host, runtimeDir }) {
  const ctx = getDashCtx(root);

  switch (name) {
    case 'ym_corpus_pause': {
      const paused = Boolean(args.paused);
      const next = savePolicy(root, { learning: { paused } }, { host, runtimeDir });
      stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
      return {
        paused,
        note: paused ? '已暂停采集与学习队列。' : '已恢复采集与学习队列。',
      };
    }

    case 'ym_corpus_discover': {
      const source = CORPUS_PLATFORMS.includes(args.source) ? args.source : 'codex';
      const mode = args.mode ?? 'incremental';
      const { home, detectedBy, exists, ready, files } = discoverSourceFiles(source, {
        root,
        host,
        runtimeDir,
        homeOverride: args.home || null,
      });
      const pendingFiles = [];
      for (const f of files) {
        const st = statSafe(f);
        if (!st?.isFile()) continue;
        if (mode === 'backfill') {
          pendingFiles.push(f);
          continue;
        }
        const prev = indexDb.prepare('SELECT byte_offset, modified_ms FROM ingest_cursors WHERE source_path = ?').get(f);
        if (!prev || prev.byte_offset < st.size || prev.modified_ms !== Math.trunc(st.mtimeMs)) {
          pendingFiles.push(f);
        }
      }
      const previewId = `prev-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const preview = {
        id: previewId,
        source,
        mode,
        home,
        detectedBy,
        exists,
        ready,
        discovered: files.length,
        pendingFilesCount: pendingFiles.length,
        files: pendingFiles,
        createdAt: Date.now(),
      };
      ctx.previews.set(previewId, preview);
      return {
        preview: {
          id: preview.id,
          source: preview.source,
          mode: preview.mode,
          home: preview.home,
          detectedBy: preview.detectedBy,
          exists: preview.exists,
          ready: preview.ready,
          files: preview.pendingFilesCount,
          discovered: preview.discovered,
          pendingFiles: preview.pendingFilesCount,
          sampleFiles: preview.files.slice(0, 12).map((f) => path.basename(f)),
        },
      };
    }

    case 'ym_corpus_import': {
      if (!args.confirmed) throw new Error('导入语料需要 confirmed=true。');
      const preview = ctx.previews.get(args.previewId);
      if (!preview) throw new Error('预览已过期或不存在，请先重新扫描发现。');
      ctx.previews.delete(args.previewId);
      const startedAt = Date.now();
      ctx.importJob = { id: preview.id, source: preview.source, status: 'importing', startedAt, scanned: 0, imported: 0 };
      try {
        const res = await ingestLocalFiles({
          root, stateDb, indexDb, platform: preview.source, files: preview.files, maxFiles: 500, host, runtimeDir,
        });
        ctx.importJob = {
          id: preview.id,
          source: preview.source,
          status: 'complete',
          startedAt,
          endedAt: Date.now(),
          scanned: res.scannedFiles,
          imported: res.importedTurns,
          duplicates: res.duplicateTurns,
          errors: res.errors.slice(0, 20),
        };
        return { job: ctx.importJob };
      } catch (err) {
        ctx.importJob = { id: preview.id, source: preview.source, status: 'failed', startedAt, endedAt: Date.now(), error: sanitizeError(err) };
        throw err;
      }
    }

    case 'ym_collection_update': {
      if (!args.config || typeof args.config !== 'object') throw new Error('采集配置必须是对象。');
      const next = savePolicy(root, { dreaming: { collection: args.config } }, { host, runtimeDir });
      return {
        collection: next.dreaming?.collection,
        policyVersion: hashObject(next),
      };
    }

    case 'ym_collection_run': {
      const summaryRun = await runAutoCollection({
        root,
        stateDb,
        indexDb,
        source: args.source ?? null,
        host,
        runtimeDir,
      });
      return {
        collectionRun: summaryRun,
        collection: summaryRun,
      };
    }

    case 'ym_collection_diagnostics': {
      const clauses = [];
      const params = [];
      if (args.source && CORPUS_PLATFORMS.includes(args.source)) {
        clauses.push('platform = ?');
        params.push(args.source);
      }
      if (args.resolved === false) {
        clauses.push('partial != 0');
      } else if (args.resolved === true) {
        clauses.push('partial = 0');
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = indexDb.prepare(`SELECT * FROM ingest_cursors ${where} ORDER BY updated_at DESC`).all(...params);
      const mapped = rows.map((r) => ({
        file: r.source_path,
        sourcePath: r.source_path,
        platform: r.platform,
        offset: r.byte_offset,
        byteOffset: r.byte_offset,
        stage: 'ingest',
        code: r.partial ? 'PARTIAL_INGEST' : 'OK',
        message: r.partial ? '存在未完整解析尾部，将在下次扫描自动续读' : '已正常同步',
        error: r.partial ? 'PARTIAL_INGEST' : null,
        attempt: 1,
        resolved: !r.partial,
        resolvedAt: !r.partial && r.updated_at ? new Date(r.updated_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      }));
      const paged = pageOf(mapped, args.offset ?? 0, 30);
      return {
        diagnostics: {
          ...paged,
          failures: paged.items,
          activeCount: mapped.filter((x) => !x.resolved).length,
        },
      };
    }

    case 'ym_corpus_queue': {
      if (args.mode === 'feedback') {
        const rows = stateDb.prepare('SELECT * FROM feedback_jobs ORDER BY updated_at DESC').all();
        const filtered = rows.filter((r) => {
          const st = args.status ?? 'actionable';
          if (st === 'all') return true;
          if (st === 'actionable') return ['pending', 'retry_wait', 'blocked'].includes(r.status);
          if (st === 'done') return ['learned', 'no_change', 'completed'].includes(r.status);
          return r.status === st;
        });
        const items = filtered.map((r) => {
          const ev = indexDb.prepare('SELECT verdict, evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(r.event_id);
          return {
            jobId: r.event_id,
            id: r.event_id,
            legacyId: r.legacy_feedback_job_id,
            targetId: r.target_id,
            entryId: r.target_id,
            verdict: ev?.verdict ?? 'refutes',
            status: r.status,
            attempts: r.attempts,
            lastError: r.last_error,
            lastErrorDetail: ev?.evidence ?? null,
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
          };
        });
        return { queue: pageOf(items, args.offset ?? 0, 30) };
      }

      const platById = args.source
        ? new Map(indexDb.prepare('SELECT corpus_id, platform FROM corpus_records').all().map((x) => [x.corpus_id, x.platform]))
        : null;
      const rows = stateDb.prepare('SELECT * FROM corpus_progress ORDER BY updated_at DESC').all();
      const filtered = rows.filter((r) => {
        if (args.projectKey && r.project_key !== args.projectKey) return false;
        if (platById && platById.get(r.corpus_id) !== args.source) return false;
        const st = args.status ?? 'actionable';
        if (st === 'all') return true;
        if (st === 'actionable') return ['pending', 'retry_wait', 'blocked', 'unconfirmed_hold'].includes(r.learn_status);
        if (st === 'done') return ['learned', 'no_change', 'skipped'].includes(r.learn_status);
        return r.learn_status === st;
      });
      const items = filtered.map((r) => ({
        jobId: r.corpus_id,
        id: r.corpus_id,
        projectKey: r.project_key,
        categoryId: r.category_id,
        status: r.learn_status,
        attempts: r.attempts,
        lastError: r.last_error,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      }));
      return { queue: pageOf(items, args.offset ?? 0, 30) };
    }

    case 'ym_corpus_requeue': {
      const now = Date.now();
      if (args.jobType === 'feedback') {
        stateDb.prepare("UPDATE feedback_jobs SET status = 'pending', attempts = 0, last_error = NULL, updated_at = ? WHERE event_id = ?").run(now, args.id);
        return { result: { ok: true, id: args.id, jobType: 'feedback', status: 'pending' } };
      }
      const allowCompleted = Boolean(args.allowCompleted);
      const sql = allowCompleted
        ? "UPDATE corpus_progress SET learn_status = 'pending', fail_fingerprint = NULL, attempts = 0, next_retry_at = NULL, last_error = NULL, learned_hash = NULL, updated_at = ? WHERE corpus_id = ?"
        : "UPDATE corpus_progress SET learn_status = 'pending', fail_fingerprint = NULL, attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE corpus_id = ? AND learn_status NOT IN ('learned', 'no_change')";
      const res = stateDb.prepare(sql).run(now, args.id);
      return { result: { ok: true, id: args.id, jobType: 'corpus', changed: res.changes } };
    }

    case 'ym_corpus_requeue_bulk': {
      if (!args.confirmed) throw new Error('批量重新排队需要 confirmed=true。');
      const now = Date.now();
      let corpusChanged = 0;
      let feedbackChanged = 0;
      if (args.mode === 'all' || args.mode === 'corpus' || !args.mode) {
        const sql = args.projectKey
          ? "UPDATE corpus_progress SET learn_status = 'pending', fail_fingerprint = NULL, attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE project_key = ? AND learn_status IN ('blocked', 'retry_wait')"
          : "UPDATE corpus_progress SET learn_status = 'pending', fail_fingerprint = NULL, attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE learn_status IN ('blocked', 'retry_wait')";
        corpusChanged = args.projectKey ? stateDb.prepare(sql).run(now, args.projectKey).changes : stateDb.prepare(sql).run(now).changes;
      }
      if (args.mode === 'all' || args.mode === 'feedback') {
        feedbackChanged = stateDb.prepare("UPDATE feedback_jobs SET status = 'pending', attempts = 0, last_error = NULL, updated_at = ? WHERE status IN ('blocked', 'retry_wait')").run(now).changes;
      }
      return {
        bulk: { requeued: corpusChanged + feedbackChanged, failed: 0, corpus: corpusChanged, feedback: feedbackChanged },
        requeued: { corpus: corpusChanged, feedback: feedbackChanged, total: corpusChanged + feedbackChanged },
      };
    }

    case 'ym_corpus_recover': {
      const indexFile = path.join(runtimeDir || path.join(root, '.ym-runtime'), `index.${host || 'local'}.sqlite`);
      const st = statSafe(indexFile);
      if (!args.confirmed) {
        const curCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;
        const pendingCommits = stateDb.prepare("SELECT COUNT(*) AS c FROM tx_journal WHERE phase = 'PREPARED'").get().c;
        return {
          recover: {
            dryRun: true,
            indexExists: Boolean(st?.isFile()) || curCount >= 0,
            existingRecords: curCount,
            currentIndexedCorpus: curCount,
            indexBytes: st?.size ?? 0,
            dirtyPending: pendingCommits > 0,
            note: '确认后将从 corpus/*.jsonl 全量重建 corpus_records 与 corpus_fts。',
          },
        };
      }
      const res = materializeIndex(root, stateDb, indexDb, { includeCorpus: true, host, runtimeDir });
      const recCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;
      return {
        recover: {
          dryRun: false,
          ok: true,
          records: recCount,
          backupFile: null,
          ...res,
        },
      };
    }

    case 'ym_web_import': {
      const action = args.action || 'preview';
      const parsed = parseWebChatExport({
        filePath: args.filePath ?? null,
        rawText: args.rawText ?? null,
        format: args.format ?? 'auto',
      });
      const q = String(args.query ?? '').trim().toLowerCase();
      const matched = q
        ? parsed.conversations.filter((c) => `${c.title} ${c.preview}`.toLowerCase().includes(q))
        : parsed.conversations;
      if (action === 'preview') {
        return {
          webImportPreview: {
            ok: true,
            detectedFormat: parsed.detectedFormat,
            platform: parsed.platform,
            sourcePath: parsed.sourcePath,
            sourceFiles: parsed.sourceFiles || [],
            totalConversations: parsed.totalConversations,
            matchedConversations: matched.length,
            truncated: matched.length > 200,
            totalTurns: matched.reduce((s, c) => s + c.turnCount, 0),
            conversations: matched.slice(0, 200).map(({ turns: _t, ...meta }) => meta),
          },
        };
      }
      if (action === 'import') {
        const targetProjectId = args.targetProjectId && String(args.targetProjectId).trim() ? String(args.targetProjectId).trim() : null;
        let projectName = null;
        if (targetProjectId) {
          const pRow = indexDb.prepare("SELECT title FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(targetProjectId);
          projectName = pRow?.title || targetProjectId;
        }
        const explicitIds = Array.isArray(args.sessionIds) && args.sessionIds.length > 0 ? args.sessionIds : [];
        const targetSessionIds = explicitIds.length > 0
          ? explicitIds
          : (q ? matched.map((c) => c.sessionId) : []);
        const { records, sessionsImported } = buildWebCorpusRecords({
          parsed,
          sessionIds: targetSessionIds,
          targetProjectId,
          projectName,
        });
        const policy = loadPolicy(root, { host, runtimeDir });
        const triageRuleVer = policy.learning?.triageRuleVer ?? 3;
        const autoTriage = args.autoTriage !== false;
        const { importedTurns, duplicateTurns, skippedByTriage } = bulkAppendCorpusRecords(
          root,
          stateDb,
          indexDb,
          records,
          {
            host,
            runtimeDir,
            targetProjectId,
            autoTriage,
            triageRuleVer,
            triageFn: triageCorpusRecord,
          },
        );
        return {
          webImportResult: {
            ok: true,
            detectedFormat: parsed.detectedFormat,
            platform: parsed.platform,
            sourceFiles: parsed.sourceFiles || [],
            sessionsImported,
            importedTurns,
            duplicateTurns,
            skippedByTriage,
            targetProjectId,
          },
        };
      }
      throw new Error(`Unknown ym_web_import action: ${action}`);
    }

    default:
      return undefined;
  }
}
