import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens, getDeviceId, resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { ensureDir, readJsonSafe, statSafe, writeJsonAtomic } from '../../core/fs-atomic.mjs';
import { loadPolicy, resolveRoleModelConfig, savePolicy } from '../../core/policy.mjs';
import { appendLedgerEvent, computeEventId } from '../../domain/observations.mjs';
import { readRetrievalAliases } from '../../domain/retrieval-aliases.mjs';
import { loadProviderProfile, listProviderProfiles, resolveStageModelConfig } from '../../learning/providers.mjs';
import { ModelGateway } from '../../learning/gateway.mjs';
import { classifyCorpusBatch, extractJsonObject, VALID_TARGET_ZONES } from '../../learning/classifier.mjs';
import { triageCorpusRecord } from '../../learning/triage.mjs';
import { LearningSessionManager } from '../../learning/session-pec.mjs';
import { LearningUnitRunner } from '../../learning/learning-unit.mjs';
import { LearningScheduler, reapOrphanedRunningTasks, STAGE2_LEARNING_MODES } from '../../learning/scheduler.mjs';
import { evaluateDreamingSchedule, evaluateFinalLearningSchedule, evaluateHistoricalBacklogPlan, resolveStage2Backend, writeLastDreamCheck } from '../../learning/dreaming.mjs';
import { buildFinalLearningSystemPrompt } from '../../learning/learner-prompts.mjs';
import { executeLearnerUnitLoop } from '../../learning/learner-loop.mjs';
import { readCredentialAsync } from '../../platform/win-powershell.mjs';
import { LeaseManager } from '../../storage/leases.mjs';
import { assertWriterVersionCompatible, checkIndexIntegrity, verifyDdlCompleteness } from '../../storage/sqlite-db.mjs';
import { runAutoCollection } from './corpus-actions.mjs';
import { loadCorpusSessionWindow } from '../../corpus/session-window.mjs';
import { previewRelearn, startRelearn, summarizeRelearnRun } from '../../learning/relearn.mjs';
import { buildLearnerToolSchemas } from '../../contracts/schemas.mjs';
import { WorkHandlers } from '../work-handlers.mjs';
import {
  adjudicateCases,
  collectFinalLearningCaseMaterials,
  exportFinalLearningPack,
  listFinalLearningPacks,
  recordPackDeliveredEvidence,
  rematerializeStaleCase,
  settleFinalLearningPack,
} from '../../learning/final-learning.mjs';
import { scanVaultStructuralAnomalies, seedFinalLearningBaseline } from '../../learning/final-radar.mjs';
import { drainPendingDownstreamRechecks } from '../../governance/downstream-recheck.mjs';
import {
  computeDistillationFingerprint,
  correlateMaintenanceAuditsWithCorpus,
  DISTILLATION_SCHEMA_VERSION,
  saveDistillationFingerprint,
} from '../../governance/evidence-lineage.mjs';
import {
  classifyLocalPrivacyFloor,
  computeDataAccessHash,
  isEntryAuthorizedForProfile,
  normalizeProfileDataAccess,
} from '../../core/data-access.mjs';
import {
  getDashCtx,
  hashObject,
  pageOf,
  parseJsonSafe,
  sanitizeError,
} from './shared.mjs';

function readCorpusJsonAt(root, recRow) {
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

function loadCorpusJoined(stateDb, indexDb) {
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

const MEMORY_TARGET_MODES = new Set(['timeline_consolidation', 'knowledge_distillation', 'alias_backfill']);

function selectMemoryLearningTargets(root, indexDb, { mode, projectKey = null, categoryId = null, targetCount = null, count = null, all = false, host, runtimeDir } = {}) {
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

function selectLearningTargets(stateDb, indexDb, args = {}) {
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

function countTaskRequests(stateDb, taskId) {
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

function hasUnconfirmedHoldForTask(stateDb, taskId, profile = null) {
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

function collectLiveTaskIds(ctx) {
  const activeInMemoryTaskIds = new Set(
    [...(ctx?.learningTasks?.values?.() ?? [])]
      .filter((t) => t && t.status === 'running')
      .map((t) => t.taskId || t.id)
      .filter(Boolean),
  );
  const activeDrainTaskId = ctx?.activeDrain && !ctx.activeDrain.done ? (ctx.activeDrain.activeTaskId ?? null) : null;
  return { activeInMemoryTaskIds, activeDrainTaskId };
}

function isTaskCancelledInDb(stateDb, taskId) {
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

export async function runBackgroundLearningTask({
  root,
  stateDb,
  indexDb,
  profile,
  mode,
  targets,
  taskId,
  runId = null,
  origin = 'manual',
  includeMemoryContext = true,
  explicitConversationId = null,
  host,
  runtimeDir,
  deps = {},
}) {
  const ctx = getDashCtx(root);
  const policy = loadPolicy(root, { host, runtimeDir });
  let effectiveRunId = runId ?? null;
  if (!effectiveRunId && taskId) {
    try {
      effectiveRunId = stateDb.prepare('SELECT run_id FROM learning_tasks WHERE task_id = ?').get(taskId)?.run_id ?? null;
    } catch {}
  }
  const credReader = deps.readCredential ?? ((ref) => readCredentialAsync(ref));
  const gw = new ModelGateway({
    root,
    stateDb,
    transport: deps.transport ?? null,
    credentialReader: credReader,
    host,
    runtimeDir,
  });
  const sessMgr = new LearningSessionManager({ root, stateDb, host, runtimeDir });
  const runner = new LearningUnitRunner({ root, stateDb, indexDb, host, runtimeDir });
  const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
  const stageCfg = resolveStageModelConfig(profile, mode, { policyStageConfig: policy.learning?.stageConfig });

  const tracker = ctx.learningTasks.get(taskId);
  const checkCancelled = () => Boolean(tracker?.cancelled) || isTaskCancelledInDb(stateDb, taskId);
  try {
    if (mode === 'classification') {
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
      return;
    }

    const isPrelearning = mode === 'prelearning';
    const isStage2Mode = STAGE2_LEARNING_MODES.includes(mode);
    const effectiveIncludeMemoryContext = isPrelearning ? true : includeMemoryContext;
    const effectivePolicy = isStage2Mode && resolveStage2Backend(policy, { explicitProfileId: profile?.id }).stageOverride
      ? {
          ...policy,
          learning: {
            ...(policy.learning ?? {}),
            stageConfig: {
              ...(policy.learning?.stageConfig ?? {}),
              [mode]: {
                ...(policy.learning?.stageConfig?.[mode] ?? {}),
                ...resolveStage2Backend(policy, { explicitProfileId: profile?.id }).stageOverride,
              },
            },
          },
        }
      : policy;
    const batchSize = Math.max(1, Math.min(4, stageCfg.batchSize || 2));
    const preRunId = isPrelearning ? (effectiveRunId || taskId) : effectiveRunId;
    const writeSpace = isPrelearning ? `pre:${preRunId}` : 'main';
    const baseNamespace = isStage2Mode ? 'stage2' : isPrelearning ? 'prelearn' : 'formal';
    const daNorm = normalizeProfileDataAccess(profile);
    const namespace = daNorm.explicit
      ? `${baseNamespace}:${computeDataAccessHash(profile)}`
      : baseNamespace;
    if (isPrelearning) {
      const sourceHashes = {};
      for (const t of targets) {
        if (t.targetKind !== 'memory' && t.corpusId && t.contentHash) {
          sourceHashes[t.corpusId] = t.contentHash;
        }
      }
      sched.registerPreknowledgeRun({ runId: preRunId, taskId, sourceHashes });
    }
    const mappedTargets = targets.map((t) => ({
      id: t.corpusId ?? t.entryId,
      kind: t.targetKind === 'memory' ? 'memory' : 'corpus',
      version: t.contentHash ?? t.version,
      meta: t,
    }));

    // Partition targets by projectKey (preserving first-seen project order) so distinct projects NEVER mix in one session!
    const projectOrder = [];
    const targetsByProject = new Map();
    for (const mt of mappedTargets) {
      const pKey = mt.meta?.targetProjectId || mt.meta?.projectKey || 'unassigned';
      if (!targetsByProject.has(pKey)) {
        projectOrder.push(pKey);
        targetsByProject.set(pKey, []);
      }
      targetsByProject.get(pKey).push(mt);
    }

    let totalSucceeded = 0;
    let totalIsolated = 0;
    let totalHeld = 0;
    let totalBudgetHeld = 0;
    let lastHoldError = null;
    let sawCancelled = false;

    for (const pKey of projectOrder) {
      if (checkCancelled()) {
        sawCancelled = true;
        break;
      }
      const projTargets = targetsByProject.get(pKey);
      const distinctCats = [...new Set(projTargets.map((x) => x.meta?.categoryId).filter(Boolean))];
      const groupCategoryId = distinctCats.length === 1 ? distinctCats[0] : null;
      const groupTopicText = [
        ...new Set(
          projTargets.flatMap((x) => [
            x.meta?.projectName && x.meta.projectName !== '未归属项目' ? x.meta.projectName : null,
            x.meta?.categoryId,
            ...(Array.isArray(x.meta?.tags) ? x.meta.tags : []),
          ]).filter(Boolean),
        ),
      ].join(' ');

      const authScopeKey = daNorm.explicit ? computeDataAccessHash(profile) : 'default';
      const { session } = sessMgr.selectOrCreateSession({
        namespace,
        mode,
        projectKey: pKey,
        categoryId: groupCategoryId,
        topicText: groupTopicText,
        includeMemoryContext,
        authScopeKey,
        origin,
        explicitConversationId: projectOrder.length === 1 ? explicitConversationId : null,
      });

      const chunks = mode === 'formal_learning'
        ? packSessionConsolidatedChunks(projTargets, {
            root,
            maxTurns: policy.learning?.sessionConsolidationMaxTurns ?? 8,
            maxTokens: policy.learning?.sessionConsolidationMaxTokens ?? 16000,
            fallbackBatchSize: batchSize,
            projectKey: pKey,
            interleaveGapMinutes: policy.learning?.sessionQuiescenceMinutes ?? 45,
          })
        : (() => {
            const out = [];
            for (let offset = 0; offset < projTargets.length; offset += batchSize) {
              out.push(projTargets.slice(offset, offset + batchSize));
            }
            return out;
          })();

      for (const chunk of chunks) {
        if (checkCancelled()) {
          sawCancelled = true;
          break;
        }
        const batchRes = await sched.executeBatchWithIsolation({
          taskId,
          mode,
          targets: chunk,
          finalizeTask: false,
          runBatchFn: async (slice) => {
            if (checkCancelled()) throw Object.assign(new Error('Cancelled by user'), { code: 'CANCELLED' });
            // CRITICAL: Always fetch the LIVE active_seg_id so PEC segment switches take effect on the very next batch!
            const liveSeg = sessMgr.getActiveSegment(session.conv_id);
            const activeSegId = liveSeg?.seg_id ?? session.active_seg_id;
            const seenContextIds = new Set(slice.filter((x) => x.kind !== 'memory').map((x) => x.id));
            const lockedTargets = slice.map((s) => {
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
              return {
                space: 'corpus',
                id: s.id,
                version: s.version,
                projectKey: s.meta.projectKey,
                targetProjectId: s.meta.targetProjectId ?? null,
                sensitivity: s.meta.sensitivity ?? 'standard',
                tags: Array.isArray(s.meta.tags) ? s.meta.tags : [],
                occurredAt,
                text,
                userMessages,
                ...(sessionWindow ? { sessionWindow } : {}),
              };
            });
            const unit = runner.createUnit({
              convId: session.conv_id,
              segId: activeSegId,
              taskId,
              runId: preRunId,
              mode,
              writeSpace,
              includeMemoryContext: effectiveIncludeMemoryContext,
              lockedTargets,
              reuseUnsettled: true,
              profile,
              policy: effectivePolicy,
            });
            const res = await executeLearnerUnitLoop({
              root,
              stateDb,
              indexDb,
              gateway: gw,
              profile,
              unitRunner: runner,
              sessionManager: sessMgr,
              scheduler: sched,
              convId: session.conv_id,
              policy: effectivePolicy,
              unit,
              mode,
              isCancelled: checkCancelled,
              host,
              runtimeDir,
            });
            if (res.status === 'blocked') {
              return { status: 'blocked', errorCode: res.code || 'PROVIDER_BLOCKED', unitId: unit.unitId };
            }
            if (res.status === 'completed') {
              if (checkCancelled()) return { status: 'cancelled', unitId: unit.unitId };
              const nowTs = Date.now();
              const targetOutcomes = {};
              let staleDetected = null;
              for (const s of slice) {
                const tr = res.submission?.target_results?.find((x) => x.ref === unit.boundTargets.find((b) => b.id === s.id)?.ref);
                const rawOutcome = tr?.outcome === 'no_change' ? 'no_change' : tr?.outcome === 'insufficient_evidence' ? 'insufficient_evidence' : 'contributed';
                targetOutcomes[s.id] = rawOutcome;
                if (s.kind !== 'memory') {
                  if (isPrelearning) {
                    // Stage-2 sandbox ONLY marks prelearned_hash + prelearned_run_id; corpus_progress.learn_status remains pending for Stage-3 formal_learning!
                    const u = stateDb.prepare('UPDATE corpus_progress SET prelearned_hash = ?, prelearned_run_id = ?, last_error = NULL, updated_at = ? WHERE corpus_id = ? AND content_hash = ?')
                      .run(s.version, preRunId ?? null, nowTs, s.id, s.version);
                    if (u.changes === 0) staleDetected = s.id;
                  } else {
                    // Committer already atomically updated corpus_progress alongside learning_receipts & learning_targets;
                    // verify matching version still exists and clear any stale retry metadata.
                    const curCp = stateDb.prepare('SELECT content_hash FROM corpus_progress WHERE corpus_id = ?').get(s.id);
                    if (curCp && curCp.content_hash !== s.version) {
                      staleDetected = s.id;
                    } else if (curCp) {
                      stateDb.prepare('UPDATE corpus_progress SET next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE corpus_id = ? AND content_hash = ?')
                        .run(nowTs, s.id, s.version);
                    }
                  }
                }
              }
              if (staleDetected) {
                throw Object.assign(new Error(`Source version changed before progress commit for ${staleDetected}`), { code: 'SOURCE_VERSION_STALE' });
              }
              if (!isPrelearning && mode === 'formal_learning') {
                // Retire preknowledge run ONLY when its own targets all hold valid formal receipts
                try {
                  if (preRunId) {
                    sched.retirePreknowledgeRunIfComplete(preRunId, { now: nowTs });
                  }
                } catch {}
                // Drain any newly queued downstream premise rechecks (R4)
                try {
                  await drainPendingDownstreamRechecks({ root, stateDb, indexDb, host, runtimeDir, now: nowTs });
                } catch {}
              }
              if (mode === 'knowledge_distillation') {
                try {
                  const fp = computeDistillationFingerprint(indexDb, { scope: 'global', subtask: 'domain_distillation', policyEpoch: DISTILLATION_SCHEMA_VERSION });
                  saveDistillationFingerprint(stateDb, { scope: 'global', subtask: 'domain_distillation', fingerprint: fp, now: nowTs });
                } catch {}
              }
              if (tracker) tracker.completedCount += slice.length;
              return { ...res, targetOutcomes };
            }
            return res;
          },
        });
        totalSucceeded += batchRes.succeeded.length;
        totalIsolated += batchRes.isolated.length;
        totalHeld += batchRes.held.length;
        totalBudgetHeld += (batchRes.budgetHeld ?? []).length;
        if (batchRes.lastHoldError) lastHoldError = batchRes.lastHoldError;
        if (batchRes.cancelled) {
          sawCancelled = true;
          break;
        }
        if (batchRes.status === 'unconfirmed_hold' || (batchRes.budgetHeld ?? []).length > 0) break;
      }
      if (sawCancelled || totalHeld > 0 || totalBudgetHeld > 0) break;
    }

    const incompleteCount = Number(
      stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status != 'completed'").get(taskId)?.c ?? 0,
    );
    const finalStatus = (sawCancelled || checkCancelled())
      ? 'cancelled'
      : totalHeld > 0
        ? 'unconfirmed_hold'
        : totalBudgetHeld > 0
          ? (totalSucceeded > 0 ? 'partial' : 'blocked')
          : totalSucceeded > 0
            ? (incompleteCount > 0 ? 'partial' : 'completed')
            : 'failed';
    if (isPrelearning && preRunId && finalStatus !== 'cancelled' && finalStatus !== 'unconfirmed_hold') {
      try {
        const failedTgts = stateDb.prepare(
          "SELECT target_id, target_version, error_detail FROM learning_targets WHERE task_id = ? AND status IN ('isolated', 'stale', 'blocked')",
        ).all(taskId);
        for (const ft of failedTgts) {
          sched.markPreknowledgeTargetBlocked({
            runId: preRunId,
            taskId,
            targetId: ft.target_id,
            targetVersion: ft.target_version ?? '',
            reason: ft.error_detail || 'prelearning_target_isolated',
            preserveCorpusProgress: origin === 'relearn',
          });
        }
        // F07: Seal preknowledge sandbox ONLY when all frozen targets finish prelearning (so partial runs stay writable on resume).
        if (finalStatus === 'completed' && incompleteCount === 0) {
          sched.sealPreknowledgeRun(preRunId);
        }
      } catch {}
    }
    const finalErr = lastHoldError ?? (finalStatus === 'failed' && totalIsolated > 0 ? `${totalIsolated} target(s) failed/isolated` : null);
    stateDb.prepare('UPDATE learning_tasks SET status = ?, last_error = COALESCE(?, last_error), updated_at = ?, ended_at = ? WHERE task_id = ?')
      .run(finalStatus, finalErr, Date.now(), Date.now(), taskId);
    if (tracker) {
      tracker.status = finalStatus;
      tracker.lastError = finalErr;
      tracker.endedAt = Date.now();
    }
  } catch (err) {
    const isCancel = err?.code === 'CANCELLED' || checkCancelled();
    const errStatus = isCancel ? 'cancelled' : 'failed';
    stateDb.prepare('UPDATE learning_tasks SET status = ?, last_error = ?, ended_at = ?, updated_at = ? WHERE task_id = ?')
      .run(errStatus, isCancel ? null : sanitizeError(err), Date.now(), Date.now(), taskId);
    if (tracker) {
      tracker.status = errStatus;
      tracker.lastError = isCancel ? null : sanitizeError(err);
      tracker.endedAt = Date.now();
    }
  }
}

// Automatic Final Learning Stage (R2 + R3 + F05 + F10):
// Exports adjudication OR range pack with full-field dataAccess check -> bounded read-only re-verification tool loop
// -> settles through unified settleFinalLearningPack with verified evidence & deliveredEvidenceKeys!
const REPAIRABLE_FINAL_ERRORS = new Set([
  'INVALID_FINAL_LEARNING_JSON',
  'INVALID_PACK_SUBMISSION',
  'INVALID_RANGE_SUBMISSION',
  'CONTRADICTORY_RANGE_SUBMISSION',
  'RANGE_APPLIED_WITHOUT_OPERATIONS',
  'INVALID_LATEX_OR_CONTROL_CHAR',
  'PATCH_REVISE_FAILED',
  'REVISION_STRUCTURED_INCONSISTENCY',
  'SHRINKAGE_GUARD_TRIGGERED',
  'HEADING_LOSS_GUARD_TRIGGERED',
  'EVENT_AT_REWIND_BLOCKED',
  'SILENT_CLAIMS_WIPE_BLOCKED',
  'ORPHANED_BASIS_ON_DISCARD',
  'COGNITION_DISCARD_FORBIDDEN',
  'RELATION_TARGET_NOT_FOUND',
  'INVALID_RELATION_PAYLOAD',
  'EMPTY_RELATION_OP',
  'CANNOT_MERGE_PROTECTED_SOURCE',
  'CREATE_MISSING_BASIS',
  'FACT_CONTRADICTION',
  'FACT_INSUFFICIENT_EVIDENCE',
  'MISSING_SIX_ELEMENTS',
  'MISSING_OP_TARGET_ID',
  'OP_TARGET_OUT_OF_SCOPE',
  'UNREFERENCED_OPERATIONS',
  'INVALID_ADJUDICATION_OUTCOME',
  'APPLIED_OPS_MISMATCH',
]);

export async function runAutomaticFinalLearningStage({
  root,
  stateDb,
  indexDb,
  profile,
  subtask = 'adjudication',
  domain = null,
  project = null,
  entryIds = null,
  runId = null,
  since = null,
  until = null,
  maxTargets = 40,
  force = false,
  policy = null,
  stageOverride = null,
  origin = 'dream',
  taskId: explicitTaskId = null,
  maxTurns = 6,
  maxRepairTurns = 2,
  host,
  runtimeDir,
  deps = {},
} = {}) {
  const effPolicy = policy ?? loadPolicy(root, { host, runtimeDir });
  const exported = exportFinalLearningPack({
    root,
    stateDb,
    indexDb,
    subtask,
    domain,
    project,
    entryIds,
    runId,
    since,
    until,
    maxTargets,
    force,
    recipientProfile: profile,
    policy: effPolicy,
    host,
    runtimeDir,
  });
  const pack = exported.pack;
  if (!pack || (subtask === 'adjudication' ? pack.caseCount === 0 : (pack.targetCount === 0 && !pack.auditScope))) {
    return {
      ok: true,
      status: 'empty',
      subtask,
      scope: pack?.scope ?? null,
      caseCount: 0,
      targetCount: 0,
      settledCount: 0,
      emptyReason: pack?.emptyReason ?? null,
      staleCases: exported.staleCases ?? [],
    };
  }
  const dataAccessMaterials = [];
  if (subtask === 'adjudication') {
    for (const c of pack.cases) {
      const cr = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(c.escalationId);
      if (cr) {
        dataAccessMaterials.push(...collectFinalLearningCaseMaterials(cr, { indexDb, stateDb, root, policy: effPolicy, host, runtimeDir }));
      }
    }
  } else if (subtask === 'vault_atlas_synthesis') {
    const authIds = Array.isArray(exported.manifest?.allowedTargetIds) ? exported.manifest.allowedTargetIds : [];
    const sampleRows = [];
    for (const id of authIds.slice(0, 40)) {
      try {
        const r = indexDb.prepare("SELECT id, title, purpose, privacy, tags_json FROM entries WHERE space='main' AND id=? LIMIT 1").get(id);
        if (r) sampleRows.push(r);
      } catch {}
    }
    if (sampleRows.length > 0) {
      for (const r of sampleRows) {
        dataAccessMaterials.push({
          id: `atlas:${r.id}`,
          privacyFloor: classifyLocalPrivacyFloor({
            text: `${r.title ?? ''}\n${r.purpose ?? ''}`,
            privacy: r.privacy ?? 'private',
            tags: parseJsonSafe(r.tags_json, []),
            policy: effPolicy,
          }),
        });
      }
    } else {
      dataAccessMaterials.push({
        id: `atlas:${pack.packId}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: pack.frozenAtlasText ?? '',
          privacy: 'private',
          policy: effPolicy,
        }),
      });
    }
  } else {
    for (const t of pack.scopeTargets ?? []) {
      dataAccessMaterials.push({
        id: `scope:${t.id}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${t.title ?? ''}\n${t.body ?? ''}\n${JSON.stringify(t.claims ?? [])}`,
          privacy: indexDb.prepare("SELECT privacy FROM entries WHERE space='main' AND id=? LIMIT 1").get(t.id)?.privacy ?? 'private',
          policy: effPolicy,
        }),
      });
    }
  }

  // Register real learning_tasks row & in-memory tracker (AFTER exportFinalLearningPack dataAccess gate!)
  const flTaskId = explicitTaskId || `final-${pack.packId}`;
  const effRunId = pack.auditScope?.runId ?? runId ?? null;
  const taskTargets = subtask === 'adjudication'
    ? pack.cases.map((c) => ({ id: c.escalationId, kind: 'review_case', version: String(c.caseVersion ?? 1) }))
    : (pack.scopeTargets && pack.scopeTargets.length > 0
        ? pack.scopeTargets.map((t) => ({ id: t.id, kind: 'memory', version: String(t.version ?? '') }))
        : [{ id: effRunId || pack.packId, kind: subtask === 'vault_atlas_synthesis' ? 'vault_atlas' : 'relearn_run', version: '1' }]);
  const dashCtx = getDashCtx(root);
  const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
  let dbTaskCreated = false;
  try {
    sched.createTask({
      taskId: flTaskId,
      runId: effRunId,
      purpose: subtask,
      subtask,
      scope: pack.scope ?? { domain, project, runId: effRunId },
      mode: 'final_learning',
      origin,
      profileId: profile?.id ?? null,
      modelVersion: profile?.model ?? null,
      policyEpoch: String(effPolicy.policyEpoch ?? '0.16.0'),
      includeMemoryContext: true,
      targets: taskTargets,
      atomicClaim: false,
      initialStatus: 'running',
    });
    dbTaskCreated = true;
  } catch {}
  const tracker = {
    id: flTaskId,
    taskId: flTaskId,
    mode: 'final_learning',
    subtask,
    origin,
    profileId: profile?.id ?? null,
    status: 'running',
    startedAt: Date.now(),
    targetCount: taskTargets.length,
    completedCount: 0,
    cancelled: false,
  };
  dashCtx?.learningTasks?.set(flTaskId, tracker);

  const finalizeFlTask = (nextStatus, { lastError = null, memoryOps = null, targetOutcome = null } = {}) => {
    const endTs = Date.now();
    tracker.status = nextStatus;
    tracker.endedAt = endTs;
    if (nextStatus === 'completed') tracker.completedCount = taskTargets.length;
    if (dbTaskCreated) {
      try {
        stateDb.prepare(
          'UPDATE learning_tasks SET status = ?, last_error = ?, memory_ops_json = COALESCE(?, memory_ops_json), ended_at = ?, updated_at = ? WHERE task_id = ?',
        ).run(
          nextStatus,
          lastError,
          memoryOps ? JSON.stringify(memoryOps) : null,
          endTs,
          endTs,
          flTaskId,
        );
        const tgtSt = nextStatus === 'completed' ? 'completed' : (nextStatus === 'cancelled' ? 'cancelled' : (nextStatus === 'unconfirmed_hold' ? 'unconfirmed_hold' : 'failed'));
        stateDb.prepare(
          'UPDATE learning_targets SET status = ?, outcome = COALESCE(?, outcome), error_detail = ?, updated_at = ? WHERE task_id = ?',
        ).run(tgtSt, targetOutcome, lastError, endTs, flTaskId);
      } catch {}
    }
  };

  const isCancelledNow = () => {
    if (tracker.cancelled) return true;
    if (!dbTaskCreated) return false;
    try {
      const st = stateDb.prepare('SELECT status FROM learning_tasks WHERE task_id = ?').get(flTaskId)?.status;
      return st === 'cancelled';
    } catch {
      return false;
    }
  };

  try {
    const credReader = deps.readCredential ?? ((ref) => readCredentialAsync(ref));
    const gw = new ModelGateway({
      root,
      stateDb,
      transport: deps.transport ?? null,
      credentialReader: credReader,
      host,
      runtimeDir,
    });
    const wh = new WorkHandlers({ root, stateDb, indexDb, host, runtimeDir });
    const readOnlyTools = buildLearnerToolSchemas(profile?.provider)
      .filter((t) => {
        const n = t?.function?.name ?? t?.name;
        return n === 'memory_catalog' || n === 'memory_search' || n === 'memory_read';
      });
    const deliveredEvidenceKeys = new Set();
    const systemPrompt = buildFinalLearningSystemPrompt({ subtask, scope: pack.scope });
    // Scheme C: Byte-0 frozen full-vault 5+1 atlas goes into messages[0] so Gemini 95% prefix cache hits across all turns!
    const messages = subtask === 'vault_atlas_synthesis'
      ? [
          { role: 'system', content: `${systemPrompt}\n\n## 冻结全库 5+1 图谱（100% 覆盖）\n${pack.frozenAtlasText ?? ''}` },
          { role: 'user', content: JSON.stringify(pack.dynamicPayload ?? {}) },
        ]
      : [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(pack) },
        ];
    const maxReadEntries = Math.max(3, Number(effPolicy.dreaming?.finalLearning?.maxReadEntriesPerRun ?? 15));
    const readEntryIdsSeen = new Set();
    const safeStageOverride = stageOverride && typeof stageOverride === 'object' ? stageOverride : {};
    let repairAttempts = 0;
    let lastErrorRes = null;

    for (let turn = 0; turn < maxTurns; turn++) {
      if (isCancelledNow()) {
        finalizeFlTask('cancelled', { lastError: 'CANCELLED_BY_USER' });
        return { ok: false, status: 'cancelled', errorCode: 'CANCELLED_BY_USER', taskId: flTaskId, packId: pack.packId, subtask };
      }
      const isFinalTurn = turn === maxTurns - 1;
      if (isFinalTurn && messages[messages.length - 1]?.role === 'tool') {
        messages.push({
          role: 'user',
          content: '已到达只读核查轮次上限，请立即基于已查证证据返回严格 JSON 裁决结果，不要再调用任何工具。',
        });
      }
      const isGeminiProvider = profile?.provider === 'gemini';
      const turnTools = readOnlyTools.length > 0
        ? (isGeminiProvider ? readOnlyTools : (!isFinalTurn ? readOnlyTools : undefined))
        : undefined;
      const turnToolChoice = (isGeminiProvider && isFinalTurn && readOnlyTools.length > 0) ? 'none' : undefined;
      const gwRes = await gw.executeOperation({
        operationId: `final-${pack.packId}-t${turn}`,
        fingerprint: sha256Canonical({
          packId: pack.packId,
          subtask,
          turn,
          cases: (pack.cases ?? []).map((c) => [c.escalationId, c.caseVersion]),
        }),
        taskId: flTaskId,
        origin,
        stage: 'final_learning',
        profile,
        policyStageConfig: effPolicy.learning?.stageConfig,
        ...(safeStageOverride.thinking ? { thinking: safeStageOverride.thinking } : {}),
        ...(safeStageOverride.reasoningEffort ? { reasoningEffort: safeStageOverride.reasoningEffort } : {}),
        ...(safeStageOverride.maxOutputTokens ? { maxOutputTokens: safeStageOverride.maxOutputTokens } : {}),
        messages,
        tools: turnTools,
        ...(turnToolChoice ? { toolChoice: turnToolChoice } : {}),
        responseFormat: 'json_object',
        dataAccessMaterials,
        policy: effPolicy,
        recipient: 'final_learning',
        now: Date.now(),
      });
      if (gwRes.status !== 'committed') {
        const errCode = gwRes.errorCode || 'FINAL_LEARNING_GATEWAY_ERROR';
        const failTaskStatus = gwRes.status === 'unconfirmed_hold' ? 'unconfirmed_hold' : 'failed';
        finalizeFlTask(failTaskStatus, { lastError: errCode });
        return { ok: false, status: gwRes.status, errorCode: errCode, taskId: flTaskId, packId: pack.packId, subtask };
      }
      const resp = gwRes.response ?? {};
      const assistantExtra = resp.extraContent
        ?? (typeof resp.thoughtSignature === 'string' && resp.thoughtSignature.length > 0
          ? { google: { thought_signature: resp.thoughtSignature } }
          : null);
      const toolCalls = Array.isArray(resp.toolCalls) ? resp.toolCalls : [];
      if (toolCalls.length === 0) {
        const rawContent = resp.content ?? '{}';
        let parsed;
        let parseFailed = false;
        let parseErrMsg = '';
        if (typeof rawContent === 'string') {
          const extracted = extractJsonObject(rawContent);
          if (!extracted.ok) {
            parseFailed = true;
            parseErrMsg = extracted.error || '无法解析 JSON 对象';
          } else {
            parsed = extracted.value;
          }
        } else {
          parsed = rawContent;
        }

        if (parseFailed) {
          lastErrorRes = { ok: false, status: 'failed', errorCode: 'INVALID_FINAL_LEARNING_JSON', message: parseErrMsg, taskId: flTaskId, packId: pack.packId, subtask };
          if (repairAttempts < maxRepairTurns && !isFinalTurn) {
            repairAttempts += 1;
            messages.push({
              role: 'assistant',
              content: String(rawContent).slice(0, 4000),
              ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
              ...(assistantExtra ? { extra_content: assistantExtra } : {}),
            });
            messages.push({
              role: 'user',
              content: `上次输出 JSON 解析失败（INVALID_FINAL_LEARNING_JSON: ${parseErrMsg}）。请立即重新输出一个严格合法的 JSON 对象，注意 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等），不要附带多余文本。`,
            });
            continue;
          }
          finalizeFlTask('failed', { lastError: 'INVALID_FINAL_LEARNING_JSON' });
          return lastErrorRes;
        }

        const settled = settleFinalLearningPack({
          root,
          stateDb,
          indexDb,
          packId: pack.packId,
          requestId: `auto-final:${pack.packId}`,
          submission: parsed,
          recipientProfile: profile,
          allowPartial: subtask !== 'adjudication',
          policy: effPolicy,
          deliveredEvidenceKeys,
          host,
          runtimeDir,
        });
        if (!settled.ok) {
          lastErrorRes = { ok: false, status: 'failed', errorCode: settled.code, message: settled.message, taskId: flTaskId, packId: pack.packId, subtask };
          if (REPAIRABLE_FINAL_ERRORS.has(settled.code) && repairAttempts < maxRepairTurns && !isFinalTurn) {
            repairAttempts += 1;
            const detailHint = settled.conflicts
              ? ` conflicts=${JSON.stringify(settled.conflicts).slice(0, 800)}`
              : (settled.missing ? ` missing=${JSON.stringify(settled.missing)}` : '');
            messages.push({
              role: 'assistant',
              content: typeof rawContent === 'string' ? rawContent.slice(0, 4000) : JSON.stringify(parsed).slice(0, 4000),
              ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
              ...(assistantExtra ? { extra_content: assistantExtra } : {}),
            });
            messages.push({
              role: 'user',
              content: `上次提交被校验拒绝：code=${settled.code}${settled.entryId ? `, entryId=${settled.entryId}` : ''}${settled.message ? `, message=${settled.message}` : ''}${detailHint}。请仅针对该校验错误修正后重新返回严格合法的完整 JSON。`,
            });
            continue;
          }
          finalizeFlTask('failed', { lastError: settled.code });
          return lastErrorRes;
        }

        try {
          await drainPendingDownstreamRechecks({ root, stateDb, indexDb, host, runtimeDir });
        } catch {}
        const outcomeVal = settled.outcome ?? (subtask === 'adjudication' ? 'adjudicated' : 'applied');
        const committedIds = settled.committed ?? [];
        const summaryText = typeof parsed?.summary === 'string' ? parsed.summary : '';
        finalizeFlTask('completed', {
          targetOutcome: outcomeVal,
          memoryOps: {
            subtask,
            packId: pack.packId,
            scope: pack.scope ?? null,
            outcome: outcomeVal,
            committed: committedIds,
            committedCount: committedIds.length,
            caseCount: pack.caseCount ?? 0,
            targetCount: pack.targetCount ?? 0,
            summary: summaryText.slice(0, 500),
            repairAttempts,
          },
        });
        return {
          ok: true,
          status: 'completed',
          taskId: flTaskId,
          packId: pack.packId,
          subtask,
          scope: pack.scope ?? null,
          caseCount: pack.caseCount ?? 0,
          targetCount: pack.targetCount ?? 0,
          outcome: outcomeVal,
          committed: committedIds,
          receiptId: settled.receiptId,
          commitId: settled.commitId,
          adjudications: settled.adjudications ?? [],
          summary: summaryText,
          repairAttempts,
          staleCases: exported.staleCases ?? [],
        };
      }

      messages.push({
        role: 'assistant',
        content: resp.content ?? '',
        ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
        ...(assistantExtra ? { extra_content: assistantExtra } : {}),
        tool_calls: toolCalls.map((tc) => {
          const fnName = tc.function?.name ?? tc.name;
          const rawArgs = tc.function?.arguments ?? tc.arguments ?? {};
          const fnArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
          return {
            id: tc.id,
            type: 'function',
            function: { name: fnName, arguments: fnArgs },
            ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
          };
        }),
      });
      for (const tc of toolCalls) {
        const tcName = tc.function?.name ?? tc.name;
        const rawTcArgs = tc.function?.arguments ?? tc.arguments ?? {};
        const args = typeof rawTcArgs === 'string' ? parseJsonSafe(rawTcArgs, {}) : (rawTcArgs ?? {});
        let resultObj;
        try {
          const lookupFlPriv = (space, id) => {
            if (!indexDb || !id || space === 'corpus') {
              return { privacy: effPolicy?.privacy?.defaultCorpusPrivacy ?? 'private', tags: [] };
            }
            try {
              const r = indexDb.prepare(
                "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
              ).get(space || 'main', id);
              if (!r) return { privacy: 'private', tags: [] };
              let parsedTags = [];
              try { parsedTags = JSON.parse(r.tags_json || '[]'); } catch {}
              return { privacy: r.privacy ?? 'private', tags: Array.isArray(parsedTags) ? parsedTags : [] };
            } catch {
              return { privacy: 'private', tags: [] };
            }
          };
          if (tcName === 'memory_catalog') {
            const rawCat = wh.handleCatalog({ ...(args ?? {}), task: flTaskId, maxTokens: 1600 });
            const safeCat = { ...rawCat };
            for (const key of ['domains', 'projects', 'entries', 'items', 'recent']) {
              if (!Array.isArray(safeCat[key])) continue;
              safeCat[key] = safeCat[key].filter((it) => {
                const meta = (it?.privacy && Array.isArray(it?.tags))
                  ? { privacy: it.privacy, tags: it.tags }
                  : lookupFlPriv(it?.space || 'main', it?.id);
                return isEntryAuthorizedForProfile(profile, {
                  text: `${it?.title ?? ''}\n${it?.purpose ?? ''}`,
                  privacy: meta.privacy,
                  tags: meta.tags,
                }, { policy: effPolicy, recipient: 'final_learning' });
              });
            }
            resultObj = safeCat;
          } else if (tcName === 'memory_search') {
            const rawSrch = wh.handleSearch({ ...(args ?? {}), task: flTaskId, maxTokens: 1600, _searchProfile: 'learning' });
            const items = Array.isArray(rawSrch?.items) ? rawSrch.items.filter((it) => {
              const meta = (it?.privacy && Array.isArray(it?.tags))
                ? { privacy: it.privacy, tags: it.tags }
                : lookupFlPriv(it?.space || 'main', it?.id);
              return isEntryAuthorizedForProfile(profile, {
                text: `${it?.title ?? ''}\n${it?.snippet ?? ''}`,
                privacy: meta.privacy,
                sensitivity: it?.sensitivity ?? null,
                tags: meta.tags,
              }, { policy: effPolicy, recipient: 'final_learning' });
            }) : [];
            resultObj = { ...rawSrch, items };
          } else if (tcName === 'memory_read') {
            const reqItems = Array.isArray(args?.items) ? args.items : [];
            if (subtask === 'vault_atlas_synthesis' && readEntryIdsSeen.size >= maxReadEntries) {
              resultObj = { ok: false, code: 'MAX_READ_ENTRIES_EXCEEDED', message: `已达到单次全库整理深读上限（${maxReadEntries} 条），请基于已读内容立即收敛返回严格 JSON。`, items: [] };
            } else {
              const readBudgetTokens = Math.min(32000, Math.max(8000, reqItems.length * 8000));
              const rawRead = wh.handleRead({ ...(args ?? {}), task: flTaskId, maxTokens: readBudgetTokens });
              const safeItems = [];
              for (const it of rawRead?.items ?? []) {
                if (it?.error) {
                  safeItems.push(it);
                  continue;
                }
                if (subtask === 'vault_atlas_synthesis' && it?.id) {
                  readEntryIdsSeen.add(it.id);
                }
                const priv = it?.privacy ?? (it?.space === 'corpus' ? (effPolicy?.privacy?.defaultCorpusPrivacy ?? 'private') : 'private');
                const authOk = isEntryAuthorizedForProfile(profile, {
                  text: `${it?.title ?? ''}\n${typeof it?.content === 'string' ? it.content : ''}`,
                  privacy: priv,
                  sensitivity: it?.sensitivity ?? null,
                  tags: Array.isArray(it?.tags) ? it.tags : [],
                }, { policy: effPolicy, recipient: 'final_learning' });
                if (!authOk) {
                  safeItems.push({ ref: it.ref, space: it.space, id: it.id, error: 'DATA_ACCESS_NOT_AUTHORIZED' });
                  continue;
                }
                dataAccessMaterials.push({
                  id: `${it.space ?? 'main'}:${it.id}`,
                  privacyFloor: classifyLocalPrivacyFloor({
                    text: `${it?.title ?? ''}\n${typeof it?.content === 'string' ? it.content : ''}`,
                    privacy: priv,
                    sensitivity: it?.sensitivity ?? null,
                    tags: Array.isArray(it?.tags) ? it.tags : [],
                    policy: effPolicy,
                  }),
                });
                if (it.space && it.id) {
                  deliveredEvidenceKeys.add(`${it.space}:${it.id}`);
                  if (it.version) deliveredEvidenceKeys.add(`${it.space}:${it.id}@${it.version}`);
                }
                if (it.section !== 'task_context') {
                  const compactItem = { ...it };
                  delete compactItem.claimMatches;
                  delete compactItem.parallelConditions;
                  if (it.space === 'main' && it.id && indexDb) {
                    try {
                      const er = indexDb.prepare("SELECT memberships_json FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(it.id);
                      const parsedMems = parseJsonSafe(er?.memberships_json, []);
                      compactItem.memberships = Array.isArray(parsedMems) ? parsedMems.map((m) => String(m?.id ?? m ?? '')).filter(Boolean) : [];
                    } catch {}
                    try {
                      const relRows = indexDb.prepare("SELECT rel_type AS type, to_id AS target FROM graph_edges WHERE space = 'main' AND from_id = ? ORDER BY rel_type ASC, to_id ASC LIMIT 30").all(it.id);
                      compactItem.relations = relRows.map((r) => ({ type: r.type, target: r.target }));
                    } catch {}
                  }
                  safeItems.push(compactItem);
                } else {
                  safeItems.push(it);
                }
              }
              resultObj = { ...rawRead, items: safeItems, ...(reqItems.length ? { readBudgetUsed: `${readEntryIdsSeen.size}/${maxReadEntries}` } : {}) };
            }
          } else {
            resultObj = { ok: false, code: 'TOOL_NOT_ALLOWED_IN_FINAL_LEARNING', tool: tcName };
          }
        } catch (err) {
          resultObj = { ok: false, code: 'TOOL_ERROR', message: sanitizeError(err) };
        }
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tcName,
          content: JSON.stringify(resultObj),
        });
      }
    }
    const maxErr = lastErrorRes?.errorCode || 'FINAL_LEARNING_MAX_TURNS_EXCEEDED';
    finalizeFlTask('failed', { lastError: maxErr });
    return lastErrorRes ?? { ok: false, status: 'failed', errorCode: 'FINAL_LEARNING_MAX_TURNS_EXCEEDED', taskId: flTaskId, packId: pack.packId, subtask };
  } catch (err) {
    finalizeFlTask('failed', { lastError: sanitizeError(err) });
    throw err;
  }
}

// Shared Drain Execution Plan used by BOTH ym_learning_preview(drain:true) and ym_learning_start(drain:true) (R6).
export function buildDrainExecutionPlan(stateDb, indexDb, policy = {}, args = {}) {
  const waveSize = Math.max(10, Math.min(200, Number(args.targetCount) || 50));
  const clsTargets = selectLearningTargets(stateDb, indexDb, { mode: 'classification', all: true, projectKey: args.projectKey, source: args.source });
  const preTargets = selectLearningTargets(stateDb, indexDb, { mode: 'prelearning', all: true, projectKey: args.projectKey, source: args.source });
  const readyTargets = selectLearningTargets(stateDb, indexDb, { mode: 'formal_learning', all: true, projectKey: args.projectKey, source: args.source });
  const preThreshold = Math.max(1, Number(policy?.learning?.usePrelearningThreshold ?? 4));
  const backlogPlan = evaluateHistoricalBacklogPlan(stateDb, indexDb, policy, {
    projectKey: args.projectKey ?? null,
    source: args.source ?? null,
    explicitUsePrelearning: args.usePrelearning,
  });
  const willPrelearn = args.usePrelearning === true
    || (args.usePrelearning !== false && (backlogPlan.needsHistoricalPrelearning || (preTargets.length + clsTargets.length) >= preThreshold));
  const histIdSet = new Set(backlogPlan.historicalIds ?? []);
  const freshIdSet = new Set(backlogPlan.freshIncrementalIds ?? []);
  const useSplitHistoricalScope = args.usePrelearning === undefined && backlogPlan.needsHistoricalPrelearning;
  const historicalTargets = useSplitHistoricalScope
    ? preTargets.filter((t) => histIdSet.has(t.corpusId))
    : preTargets;
  const freshTargets = useSplitHistoricalScope
    ? readyTargets.filter((t) => freshIdSet.has(t.corpusId))
    : [];

  let firstMode = null;
  let firstTargets = [];
  if (clsTargets.length > 0) {
    firstMode = 'classification';
    firstTargets = clsTargets;
  } else if (willPrelearn && historicalTargets.length > 0) {
    firstMode = 'prelearning';
    firstTargets = historicalTargets;
  } else if (readyTargets.length > 0) {
    firstMode = 'formal_learning';
    firstTargets = (useSplitHistoricalScope && freshTargets.length > 0 ? freshTargets : readyTargets).slice(0, waveSize);
  }
  return {
    waveSize,
    clsTargets,
    preTargets,
    historicalTargets,
    freshTargets,
    readyTargets,
    preThreshold,
    willPrelearn,
    backlogPlan,
    totalDrain: clsTargets.length + readyTargets.length,
    firstMode,
    firstTargets,
  };
}

// Resolve queued task targets strictly matching frozen target_version against live corpus contentHash (R8 + F07).
// Distinguishes missing sources (blocked / resumable on recovery) from version mismatches (stale / replan required).
function resolveQueuedTargetsWithVersionCheck(
  stateDb,
  indexDb,
  taskId,
  { runId = null, sched = null, preserveCorpusProgress = false, now = Date.now() } = {},
) {
  const tgts = stateDb.prepare(
    "SELECT target_id, target_version FROM learning_targets WHERE task_id = ? AND status != 'completed' ORDER BY ordinal ASC",
  ).all(taskId);
  const joined = new Map(loadCorpusJoined(stateDb, indexDb).map((x) => [x.corpusId, x]));
  const matchedTargets = [];
  const missingTargets = [];
  const staleTargets = [];
  for (const t of tgts) {
    const live = joined.get(t.target_id);
    if (!live) {
      stateDb.prepare(
        "UPDATE learning_targets SET status = 'blocked', outcome = 'source_missing', error_detail = 'SOURCE_MISSING', updated_at = ? WHERE task_id = ? AND target_id = ?",
      ).run(now, taskId, t.target_id);
      if (runId && sched) {
        try {
          sched.markPreknowledgeTargetBlocked({
            runId,
            taskId,
            targetId: t.target_id,
            targetVersion: t.target_version ?? '',
            reason: 'source_missing',
            preserveCorpusProgress,
            now,
          });
        } catch {}
      }
      missingTargets.push({ targetId: t.target_id, expectedVersion: t.target_version ?? null });
      continue;
    }
    if (t.target_version && live.contentHash !== t.target_version) {
      stateDb.prepare(
        "UPDATE learning_targets SET status = 'stale', outcome = 'stale_version', error_detail = 'TARGET_VERSION_STALE', updated_at = ? WHERE task_id = ? AND target_id = ?",
      ).run(now, taskId, t.target_id);
      if (runId && sched) {
        try {
          sched.markPreknowledgeTargetBlocked({
            runId,
            taskId,
            targetId: t.target_id,
            targetVersion: t.target_version ?? '',
            reason: 'version_changed_replan_required',
            preserveCorpusProgress,
            now,
          });
        } catch {}
      }
      staleTargets.push({
        targetId: t.target_id,
        expectedVersion: t.target_version ?? null,
        actualVersion: live.contentHash ?? null,
      });
      continue;
    }
    matchedTargets.push(live);
  }
  return { matchedTargets, missingTargets, staleTargets };
}

// Execute queued tasks of a relearn / historical_backlog run in order:
// prelearning (if queued/resumable) -> seal -> formal_learning (only if prelearning succeeded or explicitly skipped) -> retire (F06 + F07)
export async function executeRelearnRun({
  root,
  stateDb,
  indexDb,
  runId,
  profile = null,
  allowSkipPrelearning = false,
  wait = false,
  host,
  runtimeDir,
  deps = {},
} = {}) {
  const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
  const ctx = getDashCtx(root);
  const policy = loadPolicy(root, { host, runtimeDir });
  const resolveTaskProfile = (taskRow, stageKey) => {
    const stageDefault = stageKey === 'prelearning'
      ? (resolveRoleModelConfig(policy, 'prelearning')?.profile || resolveRoleModelConfig(policy, 'formalLearning')?.profile || policy.dreaming?.profile)
      : (resolveRoleModelConfig(policy, 'formalLearning')?.profile || policy.dreaming?.profile);
    const chosenId = taskRow?.profile_id || stageDefault || profile?.id || null;
    if (!chosenId) return profile;
    if (profile && profile.id === chosenId) return profile;
    return loadProviderProfile(root, chosenId, { host, runtimeDir });
  };
  const runBody = async () => {
    let preRes = null;
    let formalRes = null;
    let missingCount = 0;
    let staleCount = 0;
    let preTask = stateDb.prepare("SELECT * FROM learning_tasks WHERE run_id = ? AND mode = 'prelearning' ORDER BY created_at ASC LIMIT 1").get(runId);

    // Support resuming a partial prelearning task once previously missing sources are restored (F07)
    if (preTask && (preTask.status === 'queued' || preTask.status === 'partial')) {
      const preProfile = resolveTaskProfile(preTask, 'prelearning');
      if (!preProfile) {
        return { ok: false, status: 'failed', runId, reason: 'prelearning_profile_missing', profileId: preTask.profile_id ?? null, prelearning: null, formalLearning: null };
      }
      const isQueued = preTask.status === 'queued';
      const claim = isQueued ? sched.claimQueuedTask(preTask.task_id) : { claimed: true };
      if (claim.claimed) {
        const { matchedTargets: fullTargets, missingTargets, staleTargets } = resolveQueuedTargetsWithVersionCheck(
          stateDb, indexDb, preTask.task_id,
          { runId, sched, preserveCorpusProgress: preTask.origin !== 'dream' },
        );
        missingCount += missingTargets.length;
        staleCount += staleTargets.length;
        if (fullTargets.length === 0 && (staleTargets.length > 0 || missingTargets.length > 0)) {
          if (isQueued) {
            const ts = Date.now();
            const errCode = staleTargets.length > 0 ? 'TARGET_VERSION_STALE' : 'SOURCE_MISSING';
            stateDb.prepare("UPDATE learning_tasks SET status = 'failed', last_error = ?, ended_at = ?, updated_at = ? WHERE task_id = ?")
              .run(errCode, ts, ts, preTask.task_id);
            return { ok: false, status: 'failed', code: errCode, staleCount: staleTargets.length, missingCount: missingTargets.length, staleTargets, missingTargets, replanRequired: staleTargets.length > 0, runId, prelearning: { task_id: preTask.task_id, status: 'failed', last_error: errCode }, formalLearning: null };
          }
        } else if (fullTargets.length > 0) {
          if (!isQueued) {
            stateDb.prepare("UPDATE learning_tasks SET status = 'running', updated_at = ? WHERE task_id = ?").run(Date.now(), preTask.task_id);
          }
          ctx.learningTasks.set(preTask.task_id, {
            id: preTask.task_id, taskId: preTask.task_id, runId, mode: 'prelearning', origin: preTask.origin || 'relearn',
            profileId: preProfile.id, status: 'running', startedAt: Date.now(), targetCount: fullTargets.length, completedCount: 0, cancelled: false,
          });
          await runBackgroundLearningTask({
            root, stateDb, indexDb, profile: preProfile, mode: 'prelearning', targets: fullTargets,
            taskId: preTask.task_id, runId, origin: preTask.origin || 'relearn', includeMemoryContext: true,
            host, runtimeDir, deps,
          });
          preRes = stateDb.prepare('SELECT task_id, status, last_error FROM learning_tasks WHERE task_id = ?').get(preTask.task_id);
          if (preRes?.status !== 'completed' && preRes?.status !== 'partial') {
            return { ok: false, status: preRes?.status || 'failed', runId, prelearning: preRes, formalLearning: null };
          }
        }
      }
      preTask = stateDb.prepare("SELECT * FROM learning_tasks WHERE task_id = ?").get(preTask.task_id);
    }

    // F06: NEVER auto-advance to formal_learning if required prelearning was cancelled / failed / incomplete!
    if (preTask && !allowSkipPrelearning) {
      let formalScope = {};
      const fCheckRow = stateDb.prepare("SELECT scope_json FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning' ORDER BY created_at ASC LIMIT 1").get(runId);
      try { formalScope = fCheckRow?.scope_json ? JSON.parse(fCheckRow.scope_json) : {}; } catch {}
      if (formalScope?.allowSkipPrelearning !== true && preTask.status !== 'completed' && preTask.status !== 'partial') {
        return {
          ok: false,
          status: preTask.status === 'cancelled' ? 'suspended' : 'failed',
          reason: `prelearning_${preTask.status}`,
          runId,
          prelearning: preRes ?? { task_id: preTask.task_id, status: preTask.status, last_error: preTask.last_error },
          formalLearning: null,
        };
      }
    }

    const formalTask = stateDb.prepare("SELECT * FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning' ORDER BY created_at ASC LIMIT 1").get(runId);
    if (formalTask && (formalTask.status === 'queued' || formalTask.status === 'partial')) {
      const formalProfile = resolveTaskProfile(formalTask, 'formal_learning');
      if (!formalProfile) {
        return { ok: false, status: 'failed', runId, reason: 'formal_learning_profile_missing', profileId: formalTask.profile_id ?? null, prelearning: preRes, formalLearning: null };
      }
      const isQueued = formalTask.status === 'queued';
      const claim = isQueued ? sched.claimQueuedTask(formalTask.task_id) : { claimed: true };
      if (!claim.claimed) {
        return { ok: false, status: 'suspended', runId, reason: claim.reason, prelearning: preRes, formalLearning: null };
      }
      const { matchedTargets: fullTargets, missingTargets, staleTargets } = resolveQueuedTargetsWithVersionCheck(
        stateDb, indexDb, formalTask.task_id,
        { runId, sched, preserveCorpusProgress: formalTask.origin !== 'dream' },
      );
      missingCount += missingTargets.length;
      staleCount += staleTargets.length;
      if (fullTargets.length === 0 && (staleTargets.length > 0 || missingTargets.length > 0)) {
        if (isQueued) {
          const ts = Date.now();
          const errCode = staleTargets.length > 0 ? 'TARGET_VERSION_STALE' : 'SOURCE_MISSING';
          stateDb.prepare("UPDATE learning_tasks SET status = 'failed', last_error = ?, ended_at = ?, updated_at = ? WHERE task_id = ?")
            .run(errCode, ts, ts, formalTask.task_id);
          return { ok: false, status: 'failed', code: errCode, staleCount: staleTargets.length, missingCount: missingTargets.length, staleTargets, missingTargets, replanRequired: staleTargets.length > 0, runId, prelearning: preRes, formalLearning: { task_id: formalTask.task_id, status: 'failed', last_error: errCode } };
        }
      } else if (fullTargets.length > 0) {
        if (!isQueued) {
          stateDb.prepare("UPDATE learning_tasks SET status = 'running', updated_at = ? WHERE task_id = ?").run(Date.now(), formalTask.task_id);
        }
        ctx.learningTasks.set(formalTask.task_id, {
          id: formalTask.task_id, taskId: formalTask.task_id, runId, mode: 'formal_learning', origin: formalTask.origin || 'relearn',
          profileId: formalProfile.id, status: 'running', startedAt: Date.now(), targetCount: fullTargets.length, completedCount: 0, cancelled: false,
        });
        await runBackgroundLearningTask({
          root, stateDb, indexDb, profile: formalProfile, mode: 'formal_learning', targets: fullTargets,
          taskId: formalTask.task_id, runId, origin: formalTask.origin || 'relearn', includeMemoryContext: true,
          host, runtimeDir, deps,
        });
      }
      formalRes = stateDb.prepare('SELECT task_id, status, last_error FROM learning_tasks WHERE task_id = ?').get(formalTask.task_id);
      try { sched.retirePreknowledgeRunIfComplete(runId); } catch {}
    }

    const runProgress = sched.getRunProgressSummary(runId);
    const allComplete = !runProgress || runProgress.completedTargets >= runProgress.totalTargets;
    const overallStatus = formalRes?.status === 'cancelled' || preRes?.status === 'cancelled'
      ? 'cancelled'
      : (!allComplete || missingCount > 0 || staleCount > 0 || formalRes?.status === 'partial' || preRes?.status === 'partial')
        ? 'partial'
        : (!formalRes || formalRes.status === 'completed')
          ? 'completed'
          : (formalRes?.status || 'failed');

    return {
      ok: overallStatus === 'completed',
      status: overallStatus,
      partial: overallStatus === 'partial',
      runId,
      prelearning: preRes,
      formalLearning: formalRes,
      runProgress,
      missingCount,
      staleCount,
      summary: summarizeRelearnRun(stateDb, indexDb, runId),
    };
  };

  if (wait) return runBody();
  const promise = runBody();
  promise.catch(() => {});
  return { ok: true, runId, started: true };
}

// Unified real Dreaming executor shared by `ym_dreaming_run` (dashboard), `control-worker` patrol, and `ym dream run` (CLI / Windows Task Scheduler)
export async function launchDreamingCycle({
  root,
  stateDb,
  indexDb,
  idleMs = null,
  wait = false,
  forceRun = false,
  source = 'manual',
  recordCheck = true,
  autoCollect = 'recorded',
  host,
  runtimeDir,
  deps = {},
} = {}) {
  const policy = loadPolicy(root, { host, runtimeDir });
  assertWriterVersionCompatible(indexDb, stateDb);
  const leaseMgr = new LeaseManager(stateDb, {
    deviceId: getDeviceId(host),
    writerEpoch: Number(policy.writerEpoch ?? 1),
  });
  const lease = leaseMgr.acquire('dreaming:auto', { ttlMs: 180_000 });
  if (!lease.acquired) {
    return {
      started: false,
      taskId: null,
      mode: null,
      targetCount: 0,
      reason: 'already_running',
      stages: [],
      counts: null,
      note: '另一后台进程正在执行自动学习，已跳过重复启动。',
    };
  }

  let released = false;
  const heartbeat = setInterval(() => {
    try { leaseMgr.heartbeat('dreaming:auto', lease.ownerId, { ttlMs: 180_000 }); } catch {}
  }, 60_000);
  heartbeat.unref?.();
  const releaseLease = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    try { leaseMgr.release('dreaming:auto', lease.ownerId); } catch {}
  };

  const recordOutcome = (info) => {
    if (!recordCheck) return;
    writeLastDreamCheck(stateDb, { source, ...info });
  };

  try {
    let collectionSummary = null;
    if (
      autoCollect &&
      autoCollect !== 'none' &&
      !policy.learning?.paused &&
      policy.dreaming?.collection?.enabled !== false &&
      policy.dreaming?.useCollectedWork !== false
    ) {
      try {
        collectionSummary = await runAutoCollection({
          root,
          stateDb,
          indexDb,
          onlyRecordedOrConfigured: autoCollect === 'recorded',
          host,
          runtimeDir,
        });
      } catch {
        collectionSummary = null;
      }
    }

    // Run maintenance audit correlation & drain pending downstream rechecks on every Dreaming tick (R4)
    try {
      correlateMaintenanceAuditsWithCorpus(stateDb, indexDb, root);
    } catch {}
    try {
      await drainPendingDownstreamRechecks({ root, stateDb, indexDb, host, runtimeDir });
    } catch {}

    try {
      reapOrphanedRunningTasks(stateDb, { ...collectLiveTaskIds(getDashCtx(root)), leaseAcquiredByCaller: true, now: Date.now() });
    } catch {}
    const evalRes = evaluateDreamingSchedule({ root, stateDb, indexDb, idleMs, forceRun, host, runtimeDir });
    if (!evalRes.shouldRun) {
      recordOutcome({
        reason: evalRes.reason,
        trigger: evalRes.trigger ?? null,
        idleMs: evalRes.idleMs ?? idleMs,
        requiredIdleMs: evalRes.requiredIdleMs ?? null,
        nextCheckAt: evalRes.nextEligibleAt ?? evalRes.nextScheduledAt ?? null,
        status: 'skipped',
      });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: null,
        targetCount: 0,
        reason: evalRes.reason,
        trigger: evalRes.trigger ?? null,
        nextScheduledAt: evalRes.nextScheduledAt ?? null,
        cooldownUntil: evalRes.cooldownUntil ?? null,
        scheduleSpec: evalRes.scheduleSpec ?? null,
        stages: evalRes.stages,
        counts: evalRes.counts,
        ...(collectionSummary ? { collection: collectionSummary } : {}),
        note: `当前未满足触发条件（${evalRes.reason}）。`,
      };
    }

    const formalProfileId = resolveRoleModelConfig(policy, 'formalLearning')?.profile || evalRes.profile || policy.dreaming?.profile || 'ds';
    const preProfileId = resolveRoleModelConfig(policy, 'prelearning')?.profile || evalRes.prelearningProfile || formalProfileId;
    const clsProfileId = resolveRoleModelConfig(policy, 'classification')?.profile || evalRes.classificationProfile || policy.dreaming?.classificationProfile || policy.learning?.classifierProfileId || formalProfileId;

    // Pick first executable automated stage (queued_relearn / classification / historical_prelearning / formal_learning / sovereign_synthesis / final_learning)
    const execStage = (evalRes.stages ?? []).find((s) =>
      s.mode === 'queued_relearn' ||
      s.mode === 'classification' ||
      s.mode === 'historical_prelearning' ||
      s.mode === 'formal_learning' ||
      (s.mode === 'final_learning' && Boolean(s.profile || policy.dreaming?.sovereignProfile)) ||
      (s.mode === 'sovereign_synthesis' && Boolean(s.profile || policy.dreaming?.sovereignProfile)),
    );
    if (!execStage) {
      recordOutcome({
        reason: 'no_executable_stage',
        trigger: evalRes.trigger ?? null,
        nextCheckAt: evalRes.nextScheduledAt ?? null,
        status: 'skipped',
      });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: null,
        targetCount: 0,
        reason: 'no_executable_stage',
        stages: evalRes.stages,
        counts: evalRes.counts,
        note: '当前待办阶段（如仅反馈审校）需人工确认，未自动启动后台任务。',
      };
    }

    if (execStage.mode === 'queued_relearn') {
      const qSched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
      const nextQueued = qSched.listExecutableQueuedTasks({ limit: 1 })[0];
      if (!nextQueued) {
        releaseLease();
        return { started: false, taskId: null, mode: 'queued_relearn', targetCount: 0, reason: 'no_executable_queued_task', stages: evalRes.stages, counts: evalRes.counts };
      }
      const qProfId = nextQueued.profile_id || (nextQueued.mode === 'prelearning' ? (policy.models?.prelearning?.profile || formalProfileId) : formalProfileId);
      const qProfile = loadProviderProfile(root, qProfId, { host, runtimeDir });
      if (!qProfile) {
        releaseLease();
        return { started: false, taskId: null, mode: 'queued_relearn', targetCount: 0, reason: 'profile_missing', stages: evalRes.stages, counts: evalRes.counts };
      }
      const runQ = async () => {
        try {
          if (nextQueued.run_id) {
            return await executeRelearnRun({ root, stateDb, indexDb, runId: nextQueued.run_id, profile: null, wait: true, host, runtimeDir, deps });
          }
          const claim = qSched.claimQueuedTask(nextQueued.task_id);
          if (!claim.claimed) return { ok: false, reason: claim.reason };
          const { matchedTargets, staleTargets } = resolveQueuedTargetsWithVersionCheck(stateDb, indexDb, nextQueued.task_id);
          if (matchedTargets.length === 0 && staleTargets.length > 0) {
            const ts = Date.now();
            stateDb.prepare("UPDATE learning_tasks SET status = 'failed', last_error = 'TARGET_VERSION_STALE', ended_at = ?, updated_at = ? WHERE task_id = ?")
              .run(ts, ts, nextQueued.task_id);
            return { ok: false, code: 'TARGET_VERSION_STALE', staleCount: staleTargets.length, replanRequired: true, taskId: nextQueued.task_id };
          }
          await runBackgroundLearningTask({
            root, stateDb, indexDb, profile: qProfile, mode: nextQueued.mode,
            targets: matchedTargets,
            taskId: nextQueued.task_id, origin: 'dream', host, runtimeDir, deps,
          });
          return { ok: true, taskId: nextQueued.task_id };
        } finally {
          releaseLease();
        }
      };
      if (wait) {
        const qRes = await runQ();
        return { started: true, taskId: nextQueued.task_id, runId: nextQueued.run_id, mode: 'queued_relearn', status: qRes.status || (qRes.ok ? 'completed' : 'failed'), reason: 'executed', result: qRes, stages: evalRes.stages, counts: evalRes.counts };
      }
      runQ().catch(() => {});
      return { started: true, taskId: nextQueued.task_id, runId: nextQueued.run_id, mode: 'queued_relearn', reason: 'started', stages: evalRes.stages, counts: evalRes.counts };
    }

    // H01: Automatic frozen historical backlog run (reuses one runId across scheduling cycles!)
    if (execStage.mode === 'historical_prelearning') {
      const hSched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
      const bp = evaluateHistoricalBacklogPlan(stateDb, indexDb, policy, { now: Date.now() });
      const hPreProfId = execStage.profile || preProfileId;
      const hFormalProfId = execStage.formalProfile || formalProfileId;
      const hPreProfile = loadProviderProfile(root, hPreProfId, { host, runtimeDir });
      const hFormalProfile = loadProviderProfile(root, hFormalProfId, { host, runtimeDir });
      if (!hPreProfile || !hFormalProfile) {
        const missingId = !hPreProfile ? hPreProfId : hFormalProfId;
        recordOutcome({ reason: 'profile_missing', status: 'failed' });
        releaseLease();
        return { started: false, taskId: null, mode: 'historical_prelearning', targetCount: 0, reason: 'profile_missing', missingProfileId: missingId, stages: evalRes.stages, counts: evalRes.counts };
      }
      const frozenRunId = bp.activeHistoricalRun?.runId ?? `hist-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      if (!bp.activeHistoricalRun) {
        const histTargets = bp.historicalTargets ?? bp.unprelearnedTargets ?? [];
        if (histTargets.length === 0) {
          recordOutcome({ reason: 'no_historical_targets', status: 'skipped' });
          releaseLease();
          return { started: false, taskId: null, mode: 'historical_prelearning', targetCount: 0, reason: 'no_historical_targets', stages: evalRes.stages, counts: evalRes.counts };
        }
        const sourceHashes = Object.fromEntries(histTargets.map((t) => [t.corpusId, t.contentHash]));
        hSched.registerPreknowledgeRun({ runId: frozenRunId, taskId: frozenRunId, sourceHashes });
        const frozenList = histTargets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash }));
        hSched.createTask({
          taskId: `${frozenRunId}:pre`,
          runId: frozenRunId,
          mode: 'prelearning',
          purpose: 'historical_backlog',
          subtask: 'prelearning',
          origin: 'dream',
          profileId: hPreProfile.id,
          modelVersion: hPreProfile.model ?? null,
          includeMemoryContext: true,
          targets: frozenList,
          atomicClaim: false,
          initialStatus: 'queued',
        });
        hSched.createTask({
          taskId: `${frozenRunId}:formal`,
          runId: frozenRunId,
          mode: 'formal_learning',
          purpose: 'historical_backlog',
          subtask: 'formal_learning',
          origin: 'dream',
          profileId: hFormalProfile.id,
          modelVersion: hFormalProfile.model ?? null,
          includeMemoryContext: true,
          targets: frozenList,
          atomicClaim: false,
          initialStatus: 'queued',
        });
      }
      const runHist = async () => {
        try {
          return await executeRelearnRun({ root, stateDb, indexDb, runId: frozenRunId, profile: null, wait: true, host, runtimeDir, deps });
        } finally {
          releaseLease();
        }
      };
      if (wait) {
        const hRes = await runHist();
        return { started: true, taskId: `${frozenRunId}:pre`, runId: frozenRunId, mode: 'historical_prelearning', status: hRes.status || (hRes.ok ? 'completed' : 'failed'), reason: 'executed', result: hRes, stages: evalRes.stages, counts: evalRes.counts };
      }
      runHist().catch(() => {});
      return { started: true, taskId: `${frozenRunId}:pre`, runId: frozenRunId, mode: 'historical_prelearning', reason: 'started', stages: evalRes.stages, counts: evalRes.counts };
    }

    if (execStage.mode === 'final_learning') {
      const flProfId = execStage.profile || resolveRoleModelConfig(policy, 'finalLearning')?.profile || policy.dreaming?.sovereignProfile;
      const flProfile = flProfId ? loadProviderProfile(root, flProfId, { host, runtimeDir }) : null;
      if (!flProfile) {
        recordOutcome({ reason: 'final_learning_unavailable', status: 'skipped' });
        releaseLease();
        return { started: false, taskId: null, mode: 'final_learning', targetCount: 0, reason: 'final_learning_unavailable', stages: evalRes.stages, counts: evalRes.counts };
      }
      const flSubtask = execStage.subtask || 'adjudication';
      const flMaxTargets = execStage.maxTargets ?? policy.dreaming?.finalLearning?.maxTargetsPerRun ?? 25;
      const runFl = async () => {
        try {
          const flRes = await runAutomaticFinalLearningStage({
            root,
            stateDb,
            indexDb,
            profile: flProfile,
            subtask: flSubtask,
            domain: execStage.domain ?? null,
            project: execStage.project ?? null,
            runId: execStage.runId ?? null,
            maxTargets: flMaxTargets,
            stageOverride: execStage.stageOverride ?? null,
            origin: 'dream',
            policy,
            host,
            runtimeDir,
            deps,
          });
          recordOutcome({
            reason: evalRes.trigger ?? (forceRun ? 'manual' : 'executed'),
            trigger: evalRes.trigger ?? (forceRun ? 'manual' : null),
            taskId: flRes.taskId ?? flRes.packId ?? null,
            mode: 'final_learning',
            subtask: flSubtask,
            scope: execStage.scopeKey ?? null,
            status: flRes.status || (flRes.ok ? 'completed' : 'failed'),
          });
          return flRes;
        } finally {
          releaseLease();
        }
      };
      if (wait) {
        const flRes = await runFl();
        return {
          started: true,
          taskId: flRes.taskId ?? flRes.packId ?? null,
          packId: flRes.packId ?? null,
          mode: 'final_learning',
          subtask: flSubtask,
          scope: flRes.scope ?? null,
          targetCount: flRes.caseCount ?? flRes.targetCount ?? 0,
          outcome: flRes.outcome ?? null,
          committed: flRes.committed ?? [],
          status: flRes.status,
          lastError: flRes.errorCode ?? null,
          reason: 'executed',
          adjudications: flRes.adjudications ?? [],
          staleCases: flRes.staleCases ?? [],
          stages: evalRes.stages,
          counts: evalRes.counts,
        };
      }
      runFl().catch(() => {});
      return { started: true, mode: 'final_learning', subtask: flSubtask, targetCount: execStage.count ?? 0, reason: 'started', stages: evalRes.stages, counts: evalRes.counts };
    }

    const isStage2Exec = STAGE2_LEARNING_MODES.includes(execStage.mode);
    const firstProfileId = execStage.profile
      || (execStage.mode === 'classification'
        ? clsProfileId
        : isStage2Exec
          ? (policy.dreaming?.sovereignProfile || null)
          : formalProfileId);
    if (isStage2Exec && !firstProfileId) {
      recordOutcome({ reason: 'sovereign_profile_required', status: 'skipped' });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: execStage.mode,
        targetCount: 0,
        reason: 'sovereign_profile_required',
        stages: evalRes.stages,
        counts: evalRes.counts,
        note: '阶段二高敏/收拢任务需要配置 dreaming.sovereignProfile（强模型），已按 fail-closed 保留队列。',
      };
    }
    // F08: NEVER silently fall back to a different profile than the planned stage profile!
    const firstProfile = loadProviderProfile(root, firstProfileId, { host, runtimeDir });
    if (!firstProfile) {
      recordOutcome({ reason: 'profile_missing', status: 'failed' });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: null,
        targetCount: 0,
        reason: 'profile_missing',
        missingProfileId: firstProfileId,
        stages: evalRes.stages,
        counts: evalRes.counts,
        note: `找不到计划指定的模型档案 ${firstProfileId}，已拒绝静默切换接收方。`,
      };
    }

    const maxMaterials = Math.max(1, Math.min(200, Number(policy.dreaming?.trigger?.maxMaterials ?? policy.dreaming?.maxTargetsPerRun ?? 12)));
    const clsBatch = Math.max(1, Number(policy.learning?.stageConfig?.classification?.batchSize ?? policy.learning?.classifierBatchSize ?? 10));
    const targetCap = execStage.mode === 'classification'
      ? Math.max(clsBatch, Math.min(maxMaterials, 30))
      : maxMaterials;
    const liveBp = execStage.mode === 'formal_learning'
      ? evaluateHistoricalBacklogPlan(stateDb, indexDb, policy, { now: Date.now() })
      : null;
    let targets = [];
    if (execStage.mode === 'formal_learning') {
      const deferredExcludes = forceRun ? [] : (liveBp?.deferredActiveSessionIds ?? []);
      const selectArgs = {
        mode: execStage.mode,
        targetCount: targetCap,
        excludeCorpusIds: [...(liveBp?.activeFrozenIds ?? []), ...deferredExcludes],
      };
      if (execStage.scopeKind === 'fresh_incremental') {
        const freshIds = forceRun
          ? (liveBp?.freshIncrementalIds ?? [])
          : (liveBp?.settledFreshIds ?? liveBp?.freshIncrementalIds ?? []);
        targets = freshIds.length > 0
          ? selectLearningTargets(stateDb, indexDb, { ...selectArgs, corpusIds: freshIds })
          : [];
      } else {
        targets = selectLearningTargets(stateDb, indexDb, selectArgs);
      }
    } else {
      targets = selectLearningTargets(stateDb, indexDb, { mode: execStage.mode, targetCount: targetCap });
    }
    if (targets.length === 0) {
      recordOutcome({ reason: 'category_exhausted', nextCheckAt: evalRes.nextScheduledAt ?? null, status: 'skipped' });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: execStage.mode,
        targetCount: 0,
        reason: 'category_exhausted',
        stages: evalRes.stages,
        counts: evalRes.counts,
        note: '当前无可执行目标。',
      };
    }

    const includeMemCtx = policy.dreaming?.includeMemoryContext !== false;
    const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
    const taskId = sched.createTask({
      mode: execStage.mode,
      origin: 'dream',
      profileId: firstProfile.id,
      modelVersion: firstProfile.model ?? null,
      includeMemoryContext: includeMemCtx,
      atomicClaim: true,
      targets: targets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
    });
    if (!taskId) {
      recordOutcome({ reason: 'already_claimed', status: 'skipped' });
      releaseLease();
      return {
        started: false,
        taskId: null,
        mode: execStage.mode,
        targetCount: 0,
        reason: 'already_claimed',
        stages: evalRes.stages,
        counts: evalRes.counts,
        note: '候选目标已被其他运行中任务领取，跳过重复启动。',
      };
    }

    const claimedSet = new Set(
      stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(taskId).map((r) => r.target_id),
    );
    const claimedTargets = targets.filter((t) => claimedSet.has(t.corpusId));

    const ctx = getDashCtx(root);
    const tracker = {
      id: taskId,
      taskId,
      mode: execStage.mode,
      origin: 'dream',
      profileId: firstProfile.id,
      status: 'running',
      startedAt: Date.now(),
      targetCount: claimedTargets.length,
      completedCount: 0,
      cancelled: false,
    };
    ctx.learningTasks.set(taskId, tracker);

    recordOutcome({
      reason: evalRes.trigger ?? (forceRun ? 'manual' : 'ready'),
      trigger: evalRes.trigger ?? (forceRun ? 'manual' : null),
      taskId,
      mode: execStage.mode,
      status: 'running',
    });

    const runChain = async () => {
      let lastTaskId = taskId;
      let lastMode = execStage.mode;
      let chainedTaskId = null;
      let chainedTargetCount = 0;
      try {
        await runBackgroundLearningTask({
          root,
          stateDb,
          indexDb,
          profile: firstProfile,
          mode: execStage.mode,
          targets: claimedTargets,
          taskId,
          origin: 'dream',
          includeMemoryContext: includeMemCtx,
          host,
          runtimeDir,
          deps,
        });

        let firstRow = null;
        try {
          firstRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(taskId);
        } catch {
          return { lastTaskId, lastMode, chainedTaskId, chainedTargetCount, status: tracker.status, lastError: tracker.lastError ?? null };
        }

        // Single-stage Dreaming chaining: after classification succeeds, immediately run formal_learning (or sovereign_synthesis if configured and no standard items remain)
        if (
          execStage.mode === 'classification' &&
          !tracker.cancelled &&
          (firstRow?.status === 'completed' || firstRow?.status === 'partial')
        ) {
          const livePolicy = loadPolicy(root, { host, runtimeDir });
          const holdsNow = stateDb.prepare("SELECT COUNT(*) AS c FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'").get().c;
          if (!livePolicy.learning?.paused && holdsNow === 0) {
            const postBp = evaluateHistoricalBacklogPlan(stateDb, indexDb, livePolicy, { now: Date.now() });
            const chainFormalProfId = resolveRoleModelConfig(livePolicy, 'formalLearning')?.profile || livePolicy.dreaming?.profile || 'ds';
            const formalProfile = loadProviderProfile(root, chainFormalProfId, { host, runtimeDir });
            let formalTargets = [];
            if (formalProfile) {
              const chainDeferredExcludes = forceRun ? [] : (postBp.deferredActiveSessionIds ?? []);
              const chainExcludes = [...(postBp.activeFrozenIds ?? []), ...chainDeferredExcludes];
              if (postBp.needsHistoricalPrelearning || postBp.activeHistoricalRun) {
                const chainFreshIds = forceRun
                  ? (postBp.freshIncrementalIds ?? [])
                  : (postBp.settledFreshIds ?? postBp.freshIncrementalIds ?? []);
                formalTargets = chainFreshIds.length > 0
                  ? selectLearningTargets(stateDb, indexDb, {
                    mode: 'formal_learning',
                    targetCount: maxMaterials,
                    corpusIds: chainFreshIds,
                    excludeCorpusIds: chainExcludes,
                  })
                  : [];
              } else {
                formalTargets = selectLearningTargets(stateDb, indexDb, {
                  mode: 'formal_learning',
                  targetCount: maxMaterials,
                  excludeCorpusIds: chainExcludes,
                });
              }
            }
            let chainMode = null;
            let chainProfile = null;
            let chainTargets = [];
            if (formalTargets.length > 0) {
              chainMode = 'formal_learning';
              chainProfile = formalProfile;
              chainTargets = formalTargets;
            } else if (livePolicy.dreaming?.sovereignProfile) {
              const sovProfile = loadProviderProfile(root, livePolicy.dreaming.sovereignProfile, { host, runtimeDir });
              const sovTargets = sovProfile
                ? selectLearningTargets(stateDb, indexDb, { mode: 'sovereign_synthesis', targetCount: maxMaterials })
                : [];
              if (sovTargets.length > 0) {
                chainMode = 'sovereign_synthesis';
                chainProfile = sovProfile;
                chainTargets = sovTargets;
              }
            }
            if (chainMode && chainProfile && chainTargets.length > 0) {
              const nextTaskId = sched.createTask({
                mode: chainMode,
                origin: 'dream',
                profileId: chainProfile.id,
                modelVersion: chainProfile.model ?? null,
                includeMemoryContext: livePolicy.dreaming?.includeMemoryContext !== false,
                atomicClaim: true,
                targets: chainTargets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
              });
              if (nextTaskId) {
                const nextClaimedSet = new Set(
                  stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(nextTaskId).map((r) => r.target_id),
                );
                const nextClaimedTargets = chainTargets.filter((t) => nextClaimedSet.has(t.corpusId));
                const nextTracker = {
                  id: nextTaskId,
                  taskId: nextTaskId,
                  mode: chainMode,
                  origin: 'dream',
                  profileId: chainProfile.id,
                  status: 'running',
                  startedAt: Date.now(),
                  targetCount: nextClaimedTargets.length,
                  completedCount: 0,
                  cancelled: false,
                };
                ctx.learningTasks.set(nextTaskId, nextTracker);
                chainedTaskId = nextTaskId;
                chainedTargetCount = nextClaimedTargets.length;
                lastTaskId = nextTaskId;
                lastMode = chainMode;
                await runBackgroundLearningTask({
                  root,
                  stateDb,
                  indexDb,
                  profile: chainProfile,
                  mode: chainMode,
                  targets: nextClaimedTargets,
                  taskId: nextTaskId,
                  origin: 'dream',
                  includeMemoryContext: livePolicy.dreaming?.includeMemoryContext !== false,
                  host,
                  runtimeDir,
                  deps,
                });
              }
            }
          }
        }

        let finalRow = null;
        let nextCheckAt = null;
        try {
          finalRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(lastTaskId);
          const postEval = evaluateDreamingSchedule({ root, stateDb, indexDb, idleMs: null, host, runtimeDir });
          nextCheckAt = postEval.nextEligibleAt ?? postEval.nextScheduledAt ?? null;
          recordOutcome({
            reason: evalRes.trigger ?? (forceRun ? 'manual' : 'executed'),
            trigger: evalRes.trigger ?? (forceRun ? 'manual' : null),
            taskId: lastTaskId,
            mode: lastMode,
            chainedTaskId,
            status: finalRow?.status ?? 'completed',
            nextCheckAt,
          });
        } catch {}
        return {
          lastTaskId,
          lastMode,
          chainedTaskId,
          chainedTargetCount,
          status: finalRow?.status ?? tracker.status,
          lastError: finalRow?.last_error ?? null,
        };
      } finally {
        releaseLease();
      }
    };

    const chainPromise = runChain();
    if (wait) {
      const done = await chainPromise;
      return {
        started: true,
        taskId,
        chainedTaskId: done.chainedTaskId,
        mode: execStage.mode,
        finalMode: done.lastMode,
        targetCount: claimedTargets.length,
        chainedTargetCount: done.chainedTargetCount,
        status: done.status,
        lastError: done.lastError,
        reason: 'executed',
        trigger: evalRes.trigger ?? (forceRun ? 'manual' : null),
        stages: evalRes.stages,
        counts: evalRes.counts,
        ...(collectionSummary ? { collection: collectionSummary } : {}),
      };
    }

    chainPromise.catch(() => {});
    const chainHint = execStage.mode === 'classification' ? '，完成后将自动接续正式学习' : '';
    return {
      started: true,
      taskId,
      mode: execStage.mode,
      targetCount: claimedTargets.length,
      reason: 'started',
      trigger: evalRes.trigger ?? (forceRun ? 'manual' : null),
      stages: evalRes.stages,
      counts: evalRes.counts,
      ...(collectionSummary ? { collection: collectionSummary } : {}),
      note: `已启动自动学习任务 ${taskId}（${execStage.mode}，${claimedTargets.length} 条目标${chainHint}）。`,
    };
  } catch (err) {
    releaseLease();
    throw err;
  }
}

export async function handleLearningAction(name, args, { root, stateDb, indexDb, host, runtimeDir, deps = {} }) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const ctx = getDashCtx(root);

  switch (name) {
    case 'ym_v2_corpus': {
      if (args.corpusId) {
        const recRow = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(args.corpusId);
        if (!recRow) throw new Error(`找不到语料 ${args.corpusId}。`);
        const raw = readCorpusJsonAt(root, recRow);
        const prog = stateDb.prepare('SELECT * FROM corpus_progress WHERE corpus_id = ?').get(args.corpusId);
        const maxChars = Math.max(500, Math.min(40_000, Number(args.maxChars) || 24_000));
        const allMsgs = raw?.messages ?? [];
        const fullText = allMsgs.map((m, i) => `[${i}] ${m.role}(${m.kind || 'text'}): ${m.content}`).join('\n\n');
        let usedChars = 0;
        const shownMsgs = [];
        for (const m of allMsgs) {
          const txt = String(m.content ?? '');
          if (usedChars + txt.length > maxChars && shownMsgs.length > 0) break;
          const remaining = Math.max(200, maxChars - usedChars);
          shownMsgs.push({ ...m, content: txt.slice(0, remaining) });
          usedChars += Math.min(txt.length, remaining);
        }
        return {
          corpusDetail: {
            corpusId: recRow.corpus_id,
            platform: recRow.platform,
            projectKey: prog?.project_key ?? recRow.project_key,
            projectName: recRow.project_name || recRow.project_key,
            turnKind: recRow.turn_kind,
            categoryId: prog?.category_id ?? null,
            tags: parseJsonSafe(prog?.tags_json, []),
            valueLevel: prog?.value_level ?? null,
            learnStatus: prog?.learn_status ?? 'pending',
            lastError: prog?.last_error ?? null,
            completedAt: recRow.completed_at ? new Date(recRow.completed_at).toISOString() : null,
            totalMessages: allMsgs.length,
            messages: shownMsgs,
            content: fullText.slice(0, maxChars),
            shownChars: Math.min(fullText.length, maxChars),
            truncated: fullText.length > maxChars,
            totalChars: fullText.length,
          },
        };
      }

      const joined = loadCorpusJoined(stateDb, indexDb);
      const q = String(args.query ?? '').trim().toLowerCase();
      const filtered = joined.filter((item) => {
        if (args.projectKey && item.projectKey !== args.projectKey) return false;
        if (args.categoryId && item.categoryId !== args.categoryId) return false;
        if (args.source && item.platform !== args.source) return false;
        if (args.status && args.status !== 'all') {
          if (args.status === 'ready_to_prelearn') {
            if (!item.needsPrelearning) return false;
          } else if (args.status === 'prelearned') {
            if (!item.prelearned) return false;
          } else if (item.status !== args.status) {
            return false;
          }
        }
        if (q) {
          const hay = `${item.corpusId} ${item.projectName} ${item.categoryId ?? ''} ${item.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const page = pageOf(filtered, args.offset ?? 0, args.limit ?? 20);
      // Enrich visible page items with real first-user-message preview text (at most 20 file reads!)
      const enrichedItems = page.items.map((it) => {
        const raw = readCorpusJsonAt(root, { part_rel_path: it.partRelPath, byte_offset: it.byteOffset, byte_length: it.byteLength });
        const firstUser = (raw?.messages ?? []).find((m) => m.role === 'user' && m.content)?.content || raw?.messages?.[0]?.content || '';
        const cleanPreview = String(firstUser).replace(/\s+/g, ' ').trim().slice(0, 140);
        return { ...it, previewText: cleanPreview || it.previewText };
      });
      const projMap = new Map();
      for (const it of joined) {
        if (!projMap.has(it.projectKey)) projMap.set(it.projectKey, { projectKey: it.projectKey, label: it.projectLabel, total: 0 });
        projMap.get(it.projectKey).total++;
      }
      const custom = Array.isArray(policy.learning?.categories) ? policy.learning.categories : [];
      const categories = [
        ...VALID_TARGET_ZONES.map((id) => ({ id, name: id, enabled: true })),
        ...custom.filter((c) => !VALID_TARGET_ZONES.includes(c.id)),
      ];
      return {
        corpus: {
          ...page,
          items: enrichedItems,
          categories,
          projects: [...projMap.values()].sort((a, b) => b.total - a.total),
        },
      };
    }

    case 'ym_v2_categories': {
      const custom = Array.isArray(policy.learning?.categories) ? [...policy.learning.categories] : [];
      const countsRows = stateDb.prepare('SELECT category_id, COUNT(*) AS c FROM corpus_progress GROUP BY category_id').all();
      const countMap = Object.fromEntries(countsRows.map((r) => [r.category_id || 'general', r.c]));

      if (args.action === 'list') {
        const list = [
          ...VALID_TARGET_ZONES.map((id) => ({ id, name: id, description: '', enabled: true, builtIn: true, count: countMap[id] ?? 0 })),
          ...custom.filter((c) => !VALID_TARGET_ZONES.includes(c.id)).map((c) => ({ ...c, count: countMap[c.id] ?? 0 })),
        ].filter((c) => args.includeDisabled || c.enabled !== false);
        const tagRows = stateDb.prepare("SELECT tags_json FROM corpus_progress WHERE tags_json IS NOT NULL AND tags_json != '[]' LIMIT 2000").all();
        const tagSet = new Set();
        for (const tr of tagRows) {
          for (const t of parseJsonSafe(tr.tags_json, [])) {
            if (typeof t === 'string' && t.trim()) tagSet.add(t.trim());
          }
        }
        return { categories: list, tags: [...tagSet].sort() };
      }
      if (args.action === 'create') {
        const id = String(args.id ?? '').trim();
        if (!id) throw new Error('创建类别需要提供 id。');
        if (!custom.some((c) => c.id === id) && !VALID_TARGET_ZONES.includes(id)) {
          custom.push({ id, name: args.name || id, description: args.description || '', enabled: true });
          savePolicy(root, { learning: { categories: custom } }, { host, runtimeDir });
        }
        return { category: custom.find((c) => c.id === id) ?? { id, name: id, enabled: true } };
      }
      if (['rename', 'disable', 'enable'].includes(args.action)) {
        const id = String(args.id ?? '').trim();
        let entry = custom.find((c) => c.id === id);
        if (!entry) {
          entry = { id, name: id, description: '', enabled: true };
          custom.push(entry);
        }
        if (args.action === 'rename') {
          if (args.name) entry.name = String(args.name).trim();
          if (args.description !== undefined) entry.description = String(args.description).trim();
        }
        if (args.action === 'disable') entry.enabled = false;
        if (args.action === 'enable') entry.enabled = true;
        savePolicy(root, { learning: { categories: custom } }, { host, runtimeDir });
        return { category: entry };
      }
      throw new Error(`未知类别操作：${args.action}`);
    }

    case 'ym_v2_classify': {
      const now = Date.now();
      if (args.action === 'get_config') {
        return {
          config: {
            profileId: policy.learning?.classifierProfileId ?? policy.dreaming?.profile ?? 'ds',
            batchSize: policy.learning?.classifierBatchSize ?? 10,
          },
        };
      }
      if (args.action === 'set_config') {
        const next = savePolicy(root, { learning: { classifierProfileId: args.profile || '' } }, { host, runtimeDir });
        return { config: { profileId: next.learning?.classifierProfileId ?? '', batchSize: next.learning?.classifierBatchSize ?? 10 } };
      }
      if (args.action === 'list_failures') {
        const rows = stateDb.prepare("SELECT * FROM corpus_progress WHERE last_error LIKE 'CLASSIFIER_%' ORDER BY updated_at DESC LIMIT 100").all();
        return {
          failures: rows.map((r) => ({
            corpusId: r.corpus_id,
            projectKey: r.project_key,
            projectLabel: r.project_key || '未归属项目',
            previewText: `语料 ${r.corpus_id.slice(0, 12)}`,
            error: r.last_error,
            lastError: r.last_error,
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
          })),
        };
      }
      if (args.action === 'set') {
        const cat = String(args.category ?? 'general').trim();
        const val = args.value ?? 'normal';
        const tags = Array.isArray(args.tags) ? args.tags : [];
        const learnStatus = val === 'skip' ? 'skipped' : 'pending';
        stateDb.prepare(`
          UPDATE corpus_progress
          SET category_id = ?, tags_json = ?, value_level = ?, classified_hash = content_hash,
              classified_at = ?, learn_status = ?, last_error = NULL, updated_at = ?
          WHERE corpus_id = ?
        `).run(cat, JSON.stringify(tags), val, now, learnStatus, now, args.corpusId);
        return { ok: true, corpusId: args.corpusId, category: cat, value: val };
      }
      if (args.action === 'skip') {
        const ids = Array.isArray(args.corpusIds) ? args.corpusIds : args.corpusId ? [args.corpusId] : [];
        for (const id of ids) {
          stateDb.prepare("UPDATE corpus_progress SET value_level = 'skip', learn_status = 'skipped', triage_reason = ?, classified_hash = content_hash, updated_at = ? WHERE corpus_id = ?")
            .run(args.reason ?? 'manual_skip', now, id);
        }
        return { skipped: ids.length };
      }
      if (args.action === 'restore') {
        const ids = Array.isArray(args.corpusIds) ? args.corpusIds : args.corpusId ? [args.corpusId] : [];
        for (const id of ids) {
          stateDb.prepare("UPDATE corpus_progress SET value_level = 'normal', learn_status = 'pending', last_error = NULL, updated_at = ? WHERE corpus_id = ?")
            .run(now, id);
        }
        return { restored: ids.length };
      }
      if (args.action === 'triage') {
        const triageRuleVer = args.triageRuleVer ?? policy.learning?.triageRuleVer ?? 3;
        const customNoisePatterns = policy.learning?.customNoisePatterns ?? [];
        const joined = loadCorpusJoined(stateDb, indexDb).filter((x) => x.status === 'unclassified');
        let skippedCount = 0;
        let coldArchiveCount = 0;
        let contextOnlyCount = 0;
        let needsContextCount = 0;
        for (const item of joined) {
          const raw = readCorpusJsonAt(root, { part_rel_path: item.partRelPath, byte_offset: item.byteOffset, byte_length: item.byteLength });
          if (!raw) continue;
          const tr = triageCorpusRecord(raw, { triageRuleVer, customNoisePatterns });
          if (tr.needsSessionContext) needsContextCount++;
          if (tr.decision === 'cold_archive') {
            coldArchiveCount++;
            if (args.apply) {
              stateDb.prepare(`
                UPDATE corpus_progress
                SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                    value_level = 'cold_archive', sensitivity = 'standard', learn_status = 'skipped',
                    classified_hash = content_hash, classified_at = ?, updated_at = ?
                WHERE corpus_id = ?
              `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
            }
          } else if (tr.decision === 'skip') {
            skippedCount++;
            if (args.apply) {
              stateDb.prepare(`
                UPDATE corpus_progress
                SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                    value_level = 'skip', learn_status = 'skipped', classified_hash = content_hash,
                    classified_at = ?, updated_at = ?
                WHERE corpus_id = ?
              `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
            }
          } else if (tr.decision === 'context_only' && !tr.canGenerateNegativeFeedback) {
            contextOnlyCount++;
            if (args.apply) {
              stateDb.prepare(`
                UPDATE corpus_progress
                SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                    value_level = 'skip', learn_status = 'skipped', classified_hash = content_hash,
                    classified_at = ?, updated_at = ?
                WHERE corpus_id = ?
              `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
            }
          }
        }
        return { triage: { scanned: joined.length, skipped: skippedCount, coldArchive: coldArchiveCount, contextOnly: contextOnlyCount, needsSessionContext: needsContextCount, triageRuleVer, applied: Boolean(args.apply) } };
      }
      if (args.action === 'run') {
        if (policy.learning?.paused) return { stopReason: 'paused', classificationTask: { targetCount: 0 } };
        const profileId = args.profile || policy.learning?.classifierProfileId || policy.dreaming?.profile || 'ds';
        const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
        if (!profile) throw new Error(`找不到模型档案 ${profileId}。`);
        const targets = selectLearningTargets(stateDb, indexDb, { ...args, mode: 'classification', count: args.count ?? 20 });
        if (targets.length === 0) return { stopReason: 'no_material', classificationTask: { targetCount: 0 } };
        const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
        const taskId = sched.createTask({ mode: 'classification', origin: 'manual', profileId, modelVersion: profile.model ?? null, targets: targets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })) });
        const tracker = { id: taskId, taskId, mode: 'classification', profileId, status: 'running', startedAt: Date.now(), targetCount: targets.length, completedCount: 0 };
        ctx.learningTasks.set(taskId, tracker);
        runBackgroundLearningTask({ root, stateDb, indexDb, profile, mode: 'classification', targets, taskId, host, runtimeDir, deps }).catch(() => {});
        return { classificationTask: tracker };
      }
      throw new Error(`未知分类操作：${args.action}`);
    }

    case 'ym_v2_sessions': {
      const now = Date.now();
      if (args.action === 'list') {
        const rows = stateDb.prepare('SELECT * FROM learning_sessions ORDER BY updated_at DESC LIMIT 60').all();
        const filtered = rows.filter((r) => (!args.categoryId || r.category_id === args.categoryId) && (!args.projectKey || r.project_key === args.projectKey));
        const conversations = filtered.map((r) => {
          const segCount = stateDb.prepare('SELECT COUNT(*) AS c FROM conversation_segments WHERE conv_id = ?').get(r.conv_id).c;
          const activeSeg = stateDb.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(r.active_seg_id);
          const turns = parseJsonSafe(activeSeg?.committed_turns_json, []);
          const access = parseJsonSafe(r.access_state_json, {});
          return {
            convId: r.conv_id,
            namespace: r.namespace,
            projectKey: r.project_key,
            categoryId: r.category_id,
            title: `${r.project_key || 'global'} · ${r.category_id || r.namespace}`,
            status: r.status,
            allowAutoLearning: access.allowAutoLearning !== false,
            activeTurnsCount: turns.length,
            learnedCorpusCount: turns.length,
            activePromptTokens: r.token_watermark ?? 0,
            segmentCount: segCount,
            hasCheckpoint: Boolean(activeSeg?.pec_summary_json),
            topics: parseJsonSafe(r.topics_json, []),
            updatedAt: r.updated_at,
          };
        });
        return { conversations };
      }
      if (args.action === 'detail') {
        const row = stateDb.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(args.convId);
        if (!row) throw new Error(`找不到学习会话 ${args.convId}。`);
        const activeSeg = stateDb.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(row.active_seg_id);
        const turns = parseJsonSafe(activeSeg?.committed_turns_json, []);
        return {
          detail: {
            convId: row.conv_id,
            namespace: row.namespace,
            projectKey: row.project_key,
            categoryId: row.category_id,
            status: row.status,
            topics: parseJsonSafe(row.topics_json, []),
            activePromptTokens: row.token_watermark ?? 0,
            latestCheckpoint: parseJsonSafe(activeSeg?.pec_summary_json, null),
            activeSegment: activeSeg ? {
              segId: activeSeg.seg_id,
              ordinal: activeSeg.ordinal,
              turnsCount: turns.length,
              activePromptTokens: row.token_watermark ?? 0,
              recentTurns: turns.slice(-6),
            } : null,
          },
        };
      }
      if (args.action === 'create') {
        const sessMgr = new LearningSessionManager({ root, stateDb, host, runtimeDir });
        const created = sessMgr.selectOrCreateSession({
          namespace: 'formal',
          projectKey: args.projectKey || 'unassigned',
          categoryId: args.categoryId || 'general',
          topicText: (args.topicKeywords ?? []).join(' ') || args.title || '',
          now,
        });
        return { conversation: { convId: created.session.conv_id, status: created.session.status } };
      }
      if (['pause', 'resume', 'archive'].includes(args.action)) {
        const nextStatus = args.action === 'pause' ? 'paused' : args.action === 'resume' ? 'active' : 'archived';
        stateDb.prepare('UPDATE learning_sessions SET status = ?, updated_at = ? WHERE conv_id = ?').run(nextStatus, now, args.convId);
        return { conversation: { convId: args.convId, status: nextStatus } };
      }
      if (args.action === 'set_auto') {
        const row = stateDb.prepare('SELECT access_state_json FROM learning_sessions WHERE conv_id = ?').get(args.convId);
        const access = { ...parseJsonSafe(row?.access_state_json, {}), allowAutoLearning: Boolean(args.allowAutoLearning) };
        stateDb.prepare('UPDATE learning_sessions SET access_state_json = ?, updated_at = ? WHERE conv_id = ?').run(JSON.stringify(access), now, args.convId);
        return { conversation: { convId: args.convId, allowAutoLearning: Boolean(args.allowAutoLearning) } };
      }
      throw new Error(`未知会话操作：${args.action}`);
    }

    case 'ym_v2_conflicts': {
      if (args.action === 'list') {
        const st = args.status ?? 'open';
        const rows = st === 'all'
          ? indexDb.prepare('SELECT * FROM review_cases ORDER BY created_at DESC LIMIT 100').all()
          : st === 'resolved'
            ? indexDb.prepare("SELECT * FROM review_cases WHERE status IN ('resolved', 'dismissed') ORDER BY created_at DESC LIMIT 100").all()
            : st === 'open'
              ? indexDb.prepare("SELECT * FROM review_cases WHERE status IN ('open', 'pending_final', 'awaiting_user') ORDER BY created_at DESC LIMIT 100").all()
              : indexDb.prepare('SELECT * FROM review_cases WHERE status = ? ORDER BY created_at DESC LIMIT 100').all(st);
        const conflicts = rows.map((r) => {
          const entry = indexDb.prepare("SELECT title, publication FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(r.id);
          return {
            conflictId: r.review_id,
            id: r.id,
            action: r.flag_type === 'version_conflict' ? 'revise' : 'review_flag',
            reason: r.flag_type || 'version_conflict',
            existingVersion: r.existing_version,
            existingTitle: entry?.title ?? r.id,
            proposedTitle: null,
            proposedContent: null,
            claimId: r.claim_id,
            flagType: r.flag_type,
            escalationKind: r.escalation_kind ?? r.flag_type,
            caseVersion: Number(r.case_version ?? 1),
            sixElements: parseJsonSafe(r.six_elements_json, null),
            targetIds: parseJsonSafe(r.target_ids_json, r.id ? [r.id] : []),
            proposedOps: parseJsonSafe(r.proposed_ops_json, []),
            dependencyImpact: parseJsonSafe(r.dependency_impact_json, null),
            evidence: r.evidence,
            direction: r.direction,
            status: r.status,
            resolution: r.resolution ?? (r.status === 'resolved' ? 'keep_verified' : r.status === 'dismissed' ? 'discard_conflict' : null),
            resolutionReason: r.resolution_reason ?? '',
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
            resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
          };
        });
        return { conflicts };
      }
      if (args.action === 'resolve') {
        const cid = String(args.conflictId ?? '').trim();
        const resolvedAt = Date.now();
        const resolution = args.resolution ?? 'keep_verified';
        const reason = String(args.reason ?? '');
        const existing = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(cid);
        if (existing && ['pending_final', 'awaiting_user'].includes(existing.status)) {
          const outcomeMap = {
            keep_verified: 'uphold_original',
            discard_conflict: 'uphold_original',
            uphold_original: 'uphold_original',
            narrow_conditions: 'narrow_conditions',
            correct_objective: 'correct_objective',
            apply_proposed: 'correct_objective',
          };
          const mappedOutcome = outcomeMap[resolution] ?? 'uphold_original';
          let appliedOpIds = [];
          let operations = [];
          if (mappedOutcome === 'narrow_conditions' || mappedOutcome === 'correct_objective') {
            if (Array.isArray(args.operations) && args.operations.length > 0) {
              operations = args.operations.map((op, i) => ({
                ...op,
                opId: String(op?.opId || `user-op-${i}`),
                id: op?.id || existing.id,
              }));
              appliedOpIds = operations.map((o) => o.opId);
            } else if (typeof args.editedContent === 'string' && args.editedContent.trim()) {
              operations = [{
                opId: 'user-edit-0',
                action: 'revise',
                id: existing.id,
                content: args.editedContent,
                ...(Array.isArray(args.applicability) ? { applicability: args.applicability } : {}),
              }];
              appliedOpIds = ['user-edit-0'];
            } else if (Array.isArray(args.applicability) && args.applicability.length > 0) {
              operations = [{
                opId: 'user-narrow-0',
                action: 'revise',
                id: existing.id,
                applicability: args.applicability,
              }];
              appliedOpIds = ['user-narrow-0'];
            } else {
              const rawProps = parseJsonSafe(existing.proposed_ops_json, []);
              const selectedSet = Array.isArray(args.selectedOpIds) && args.selectedOpIds.length > 0
                ? new Set(args.selectedOpIds.map(String))
                : null;
              const prepared = (Array.isArray(rawProps) ? rawProps : [])
                .map((op, i) => ({
                  ...op,
                  opId: String(op?.opId || `proposed-${i}`),
                  action: op?.action || 'revise',
                  id: op?.id || existing.id,
                }))
                .filter((op) => !selectedSet || selectedSet.has(op.opId));
              if (prepared.length > 0) {
                operations = prepared;
                appliedOpIds = prepared.map((o) => o.opId);
              }
            }
          }
          const adj = adjudicateCases({
            root,
            stateDb,
            indexDb,
            requestId: `ui-ruling:${cid}:${resolvedAt}`,
            isUserRuling: true,
            adjudications: [{
              escalationId: cid,
              caseVersion: args.expectedCaseVersion ?? Number(existing.case_version ?? 1),
              outcome: mappedOutcome,
              appliedOpIds,
              evidenceSummary: reason || '面板用户裁决',
            }],
            operations,
            host,
            runtimeDir,
          });
          if (!adj.ok) {
            throw new Error(adj.message || adj.code || '裁决失败');
          }
          return { resolved: { ok: true, conflictId: cid, resolution: mappedOutcome, status: 'resolved', appliedOpIds, reason } };
        }
        const nextStatus = resolution === 'discard_conflict' ? 'dismissed' : 'resolved';
        const deviceId = getDeviceId(host);
        const feedbackId = `revres:${cid}`;
        const signature = sha256Canonical({ kind: 'review_resolution', reviewId: cid, status: nextStatus, resolution, reason });
        const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: resolvedAt });
        appendLedgerEvent(root, {
          schema: 'ym-ledger-event-v1',
          kind: 'review_resolution',
          eventId,
          feedbackId,
          parentEventIds: [],
          feedbackRevision: 1,
          boundCommitId: null,
          deviceId,
          reviewId: cid,
          id: existing?.id ?? '',
          existingVersion: existing?.existing_version ?? '',
          status: nextStatus,
          resolution,
          resolutionReason: reason,
          resolvedAt,
          signature,
          observedAt: resolvedAt,
        }, { host, runtimeDir });
        indexDb.prepare('UPDATE review_cases SET status = ?, resolution = ?, resolution_reason = ?, resolved_at = ? WHERE review_id = ?')
          .run(nextStatus, resolution, reason, resolvedAt, cid);
        return { resolved: { ok: true, conflictId: cid, resolution, status: nextStatus, reason } };
      }
      throw new Error(`未知冲突操作：${args.action}`);
    }

    case 'ym_v2_prelearn': {
      if (args.action === 'list_runs') {
        const runs = stateDb.prepare('SELECT * FROM preknowledge_runs ORDER BY created_at DESC LIMIT 30').all().map((r) => {
          const srcHashes = parseJsonSafe(r.source_hashes_json, {});
          const srcCount = Object.keys(srcHashes).length;
          const tgts = stateDb.prepare('SELECT status FROM learning_targets WHERE task_id = ?').all(r.task_id);
          const completed = tgts.filter((x) => x.status === 'completed').length;
          const candCount = indexDb.prepare('SELECT COUNT(*) AS c FROM entries WHERE space = ?').get(`pre:${r.task_id}`)?.c ?? 0;
          return {
            unified: true,
            runId: r.run_id,
            taskId: r.task_id,
            status: r.status,
            isActive: r.status === 'active' || r.status === 'completed',
            sourceCount: srcCount,
            totalCount: tgts.length || srcCount,
            completedCount: completed,
            candidateObjectsCount: candCount,
            retryCount: tgts.filter((x) => x.status === 'retry_wait').length,
            startedAt: r.created_at,
            endedAt: r.retired_at || r.created_at,
            createdAt: r.created_at,
            retiredAt: r.retired_at,
            purgedAt: r.purged_at,
          };
        });
        return { runs };
      }
      if (args.action === 'list_fragments') {
        const targetSpace = args.runId ? `pre:${args.runId}` : null;
        const rows = targetSpace
          ? indexDb.prepare("SELECT space, id, version, zone, title, purpose, event_at, timeline_module, knowledge_kind, basis_json, updated_at FROM entries WHERE space = ? AND publication = 'preknowledge' ORDER BY updated_at DESC LIMIT 100").all(targetSpace)
          : indexDb.prepare("SELECT space, id, version, zone, title, purpose, event_at, timeline_module, knowledge_kind, basis_json, updated_at FROM entries WHERE space LIKE 'pre:%' AND publication = 'preknowledge' ORDER BY updated_at DESC LIMIT 100").all();
        return {
          fragments: rows.map((r) => ({
            space: r.space,
            runId: String(r.space).replace(/^pre:/, ''),
            id: r.id,
            version: r.version,
            zone: r.zone ?? 'knowledge',
            title: r.title,
            purpose: r.purpose ?? '',
            eventAt: r.event_at ?? null,
            timelineModule: r.timeline_module ?? null,
            knowledgeKind: r.knowledge_kind ?? null,
            basis: parseJsonSafe(r.basis_json, []),
            updatedAt: r.updated_at,
          })),
        };
      }
      if (args.action === 'retire') {
        if (!args.confirmed) throw new Error('退役预学习运行需要 confirmed=true。');
        if (!args.runId) throw new Error('缺少 runId。');
        const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
        const retired = sched.retirePreknowledgeRunIfComplete(args.runId);
        return { retired };
      }
      if (args.action === 'preview') {
        const profileId = args.profile || resolveRoleModelConfig(policy, 'prelearning')?.profile || policy.dreaming?.profile || 'ds';
        const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
        const stageCfg = resolveStageModelConfig(profile ?? {}, 'prelearning', { policyStageConfig: policy.learning?.stageConfig });
        const paused = Boolean(policy.learning?.paused);
        const targets = selectLearningTargets(stateDb, indexDb, { ...args, mode: 'prelearning' });
        return {
          preview: {
            profile: profileId,
            mode: 'prelearning',
            includeMemoryContext: true,
            writeSpace: 'pre:<runId>',
            paused,
            stopReason: paused ? 'paused' : (targets.length === 0 ? 'category_exhausted' : null),
            targetCount: targets.length,
            stageConfig: stageCfg,
            targetPreviews: targets.slice(0, 20).map((t) => ({
              corpusId: t.corpusId,
              previewText: t.previewText,
              projectKey: t.projectKey,
              projectLabel: t.projectLabel,
              categoryId: t.categoryId,
              platform: t.platform,
            })),
          },
        };
      }
      if (args.action === 'start') {
        if (!args.confirmed) throw new Error('启动沙盒预学习需要 confirmed=true。');
        if (policy.learning?.paused) {
          return { stopReason: 'paused', task: null };
        }
        const profileId = args.profile || resolveRoleModelConfig(policy, 'prelearning')?.profile || policy.dreaming?.profile || 'ds';
        const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
        if (!profile) throw new Error(`找不到模型档案 ${profileId}。`);
        const targets = selectLearningTargets(stateDb, indexDb, { ...args, mode: 'prelearning' });
        if (targets.length === 0) {
          return { stopReason: 'category_exhausted', task: null };
        }
        const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
        const taskId = sched.createTask({
          mode: 'prelearning',
          origin: 'manual',
          profileId,
          modelVersion: profile.model ?? null,
          includeMemoryContext: true,
          atomicClaim: true,
          targets: targets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
        });
        if (!taskId) {
          return { stopReason: 'already_claimed', task: null };
        }
        const claimedSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(taskId).map((r) => r.target_id));
        const claimedTargets = targets.filter((t) => claimedSet.has(t.corpusId));
        const tracker = {
          id: taskId,
          taskId,
          runId: taskId,
          mode: 'prelearning',
          writeSpace: `pre:${taskId}`,
          includeMemoryContext: true,
          profileId,
          status: 'running',
          startedAt: Date.now(),
          targetCount: claimedTargets.length,
          completedCount: 0,
          cancelled: false,
        };
        ctx.learningTasks.set(taskId, tracker);
        runBackgroundLearningTask({
          root, stateDb, indexDb, profile, mode: 'prelearning', targets: claimedTargets, taskId,
          includeMemoryContext: true,
          host, runtimeDir, deps,
        }).catch(() => {});
        return { task: tracker };
      }
      throw new Error(`未知预学习操作：${args.action}`);
    }

    case 'ym_final_learning_pack': {
      if (args.action === 'list_packs') {
        return { packs: listFinalLearningPacks(stateDb) };
      }
      if (args.action === 'radar') {
        return { radar: scanVaultStructuralAnomalies(stateDb, indexDb) };
      }
      if (args.action === 'seed_baseline') {
        if (!args.confirmed) throw new Error('标定强模型学习基线需要 confirmed=true。');
        return { baseline: seedFinalLearningBaseline({ stateDb, indexDb }) };
      }
      if (args.action === 'check_schedule') {
        return {
          schedule: evaluateFinalLearningSchedule({
            root,
            stateDb,
            indexDb,
            policy,
            forceRun: Boolean(args.force),
            host,
            runtimeDir,
          }),
        };
      }
      if (args.action === 'run_auto') {
        if (!args.confirmed) throw new Error('启动强模型自动学习需要 confirmed=true。');
        const s2 = resolveStage2Backend(policy, { explicitProfileId: args.recipientProfile || null });
        if (!s2.autoDispatch || !s2.profileId) {
          return {
            ok: false,
            started: false,
            status: 'unavailable',
            reason: s2.reason || 'final_learning_unavailable',
            stage2Backend: s2.backend,
          };
        }
        const flProfile = loadProviderProfile(root, s2.profileId, { host, runtimeDir });
        if (!flProfile) {
          return {
            ok: false,
            started: false,
            status: 'unavailable',
            reason: 'profile_missing',
            profile: s2.profileId,
            stage2Backend: s2.backend,
          };
        }
        const runningFl = [...ctx.learningTasks.values()].find((t) => t && t.mode === 'final_learning' && t.status === 'running');
        if (runningFl) {
          return { ok: false, started: false, status: 'already_running', taskId: runningFl.taskId };
        }
        const sched = evaluateFinalLearningSchedule({
          root, stateDb, indexDb, policy, forceRun: Boolean(args.force), host, runtimeDir,
        });
        const effSubtask = args.subtask || sched.dueStage?.subtask || (policy.dreaming?.finalLearning?.periodicMode === 'scope_rotation' ? 'domain_distillation' : 'vault_atlas_synthesis');
        const effDomain = args.domain ?? (args.subtask ? null : (sched.dueStage?.domain ?? null));
        const effProject = args.project ?? (args.subtask ? null : (sched.dueStage?.project ?? null));
        const effRunId = args.runId ?? (args.subtask ? null : (sched.dueStage?.runId ?? null));
        const effMaxTargets = Number(args.maxTargets) || policy.dreaming?.finalLearning?.maxTargetsPerRun || 25;
        const callOpts = {
          root,
          stateDb,
          indexDb,
          profile: flProfile,
          subtask: effSubtask,
          domain: effDomain,
          project: effProject,
          entryIds: Array.isArray(args.entryIds) ? args.entryIds : null,
          runId: effRunId,
          since: args.since ?? null,
          until: args.until ?? null,
          maxTargets: effMaxTargets,
          force: Boolean(args.force),
          stageOverride: s2.stageOverride ?? null,
          origin: 'manual',
          policy,
          host,
          runtimeDir,
          deps,
        };
        if (args.wait === true) {
          const result = await runAutomaticFinalLearningStage(callOpts);
          return { ok: Boolean(result.ok), started: true, mode: 'final_learning', subtask: effSubtask, profile: flProfile.id, stage2Backend: s2.backend, result };
        }
        runAutomaticFinalLearningStage(callOpts).catch(() => {});
        return {
          ok: true,
          started: true,
          status: 'running',
          mode: 'final_learning',
          subtask: effSubtask,
          domain: effDomain,
          project: effProject,
          profile: flProfile.id,
          stage2Backend: s2.backend,
        };
      }
      const resolveFlRecipient = () => {
        const pid = args.recipientProfile || resolveRoleModelConfig(policy, 'finalLearning')?.profile || policy.dreaming?.sovereignProfile || null;
        return pid ? loadProviderProfile(root, pid, { host, runtimeDir }) : null;
      };
      if (args.action === 'read_evidence') {
        if (!args.packId) throw new Error('缺少 packId。');
        const recipientProfile = resolveFlRecipient();
        return recordPackDeliveredEvidence({
          root, stateDb, indexDb,
          packId: args.packId,
          items: Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [],
          recipientProfile,
          policy, host, runtimeDir,
        });
      }
      if (args.action === 'rematerialize_stale') {
        if (!args.escalationId) throw new Error('缺少 escalationId。');
        return rematerializeStaleCase({
          root, stateDb, indexDb,
          escalationId: args.escalationId,
          host, runtimeDir,
        });
      }
      if (args.action === 'export_pack') {
        const recipientProfile = resolveFlRecipient();
        const res = exportFinalLearningPack({
          root, stateDb, indexDb,
          subtask: args.subtask || 'adjudication',
          caseIds: Array.isArray(args.caseIds) ? args.caseIds : null,
          domain: args.domain ?? null,
          project: args.project ?? null,
          entryIds: Array.isArray(args.entryIds) ? args.entryIds : null,
          runId: args.runId ?? null,
          since: args.since ?? null,
          until: args.until ?? null,
          maxTargets: Number(args.maxTargets) || 40,
          force: Boolean(args.force),
          recipientProfile,
          policy, host, runtimeDir,
        });
        return res;
      }
      if (args.action === 'settle_pack') {
        if (!args.confirmed) throw new Error('结算最终学习任务包需要 confirmed=true。');
        if (!args.packId) throw new Error('缺少 packId。');
        const recipientProfile = resolveFlRecipient();
        const res = settleFinalLearningPack({
          root, stateDb, indexDb,
          packId: args.packId,
          requestId: args.requestId ?? null,
          submission: args.submissionJson,
          recipientProfile,
          allowPartial: Boolean(args.allowPartial),
          policy, host, runtimeDir,
        });
        return res;
      }
      throw new Error(`未知最终学习任务包操作：${args.action}`);
    }

    case 'ym_v2_stage4_pack': {
      const packMode = args.mode || 'sovereign_synthesis';
      const layout = resolveLayout(root, { host, runtimeDir });
      const plansDir = path.join(layout.runtimeDir, 'plans');
      if (args.action === 'export_pack') {
        const isMemoryMode = MEMORY_TARGET_MODES.has(packMode);
        const targets = isMemoryMode
          ? selectMemoryLearningTargets(root, indexDb, { mode: packMode, projectKey: args.projectKey, categoryId: args.categoryId, all: false, targetCount: 20, host, runtimeDir })
          : selectLearningTargets(stateDb, indexDb, { mode: packMode, projectKey: args.projectKey, categoryId: args.categoryId, targetCount: 20 });
        const packId = `s4pack-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const pack = {
          schema: 'ym-stage4-pack-v1',
          packId,
          mode: packMode,
          status: 'exported',
          createdAt: new Date().toISOString(),
          prompt: `请按 YM-memory ARCHITECTURE.md 第 ④ 级 ${packMode} 模式审阅以下 ${targets.length} 条目标，产出合法 target_results / operations / review_flags JSON 后调用 ym_v2_stage4_pack(action="settle_pack") 回填。`,
          targetCount: targets.length,
          targets: targets.map((t) => ({
            id: t.corpusId ?? t.entryId,
            version: t.contentHash ?? t.version,
            space: t.targetKind === 'memory' ? 'main' : 'corpus',
            projectKey: t.projectKey ?? null,
            title: t.title ?? t.previewText ?? t.corpusId,
            ...(t.targetKind === 'memory' ? { body: t.body ?? '' } : {}),
          })),
        };
        ensureDir(plansDir);
        const packPath = path.join(plansDir, `stage4-pack-${packId}.json`);
        writeJsonAtomic(packPath, pack);
        return { pack, packPath };
      }
      if (args.action === 'settle_pack') {
        if (!args.confirmed) throw new Error('回填阶段④任务包结果需要 confirmed=true。');
        const parsed = typeof args.submissionJson === 'string' ? JSON.parse(args.submissionJson) : args.submissionJson;
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.operations)) {
          throw new Error('submissionJson 必须包含合法的 target_results / operations / review_flags JSON 对象。');
        }
        const safePackId = args.packId ? String(args.packId).replace(/[^A-Za-z0-9._-]+/g, '_') : null;
        const packPath = safePackId ? path.join(plansDir, `stage4-pack-${safePackId}.json`) : null;
        const existingPack = packPath ? readJsonSafe(packPath, null) : null;
        let settledTargetsCount = 0;
        const nowTs = Date.now();
        if (existingPack && Array.isArray(existingPack.targets) && Array.isArray(parsed.target_results)) {
          const outcomeById = new Map();
          for (const tr of parsed.target_results) {
            if (tr && typeof tr.id === 'string' && ['contributed', 'no_change', 'insufficient_evidence'].includes(tr.outcome)) {
              outcomeById.set(tr.id, tr.outcome);
            }
          }
          for (const t of existingPack.targets) {
            if (t?.space === 'corpus' && t.id && t.version && outcomeById.has(t.id)) {
              const raw = outcomeById.get(t.id);
              const nextSt = raw === 'contributed' ? 'learned' : raw;
              const u = stateDb.prepare(
                'UPDATE corpus_progress SET learn_status = ?, learn_outcome = ?, learned_hash = ?, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE corpus_id = ? AND content_hash = ?',
              ).run(nextSt, nextSt, t.version, nowTs, t.id, t.version);
              if (u.changes > 0) settledTargetsCount += 1;
            }
          }
        }
        if (packPath && existingPack) {
          writeJsonAtomic(packPath, {
            ...existingPack,
            status: 'settled',
            settledAt: new Date(nowTs).toISOString(),
            settledTargetsCount,
            operationsCount: parsed.operations.length,
            reviewFlagsCount: Array.isArray(parsed.review_flags) ? parsed.review_flags.length : 0,
          });
        }
        return {
          settled: true,
          packId: args.packId ?? null,
          packPath,
          mode: existingPack?.mode ?? packMode,
          settledTargetsCount,
          operationsCount: parsed.operations.length,
          reviewFlagsCount: Array.isArray(parsed.review_flags) ? parsed.review_flags.length : 0,
        };
      }
      throw new Error(`未知阶段④任务包操作：${args.action}`);
    }

    case 'ym_v2_migrate': {
      const layout = resolveLayout(root, { host, runtimeDir });
      const ddl = verifyDdlCompleteness(stateDb, indexDb);
      const integrity = checkIndexIntegrity(indexDb, { root });
      return {
        migration: {
          carbonReady: ddl.ok && integrity.ok,
          stateTables: ddl.stateTableCount,
          indexTables: ddl.indexTableCount,
          frozenLegacyBackupExists: Boolean(statSafe(layout.frozenLegacyDir)?.isDirectory()),
          note: '当前仓库已完成 Carbon 0.12.0 双 SQLite 迁移；旧 .ym-learning 已只读冻结为 .ym-learning.frozen-pre-v1。',
        },
      };
    }

    case 'ym_learning_preview': {
      const mode = ['all', 'auto', 'backfill', 'incremental'].includes(args.mode) ? 'formal_learning' : (args.mode || 'formal_learning');
      const roleKeyForMode = mode === 'classification' ? 'classification' : mode === 'prelearning' ? 'prelearning' : 'formalLearning';
      const profileId = args.profile || resolveRoleModelConfig(policy, roleKeyForMode)?.profile || policy.dreaming?.profile || 'ds';
      const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
      const stageCfg = resolveStageModelConfig(profile ?? {}, mode, { policyStageConfig: policy.learning?.stageConfig });
      const paused = Boolean(policy.learning?.paused);

      if (mode === 'feedback_learning') {
        const fbRows = stateDb.prepare("SELECT * FROM feedback_jobs WHERE status = 'pending' ORDER BY updated_at ASC LIMIT 200").all();
        const cap = args.all ? fbRows.length : Math.max(1, Math.min(200, Number(args.targetCount ?? args.count) || 6));
        const slice = fbRows.slice(0, cap);
        return {
          preview: {
            profile: profileId,
            profileVersion: profile ? hashObject(profile) : null,
            mode,
            paused,
            stopReason: paused ? 'paused' : (slice.length === 0 ? 'category_exhausted' : null),
            targetCount: slice.length,
            stageConfig: stageCfg,
            planVersion: hashObject({ profileId, mode, ids: slice.map((r) => r.event_id) }),
            targetPreviews: [],
          },
        };
      }
      if (MEMORY_TARGET_MODES.has(mode)) {
        const isStage2Mem = STAGE2_LEARNING_MODES.includes(mode);
        const s2 = isStage2Mem ? resolveStage2Backend(policy, { explicitProfileId: args.profile || null }) : { autoDispatch: true, profileId, backend: null, reason: null };
        const isStrongConfigured = !isStage2Mem || s2.autoDispatch;
        const memTargets = selectMemoryLearningTargets(root, indexDb, { ...args, mode, host, runtimeDir });
        return {
          preview: {
            profile: s2.profileId ?? profileId,
            profileVersion: profile ? hashObject(profile) : null,
            mode,
            stage2Backend: s2.backend,
            paused,
            targetKind: 'memory',
            stopReason: paused ? 'paused' : (!isStrongConfigured ? (s2.reason || 'sovereign_profile_required') : (memTargets.length === 0 ? 'category_exhausted' : null)),
            targetCount: memTargets.length,
            stageConfig: stageCfg,
            planVersion: hashObject({ profileId, mode, ids: memTargets.map((t) => `${t.entryId}:${t.version}`) }),
            targetPreviews: memTargets.slice(0, 20).map((t) => ({
              corpusId: t.entryId,
              entryId: t.entryId,
              space: 'main',
              title: t.title,
              previewText: t.previewText,
              projectKey: t.projectKey,
              projectLabel: t.projectLabel,
              categoryId: t.categoryId,
              category: t.category,
              platform: 'memory',
            })),
          },
        };
      }

      if (args.drain === true) {
        const plan = buildDrainExecutionPlan(stateDb, indexDb, policy, args);
        return {
          preview: {
            profile: profileId,
            profileVersion: profile ? hashObject(profile) : null,
            mode: 'formal_learning',
            drain: true,
            usePrelearning: plan.willPrelearn,
            usePrelearningThreshold: plan.preThreshold,
            firstMode: plan.firstMode,
            paused,
            stopReason: paused ? 'paused' : (plan.totalDrain === 0 ? 'category_exhausted' : null),
            targetCount: plan.totalDrain,
            needsClassificationCount: plan.clsTargets.length,
            needsPrelearningCount: plan.preTargets.length,
            readyToLearnCount: plan.readyTargets.length,
            alreadyPrelearnedCount: plan.readyTargets.length - plan.preTargets.length,
            stageConfig: stageCfg,
            planVersion: hashObject({ profileId, drain: true, cls: plan.clsTargets.length, pre: plan.preTargets.length, ready: plan.readyTargets.length, willPrelearn: plan.willPrelearn, firstMode: plan.firstMode }),
            targetPreviews: [...plan.clsTargets.slice(0, 10), ...plan.readyTargets.slice(0, 10)].map((t) => ({
              corpusId: t.corpusId,
              previewText: t.previewText,
              projectKey: t.projectKey,
              projectName: t.projectName,
              projectLabel: t.projectLabel,
              categoryId: t.categoryId,
              category: t.category,
              platform: t.platform,
            })),
          },
        };
      }

      const targets = selectLearningTargets(stateDb, indexDb, { ...args, mode });
      const allReadyCount = 0;
      return {
        preview: {
          profile: profileId,
          profileVersion: profile ? hashObject(profile) : null,
          mode,
          paused,
          stopReason: paused ? 'paused' : (targets.length === 0 ? 'category_exhausted' : null),
          targetCount: targets.length,
          alreadyPrelearnedCount: allReadyCount,
          needsClassificationCount: 0,
          stageConfig: stageCfg,
          planVersion: hashObject({ profileId, mode, ids: targets.map((t) => t.corpusId) }),
          targetPreviews: targets.slice(0, 20).map((t) => ({
            corpusId: t.corpusId,
            previewText: t.previewText,
            projectKey: t.projectKey,
            projectName: t.projectName,
            projectLabel: t.projectLabel,
            categoryId: t.categoryId,
            category: t.category,
            platform: t.platform,
          })),
        },
      };
    }

    case 'ym_learning_start': {
      if (!args.confirmed) throw new Error('启动手动学习需要 confirmed=true。');
      if (policy.learning?.paused) {
        return { learning: { status: 'stopped', stopReason: 'paused', targetCount: 0, completedCount: 0 } };
      }
      const mode = ['all', 'auto', 'backfill', 'incremental'].includes(args.mode) ? 'formal_learning' : (args.mode || 'formal_learning');
      if (args.expectedMode && args.expectedMode !== args.mode && args.expectedMode !== mode) {
        return { learning: { status: 'stopped', stopReason: 'plan_changed', targetCount: 0, completedCount: 0 } };
      }
      const isStage2 = STAGE2_LEARNING_MODES.includes(mode);
      const s2Start = isStage2 ? resolveStage2Backend(policy, { explicitProfileId: args.profile || null }) : null;
      if (isStage2 && !s2Start.autoDispatch) {
        return { learning: { status: 'stopped', stopReason: s2Start.reason || 'sovereign_profile_required', stage2Backend: s2Start.backend, targetCount: 0, completedCount: 0 } };
      }
      const roleKeyStart = mode === 'classification' ? 'classification' : mode === 'prelearning' ? 'prelearning' : 'formalLearning';
      const profileId = isStage2
        ? s2Start.profileId
        : (args.profile || resolveRoleModelConfig(policy, roleKeyStart)?.profile || policy.dreaming?.profile || 'ds');
      const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
      if (!profile) throw new Error(`找不到模型档案 ${profileId}。`);
      if (mode === 'feedback_learning') {
        throw new Error(`模式 ${mode} 当前仅支持预览核对；请通过待办冲突/反例队列逐项处置，或使用阶段一 formal_learning / 阶段二强模型模式。`);
      }

      // Full-queue drain pipeline: full classification -> continuous formal_learning waves until empty / cancel / budget hit
      if (args.drain === true) {
        if (ctx.activeDrain && !ctx.activeDrain.done) {
          return { learning: { status: 'stopped', stopReason: 'drain_already_running', targetCount: 0, completedCount: 0 } };
        }
        const leaseMgr = new LeaseManager(stateDb, {
          deviceId: getDeviceId(host),
          writerEpoch: Number(policy.writerEpoch ?? 1),
        });
        const lease = leaseMgr.acquire('dreaming:auto', { ttlMs: 180_000 });
        if (!lease.acquired) {
          return { learning: { status: 'stopped', stopReason: 'already_running', targetCount: 0, completedCount: 0 } };
        }
        let leaseReleased = false;
        const heartbeat = setInterval(() => {
          try { leaseMgr.heartbeat('dreaming:auto', lease.ownerId, { ttlMs: 180_000 }); } catch {}
        }, 60_000);
        heartbeat.unref?.();
        const releaseDrainLease = () => {
          if (leaseReleased) return;
          leaseReleased = true;
          clearInterval(heartbeat);
          try { leaseMgr.release('dreaming:auto', lease.ownerId); } catch {}
        };

        try {
          try {
            reapOrphanedRunningTasks(stateDb, { ...collectLiveTaskIds(ctx), leaseAcquiredByCaller: true, now: Date.now() });
          } catch {}
          const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
          const plan = buildDrainExecutionPlan(stateDb, indexDb, policy, args);
          const waveSize = plan.waveSize;
          if (!plan.firstMode) {
            releaseDrainLease();
            return { learning: { status: 'stopped', stopReason: 'category_exhausted', targetCount: 0, completedCount: 0 } };
          }

          const preProfileId = args.profile || policy.models?.prelearning?.profile || profileId;
          const preProfile = preProfileId === profileId ? profile : (loadProviderProfile(root, preProfileId, { host, runtimeDir }) ?? profile);
          const firstMode = plan.firstMode;
          const firstTargets = plan.firstTargets;
          const firstProfileId = firstMode === 'prelearning' ? preProfile.id : profileId;
          const firstProfile = firstMode === 'prelearning' ? preProfile : profile;
          const firstRunId = firstMode === 'prelearning' ? `drain-pre-${Date.now()}-${crypto.randomBytes(3).toString('hex')}` : null;
          if (firstMode === 'prelearning') {
            const sourceHashes = Object.fromEntries(firstTargets.map((t) => [t.corpusId, t.contentHash]));
            sched.registerPreknowledgeRun({ runId: firstRunId, taskId: firstRunId, sourceHashes });
          }
          const firstTaskId = sched.createTask({
            mode: firstMode,
            runId: firstRunId,
            origin: 'drain',
            profileId: firstProfileId,
            modelVersion: firstProfile?.model ?? null,
            includeMemoryContext: firstMode === 'prelearning' ? true : (args.includeMemoryContext !== false),
            atomicClaim: true,
            targets: firstTargets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
          });
          if (!firstTaskId) {
            releaseDrainLease();
            return { learning: { status: 'stopped', stopReason: 'already_claimed', targetCount: 0, completedCount: 0 } };
          }
          const firstClaimedSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(firstTaskId).map((r) => r.target_id));
          const firstClaimed = firstTargets.filter((t) => firstClaimedSet.has(t.corpusId));
          const drainState = {
            drainId: `drain-${Date.now()}`,
            cancelled: false,
            done: false,
            phase: firstMode,
            wave: 1,
            waveSize,
            activeTaskId: firstTaskId,
            totalClassified: 0,
            totalPrelearned: 0,
            totalLearned: 0,
            stopReason: null,
            startedAt: Date.now(),
            promise: null,
          };
          ctx.activeDrain = drainState;

          const firstTracker = {
            id: firstTaskId,
            taskId: firstTaskId,
            ...(firstRunId ? { runId: firstRunId, writeSpace: `pre:${firstRunId}` } : {}),
            mode: firstMode,
            origin: 'drain',
            profileId: firstProfileId,
            status: 'running',
            startedAt: Date.now(),
            targetCount: firstClaimed.length,
            completedCount: 0,
            cancelled: false,
            drain: true,
            drainPhase: firstMode,
            drainWave: 1,
          };
          ctx.learningTasks.set(firstTaskId, firstTracker);

          const runDrainLoop = async () => {
            try {
              await runBackgroundLearningTask({
                root, stateDb, indexDb, profile: firstProfile, mode: firstMode, targets: firstClaimed,
                taskId: firstTaskId, runId: firstRunId, origin: 'drain',
                includeMemoryContext: firstMode === 'prelearning' ? true : (args.includeMemoryContext !== false),
                host, runtimeDir, deps,
              });
              const firstRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(firstTaskId);
              const firstDone = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(firstTaskId)?.c ?? 0;
              if (firstMode === 'classification') drainState.totalClassified += firstDone;
              else if (firstMode === 'prelearning') drainState.totalPrelearned += firstDone;
              else drainState.totalLearned += firstDone;

              if (drainState.cancelled || firstRow?.status === 'cancelled') {
                drainState.stopReason = 'cancelled';
                return;
              }
              if (['unconfirmed_hold', 'blocked'].includes(firstRow?.status) || firstRow?.last_error === 'BUDGET_EXCEEDED') {
                drainState.stopReason = firstRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : firstRow?.status;
                return;
              }
              if (firstRow?.status === 'failed' || firstDone === 0 || (firstMode === 'formal_learning' && firstRow?.status === 'partial')) {
                drainState.stopReason = firstRow?.status || 'stopped';
                return;
              }

              // Phase 2: Sandbox prelearning with shared runId (skipped if wave 1 already ran prelearning!)
              let drainPreRunId = firstMode === 'prelearning' ? firstRunId : null;
              if (firstMode !== 'prelearning' && plan.willPrelearn && !drainState.cancelled) {
                const liveDrainBp = args.usePrelearning === undefined
                  ? evaluateHistoricalBacklogPlan(stateDb, indexDb, loadPolicy(root, { host, runtimeDir }), {
                    projectKey: args.projectKey ?? null,
                    source: args.source ?? null,
                  })
                  : null;
                const preSelectIds = (args.usePrelearning === undefined && liveDrainBp?.needsHistoricalPrelearning)
                  ? liveDrainBp.historicalIds
                  : undefined;
                const preCandidates = (preSelectIds && preSelectIds.length === 0)
                  ? []
                  : selectLearningTargets(stateDb, indexDb, {
                    mode: 'prelearning',
                    all: true,
                    projectKey: args.projectKey,
                    source: args.source,
                    ...(preSelectIds ? { corpusIds: preSelectIds } : {}),
                  });
                if (preCandidates.length > 0) {
                  drainState.wave += 1;
                  drainState.phase = 'prelearning';
                  const runId2 = `drain-pre-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
                  sched.registerPreknowledgeRun({
                    runId: runId2,
                    taskId: runId2,
                    sourceHashes: Object.fromEntries(preCandidates.map((t) => [t.corpusId, t.contentHash])),
                  });
                  const preTaskId = sched.createTask({
                    mode: 'prelearning',
                    runId: runId2,
                    origin: 'drain',
                    profileId: preProfile.id,
                    modelVersion: preProfile.model ?? null,
                    includeMemoryContext: true,
                    atomicClaim: true,
                    targets: preCandidates.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
                  });
                  if (preTaskId) {
                    drainPreRunId = runId2;
                    const pSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(preTaskId).map((r) => r.target_id));
                    const pClaimed = preCandidates.filter((t) => pSet.has(t.corpusId));
                    drainState.activeTaskId = preTaskId;
                    ctx.learningTasks.set(preTaskId, {
                      id: preTaskId, taskId: preTaskId, runId: runId2, mode: 'prelearning', origin: 'drain', profileId: preProfile.id,
                      status: 'running', startedAt: Date.now(), targetCount: pClaimed.length, completedCount: 0,
                      cancelled: false, drain: true, drainPhase: 'prelearning', drainWave: drainState.wave,
                      writeSpace: `pre:${runId2}`, includeMemoryContext: true,
                    });
                    await runBackgroundLearningTask({
                      root, stateDb, indexDb, profile: preProfile, mode: 'prelearning', targets: pClaimed,
                      taskId: preTaskId, runId: runId2, origin: 'drain', includeMemoryContext: true,
                      host, runtimeDir, deps,
                    });
                    const pRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(preTaskId);
                    const pDone = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(preTaskId)?.c ?? 0;
                    drainState.totalPrelearned += pDone;
                    if (drainState.cancelled || pRow?.status === 'cancelled' || ['unconfirmed_hold', 'blocked', 'failed'].includes(pRow?.status) || pRow?.last_error === 'BUDGET_EXCEEDED') {
                      drainState.stopReason = pRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : (pRow?.status || 'stopped');
                      return;
                    }
                  }
                }
              }

              // Phase 3: Continuous formal_learning waves until queue empty / cancel / budget hit
              while (!drainState.cancelled) {
                const livePolicy = loadPolicy(root, { host, runtimeDir });
                if (livePolicy.learning?.paused) {
                  drainState.stopReason = 'paused';
                  break;
                }
                const waveTargets = selectLearningTargets(stateDb, indexDb, {
                  mode: 'formal_learning',
                  targetCount: drainState.waveSize,
                  projectKey: args.projectKey,
                  source: args.source,
                });
                if (waveTargets.length === 0) {
                  const moreCls = selectLearningTargets(stateDb, indexDb, { mode: 'classification', all: true, projectKey: args.projectKey, source: args.source });
                  if (moreCls.length === 0) {
                    drainState.stopReason = 'completed';
                    break;
                  }
                  drainState.wave += 1;
                  drainState.phase = 'classification';
                  const clsTaskId = sched.createTask({
                    mode: 'classification',
                    origin: 'drain',
                    profileId,
                    modelVersion: profile.model ?? null,
                    includeMemoryContext: args.includeMemoryContext !== false,
                    atomicClaim: true,
                    targets: moreCls.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
                  });
                  if (!clsTaskId) { drainState.stopReason = 'already_claimed'; break; }
                  const cSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(clsTaskId).map((r) => r.target_id));
                  const cClaimed = moreCls.filter((t) => cSet.has(t.corpusId));
                  drainState.activeTaskId = clsTaskId;
                  ctx.learningTasks.set(clsTaskId, {
                    id: clsTaskId, taskId: clsTaskId, mode: 'classification', origin: 'drain', profileId,
                    status: 'running', startedAt: Date.now(), targetCount: cClaimed.length, completedCount: 0,
                    cancelled: false, drain: true, drainPhase: 'classification', drainWave: drainState.wave,
                  });
                  await runBackgroundLearningTask({
                    root, stateDb, indexDb, profile, mode: 'classification', targets: cClaimed,
                    taskId: clsTaskId, origin: 'drain', includeMemoryContext: args.includeMemoryContext !== false,
                    host, runtimeDir, deps,
                  });
                  const cRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(clsTaskId);
                  const cDone = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(clsTaskId)?.c ?? 0;
                  drainState.totalClassified += cDone;
                  if (drainState.cancelled || cRow?.status === 'cancelled' || ['unconfirmed_hold', 'blocked', 'failed'].includes(cRow?.status) || cRow?.last_error === 'BUDGET_EXCEEDED' || cDone === 0) {
                    drainState.stopReason = cRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : (cRow?.status || 'stopped');
                    break;
                  }
                  if (plan.willPrelearn && !drainState.cancelled) {
                    const liveDrainBp2 = args.usePrelearning === undefined
                      ? evaluateHistoricalBacklogPlan(stateDb, indexDb, loadPolicy(root, { host, runtimeDir }), {
                        projectKey: args.projectKey ?? null,
                        source: args.source ?? null,
                      })
                      : null;
                    const nextPreIds = (args.usePrelearning === undefined && liveDrainBp2?.needsHistoricalPrelearning)
                      ? liveDrainBp2.historicalIds
                      : undefined;
                    const nextPre = (nextPreIds && nextPreIds.length === 0)
                      ? []
                      : selectLearningTargets(stateDb, indexDb, {
                        mode: 'prelearning',
                        all: true,
                        projectKey: args.projectKey,
                        source: args.source,
                        ...(nextPreIds ? { corpusIds: nextPreIds } : {}),
                      });
                    if (nextPre.length > 0) {
                      drainState.wave += 1;
                      drainState.phase = 'prelearning';
                      const nextRunId = `drain-pre-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
                      sched.registerPreknowledgeRun({
                        runId: nextRunId,
                        taskId: nextRunId,
                        sourceHashes: Object.fromEntries(nextPre.map((t) => [t.corpusId, t.contentHash])),
                      });
                      const npTaskId = sched.createTask({
                        mode: 'prelearning', runId: nextRunId, origin: 'drain', profileId: preProfile.id,
                        modelVersion: preProfile.model ?? null,
                        includeMemoryContext: true, atomicClaim: true,
                        targets: nextPre.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
                      });
                      if (npTaskId) {
                        drainPreRunId = nextRunId;
                        const npSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(npTaskId).map((r) => r.target_id));
                        const npClaimed = nextPre.filter((t) => npSet.has(t.corpusId));
                        drainState.activeTaskId = npTaskId;
                        ctx.learningTasks.set(npTaskId, {
                          id: npTaskId, taskId: npTaskId, runId: nextRunId, mode: 'prelearning', origin: 'drain', profileId: preProfile.id,
                          status: 'running', startedAt: Date.now(), targetCount: npClaimed.length, completedCount: 0,
                          cancelled: false, drain: true, drainPhase: 'prelearning', drainWave: drainState.wave,
                          writeSpace: `pre:${nextRunId}`, includeMemoryContext: true,
                        });
                        await runBackgroundLearningTask({
                          root, stateDb, indexDb, profile: preProfile, mode: 'prelearning', targets: npClaimed,
                          taskId: npTaskId, runId: nextRunId, origin: 'drain', includeMemoryContext: true,
                          host, runtimeDir, deps,
                        });
                        const npRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(npTaskId);
                        const npDone = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(npTaskId)?.c ?? 0;
                        drainState.totalPrelearned += npDone;
                        if (drainState.cancelled || npRow?.status === 'cancelled' || ['unconfirmed_hold', 'blocked', 'failed'].includes(npRow?.status) || npRow?.last_error === 'BUDGET_EXCEEDED') {
                          drainState.stopReason = npRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : (npRow?.status || 'stopped');
                          break;
                        }
                      }
                    }
                  }
                  continue;
                }

                drainState.wave += 1;
                drainState.phase = 'formal_learning';
                const waveTaskId = sched.createTask({
                  mode: 'formal_learning',
                  origin: 'drain',
                  profileId,
                  modelVersion: profile.model ?? null,
                  runId: drainPreRunId,
                  includeMemoryContext: args.includeMemoryContext !== false,
                  atomicClaim: true,
                  targets: waveTargets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
                });
                if (!waveTaskId) {
                  drainState.stopReason = 'already_claimed';
                  break;
                }
                const wSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(waveTaskId).map((r) => r.target_id));
                const wClaimed = waveTargets.filter((t) => wSet.has(t.corpusId));
                drainState.activeTaskId = waveTaskId;
                ctx.learningTasks.set(waveTaskId, {
                  id: waveTaskId, taskId: waveTaskId, runId: drainPreRunId, mode: 'formal_learning', origin: 'drain', profileId,
                  status: 'running', startedAt: Date.now(), targetCount: wClaimed.length, completedCount: 0,
                  cancelled: false, drain: true, drainPhase: 'formal_learning', drainWave: drainState.wave,
                });
                await runBackgroundLearningTask({
                  root, stateDb, indexDb, profile, mode: 'formal_learning', targets: wClaimed,
                  taskId: waveTaskId, runId: drainPreRunId, origin: 'drain', includeMemoryContext: args.includeMemoryContext !== false,
                  host, runtimeDir, deps,
                });
                const wRow = stateDb.prepare('SELECT status, last_error FROM learning_tasks WHERE task_id = ?').get(waveTaskId);
                const wDone = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(waveTaskId)?.c ?? 0;
                drainState.totalLearned += wDone;
                if (drainState.cancelled || wRow?.status === 'cancelled') {
                  drainState.stopReason = 'cancelled';
                  break;
                }
                if (['unconfirmed_hold', 'blocked', 'failed', 'partial'].includes(wRow?.status) || wDone === 0) {
                  drainState.stopReason = wRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : (wRow?.status || 'stopped');
                  break;
                }
              }
              if (drainPreRunId) {
                try { sched.retirePreknowledgeRunIfComplete(drainPreRunId); } catch {}
              }
            } catch (err) {
              drainState.stopReason = sanitizeError(err);
            } finally {
              drainState.done = true;
              drainState.endedAt = Date.now();
              releaseDrainLease();
            }
          };

          drainState.promise = runDrainLoop();
          return { learning: firstTracker };
        } catch (err) {
          releaseDrainLease();
          throw err;
        }
      }
      const isMemoryMode = MEMORY_TARGET_MODES.has(mode);
      const targets = isMemoryMode
        ? selectMemoryLearningTargets(root, indexDb, { ...args, mode, host, runtimeDir })
        : selectLearningTargets(stateDb, indexDb, { ...args, mode });
      if (targets.length === 0) {
        return { learning: { status: 'stopped', stopReason: 'category_exhausted', targetCount: 0, completedCount: 0 } };
      }
      const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
      const taskId = sched.createTask({
        mode,
        origin: 'manual',
        profileId,
        modelVersion: profile.model ?? null,
        includeMemoryContext: args.includeMemoryContext !== false,
        atomicClaim: true,
        targets: targets.map((t) => ({ id: t.corpusId, kind: isMemoryMode ? 'memory' : 'corpus', version: t.contentHash })),
      });
      if (!taskId) {
        return { learning: { status: 'stopped', stopReason: 'already_claimed', targetCount: 0, completedCount: 0 } };
      }
      const claimedSet = new Set(stateDb.prepare('SELECT target_id FROM learning_targets WHERE task_id = ?').all(taskId).map((r) => r.target_id));
      const claimedTargets = targets.filter((t) => claimedSet.has(t.corpusId));
      const tracker = {
        id: taskId,
        taskId,
        mode,
        profileId,
        status: 'running',
        startedAt: Date.now(),
        targetCount: claimedTargets.length,
        completedCount: 0,
        cancelled: false,
      };
      ctx.learningTasks.set(taskId, tracker);
      runBackgroundLearningTask({
        root, stateDb, indexDb, profile, mode, targets: claimedTargets, taskId,
        includeMemoryContext: args.includeMemoryContext !== false,
        explicitConversationId: args.explicitConversationId ?? null,
        host, runtimeDir, deps,
      }).catch(() => {});
      return { learning: tracker };
    }

    case 'ym_relearn': {
      const filters = {
        project: args.project ?? null,
        domain: args.domain ?? null,
        since: args.since ?? null,
        until: args.until ?? null,
        previousModel: args.previousModel ?? null,
        entry: args.entry ?? null,
        includeSkipped: Boolean(args.includeSkipped),
        all: Boolean(args.all),
      };
      const freshPrelearning = args.freshPrelearning === undefined ? 'auto' : args.freshPrelearning;
      const explicitProfId = args.profile || null;
      const explicitProf = explicitProfId ? loadProviderProfile(root, explicitProfId, { host, runtimeDir }) : null;
      if (args.action === 'preview') {
        return { relearn: previewRelearn({ root, stateDb, indexDb, filters, freshPrelearning, profile: explicitProf, profileId: explicitProfId, policy, host, runtimeDir }) };
      }
      if (args.action === 'start') {
        if (!args.confirmed) throw new Error('启动重新学习运行需要 confirmed=true。');
        const res = startRelearn({
          root, stateDb, indexDb, filters, freshPrelearning,
          expectedScopeHash: args.scopeHash ?? null,
          profile: explicitProf, profileId: explicitProfId, policy, host, runtimeDir,
        });
        if (res.ok) {
          executeRelearnRun({
            root, stateDb, indexDb, runId: res.runId, profile: explicitProf,
            wait: false, host, runtimeDir, deps,
          }).catch(() => {});
          return { relearn: { ...res, started: true } };
        }
        return { relearn: res };
      }
      if (args.action === 'summary') {
        if (!args.runId) throw new Error('缺少 runId。');
        return { relearn: summarizeRelearnRun(stateDb, indexDb, args.runId) };
      }
      throw new Error(`未知重学操作：${args.action}`);
    }

    case 'ym_learning_status': {
      const tasks = stateDb.prepare('SELECT * FROM learning_tasks ORDER BY created_at DESC LIMIT 20').all();
      const filtered = tasks.filter((t) => {
        if (args.id && t.task_id !== args.id) return false;
        if (args.origin && args.origin !== 'all') {
          if (args.origin === 'automatic' && t.origin === 'manual') return false;
          if (args.origin === 'manual' && t.origin !== 'manual') return false;
        }
        return true;
      });
      const mappedRuns = filtered.map((t) => {
        const tgts = stateDb.prepare('SELECT status FROM learning_targets WHERE task_id = ?').all(t.task_id);
        const completed = tgts.filter((x) => x.status === 'completed').length;
        const reqCount = countTaskRequests(stateDb, t.task_id);
        const prof = t.profile_id ? loadProviderProfile(root, t.profile_id, { host, runtimeDir }) : null;
        return {
          id: t.task_id,
          taskId: t.task_id,
          mode: t.mode,
          origin: t.origin,
          profileId: t.profile_id,
          model: prof?.model ?? t.profile_id ?? '',
          status: t.status,
          startedAt: t.created_at,
          endedAt: t.ended_at,
          targetCount: tgts.length,
          completedCount: completed,
          progress: { total: tgts.length, completed },
          requestsCount: reqCount,
          memoryOps: parseJsonSafe(t.memory_ops_json, {}),
          lastError: t.last_error,
          lastErrorDetail: null,
        };
      });
      const activeMem = [...ctx.learningTasks.values()].find((x) => x.status === 'running') ?? null;
      const active = activeMem ? {
        ...activeMem,
        progress: { total: activeMem.targetCount ?? 0, completed: activeMem.completedCount ?? 0 },
        requestsCount: countTaskRequests(stateDb, activeMem.taskId),
        memoryOps: {},
      } : null;
      return {
        learning: {
          operation: active ?? mappedRuns[0] ?? null,
          active,
          recentRuns: mappedRuns,
          runs: mappedRuns,
        },
      };
    }

    case 'ym_learning_resume': {
      if (!args.confirmed) throw new Error('恢复学习任务需要 confirmed=true。');
      const taskRow = stateDb.prepare('SELECT * FROM learning_tasks WHERE task_id = ?').get(args.taskId);
      if (!taskRow) throw new Error(`找不到任务 ${args.taskId}。`);
      const profile = loadProviderProfile(root, taskRow.profile_id || 'ds', { host, runtimeDir });
      if (!profile) throw new Error(`找不到模型档案 ${taskRow.profile_id}。`);

      // P0 #4 hard stop: NEVER blindly resend when an unresolved dispatched_unconfirmed attempt exists!
      const holdRow = hasUnconfirmedHoldForTask(stateDb, args.taskId, profile);
      if (holdRow) {
        const nowHold = Date.now();
        stateDb.prepare("UPDATE learning_tasks SET status = 'unconfirmed_hold', last_error = 'DISPATCHED_UNCONFIRMED', updated_at = ? WHERE task_id = ?")
          .run(nowHold, args.taskId);
        return {
          learning: {
            id: args.taskId,
            taskId: args.taskId,
            mode: taskRow.mode,
            status: 'unconfirmed_hold',
            operationId: holdRow.operation_id,
            attemptId: holdRow.attempt_id,
            frozenMicros: holdRow.reserved_micros,
            note: '存在未确认外部付费请求（dispatched_unconfirmed），已冻结预算并禁止自动重发，请核对账单后处置。',
          },
        };
      }

      const { matchedTargets: targets, staleTargets } = resolveQueuedTargetsWithVersionCheck(stateDb, indexDb, args.taskId);
      if (targets.length === 0 && staleTargets.length > 0) {
        const nowStale = Date.now();
        stateDb.prepare("UPDATE learning_tasks SET status = 'failed', last_error = 'TARGET_VERSION_STALE', ended_at = ?, updated_at = ? WHERE task_id = ?")
          .run(nowStale, nowStale, args.taskId);
        return { learning: { id: args.taskId, taskId: args.taskId, mode: taskRow.mode, status: 'failed', lastError: 'TARGET_VERSION_STALE', staleCount: staleTargets.length, replanRequired: true, targetCount: 0, completedCount: 0, note: '冻结目标版本已过期，已标记为 stale，请重新规划。' } };
      }
      if (targets.length === 0) {
        const nowDone = Date.now();
        stateDb.prepare("UPDATE learning_tasks SET status = 'completed', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE task_id = ?")
          .run(nowDone, nowDone, args.taskId);
        return { learning: { id: args.taskId, taskId: args.taskId, mode: taskRow.mode, status: 'completed', targetCount: 0, completedCount: 0, note: '该任务已无未完成目标。' } };
      }
      stateDb.prepare("UPDATE learning_tasks SET status = 'running', updated_at = ? WHERE task_id = ?").run(Date.now(), args.taskId);
      const tracker = { id: args.taskId, taskId: args.taskId, mode: taskRow.mode, profileId: profile.id, status: 'running', startedAt: Date.now(), targetCount: targets.length, completedCount: 0, cancelled: false, note: '已继续执行中断任务。' };
      ctx.learningTasks.set(args.taskId, tracker);
      runBackgroundLearningTask({ root, stateDb, indexDb, profile, mode: taskRow.mode, targets, taskId: args.taskId, origin: taskRow.origin || 'manual', includeMemoryContext: Boolean(taskRow.include_memory_context), host, runtimeDir, deps }).catch(() => {});
      return { learning: tracker };
    }

    case 'ym_learning_cancel': {
      let drainCancelled = false;
      if (ctx.activeDrain && !ctx.activeDrain.done) {
        ctx.activeDrain.cancelled = true;
        drainCancelled = true;
      }
      const targetId = args.id
        || (drainCancelled ? ctx.activeDrain?.activeTaskId : null)
        || [...ctx.learningTasks.values()].find((t) => t.status === 'running')?.taskId
        || stateDb.prepare("SELECT task_id FROM learning_tasks WHERE status IN ('running', 'unconfirmed_hold') ORDER BY created_at DESC LIMIT 1").get()?.task_id
        || null;
      if (targetId) {
        const nowCancel = Date.now();
        const memTracker = ctx.learningTasks.get(targetId);
        if (memTracker) {
          memTracker.cancelled = true;
          memTracker.status = 'cancelled';
        }
        const taskRow = stateDb.prepare('SELECT task_id, run_id, mode, status FROM learning_tasks WHERE task_id = ?').get(targetId);
        if (memTracker || (taskRow && (taskRow.status === 'running' || taskRow.status === 'queued' || taskRow.status === 'unconfirmed_hold'))) {
          stateDb.prepare("UPDATE learning_tasks SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE task_id = ?")
            .run(nowCancel, nowCancel, targetId);
          // F06: Suspending/cancelling dependent queued formal_learning tasks in the same runId so next scheduler tick NEVER skips prelearning!
          const suspendedDependentTasks = [];
          if (taskRow?.mode === 'prelearning' && taskRow.run_id) {
            const depNextStatus = args.cancelRun === true ? 'cancelled' : 'suspended';
            const depRows = stateDb.prepare(
              "SELECT task_id FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning' AND status = 'queued'",
            ).all(taskRow.run_id);
            for (const d of depRows) {
              stateDb.prepare("UPDATE learning_tasks SET status = ?, last_error = 'PRELEARNING_CANCELLED', updated_at = ? WHERE task_id = ?")
                .run(depNextStatus, nowCancel, d.task_id);
              suspendedDependentTasks.push(d.task_id);
            }
          }
          return {
            learning: {
              id: targetId,
              status: 'cancelled',
              drainCancelled,
              suspendedDependentTasks,
              note: suspendedDependentTasks.length > 0
                ? '已取消预学习任务，并挂起同批后续正式学习任务（未经明确允许不会自动跳过预学习）。'
                : '已请求取消；若存在已发出外部请求将按 dispatched_unconfirmed 保护不盲目重发。',
            },
          };
        }
      }
      if (drainCancelled) {
        return { learning: { status: 'cancelled', drainCancelled: true, note: '已请求停止全量消化流水线。' } };
      }
      return { learning: { status: 'idle', note: '当前无运行中的手动学习任务。' } };
    }

    default:
      return undefined;
  }
}
