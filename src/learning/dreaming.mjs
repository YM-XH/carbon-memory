import { loadPolicy, resolveRoleModelConfig } from '../core/policy.mjs';
import { checkDistillationInputChanged } from '../governance/evidence-lineage.mjs';
import { isTaskOrphanedRunning } from './scheduler.mjs';

const DREAM_LAST_CHECK_KEY = 'dreaming:last_check';

function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function formatIntervalLabel(intervalMinutes) {
  const mins = Math.max(1, Math.round(Number(intervalMinutes) || 60));
  if (mins >= 1440 && mins % 1440 === 0) return `每 ${mins / 1440} 天`;
  if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
  return `每 ${mins} 分钟`;
}

export function resolveDreamingScheduleSpec(trigger = {}) {
  const rawMode = trigger?.scheduleMode;
  const rawMin = Number(trigger?.intervalMinutes);
  const rawHr = Number(trigger?.intervalHours);
  const useDaily = rawMode === 'daily' || (!rawMode && !(rawMin > 0) && !(rawHr > 0));
  const dailyStr = typeof trigger?.dailyAt === 'string' && /^\d{1,2}:\d{2}$/.test(trigger.dailyAt.trim())
    ? trigger.dailyAt.trim()
    : '03:00';
  const [rawH, rawM] = dailyStr.split(':').map(Number);
  const hour = Math.max(0, Math.min(23, Number.isFinite(rawH) ? rawH : 3));
  const minute = Math.max(0, Math.min(59, Number.isFinite(rawM) ? rawM : 0));
  const dailyAt = `${pad2(hour)}:${pad2(minute)}`;

  if (useDaily) {
    return {
      mode: 'daily',
      dailyAt,
      hour,
      minute,
      intervalMinutes: null,
      intervalMs: null,
      label: `每天 ${dailyAt}`,
    };
  }

  const intervalMinutes = rawMin > 0
    ? Math.max(1, Math.min(43_200, Math.round(rawMin)))
    : Math.max(1, Math.min(43_200, Math.round((rawHr > 0 ? rawHr : 6) * 60)));

  return {
    mode: 'interval',
    dailyAt,
    hour,
    minute,
    intervalMinutes,
    intervalMs: intervalMinutes * 60_000,
    label: formatIntervalLabel(intervalMinutes),
  };
}

export function readLastDreamCheck(stateDb) {
  if (!stateDb) return null;
  try {
    const row = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(DREAM_LAST_CHECK_KEY);
    return row?.value_json ? JSON.parse(row.value_json) : null;
  } catch {
    return null;
  }
}

export function writeLastDreamCheck(stateDb, info, { now = Date.now() } = {}) {
  if (!stateDb || !info || typeof info !== 'object') return null;
  const payload = { ...info, checkedAt: info.checkedAt ?? now };
  try {
    stateDb.prepare(`
      INSERT INTO runtime_kv(key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(DREAM_LAST_CHECK_KEY, JSON.stringify(payload), now);
    return payload;
  } catch {
    return null;
  }
}

function computeDailySlots(now, hour, minute) {
  const today = new Date(now);
  today.setHours(hour, minute, 0, 0);
  const todayMs = today.getTime();
  if (now >= todayMs) {
    const tomorrow = new Date(todayMs);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return { latestSlot: todayMs, nextSlot: tomorrow.getTime() };
  }
  const yesterday = new Date(todayMs);
  yesterday.setDate(yesterday.getDate() - 1);
  return { latestSlot: yesterday.getTime(), nextSlot: todayMs };
}

export const VALID_STAGE2_BACKENDS = Object.freeze(['auto', 'deepseek_max', 'external_profile', 'work_model']);

// Shared Stage-4 strong-model backend resolver (Pitfall A: preserve sovereignProfile when stage2Backend is unset/'auto')
export function resolveStage2Backend(policy = {}, { explicitProfileId = null } = {}) {
  const dream = policy?.dreaming ?? {};
  const configured = VALID_STAGE2_BACKENDS.includes(dream.stage2Backend) ? dream.stage2Backend : 'auto';
  const sovId = explicitProfileId || dream.sovereignProfile || null;

  if (configured === 'deepseek_max') {
    const baseId = explicitProfileId || dream.profile || 'ds';
    return {
      backend: 'deepseek_max',
      autoDispatch: true,
      profileId: baseId,
      stageOverride: { thinking: 'enabled', reasoningEffort: 'max', maxOutputTokens: 32768 },
      reason: null,
    };
  }
  if (configured === 'work_model') {
    if (explicitProfileId) {
      return { backend: 'external_profile', autoDispatch: true, profileId: explicitProfileId, stageOverride: null, reason: null };
    }
    return { backend: 'work_model', autoDispatch: false, profileId: null, stageOverride: null, reason: 'work_model_handoff' };
  }
  if (configured === 'external_profile') {
    if (!sovId) {
      return { backend: 'external_profile', autoDispatch: false, profileId: null, stageOverride: null, reason: 'sovereign_profile_required' };
    }
    return { backend: 'external_profile', autoDispatch: true, profileId: sovId, stageOverride: null, reason: null };
  }
  // 'auto' (default): honor sovereignProfile if configured (backward compatible!), else work_model handoff
  if (sovId) {
    return { backend: 'external_profile', autoDispatch: true, profileId: sovId, stageOverride: null, reason: null };
  }
  return { backend: 'work_model', autoDispatch: false, profileId: null, stageOverride: null, reason: 'work_model_handoff' };
}

// Unified historical backlog evaluator shared by evaluateDreamingSchedule, buildDrainExecutionPlan & launchDreamingCycle (H01).
// Never hardcodes a calendar date; evaluates volume, time span, project diversity, missing project attribution, and memory coverage.
export function evaluateHistoricalBacklogPlan(
  stateDb,
  indexDb = null,
  policy = {},
  { projectKey = null, source = null, explicitUsePrelearning = undefined, now = Date.now() } = {},
) {
  const autoMinItems = Math.max(4, Number(policy?.learning?.autoPrelearningMinItems ?? policy?.learning?.usePrelearningThreshold ?? 30));
  const autoSpanDays = Math.max(1, Number(policy?.learning?.autoPrelearningSpanDays ?? 7));
  const autoLargeVolume = Math.max(autoMinItems, Number(policy?.learning?.autoPrelearningLargeVolume ?? 50));
  const freshWindowHours = Math.max(1, Number(policy?.learning?.freshIncrementalWindowHours ?? 24));
  const sessionQuiescenceMinutes = Math.max(0, Number(policy?.learning?.sessionQuiescenceMinutes ?? 45));
  const sessionQuiescenceMs = sessionQuiescenceMinutes * 60_000;
  const maxActiveSessionPendingTurns = Math.max(1, Number(policy?.learning?.maxActiveSessionPendingTurns ?? 15));
  const freshCutoffMs = now - freshWindowHours * 3_600_000;

  const empty = {
    activeHistoricalRun: null,
    activeFrozenIds: [],
    historicalCount: 0,
    historicalIds: [],
    historicalTargets: [],
    unprelearnedCount: 0,
    unprelearnedIds: [],
    unprelearnedTargets: [],
    totalReadyUnprelearnedCount: 0,
    freshIncrementalCount: 0,
    freshIncrementalIds: [],
    freshIncrementalTargets: [],
    settledFreshCount: 0,
    settledFreshIds: [],
    deferredActiveSessionCount: 0,
    deferredActiveSessionIds: [],
    nextQuiescenceAt: null,
    sessionQuiescenceMinutes,
    freshCutoffAt: freshCutoffMs,
    freshWindowHours,
    spanDays: 0,
    historicalSpanDays: 0,
    oldestHistoricalAgeDays: 0,
    distinctProjectCount: 0,
    unmappedCount: 0,
    uncoveredProjectCount: 0,
    needsHistoricalPrelearning: false,
    reason: 'no_backlog',
    autoMinItems,
    autoSpanDays,
    autoLargeVolume,
  };
  if (!stateDb) return empty;

  // Locate any active historical_backlog run (to reuse one frozen runId across cycles!)
  let activeHistoricalRun = null;
  const activeFrozenSet = new Set();
  try {
    const activeRunRow = stateDb.prepare(`
      SELECT pr.run_id, pr.source_hashes_json, pr.sealed_at, pr.status
      FROM preknowledge_runs pr
      WHERE pr.status = 'active'
        AND EXISTS (
          SELECT 1 FROM learning_tasks lt
          WHERE lt.run_id = pr.run_id AND lt.purpose = 'historical_backlog'
        )
      ORDER BY pr.created_at ASC
      LIMIT 1
    `).get();
    if (activeRunRow) {
      let hashes = {};
      try { hashes = JSON.parse(activeRunRow.source_hashes_json || '{}') ?? {}; } catch {}
      const frozenIds = Object.keys(hashes);
      for (const id of frozenIds) activeFrozenSet.add(id);
      const pendingPre = stateDb.prepare(
        "SELECT task_id, status FROM learning_tasks WHERE run_id = ? AND mode = 'prelearning' ORDER BY created_at DESC LIMIT 1",
      ).get(activeRunRow.run_id);
      const pendingFormal = stateDb.prepare(
        "SELECT task_id, status FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning' ORDER BY created_at DESC LIMIT 1",
      ).get(activeRunRow.run_id);
      activeHistoricalRun = {
        runId: activeRunRow.run_id,
        sealed: Boolean(activeRunRow.sealed_at),
        frozenCount: frozenIds.length,
        sourceHashes: hashes,
        preTaskId: pendingPre?.task_id ?? null,
        preStatus: pendingPre?.status ?? null,
        formalTaskId: pendingFormal?.task_id ?? null,
        formalStatus: pendingFormal?.status ?? null,
      };
    }
  } catch {}

  const readyRows = stateDb.prepare(`
    SELECT corpus_id, content_hash, target_project_id, project_key, prelearned_hash, updated_at
    FROM corpus_progress
    WHERE classified_hash = content_hash
      AND (learn_status = 'pending' OR (learn_status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
      AND NOT EXISTS (
        SELECT 1 FROM learning_targets lt
        JOIN learning_tasks t ON t.task_id = lt.task_id
        WHERE t.mode = 'formal_learning'
          AND t.status = 'unconfirmed_hold'
          AND lt.status = 'unconfirmed_hold'
          AND lt.target_id = corpus_progress.corpus_id
          AND (lt.target_version IS NULL OR lt.target_version = corpus_progress.content_hash)
      )
  `).all(now);

  const recMeta = new Map();
  const sessionLastActivity = new Map();
  if (indexDb && readyRows.length > 0) {
    try {
      const rAll = indexDb.prepare('SELECT corpus_id, platform, session_id, project_key, completed_at FROM corpus_records').all();
      for (const r of rAll) recMeta.set(r.corpus_id, r);
      const sessRows = indexDb.prepare('SELECT platform, session_id, MAX(completed_at) AS last_at FROM corpus_records GROUP BY platform, session_id').all();
      for (const sr of sessRows) {
        if (sr.platform && sr.session_id) {
          sessionLastActivity.set(`${sr.platform}::${sr.session_id}`, Number(sr.last_at ?? 0));
        }
      }
    } catch {}
  }

  let projectCardIds = new Set();
  if (indexDb) {
    try {
      projectCardIds = new Set(
        indexDb.prepare(
          "SELECT id FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND form = 'cognition' AND cognition_kind = 'project'",
        ).all().map((r) => r.id),
      );
    } catch {}
  }

  const candidateRows = [];
  const historicalRows = [];
  const freshRows = [];
  for (const row of readyRows) {
    const meta = recMeta.get(row.corpus_id);
    const effProject = row.target_project_id || row.project_key || meta?.project_key || 'unassigned';
    if (projectKey && effProject !== projectKey) continue;
    if (source && meta?.platform && meta.platform !== source) continue;
    if (activeFrozenSet.has(row.corpus_id)) continue;
    if (row.prelearned_hash && row.prelearned_hash === row.content_hash) continue;
    const item = { row, meta, effProject };
    candidateRows.push(item);
    const ts = Number(meta?.completed_at ?? row.updated_at ?? 0);
    if (explicitUsePrelearning === true) {
      historicalRows.push(item);
    } else if (explicitUsePrelearning === false) {
      freshRows.push(item);
    } else if (ts > 0 && ts >= freshCutoffMs) {
      freshRows.push(item);
    } else {
      historicalRows.push(item);
    }
  }

  let overallMinTs = Infinity;
  let overallMaxTs = -Infinity;
  for (const c of candidateRows) {
    const ts = Number(c.meta?.completed_at ?? c.row.updated_at ?? 0);
    if (ts > 0) {
      if (ts < overallMinTs) overallMinTs = ts;
      if (ts > overallMaxTs) overallMaxTs = ts;
    }
  }
  const overallSpanDays = Number.isFinite(overallMinTs) && Number.isFinite(overallMaxTs) && overallMaxTs >= overallMinTs
    ? Math.round((overallMaxTs - overallMinTs) / 86_400_000)
    : 0;

  let histMinTs = Infinity;
  let histMaxTs = -Infinity;
  const histProjects = new Set();
  let histUnmappedCount = 0;
  for (const c of historicalRows) {
    const ts = Number(c.meta?.completed_at ?? c.row.updated_at ?? 0);
    if (ts > 0) {
      if (ts < histMinTs) histMinTs = ts;
      if (ts > histMaxTs) histMaxTs = ts;
    }
    if (!c.effProject || c.effProject === 'unassigned') {
      histUnmappedCount++;
    } else {
      histProjects.add(c.effProject);
    }
  }
  const histSpanDays = Number.isFinite(histMinTs) && Number.isFinite(histMaxTs) && histMaxTs >= histMinTs
    ? Math.round((histMaxTs - histMinTs) / 86_400_000)
    : 0;
  const oldestHistoricalAgeDays = Number.isFinite(histMinTs) && now >= histMinTs
    ? Math.round((now - histMinTs) / 86_400_000)
    : 0;
  const spanDays = Math.max(histSpanDays, overallSpanDays);
  const histUncoveredProjectCount = [...histProjects].filter((pid) => !projectCardIds.has(pid)).length;
  const historicalCount = historicalRows.length;

  let needsHistoricalPrelearning = false;
  let reason = historicalCount === 0
    ? (freshRows.length > 0 ? 'fresh_only' : 'no_backlog')
    : 'below_backlog_threshold';
  if (explicitUsePrelearning === true && historicalCount > 0) {
    needsHistoricalPrelearning = true;
    reason = 'explicit_requested';
  } else if (explicitUsePrelearning === false) {
    needsHistoricalPrelearning = false;
    reason = 'explicit_disabled';
  } else if (historicalCount >= autoLargeVolume) {
    needsHistoricalPrelearning = true;
    reason = 'large_backlog_volume';
  } else if (
    historicalCount >= autoMinItems &&
    (histSpanDays >= autoSpanDays || oldestHistoricalAgeDays >= autoSpanDays || histProjects.size >= 2 || histUncoveredProjectCount >= 1 || histUnmappedCount >= Math.ceil(historicalCount * 0.25))
  ) {
    needsHistoricalPrelearning = true;
    reason = (histSpanDays >= autoSpanDays || oldestHistoricalAgeDays >= autoSpanDays)
      ? 'multi_period_backlog'
      : histProjects.size >= 2
        ? 'multi_project_backlog'
        : histUnmappedCount >= Math.ceil(historicalCount * 0.25)
          ? 'unmapped_attribution_backlog'
          : 'uncovered_project_backlog';
  }

  const historicalIds = historicalRows.map((c) => c.row.corpus_id);
  const historicalTargets = historicalRows.map((c) => ({ corpusId: c.row.corpus_id, contentHash: c.row.content_hash }));
  const freshIncrementalIds = freshRows.map((c) => c.row.corpus_id);
  const freshIncrementalTargets = freshRows.map((c) => ({ corpusId: c.row.corpus_id, contentHash: c.row.content_hash }));

  // Session Quiescence Gate: group freshRows by (platform, session_id) and hold active sessions
  // unless quiet for >= sessionQuiescenceMinutes OR pending turns >= maxActiveSessionPendingTurns.
  const freshBySession = new Map();
  for (const item of freshRows) {
    const plat = item.meta?.platform ?? '';
    const sid = item.meta?.session_id ?? '';
    const groupKey = plat && sid ? `${plat}::${sid}` : `single::${item.row.corpus_id}`;
    if (!freshBySession.has(groupKey)) freshBySession.set(groupKey, []);
    freshBySession.get(groupKey).push(item);
  }
  const settledFreshIds = [];
  const deferredActiveSessionIds = [];
  let nextQuiescenceAt = null;
  for (const [gKey, items] of freshBySession.entries()) {
    if (sessionQuiescenceMs > 0 && !gKey.startsWith('single::') && items.length < maxActiveSessionPendingTurns) {
      const lastAt = sessionLastActivity.get(gKey)
        ?? Math.max(...items.map((x) => Number(x.meta?.completed_at ?? x.row.updated_at ?? 0)));
      if (lastAt > 0 && now - lastAt < sessionQuiescenceMs) {
        for (const it of items) deferredActiveSessionIds.push(it.row.corpus_id);
        const readyAt = lastAt + sessionQuiescenceMs;
        if (nextQuiescenceAt === null || readyAt < nextQuiescenceAt) nextQuiescenceAt = readyAt;
        continue;
      }
    }
    for (const it of items) settledFreshIds.push(it.row.corpus_id);
  }

  return {
    activeHistoricalRun,
    activeFrozenIds: [...activeFrozenSet],
    historicalCount,
    historicalIds,
    historicalTargets,
    unprelearnedCount: historicalCount,
    unprelearnedIds: historicalIds,
    unprelearnedTargets: historicalTargets,
    totalReadyUnprelearnedCount: candidateRows.length,
    freshIncrementalCount: freshRows.length,
    freshIncrementalIds,
    freshIncrementalTargets,
    settledFreshCount: settledFreshIds.length,
    settledFreshIds,
    deferredActiveSessionCount: deferredActiveSessionIds.length,
    deferredActiveSessionIds,
    nextQuiescenceAt,
    sessionQuiescenceMinutes,
    freshCutoffAt: freshCutoffMs,
    freshWindowHours,
    spanDays,
    historicalSpanDays: histSpanDays,
    oldestHistoricalAgeDays,
    distinctProjectCount: histProjects.size,
    unmappedCount: histUnmappedCount,
    uncoveredProjectCount: histUncoveredProjectCount,
    needsHistoricalPrelearning,
    reason,
    autoMinItems,
    autoSpanDays,
    autoLargeVolume,
  };
}

// Automated Dreaming Trigger Evaluator (v0.16 §7.2, §9.3, S08, H01, F06, F08)
// Final Learning unavailability NEVER blocks ordinary classification or formal_learning!
export function evaluateDreamingSchedule({ root, stateDb, indexDb = null, idleMs = null, now = Date.now(), forceRun = false, host, runtimeDir } = {}) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const dream = policy.dreaming ?? {};
  const trigger = dream.trigger ?? {};
  const scheduleSpec = resolveDreamingScheduleSpec(trigger);

  if (!dream.enabled) {
    return { shouldRun: false, reason: 'dreaming_disabled', scheduleSpec, stages: [] };
  }

  if (dream.allowRemote === false) {
    return { shouldRun: false, reason: 'remote_not_authorized', scheduleSpec, stages: [] };
  }

  if (policy.learning?.paused) {
    return { shouldRun: false, reason: 'paused', scheduleSpec, stages: [] };
  }

  const unconfirmedHolds = stateDb
    .prepare("SELECT COUNT(*) AS c FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'")
    .get().c;
  if (unconfirmedHolds > 0) {
    return {
      shouldRun: false,
      reason: 'unconfirmed_holds_present',
      unconfirmedHolds,
      scheduleSpec,
      stages: [],
    };
  }

  const runningRows = stateDb
    .prepare("SELECT task_id, origin, status, created_at, updated_at FROM learning_tasks WHERE status = 'running'")
    .all();
  const activeRunning = runningRows.filter((r) => !isTaskOrphanedRunning(stateDb, r, { now })).length;
  if (activeRunning > 0) {
    return {
      shouldRun: false,
      reason: 'already_running',
      activeRunning,
      scheduleSpec,
      stages: [],
    };
  }

  const retryEnabled = trigger.retryEnabled !== false;
  const fbRow = stateDb
    .prepare("SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM feedback_jobs WHERE status = 'pending'")
    .get();
  const pendingFeedback = fbRow?.c ?? 0;

  const unclassifiedRow = retryEnabled
    ? stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE (learn_status = 'pending' OR (learn_status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
          AND (classified_hash IS NULL OR classified_hash != content_hash)
      `).get(now)
    : stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE learn_status = 'pending'
          AND (classified_hash IS NULL OR classified_hash != content_hash)
      `).get();
  const unclassifiedCorpus = unclassifiedRow?.c ?? 0;

  const notHeldClause = `
    AND NOT EXISTS (
      SELECT 1 FROM learning_targets lt
      JOIN learning_tasks t ON t.task_id = lt.task_id
      WHERE t.mode = 'formal_learning'
        AND t.status = 'unconfirmed_hold'
        AND lt.status = 'unconfirmed_hold'
        AND lt.target_id = corpus_progress.corpus_id
        AND (lt.target_version IS NULL OR lt.target_version = corpus_progress.content_hash)
    )`;
  const pendingStandardRow = retryEnabled
    ? stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE classified_hash = content_hash
          AND COALESCE(sensitivity, 'standard') = 'standard'
          AND (learn_status = 'pending' OR (learn_status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
          ${notHeldClause}
      `).get(now)
    : stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE classified_hash = content_hash
          AND COALESCE(sensitivity, 'standard') = 'standard'
          AND learn_status = 'pending'
          ${notHeldClause}
      `).get();
  const pendingSovereignRow = retryEnabled
    ? stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE classified_hash = content_hash
          AND sensitivity = 'sovereign'
          AND (learn_status = 'pending' OR (learn_status = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
          ${notHeldClause}
      `).get(now)
    : stateDb.prepare(`
        SELECT COUNT(*) AS c, MIN(updated_at) AS earliest FROM corpus_progress
        WHERE classified_hash = content_hash
          AND sensitivity = 'sovereign'
          AND learn_status = 'pending'
          ${notHeldClause}
      `).get();
  const pendingStandardCorpus = pendingStandardRow?.c ?? 0;
  const pendingSovereignCorpus = pendingSovereignRow?.c ?? 0;
  const pendingCorpus = pendingStandardCorpus + pendingSovereignCorpus;
  const pendingRow = { earliest: pendingStandardRow?.earliest ?? pendingSovereignRow?.earliest ?? null };

  let pendingFinalCount = 0;
  let earliestPendingFinalAt = null;
  if (indexDb) {
    try {
      const pfRow = indexDb.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS earliest FROM review_cases WHERE status = 'pending_final'").get();
      pendingFinalCount = Number(pfRow?.c ?? 0);
      earliestPendingFinalAt = pfRow?.earliest != null ? Number(pfRow.earliest) : null;
    } catch {}
  }
  let queuedRelearnCount = 0;
  let earliestQueuedAt = null;
  try {
    const qRows = stateDb.prepare("SELECT task_id, run_id, mode, scope_json, created_at FROM learning_tasks WHERE status = 'queued'").all();
    for (const qr of qRows) {
      if (qr.mode === 'formal_learning' && qr.run_id) {
        let scope = {};
        try { scope = qr.scope_json ? JSON.parse(qr.scope_json) : {}; } catch {}
        if (scope?.allowSkipPrelearning !== true) {
          const preRow = stateDb.prepare("SELECT status FROM learning_tasks WHERE run_id = ? AND mode = 'prelearning' ORDER BY created_at DESC LIMIT 1").get(qr.run_id);
          if (preRow && preRow.status !== 'completed' && preRow.status !== 'partial') {
            continue; // F06: blocked by queued/running/cancelled/failed prelearning!
          }
        }
      }
      queuedRelearnCount += 1;
      const ts = Number(qr.created_at);
      if (Number.isFinite(ts) && (earliestQueuedAt === null || ts < earliestQueuedAt)) {
        earliestQueuedAt = ts;
      }
    }
  } catch {}
  const formalRoleProf = resolveRoleModelConfig(policy, 'formalLearning')?.profile ?? dream.profile ?? 'ds';
  const preRoleProf = resolveRoleModelConfig(policy, 'prelearning')?.profile ?? formalRoleProf;
  const clsRoleProf = resolveRoleModelConfig(policy, 'classification')?.profile ?? dream.classificationProfile ?? policy.learning?.classifierProfileId ?? formalRoleProf;
  const finalRoleCfg = resolveRoleModelConfig(policy, 'finalLearning');
  const stage2Res = resolveStage2Backend(policy);
  const sovereignProfile = finalRoleCfg?.profile || (stage2Res.autoDispatch ? stage2Res.profileId : null);
  const finalLearningAvailable = Boolean(sovereignProfile);

  const useWork = dream.useCollectedWork !== false;
  // H01: Evaluate historical backlog plan using the shared planner (no hardcoded dates!)
  const backlogPlan = useWork
    ? evaluateHistoricalBacklogPlan(stateDb, indexDb, policy, { now })
    : {
        activeHistoricalRun: null,
        needsHistoricalPrelearning: false,
        unprelearnedCount: 0,
        historicalCount: 0,
        freshIncrementalCount: 0,
        settledFreshCount: 0,
        deferredActiveSessionCount: 0,
        nextQuiescenceAt: null,
      };
  const effectiveFreshCount = forceRun
    ? (backlogPlan.freshIncrementalCount ?? 0)
    : (backlogPlan.settledFreshCount ?? backlogPlan.freshIncrementalCount ?? 0);
  const effectivePendingCorpus = forceRun
    ? pendingCorpus
    : Math.max(0, pendingCorpus - (backlogPlan.deferredActiveSessionCount ?? 0));

  // Avoid redundant domain_distillation when input fingerprint has NOT changed (§9.3, T12, F10)
  let distillationChanged = false;
  if (indexDb && finalLearningAvailable) {
    try {
      const fpCheck = checkDistillationInputChanged(stateDb, indexDb, { scope: 'global', subtask: 'domain_distillation' });
      distillationChanged = fpCheck.changed;
    } catch {}
  }
  const autoDistillEligible = Boolean(dream.autoDistillation === true && finalLearningAvailable && distillationChanged);

  const counts = {
    pendingFeedback,
    unclassifiedCorpus,
    pendingCorpus,
    pendingStandardCorpus,
    pendingSovereignCorpus,
    pendingFinalCount,
    queuedRelearnCount,
  };
  const useFeedback = dream.useFeedbackTriggers !== false;
  const totalWorkEligible = useWork ? (unclassifiedCorpus + effectivePendingCorpus) : 0;
  const feedbackEligible = useFeedback ? pendingFeedback : 0;
  const finalEligible = finalLearningAvailable ? pendingFinalCount : 0;
  const queuedRelearnEligible = queuedRelearnCount;

  const earliestCandidates = [];
  if (useWork && unclassifiedRow?.earliest != null) earliestCandidates.push(Number(unclassifiedRow.earliest));
  if (useWork && pendingRow?.earliest != null) earliestCandidates.push(Number(pendingRow.earliest));
  if (useFeedback && fbRow?.earliest != null) earliestCandidates.push(Number(fbRow.earliest));
  if (finalEligible > 0 && earliestPendingFinalAt != null) earliestCandidates.push(earliestPendingFinalAt);
  if (queuedRelearnEligible > 0 && earliestQueuedAt != null) earliestCandidates.push(earliestQueuedAt);
  const earliestPendingAt = earliestCandidates.length ? Math.min(...earliestCandidates) : null;

  const dayStart = new Date(now).setUTCHours(0, 0, 0, 0);
  const runsToday = stateDb
    .prepare("SELECT COUNT(*) AS c FROM learning_tasks WHERE origin = 'dream' AND status != 'cancelled' AND created_at >= ?")
    .get(dayStart)?.c ?? 0;
  const lastDreamAt = stateDb
    .prepare("SELECT MAX(COALESCE(ended_at, created_at)) AS last_run FROM learning_tasks WHERE origin = 'dream' AND status != 'cancelled'")
    .get()?.last_run ?? null;

  // Compute scheduled trigger eligibility & next scheduled time
  let scheduleDue = false;
  let nextScheduledAt = null;
  if (scheduleSpec.mode === 'interval') {
    const anchor = lastDreamAt ?? earliestPendingAt;
    if (anchor != null) {
      nextScheduledAt = anchor + scheduleSpec.intervalMs;
      scheduleDue = now >= nextScheduledAt;
    }
  } else {
    const { latestSlot, nextSlot } = computeDailySlots(now, scheduleSpec.hour, scheduleSpec.minute);
    if (lastDreamAt != null) {
      scheduleDue = lastDreamAt < latestSlot;
    } else {
      scheduleDue = now >= latestSlot && (
        (now - latestSlot <= 30 * 60_000) ||
        (earliestPendingAt != null && earliestPendingAt <= latestSlot)
      );
    }
    nextScheduledAt = scheduleDue ? latestSlot : nextSlot;
  }

  if (totalWorkEligible === 0 && feedbackEligible === 0 && finalEligible === 0 && queuedRelearnEligible === 0 && !autoDistillEligible) {
    const quiescenceHeld = useWork && !forceRun && (backlogPlan.deferredActiveSessionCount ?? 0) > 0;
    return {
      shouldRun: false,
      reason: quiescenceHeld
        ? 'sessions_active_quiescence'
        : (pendingFinalCount > 0 && !finalLearningAvailable ? 'final_learning_unavailable' : 'no_material'),
      ...(quiescenceHeld ? {
        deferredActiveSessionCount: backlogPlan.deferredActiveSessionCount,
        nextQuiescenceAt: backlogPlan.nextQuiescenceAt ?? null,
      } : {}),
      finalLearningAvailable,
      pendingFinalCount,
      stage2Backend: stage2Res.backend,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  if (!forceRun && runsToday >= (trigger.maxRunsPerDay ?? 100)) {
    return {
      shouldRun: false,
      reason: 'daily_run_cap_reached',
      runsToday,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const thresholdEnabled = trigger.thresholdEnabled !== false;
  const scheduleEnabled = trigger.scheduleEnabled !== false;
  if (!forceRun && !thresholdEnabled && !scheduleEnabled) {
    return {
      shouldRun: false,
      reason: 'triggers_disabled',
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const workThreshold = Math.max(1, Number(trigger.workItems ?? 3));
  const feedbackThreshold = Math.max(1, Number(trigger.feedbackItems ?? 1));
  const workThresholdMet = useWork && totalWorkEligible >= workThreshold;
  const feedbackThresholdMet = useFeedback && feedbackEligible >= feedbackThreshold;
  const finalThresholdMet = finalEligible >= 1;
  const queuedRelearnMet = queuedRelearnEligible >= 1;
  const thresholdMet = workThresholdMet || feedbackThresholdMet || finalThresholdMet || queuedRelearnMet || autoDistillEligible;

  const cooldownMs = Math.max(0, Number(trigger.cooldownMinutes ?? 60)) * 60_000;
  const cooldownUntil = lastDreamAt != null && cooldownMs > 0 ? lastDreamAt + cooldownMs : null;
  const inThresholdCooldown = Boolean(!forceRun && cooldownUntil && now < cooldownUntil);
  const scheduleEligibleNow = Boolean(scheduleEnabled && scheduleDue);

  let triggerReason = null;
  if (forceRun) {
    triggerReason = 'manual';
  } else if (scheduleEligibleNow) {
    triggerReason = scheduleSpec.mode === 'daily' ? 'daily' : 'interval';
  } else if (thresholdEnabled && thresholdMet && !inThresholdCooldown) {
    triggerReason = workThresholdMet
      ? 'work-threshold'
      : feedbackThresholdMet
        ? 'feedback-threshold'
        : queuedRelearnMet
          ? 'queued-relearn'
          : 'pending-final';
  } else if (thresholdEnabled && thresholdMet && inThresholdCooldown) {
    return {
      shouldRun: false,
      reason: 'cooldown_active',
      nextEligibleAt: cooldownUntil,
      cooldownUntil,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  } else {
    return {
      shouldRun: false,
      reason: scheduleEnabled && !thresholdEnabled ? 'not_scheduled' : 'below_threshold',
      nextScheduledAt,
      cooldownUntil: inThresholdCooldown ? cooldownUntil : null,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const requiredIdleMs = Math.max(0, Number(trigger.idleMinutes ?? 20)) * 60_000;
  if (!forceRun && requiredIdleMs > 0 && idleMs !== null && idleMs < requiredIdleMs) {
    return {
      shouldRun: false,
      reason: 'not_idle',
      trigger: triggerReason,
      idleMs,
      requiredIdleMs,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const stages = [];
  if (queuedRelearnCount >= 1) {
    stages.push({ mode: 'queued_relearn', count: queuedRelearnCount });
  }
  if (useFeedback && pendingFeedback >= (triggerReason === 'feedback-threshold' ? feedbackThreshold : 1)) {
    stages.push({ mode: 'feedback_learning', count: pendingFeedback });
  }
  if (useWork && unclassifiedCorpus >= 1) {
    stages.push({ mode: 'classification', count: unclassifiedCorpus, profile: clsRoleProf });
  }
  // H01 + F08: Partition historical backlog vs fresh daily increments BEFORE first freeze;
  // route historical backlog through frozen run-scoped historical_prelearning while keeping fresh daily turns independent!
  if (useWork && effectivePendingCorpus >= 1) {
    if (backlogPlan.needsHistoricalPrelearning && !backlogPlan.activeHistoricalRun) {
      stages.push({
        mode: 'historical_prelearning',
        scopeKind: 'historical_backlog',
        count: backlogPlan.historicalCount ?? backlogPlan.unprelearnedCount,
        profile: preRoleProf,
        formalProfile: formalRoleProf,
        spanDays: backlogPlan.spanDays,
        historicalSpanDays: backlogPlan.historicalSpanDays ?? backlogPlan.spanDays,
        distinctProjectCount: backlogPlan.distinctProjectCount,
        unmappedCount: backlogPlan.unmappedCount,
        freshCutoffAt: backlogPlan.freshCutoffAt ?? null,
        reason: backlogPlan.reason,
      });
      if (effectiveFreshCount > 0) {
        stages.push({
          mode: 'formal_learning',
          scopeKind: 'fresh_incremental',
          count: effectiveFreshCount,
          profile: formalRoleProf,
          freshCutoffAt: backlogPlan.freshCutoffAt ?? null,
        });
      }
    } else if (backlogPlan.activeHistoricalRun) {
      if (effectiveFreshCount > 0) {
        stages.push({
          mode: 'formal_learning',
          scopeKind: 'fresh_incremental',
          count: effectiveFreshCount,
          profile: formalRoleProf,
          freshCutoffAt: backlogPlan.freshCutoffAt ?? null,
        });
      } else if (!backlogPlan.needsHistoricalPrelearning && (backlogPlan.historicalCount ?? 0) > 0) {
        stages.push({
          mode: 'formal_learning',
          scopeKind: 'non_frozen',
          count: backlogPlan.historicalCount,
          profile: formalRoleProf,
        });
      }
    } else {
      stages.push({ mode: 'formal_learning', scopeKind: 'all_ready', count: effectivePendingCorpus, profile: formalRoleProf });
    }
  }
  if (pendingFinalCount > 0 && finalLearningAvailable) {
    stages.push({
      mode: 'final_learning',
      subtask: 'adjudication',
      count: pendingFinalCount,
      profile: sovereignProfile,
      stage2Backend: stage2Res.backend,
      ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
    });
  } else if (autoDistillEligible) {
    stages.push({
      mode: 'final_learning',
      subtask: 'domain_distillation',
      count: 0,
      profile: sovereignProfile,
      stage2Backend: stage2Res.backend,
      ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
    });
  }

  return {
    shouldRun: stages.length > 0,
    reason: stages.length > 0 ? 'ready' : (pendingFinalCount > 0 && !finalLearningAvailable ? 'final_learning_unavailable' : 'no_material'),
    trigger: triggerReason,
    singleStageDefault: Boolean(dream.singleStageDefault ?? true),
    profile: formalRoleProf,
    prelearningProfile: preRoleProf,
    sovereignProfile,
    finalLearningAvailable,
    pendingFinalCount,
    distillationChanged,
    backlogPlan: {
      needsHistoricalPrelearning: backlogPlan.needsHistoricalPrelearning,
      historicalCount: backlogPlan.historicalCount ?? backlogPlan.unprelearnedCount,
      unprelearnedCount: backlogPlan.unprelearnedCount,
      totalReadyUnprelearnedCount: backlogPlan.totalReadyUnprelearnedCount ?? backlogPlan.unprelearnedCount,
      freshIncrementalCount: backlogPlan.freshIncrementalCount ?? 0,
      settledFreshCount: backlogPlan.settledFreshCount ?? backlogPlan.freshIncrementalCount ?? 0,
      deferredActiveSessionCount: backlogPlan.deferredActiveSessionCount ?? 0,
      nextQuiescenceAt: backlogPlan.nextQuiescenceAt ?? null,
      freshCutoffAt: backlogPlan.freshCutoffAt ?? null,
      freshWindowHours: backlogPlan.freshWindowHours ?? 24,
      spanDays: backlogPlan.spanDays ?? 0,
      historicalSpanDays: backlogPlan.historicalSpanDays ?? backlogPlan.spanDays ?? 0,
      oldestHistoricalAgeDays: backlogPlan.oldestHistoricalAgeDays ?? 0,
      distinctProjectCount: backlogPlan.distinctProjectCount ?? 0,
      unmappedCount: backlogPlan.unmappedCount ?? 0,
      activeRunId: backlogPlan.activeHistoricalRun?.runId ?? null,
      reason: backlogPlan.reason ?? 'no_backlog',
    },
    stage2Backend: stage2Res.backend,
    pendingSovereignCount: pendingSovereignCorpus,
    classificationProfile: clsRoleProf,
    nextScheduledAt,
    cooldownUntil: null,
    scheduleSpec,
    stages,
    counts,
  };
}
