import { classifyCorpusBatch } from '../../../learning/classifier.mjs';
import { loadCorpusSessionWindow } from '../../../corpus/session-window.mjs';
import { readCorpusJsonAt } from './target-selection.mjs';

export async function runClassificationTask({
  root,
  stateDb,
  indexDb,
  gw,
  profile,
  targets,
  taskId,
  origin,
  policy,
  stageCfg,
  tracker,
  checkCancelled,
}) {
  const earliestBySession = new Map();
  if (indexDb) {
    try {
      const sRows = indexDb.prepare(`
        SELECT platform, session_id, corpus_id, completed_at
        FROM corpus_records
        ORDER BY completed_at ASC, corpus_id ASC
      `).all();
      for (const sr of sRows) {
        if (!sr.platform || !sr.session_id) continue;
        const sKey = `${sr.platform}::${sr.session_id}`;
        if (!earliestBySession.has(sKey)) earliestBySession.set(sKey, sr.corpus_id);
      }
    } catch {}
  }
  const records = targets.map((t) => {
    const raw = readCorpusJsonAt(root, { part_rel_path: t.partRelPath, byte_offset: t.byteOffset, byte_length: t.byteLength });
    const plat = t.platform ?? t.source ?? raw?.source?.platform ?? null;
    const sid = t.sessionId ?? raw?.source?.sessionId ?? null;
    const firstId = plat && sid ? earliestBySession.get(`${plat}::${sid}`) : null;
    const hasPriorTurn = Boolean(firstId && firstId !== t.corpusId);
    return {
      corpusId: t.corpusId,
      contentHash: t.contentHash,
      projectKey: t.projectKey,
      projectConfidence: t.projectConfidence,
      turnKind: t.turnKind,
      hasPriorTurn,
      messages: raw?.messages ?? [],
    };
  });
  let incDoneCount = 0;
  const seenDone = new Set();
  const res = await classifyCorpusBatch({
    root,
    stateDb,
    indexDb,
    gateway: gw,
    profile,
    records,
    triageRuleVer: policy.learning?.triageRuleVer ?? 3,
    batchSize: stageCfg.batchSize || 10,
    taskId,
    origin,
    policy,
    isCancelled: checkCancelled,
    onBatchDone: ({ doneIds: bDone = [], holdIds: bHold = [], failedItems: bFail = [] }) => {
      const tsNow = Date.now();
      for (const id of bDone) {
        stateDb.prepare("UPDATE learning_targets SET status = 'completed', outcome = 'classified', updated_at = ? WHERE task_id = ? AND target_id = ?")
          .run(tsNow, taskId, id);
        if (!seenDone.has(id)) {
          seenDone.add(id);
          incDoneCount += 1;
        }
      }
      for (const id of bHold) {
        stateDb.prepare("UPDATE learning_targets SET status = 'unconfirmed_hold', error_detail = 'DISPATCHED_UNCONFIRMED', updated_at = ? WHERE task_id = ? AND target_id = ?")
          .run(tsNow, taskId, id);
      }
      for (const f of bFail) {
        stateDb.prepare("UPDATE learning_targets SET status = 'failed', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
          .run(String(f.detail || f.errorCode || 'CLASSIFIER_FAILED').slice(0, 400), tsNow, taskId, f.corpusId);
      }
      if (tracker) tracker.completedCount = incDoneCount;
    },
  });
  const nowEnd = Date.now();
  const doneIds = new Set([
    ...res.classified.map((x) => x.corpusId),
    ...res.skipped.map((x) => x.corpusId),
    ...res.contextOnly.map((x) => x.corpusId),
  ]);
  const holdIds = new Set(res.holds ?? []);
  const failById = new Map((res.failed ?? []).map((f) => [f.corpusId, f]));

  for (const t of targets) {
    if (doneIds.has(t.corpusId)) {
      stateDb.prepare("UPDATE learning_targets SET status = 'completed', outcome = 'classified', updated_at = ? WHERE task_id = ? AND target_id = ?")
        .run(nowEnd, taskId, t.corpusId);
    } else if (holdIds.has(t.corpusId)) {
      stateDb.prepare("UPDATE learning_targets SET status = 'unconfirmed_hold', error_detail = 'DISPATCHED_UNCONFIRMED', updated_at = ? WHERE task_id = ? AND target_id = ?")
        .run(nowEnd, taskId, t.corpusId);
    } else if (failById.has(t.corpusId)) {
      const f = failById.get(t.corpusId);
      stateDb.prepare("UPDATE learning_targets SET status = 'failed', error_detail = ?, updated_at = ? WHERE task_id = ? AND target_id = ?")
        .run(String(f.detail || f.errorCode || 'CLASSIFIER_FAILED').slice(0, 400), nowEnd, taskId, t.corpusId);
    }
  }

  const clsFinalStatus = (res.cancelled || checkCancelled())
    ? 'cancelled'
    : holdIds.size > 0
      ? 'unconfirmed_hold'
      : (res.budgetExceeded || res.blockedError)
        ? (doneIds.size > 0 ? 'partial' : 'blocked')
        : failById.size > 0
          ? (doneIds.size > 0 ? 'partial' : 'failed')
          : 'completed';
  const clsErr = holdIds.size > 0
    ? 'DISPATCHED_UNCONFIRMED'
    : res.blockedError
      ? String(res.blockedError)
      : res.budgetExceeded
        ? 'BUDGET_EXCEEDED'
        : failById.size > 0
          ? String([...failById.values()][0]?.errorCode || 'CLASSIFIER_FAILED')
          : null;
  stateDb.prepare('UPDATE learning_tasks SET status = ?, last_error = COALESCE(?, last_error), ended_at = ?, updated_at = ? WHERE task_id = ?')
    .run(clsFinalStatus, clsErr, nowEnd, nowEnd, taskId);
  if (tracker) {
    tracker.status = clsFinalStatus;
    tracker.completedCount = doneIds.size;
    tracker.lastError = clsErr;
    tracker.endedAt = nowEnd;
  }
}

export function buildLockedTargetsForSlice({ root, indexDb, slice, profile, effectivePolicy, mode }) {
  const seenContextIds = new Set(slice.filter((x) => x.kind !== 'memory').map((x) => x.id));
  return slice.map((s) => {
    if (s.kind === 'memory') {
      const text = String(s.meta.body || `# ${s.meta.title || s.id}\n\n${s.meta.purpose || ''}`).trim();
      return {
        space: 'main',
        id: s.id,
        version: s.version,
        targetEntryId: s.id,
        projectKey: s.meta.projectKey,
        targetProjectId: s.meta.targetProjectId ?? null,
        text,
        userMessages: [],
      };
    }
    const raw = readCorpusJsonAt(root, { part_rel_path: s.meta.partRelPath, byte_offset: s.meta.byteOffset, byte_length: s.meta.byteLength });
    const text = (raw?.messages ?? []).map((m, i) => `[${i}] ${m.role}(${m.kind || 'text'}): ${m.content}`).join('\n\n');
    const userMessages = (raw?.messages ?? [])
      .filter((m) => m.role === 'user' && (m.kind === 'text' || !m.kind))
      .map((m) => ({ content: m.content, turnKind: s.meta.turnKind || 'dialogue' }));
    const occurredAt = raw?.time?.completedAt
      ? String(raw.time.completedAt).slice(0, 10)
      : (s.meta.completedAt ? new Date(s.meta.completedAt).toISOString().slice(0, 10) : null);
    let sessionWindow = null;
    if (s.meta.needsSessionContext) {
      try {
        sessionWindow = loadCorpusSessionWindow(root, indexDb, s.id, {
          beforeTurns: 2,
          afterTurns: 0,
          maxContextChars: 4000,
          excludeCorpusIds: seenContextIds,
          includeTarget: false,
          profile,
          policy: effectivePolicy,
          recipient: mode,
        });
        if (sessionWindow) {
          for (const c of [...(sessionWindow.contextBefore ?? []), ...(sessionWindow.contextAfter ?? [])]) {
            if (c?.corpusId) seenContextIds.add(c.corpusId);
          }
        }
      } catch {}
    }
    const classifiedZones = Array.isArray(s.meta.zones) && s.meta.zones.length > 0
      ? s.meta.zones.filter((z) => z && z !== 'noise' && z !== 'cold')
      : (s.meta.targetZone && s.meta.targetZone !== 'noise' && s.meta.targetZone !== 'cold' ? [s.meta.targetZone] : []);
    const domainHints = Array.isArray(s.meta.domainHints) ? s.meta.domainHints.filter(Boolean) : [];
    const targetProjectIds = Array.isArray(s.meta.targetProjectIds)
      ? [...new Set(s.meta.targetProjectIds.map((p) => String(p ?? '').trim()).filter((p) => p && p !== 'unassigned'))]
      : [];
    return {
      space: 'corpus',
      id: s.id,
      version: s.version,
      projectKey: s.meta.projectKey,
      targetProjectId: s.meta.targetProjectId ?? null,
      ...(targetProjectIds.length > 0 ? { targetProjectIds } : {}),
      ...(s.meta.targetZone ? { targetZone: s.meta.targetZone } : {}),
      ...(classifiedZones.length > 0 ? { classifiedZones } : {}),
      ...(domainHints.length > 0 ? { domainHints } : {}),
      sensitivity: s.meta.sensitivity ?? 'standard',
      tags: Array.isArray(s.meta.tags) ? s.meta.tags : [],
      occurredAt,
      text,
      userMessages,
      ...(sessionWindow ? { sessionWindow } : {}),
    };
  });
}
