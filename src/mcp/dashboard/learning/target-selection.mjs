import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens } from '../../../core/constants.mjs';
import { statSafe } from '../../../core/fs-atomic.mjs';
import { readRetrievalAliases } from '../../../domain/retrieval-aliases.mjs';
import { parseJsonSafe } from '../shared.mjs';

export function readCorpusJsonAt(root, recRow) {
  if (!recRow?.part_rel_path) return null;
  const fullPath = path.join(root, recRow.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return null;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(recRow.byte_length);
    fs.readSync(fd, buf, 0, recRow.byte_length, recRow.byte_offset);
    return JSON.parse(buf.toString('utf8').trim());
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function loadCorpusJoined(stateDb, indexDb) {
  const progRows = stateDb.prepare('SELECT * FROM corpus_progress ORDER BY updated_at DESC').all();
  const progById = new Map(progRows.map((p) => [p.corpus_id, p]));
  const recRows = indexDb.prepare(`
    SELECT corpus_id, platform, session_id, turn_id, project_key, project_confidence,
           project_name, project_path, turn_kind, started_at, completed_at,
           part_rel_path, byte_offset, byte_length, content_hash
    FROM corpus_records
    ORDER BY completed_at DESC, corpus_id ASC
  `).all();

  const now = Date.now();
  return recRows.map((r) => {
    const p = progById.get(r.corpus_id);
    const learnStatus = p?.learn_status ?? 'pending';
    const isTerminal = learnStatus === 'skipped' || learnStatus === 'learned' || learnStatus === 'no_change' || learnStatus === 'insufficient_evidence' || learnStatus === 'blocked';
    const unclassified = !isTerminal && (!p?.classified_hash || p.classified_hash !== r.content_hash);
    const isFailedCls = unclassified && Boolean(p?.last_error && String(p.last_error).includes('CLASSIFIER_'));
    const retryDue = learnStatus === 'retry_wait' && (p?.next_retry_at == null || p.next_retry_at <= now);
    let v2Status = learnStatus;
    if (isFailedCls) v2Status = 'failed_classification';
    else if (unclassified) v2Status = 'unclassified';
    else if (learnStatus === 'pending' || retryDue) v2Status = 'ready_to_learn';
    const projLabel = r.project_name || (r.project_key === 'unassigned' ? '未归属项目' : r.project_key) || '未归属项目';
    return {
      corpusId: r.corpus_id,
      platform: r.platform,
      source: r.platform,
      sessionId: r.session_id,
      projectKey: p?.project_key ?? r.project_key ?? 'unassigned',
      projectName: projLabel,
      projectLabel: projLabel,
      projectConfidence: r.project_confidence,
      turnKind: r.turn_kind,
      categoryId: p?.category_id ?? null,
      category: p?.category_id ?? null,
      targetZone: p?.target_zone ?? p?.category_id ?? null,
      zones: parseJsonSafe(p?.zones_json, []),
      targetProjectIds: parseJsonSafe(p?.target_project_ids_json, []),
      domainHints: parseJsonSafe(p?.domain_hints_json, []),
      sensitivity: p?.sensitivity ?? 'standard',
      targetProjectId: p?.target_project_id ?? null,
      needsSessionContext: Boolean(p?.needs_session_context),
      tags: parseJsonSafe(p?.tags_json, []),
      valueLevel: p?.value_level ?? null,
      value: p?.value_level ?? 'normal',
      learnStatus,
      learningStatus: learnStatus,
      status: v2Status,
      needsClassification: unclassified,
      classificationFailure: isFailedCls,
      triageReason: p?.triage_reason ?? null,
      skipReason: learnStatus === 'skipped' ? (p?.triage_reason || 'skipped') : null,
      prelearned: Boolean(p?.prelearned_hash),
      needsPrelearning: !unclassified && learnStatus === 'pending' && !p?.prelearned_hash,
      lastError: p?.last_error ?? null,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      contentHash: r.content_hash,
      partRelPath: r.part_rel_path,
      byteOffset: r.byte_offset,
      byteLength: r.byte_length,
      previewText: `${projLabel} · ${r.platform} · ${r.corpus_id.slice(0, 12)}`,
    };
  });
}

export const MEMORY_TARGET_MODES = new Set(['timeline_consolidation', 'knowledge_distillation', 'alias_backfill']);

export function selectMemoryLearningTargets(root, indexDb, { mode, projectKey = null, categoryId = null, targetCount = null, count = null, all = false, host, runtimeDir } = {}) {
  const aliasesMap = mode === 'alias_backfill'
    ? (readRetrievalAliases(root, { host, runtimeDir })?.entries ?? {})
    : {};
  let rows = [];
  if (mode === 'timeline_consolidation') {
    rows = indexDb.prepare(`
      SELECT id, version, title, purpose, body, zone, mem_type, knowledge_kind, event_at, timeline_module, memberships_json, updated_at
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
        AND form = 'memory' AND COALESCE(zone, 'project') = 'project'
      ORDER BY CASE WHEN event_at IS NULL OR event_at = '' THEN 1 ELSE 0 END, event_at ASC, id ASC
    `).all();
    if (projectKey) {
      rows = rows.filter((r) => parseJsonSafe(r.memberships_json, []).some((m) => (m?.id ?? m) === projectKey));
    }
  } else if (mode === 'knowledge_distillation') {
    rows = indexDb.prepare(`
      SELECT id, version, title, purpose, body, zone, mem_type, knowledge_kind, event_at, timeline_module, memberships_json, updated_at
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
        AND form = 'memory' AND zone = 'knowledge'
      ORDER BY knowledge_kind ASC, id ASC
    `).all();
    if (categoryId) {
      rows = rows.filter((r) =>
        r.knowledge_kind === categoryId ||
        parseJsonSafe(r.memberships_json, []).some((m) => (m?.id ?? m) === categoryId),
      );
    }
  } else if (mode === 'alias_backfill') {
    rows = indexDb.prepare(`
      SELECT id, version, title, purpose, body, zone, mem_type, knowledge_kind, event_at, timeline_module, memberships_json, updated_at
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
        AND form = 'memory' AND mem_type != 'rule'
      ORDER BY updated_at DESC, id ASC
    `).all().filter((r) => !Array.isArray(aliasesMap[r.id]) || aliasesMap[r.id].length === 0);
  }

  const cap = all ? rows.length : Math.max(1, Math.min(200, Number(targetCount ?? count) || (mode === 'alias_backfill' ? 10 : 6)));
  return rows.slice(0, cap).map((r) => {
    const memberships = parseJsonSafe(r.memberships_json, []).map((m) => m?.id ?? m).filter(Boolean);
    const derivedProj = projectKey || memberships[0] || (r.zone === 'knowledge' ? 'knowledge' : 'unassigned');
    return {
      corpusId: r.id,
      entryId: r.id,
      targetKind: 'memory',
      space: 'main',
      contentHash: r.version,
      version: r.version,
      projectKey: derivedProj,
      projectName: r.title || r.id,
      projectLabel: r.title || r.id,
      categoryId: r.knowledge_kind || r.zone || 'general',
      category: r.knowledge_kind || r.zone || 'general',
      platform: 'memory',
      title: r.title || r.id,
      purpose: r.purpose || '',
      body: r.body || '',
      zone: r.zone || 'knowledge',
      knowledgeKind: r.knowledge_kind || null,
      previewText: `${r.title || r.id}${r.purpose ? ' · ' + r.purpose : ''}`.slice(0, 140),
    };
  });
}

export function selectLearningTargets(stateDb, indexDb, args = {}) {
  const mode = args.mode || 'formal_learning';
  const allowIds = args.corpusIds ? new Set(args.corpusIds) : null;
  const excludeIds = args.excludeCorpusIds ? new Set(args.excludeCorpusIds) : null;
  const joined = loadCorpusJoined(stateDb, indexDb);
  const filtered = joined.filter((item) => {
    if (args.corpusId && item.corpusId !== args.corpusId) return false;
    if (allowIds && !allowIds.has(item.corpusId)) return false;
    if (excludeIds && excludeIds.has(item.corpusId)) return false;
    if (args.projectKey && item.projectKey !== args.projectKey) return false;
    if (args.categoryId && item.categoryId !== args.categoryId) return false;
    if (args.source && item.platform !== args.source) return false;
    if (args.zone && (item.targetZone ?? item.categoryId) !== args.zone) return false;
    if (args.sensitivity && item.sensitivity !== args.sensitivity) return false;
    if (mode === 'classification') return item.status === 'unclassified' || item.status === 'failed_classification';
    if (mode === 'prelearning') return item.status === 'ready_to_learn' && (args.includePrelearned ? true : !item.prelearned);
    if (mode === 'sovereign_synthesis') return item.status === 'ready_to_learn' && item.sensitivity === 'sovereign';
    if (mode === 'formal_learning') return item.status === 'ready_to_learn';
    return item.status === 'ready_to_learn';
  });
  // Sort ascending chronologically BEFORE cap truncation so continuous sessions learn oldest-to-newest (P1 #7)!
  filtered.sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0) || a.corpusId.localeCompare(b.corpusId));
  const cap = args.all ? filtered.length : Math.max(1, Math.min(10_000, Number(args.targetCount ?? args.count) || 6));
  return filtered.slice(0, cap);
}

export function countTaskRequests(stateDb, taskId) {
  if (!stateDb || !taskId) return 0;
  try {
    return Number(
      stateDb
        .prepare('SELECT COUNT(*) AS c FROM usage_operations WHERE task_id = ? OR task_id LIKE ?')
        .get(taskId, `${taskId}:%`)?.c ?? 0,
    );
  } catch {
    return 0;
  }
}

export function hasUnconfirmedHoldForTask(stateDb, taskId, profile = null) {
  if (!stateDb || !taskId) return null;
  const row = stateDb.prepare(`
    SELECT uo.operation_id, ua.attempt_id, ua.retry_eligibility, ua.idempotency_key, ua.reserved_micros
    FROM usage_operations uo
    JOIN usage_attempts ua ON ua.operation_id = uo.operation_id
    WHERE (uo.task_id = ? OR uo.task_id LIKE ?)
      AND ua.lifecycle_state = 'dispatched_unconfirmed'
    ORDER BY ua.created_at DESC
    LIMIT 1
  `).get(taskId, `${taskId}:%`);
  if (!row) return null;
  if (row.retry_eligibility === 'allow_idempotent_retry' && row.idempotency_key && profile?.supportsIdempotencyKey) {
    return null;
  }
  return row;
}

export function collectLiveTaskIds(ctx) {
  const activeInMemoryTaskIds = new Set(
    [...(ctx?.learningTasks?.values?.() ?? [])]
      .filter((t) => t && t.status === 'running')
      .map((t) => t.taskId || t.id)
      .filter(Boolean),
  );
  const activeDrainTaskId = ctx?.activeDrain && !ctx.activeDrain.done ? (ctx.activeDrain.activeTaskId ?? null) : null;
  return { activeInMemoryTaskIds, activeDrainTaskId };
}

export function isTaskCancelledInDb(stateDb, taskId) {
  if (!stateDb || !taskId) return false;
  try {
    return stateDb.prepare('SELECT status FROM learning_tasks WHERE task_id = ?').get(taskId)?.status === 'cancelled';
  } catch {
    return false;
  }
}

export function packSessionConsolidatedChunks(
  projTargets,
  {
    root = null,
    maxTurns = 8,
    maxTokens = 16000,
    fallbackBatchSize = 2,
    projectKey = null,
    interleaveGapMinutes = 45,
  } = {},
) {
  const safeMaxTurns = Math.max(1, Number(maxTurns) || 8);
  const safeMaxTokens = Math.max(1000, Number(maxTokens) || 16000);
  const safeFallback = Math.max(1, Number(fallbackBatchSize) || 2);
  const interleaveGapMs = Math.max(0, Number(interleaveGapMinutes ?? 45) * 60_000);

  const list = [...(projTargets ?? [])];
  const inferredProject = projectKey ?? list[0]?.meta?.targetProjectId ?? list[0]?.meta?.projectKey ?? null;
  const isNamedProject = Boolean(inferredProject && inferredProject !== 'unassigned');

  const estimateTargetTokens = (mt) => {
    if (typeof mt?.meta?.estTokens === 'number' && mt.meta.estTokens > 0) return mt.meta.estTokens;
    if (mt?.meta?.byteLength > 0) return Math.max(100, Math.ceil(mt.meta.byteLength / 3));
    if (root && mt?.meta?.partRelPath) {
      const raw = readCorpusJsonAt(root, { part_rel_path: mt.meta.partRelPath, byte_offset: mt.meta.byteOffset, byte_length: mt.meta.byteLength });
      const txt = (raw?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
      return Math.max(50, estimateTokens(txt));
    }
    return 400;
  };

  const itemSort = (a, b) => {
    const sa = Number(a?.meta?.startedAt ?? a?.meta?.completedAt ?? 0);
    const sb = Number(b?.meta?.startedAt ?? b?.meta?.completedAt ?? 0);
    if (sa !== sb) return sa - sb;
    const ca = Number(a?.meta?.completedAt ?? 0);
    const cb = Number(b?.meta?.completedAt ?? 0);
    if (ca !== cb) return ca - cb;
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
  };

  const toIsoDay = (ts) => {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try { return new Date(ts).toISOString().slice(0, 10); } catch { return ''; }
  };

  const sorted = list.sort(itemSort);
  const openBySess = new Map();
  const sealed = [];
  let looseCur = null;
  let lastGlobalKey = null;

  const flushLoose = () => {
    if (looseCur && looseCur.items.length > 0) {
      sealed.push(looseCur);
    }
    looseCur = null;
  };

  for (const item of sorted) {
    const plat = item?.meta?.platform ?? item?.meta?.source ?? null;
    const sid = item?.meta?.sessionId ?? item?.meta?.session_id ?? null;
    const ts = Number(item?.meta?.startedAt ?? item?.meta?.completedAt ?? 0);

    if (plat && sid && item.kind !== 'memory') {
      const sKey = `${plat}::${sid}`;
      const tok = estimateTargetTokens(item);
      if (isNamedProject && looseCur && lastGlobalKey === '__loose__') {
        flushLoose();
      }
      const curEp = openBySess.get(sKey);
      const intervened = Boolean(curEp && lastGlobalKey !== null && lastGlobalKey !== sKey);
      const diffDay = Boolean(curEp && toIsoDay(ts) !== toIsoDay(curEp.lastTs));
      const gapExceeded = Boolean(curEp && (ts - curEp.lastTs) >= interleaveGapMs);
      const capHit = Boolean(curEp && (curEp.items.length >= safeMaxTurns || curEp.tok + tok > safeMaxTokens));
      if (curEp && (capHit || (intervened && (isNamedProject || gapExceeded || diffDay)))) {
        sealed.push(curEp);
        openBySess.delete(sKey);
      }
      let ep = openBySess.get(sKey);
      if (!ep) {
        ep = { firstTs: ts, lastTs: ts, sortKey: `${sKey}:${item?.id ?? ''}`, items: [], tok: 0 };
        openBySess.set(sKey, ep);
      }
      ep.items.push(item);
      ep.tok += tok;
      ep.lastTs = ts;
      lastGlobalKey = sKey;
    } else {
      const intervenedLoose = Boolean(looseCur && lastGlobalKey !== null && lastGlobalKey !== '__loose__');
      if (looseCur && (looseCur.items.length >= safeFallback || (intervenedLoose && isNamedProject))) {
        flushLoose();
      }
      if (!looseCur) {
        looseCur = { firstTs: ts, lastTs: ts, sortKey: `loose:${item?.id ?? ''}`, items: [] };
      }
      looseCur.items.push(item);
      looseCur.lastTs = ts;
      lastGlobalKey = '__loose__';
    }
  }

  for (const ep of openBySess.values()) sealed.push(ep);
  flushLoose();

  sealed.sort((a, b) => (a.firstTs - b.firstTs) || a.sortKey.localeCompare(b.sortKey));
  return sealed.map((c) => c.items);
}
