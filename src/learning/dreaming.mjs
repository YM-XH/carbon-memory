import { loadPolicy, resolveRoleModelConfig } from '../core/policy.mjs';
import { checkDistillationInputChanged, DISTILLATION_SCHEMA_VERSION, entryMatchesFinalScope } from '../governance/evidence-lineage.mjs';
import { computeVersionDelta, filterStaleFlagsForProfile, scanVaultStructuralAnomalies } from './final-radar.mjs';
import { loadProviderProfile } from './providers.mjs';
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

function normalizeStage2BackendName(raw) {
  if (raw === 'work_model_pack') return 'work_model';
  return VALID_STAGE2_BACKENDS.includes(raw) ? raw : 'auto';
}

export function resolveFinalLearningConfig(policy = {}) {
  const dream = policy?.dreaming ?? {};
  const raw = dream.finalLearning && typeof dream.finalLearning === 'object' ? dream.finalLearning : {};
  const legacyEnabled = dream.autoDistillation === true;
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : legacyEnabled;
  const periodicMode = raw.periodicMode === 'scope_rotation' ? 'scope_rotation' : 'vault_atlas';
  const scheduleMode = raw.scheduleMode === 'interval' ? 'interval' : 'daily';
  const dailyStr = typeof raw.dailyAt === 'string' && /^\d{1,2}:\d{2}$/.test(raw.dailyAt.trim())
    ? raw.dailyAt.trim()
    : '03:30';
  const [rawH, rawM] = dailyStr.split(':').map(Number);
  const hour = Math.max(0, Math.min(23, Number.isFinite(rawH) ? rawH : 3));
  const minute = Math.max(0, Math.min(59, Number.isFinite(rawM) ? rawM : 30));
  const clampNum = (val, fallback, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
  };
  const clampFloat = (val, fallback, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Number(n.toFixed(2)))) : fallback;
  };
  return {
    enabled,
    periodicMode,
    autoAdjudication: raw.autoAdjudication !== false,
    autoDistillation: raw.autoDistillation !== false,
    autoSynthesis: raw.autoSynthesis !== false,
    autoRelearnAudit: raw.autoRelearnAudit !== false,
    scheduleMode,
    dailyAt: `${pad2(hour)}:${pad2(minute)}`,
    hour,
    minute,
    intervalHours: clampNum(raw.intervalHours, 24, 1, 720),
    cooldownHours: clampNum(raw.cooldownHours, periodicMode === 'vault_atlas' ? 168 : 12, 0, 720),
    maxIntervalDays: clampNum(raw.maxIntervalDays, 14, 1, 90),
    adjudicationCooldownMinutes: clampNum(raw.adjudicationCooldownMinutes, 15, 0, 1440),
    minChangedEntries: clampNum(raw.minChangedEntries, periodicMode === 'vault_atlas' ? 8 : 5, 1, 500),
    minPressureScore: clampNum(raw.minPressureScore, 30, 1, 500),
    maxRunsPerDay: clampNum(raw.maxRunsPerDay, periodicMode === 'vault_atlas' ? 1 : 2, 1, 50),
    maxRunsPerMonth: clampNum(raw.maxRunsPerMonth, 4, 1, 120),
    monthlyBudgetSoftUsd: clampFloat(raw.monthlyBudgetSoftUsd, 10, 0, 500),
    maxTargetsPerRun: clampNum(raw.maxTargetsPerRun, 25, 5, 80),
    maxReadEntriesPerRun: clampNum(raw.maxReadEntriesPerRun, 15, 3, 40),
  };
}

const PERIODIC_FINAL_SUBTASKS_SQL = "('domain_distillation', 'cross_period_synthesis', 'vault_atlas_synthesis')";

export function evaluateFinalLearningSchedule({
  root = null,
  stateDb,
  indexDb = null,
  policy = null,
  profile = null,
  now = Date.now(),
  forceRun = false,
  host = null,
  runtimeDir = null,
} = {}) {
  const effPolicy = policy ?? (root ? loadPolicy(root, { host, runtimeDir }) : {});
  const cfg = resolveFinalLearningConfig(effPolicy);
  const stage2Res = resolveStage2Backend(effPolicy);
  const sovereignProfile = stage2Res.autoDispatch ? stage2Res.profileId : null;
  const available = Boolean(stage2Res.autoDispatch && sovereignProfile);
  let resolvedFinalProfile = (profile && typeof profile === 'object') ? profile : null;
  if (!resolvedFinalProfile && root && sovereignProfile) {
    try {
      resolvedFinalProfile = loadProviderProfile(root, sovereignProfile, { host, runtimeDir }) ?? null;
    } catch {
      resolvedFinalProfile = null;
    }
  }
  if (effPolicy?.models?.finalLearning?.dataAccess) {
    resolvedFinalProfile = {
      ...(resolvedFinalProfile ?? { id: sovereignProfile ?? 'finalLearning' }),
      dataAccess: resolvedFinalProfile?.dataAccess ?? effPolicy.models.finalLearning.dataAccess,
    };
  }

  let pendingFinalCount = 0;
  if (indexDb) {
    try {
      pendingFinalCount = Number(
        indexDb.prepare("SELECT COUNT(*) AS c FROM review_cases WHERE status = 'pending_final'").get()?.c ?? 0,
      );
    } catch {}
  }

  // Use LOCAL midnight & local month start to match local dailyAt!
  const localDayStartDate = new Date(now);
  localDayStartDate.setHours(0, 0, 0, 0);
  const dayStart = localDayStartDate.getTime();
  const localMonthStartDate = new Date(now);
  localMonthStartDate.setDate(1);
  localMonthStartDate.setHours(0, 0, 0, 0);
  const monthStart = localMonthStartDate.getTime();

  let periodicRunsToday = 0;
  let periodicRunsThisMonth = 0;
  let monthlyFinalSpendUsd = 0;
  let lastPeriodicAt = null;
  let lastAdjFailedAt = null;
  if (stateDb) {
    try {
      periodicRunsToday = Number(
        stateDb.prepare(
          `SELECT COUNT(*) AS c FROM learning_tasks WHERE mode = 'final_learning' AND origin = 'dream' AND subtask IN ${PERIODIC_FINAL_SUBTASKS_SQL} AND status != 'cancelled' AND created_at >= ?`,
        ).get(dayStart)?.c ?? 0,
      );
      periodicRunsThisMonth = Number(
        stateDb.prepare(
          `SELECT COUNT(*) AS c FROM learning_tasks WHERE mode = 'final_learning' AND origin = 'dream' AND subtask IN ${PERIODIC_FINAL_SUBTASKS_SQL} AND status != 'cancelled' AND created_at >= ?`,
        ).get(monthStart)?.c ?? 0,
      );
      const lp = stateDb.prepare(
        `SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM learning_tasks WHERE mode = 'final_learning' AND subtask IN ${PERIODIC_FINAL_SUBTASKS_SQL} AND status != 'cancelled'`,
      ).get()?.ts;
      lastPeriodicAt = lp != null ? Number(lp) : null;
      const laf = stateDb.prepare(
        "SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM learning_tasks WHERE mode = 'final_learning' AND subtask = 'adjudication' AND status = 'failed'",
      ).get()?.ts;
      lastAdjFailedAt = laf != null ? Number(laf) : null;
      const spendRow = stateDb.prepare(`
        SELECT COALESCE(SUM(CASE WHEN ua.settled_micros IS NOT NULL THEN ua.settled_micros ELSE COALESCE(ua.reserved_micros, 0) END), 0) AS total_micros
        FROM usage_attempts ua
        JOIN usage_operations uo ON uo.operation_id = ua.operation_id
        WHERE uo.stage = 'final_learning'
          AND ua.lifecycle_state NOT IN ('created_not_sent', 'provider_confirmed_unexecuted')
          AND ua.created_at >= ?
      `).get(monthStart);
      monthlyFinalSpendUsd = Number((Number(spendRow?.total_micros ?? 0) / 1_000_000).toFixed(4));
    } catch {}
  }

  // Always compute fast L0 radar summary (<50ms, $0)
  let radar;
  try {
    radar = scanVaultStructuralAnomalies(stateDb, indexDb, { now });
  } catch {
    radar = scanVaultStructuralAnomalies(stateDb, null, { now });
  }

  let dueStage = null;
  let adjudicationDue = false;
  let adjudicationCooldownUntil = null;

  // Priority 1 (L1 Event Fast-Track): Pending final adjudications (NEVER blocked by L2 monthly budget cap!)
  if (available && cfg.autoAdjudication && pendingFinalCount > 0) {
    const adjCoolMs = cfg.adjudicationCooldownMinutes * 60_000;
    if (!forceRun && lastAdjFailedAt != null && adjCoolMs > 0 && now < lastAdjFailedAt + adjCoolMs) {
      adjudicationCooldownUntil = lastAdjFailedAt + adjCoolMs;
    } else {
      adjudicationDue = true;
      dueStage = {
        mode: 'final_learning',
        subtask: 'adjudication',
        count: pendingFinalCount,
        profile: sovereignProfile,
        maxTargets: cfg.maxTargetsPerRun,
        stage2Backend: stage2Res.backend,
        ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
      };
    }
  }

  // Priority 2 (L1 Event Fast-Track): Unaudited completed relearn runs
  let relearnAuditDue = false;
  let unauditedRelearnRunId = null;
  if (available && cfg.enabled && cfg.autoRelearnAudit && stateDb) {
    try {
      const relearnRuns = stateDb.prepare(
        "SELECT DISTINCT run_id FROM learning_tasks WHERE purpose = 'relearn' AND run_id IS NOT NULL ORDER BY created_at DESC LIMIT 20",
      ).all();
      const adjCoolMs = cfg.adjudicationCooldownMinutes * 60_000;
      for (const rr of relearnRuns) {
        const rid = rr.run_id;
        if (!rid) continue;
        const activeCount = Number(
          stateDb.prepare("SELECT COUNT(*) AS c FROM learning_tasks WHERE run_id = ? AND purpose = 'relearn' AND status IN ('queued', 'running')").get(rid)?.c ?? 0,
        );
        if (activeCount > 0) continue;
        const doneCount = Number(
          stateDb.prepare("SELECT COUNT(*) AS c FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning' AND status IN ('completed', 'partial')").get(rid)?.c ?? 0,
        );
        if (doneCount === 0) continue;
        const audited = stateDb.prepare('SELECT 1 FROM runtime_kv WHERE key = ? LIMIT 1').get(`relearn_audited:${rid}`);
        if (audited) continue;
        if (!forceRun && adjCoolMs > 0) {
          const lastFail = stateDb.prepare(
            "SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM learning_tasks WHERE mode = 'final_learning' AND subtask = 'relearn_audit' AND run_id = ? AND status = 'failed'",
          ).get(rid)?.ts;
          if (lastFail != null && now < Number(lastFail) + adjCoolMs) continue;
        }
        unauditedRelearnRunId = rid;
        relearnAuditDue = true;
        if (!dueStage) {
          dueStage = {
            mode: 'final_learning',
            subtask: 'relearn_audit',
            runId: rid,
            scopeKey: rid,
            count: 1,
            profile: sovereignProfile,
            maxTargets: cfg.maxTargetsPerRun,
            stage2Backend: stage2Res.backend,
            ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
          };
        }
        break;
      }
    } catch {}
  }

  // Priority 3 (L2 Periodic): Monthly budget & run cap guards
  const dailyCapReached = !forceRun && periodicRunsToday >= cfg.maxRunsPerDay;
  const monthlyCapReached = !forceRun && periodicRunsThisMonth >= cfg.maxRunsPerMonth;
  const monthlyBudgetExceeded = !forceRun && cfg.monthlyBudgetSoftUsd > 0 && monthlyFinalSpendUsd >= cfg.monthlyBudgetSoftUsd;
  const cooldownUntil = lastPeriodicAt != null && cfg.cooldownHours > 0
    ? lastPeriodicAt + cfg.cooldownHours * 3_600_000
    : null;
  const inCooldown = !forceRun && cooldownUntil != null && now < cooldownUntil;

  let nextScheduledAt = null;
  let windowDue = false;
  let candidates = [];
  let topCandidate = null;
  let periodicDue = false;
  let authorizedActionableStaleFlagsCount = Number(radar.summary?.actionableStaleFlagsCount ?? 0);
  let unauthorizedStaleFlagsCount = 0;

  if (cfg.periodicMode === 'vault_atlas') {
    const anchorAt = lastPeriodicAt ?? radar.baselineSavedAt ?? null;
    const daysSinceLast = anchorAt != null ? (now - anchorAt) / 86_400_000 : 0;
    const actionableStaleCount = Number(radar.summary?.actionableStaleFlagsCount ?? 0);
    const authorizedActionableStaleFlags = filterStaleFlagsForProfile(
      (radar.governanceSignals?.staleFlags ?? []).filter((f) => !f.hasPendingReview),
      { profile: resolvedFinalProfile, policy: effPolicy, recipient: 'final_learning' },
    );
    authorizedActionableStaleFlagsCount = authorizedActionableStaleFlags.length;
    unauthorizedStaleFlagsCount = Math.max(0, actionableStaleCount - authorizedActionableStaleFlagsCount);
    const effectivePressureScore = Number((
      radar.pressureScore
      - 6.0 * Math.min(actionableStaleCount, 10)
      + 6.0 * Math.min(authorizedActionableStaleFlagsCount, 10)
    ).toFixed(2));
    const staleTriggered = authorizedActionableStaleFlagsCount > 0;
    const pressureTriggered = effectivePressureScore >= cfg.minPressureScore && radar.delta.changedCount >= cfg.minChangedEntries;
    const maxIntervalTriggered = anchorAt != null && daysSinceLast >= cfg.maxIntervalDays && radar.delta.changedCount >= Math.min(3, cfg.minChangedEntries);
    const hasWork = Boolean(forceRun || staleTriggered || (radar.delta.hasBaseline ? (pressureTriggered || maxIntervalTriggered) : (radar.delta.changedCount >= cfg.minChangedEntries)));

    if (cfg.scheduleMode === 'interval') {
      const intervalMs = cfg.intervalHours * 3_600_000;
      nextScheduledAt = anchorAt != null ? anchorAt + intervalMs : null;
      windowDue = anchorAt == null ? hasWork : (now >= nextScheduledAt);
    } else {
      const { latestSlot, nextSlot } = computeDailySlots(now, cfg.hour, cfg.minute);
      if (lastPeriodicAt != null) {
        if (lastPeriodicAt < latestSlot) {
          windowDue = true;
        } else if (cfg.maxRunsPerDay > 1 && periodicRunsToday < cfg.maxRunsPerDay && cfg.cooldownHours > 0 && now >= lastPeriodicAt + cfg.cooldownHours * 3_600_000) {
          windowDue = true;
        } else {
          windowDue = false;
        }
      } else {
        windowDue = hasWork && now >= latestSlot && (now - latestSlot <= 30 * 60_000 || radar.baselineSavedAt == null || radar.baselineSavedAt <= latestSlot);
      }
      nextScheduledAt = windowDue ? latestSlot : nextSlot;
    }

    if (available && cfg.enabled && hasWork) {
      candidates = [{
        subtask: 'vault_atlas_synthesis',
        domain: null,
        project: null,
        scopeKey: 'vault:atlas',
        changedCount: radar.delta.changedCount,
        pressureScore: effectivePressureScore,
        actionableStaleFlagsCount: authorizedActionableStaleFlagsCount,
        lastSavedAt: anchorAt ?? 0,
        earliestChangedAt: radar.baselineSavedAt ?? null,
      }];
      topCandidate = candidates[0];
    }

    periodicDue = Boolean(
      available &&
      cfg.enabled &&
      topCandidate &&
      (forceRun || (!dailyCapReached && !monthlyCapReached && !monthlyBudgetExceeded && !inCooldown && windowDue)),
    );
    if (periodicDue && !dueStage) {
      dueStage = {
        mode: 'final_learning',
        subtask: 'vault_atlas_synthesis',
        scopeKey: 'vault:atlas',
        count: radar.delta.changedCount,
        pressureScore: effectivePressureScore,
        maxTargets: cfg.maxReadEntriesPerRun,
        profile: sovereignProfile,
        stage2Backend: stage2Res.backend,
        ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
      };
    }
  } else {
    // Fixed legacy scope_rotation mode (excludes parked/archived/done projects, unified scope matching, version-map delta, DISTILLATION_SCHEMA_VERSION)
    if (available && cfg.enabled && indexDb && stateDb && (cfg.autoDistillation || cfg.autoSynthesis)) {
      let activePubEntries = [];
      try {
        activePubEntries = indexDb.prepare(`
          SELECT id, version, form, cognition_kind, zone, knowledge_kind, project_status, memberships_json, tags_json, updated_at
          FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
        `).all();
      } catch {}

      const evaluateCandidate = ({ subtask, domain = null, project = null, scopeKey }) => {
        try {
          const fp = checkDistillationInputChanged(stateDb, indexDb, {
            scope: scopeKey,
            subtask,
            policyEpoch: DISTILLATION_SCHEMA_VERSION,
          });
          if (!fp.changed) return null;
          const sinceTs = Number(fp.savedAt ?? 0);
          let changedCount = 0;
          let earliestChangedAt = null;
          if (fp.savedEntryVersions) {
            const scopedVers = {};
            for (const e of activePubEntries) {
              if (!entryMatchesFinalScope(e, { scope: scopeKey, subtask })) continue;
              scopedVers[e.id] = String(e.version ?? '');
            }
            const d = computeVersionDelta(scopedVers, fp.savedEntryVersions);
            changedCount = d.changedCount;
            earliestChangedAt = sinceTs > 0 ? sinceTs : now;
          } else {
            for (const e of activePubEntries) {
              if (!entryMatchesFinalScope(e, { scope: scopeKey, subtask })) continue;
              const upd = Number(e.updated_at ?? 0);
              if (upd > sinceTs) {
                changedCount += 1;
                if (upd > 0 && (earliestChangedAt === null || upd < earliestChangedAt)) {
                  earliestChangedAt = upd;
                }
              }
            }
          }
          if (!forceRun && changedCount < cfg.minChangedEntries) return null;
          return {
            subtask,
            domain,
            project,
            scopeKey,
            changedCount,
            lastSavedAt: sinceTs,
            earliestChangedAt,
          };
        } catch {
          return null;
        }
      };

      if (cfg.autoDistillation) {
        const domainIds = activePubEntries
          .filter((e) => e.form === 'cognition' && e.cognition_kind === 'domain')
          .map((e) => e.id);
        if (domainIds.length > 0) {
          for (const did of domainIds) {
            const cand = evaluateCandidate({ subtask: 'domain_distillation', domain: did, project: null, scopeKey: did });
            if (cand) candidates.push(cand);
          }
        } else {
          const cand = evaluateCandidate({ subtask: 'domain_distillation', domain: null, project: null, scopeKey: 'global' });
          if (cand) candidates.push(cand);
        }
      }

      if (cfg.autoSynthesis) {
        // Exclude parked / archived / done projects!
        const projectIds = activePubEntries
          .filter((e) => e.form === 'cognition' && e.cognition_kind === 'project' && !['parked', 'archived', 'done'].includes(e.project_status || 'active'))
          .map((e) => e.id);
        if (projectIds.length > 0) {
          for (const pid of projectIds) {
            const cand = evaluateCandidate({ subtask: 'cross_period_synthesis', domain: null, project: pid, scopeKey: pid });
            if (cand) candidates.push(cand);
          }
        } else {
          const cand = evaluateCandidate({ subtask: 'cross_period_synthesis', domain: null, project: null, scopeKey: 'global' });
          if (cand) candidates.push(cand);
        }
      }

      candidates.sort((a, b) =>
        (a.lastSavedAt - b.lastSavedAt) ||
        (b.changedCount - a.changedCount) ||
        ((a.subtask === 'domain_distillation' ? 0 : 1) - (b.subtask === 'domain_distillation' ? 0 : 1)) ||
        a.scopeKey.localeCompare(b.scopeKey),
      );
    }

    topCandidate = candidates[0] ?? null;
    if (cfg.scheduleMode === 'interval') {
      const intervalMs = cfg.intervalHours * 3_600_000;
      const anchor = lastPeriodicAt ?? topCandidate?.earliestChangedAt ?? null;
      if (anchor != null) {
        nextScheduledAt = anchor + intervalMs;
      }
      windowDue = lastPeriodicAt == null
        ? Boolean(topCandidate)
        : (nextScheduledAt != null && now >= nextScheduledAt);
    } else {
      const { latestSlot, nextSlot } = computeDailySlots(now, cfg.hour, cfg.minute);
      if (lastPeriodicAt != null) {
        if (lastPeriodicAt < latestSlot) {
          windowDue = true;
        } else if (cfg.maxRunsPerDay > 1 && periodicRunsToday < cfg.maxRunsPerDay && cfg.cooldownHours > 0 && now >= lastPeriodicAt + cfg.cooldownHours * 3_600_000) {
          windowDue = true;
        } else {
          windowDue = false;
        }
      } else {
        windowDue = now >= latestSlot && (
          (now - latestSlot <= 30 * 60_000) ||
          (topCandidate?.earliestChangedAt != null && topCandidate.earliestChangedAt <= latestSlot)
        );
      }
      nextScheduledAt = windowDue ? latestSlot : nextSlot;
    }

    periodicDue = Boolean(topCandidate && (forceRun || (!dailyCapReached && !monthlyCapReached && !monthlyBudgetExceeded && !inCooldown && windowDue)));
    if (periodicDue && !dueStage) {
      dueStage = {
        mode: 'final_learning',
        subtask: topCandidate.subtask,
        domain: topCandidate.domain,
        project: topCandidate.project,
        scopeKey: topCandidate.scopeKey,
        count: topCandidate.changedCount,
        maxTargets: cfg.maxTargetsPerRun,
        profile: sovereignProfile,
        stage2Backend: stage2Res.backend,
        ...(stage2Res.stageOverride ? { stageOverride: stage2Res.stageOverride } : {}),
      };
    }
  }

  let reason = 'idle';
  if (!available) reason = stage2Res.reason || 'final_learning_unavailable';
  else if (adjudicationDue) reason = 'pending_final';
  else if (relearnAuditDue) reason = 'relearn_audit_due';
  else if (periodicDue) reason = 'periodic_due';
  else if (adjudicationCooldownUntil) reason = 'adjudication_cooldown';
  else if (!cfg.enabled) reason = 'periodic_disabled';
  else if (monthlyBudgetExceeded) reason = 'monthly_budget_cap_reached';
  else if (monthlyCapReached) reason = 'monthly_run_cap_reached';
  else if (!topCandidate) reason = 'below_min_changes';
  else if (dailyCapReached) reason = 'daily_run_cap_reached';
  else if (inCooldown) reason = 'cooldown_active';
  else if (!windowDue) reason = 'not_scheduled';

  return {
    available,
    enabled: cfg.enabled,
    periodicMode: cfg.periodicMode,
    backend: stage2Res.backend,
    profileId: sovereignProfile,
    config: cfg,
    pendingFinalCount,
    adjudicationDue,
    adjudicationCooldownUntil,
    relearnAuditDue,
    unauditedRelearnRunId,
    periodicDue,
    periodicRunsToday,
    maxRunsPerDay: cfg.maxRunsPerDay,
    periodicRunsThisMonth,
    maxRunsPerMonth: cfg.maxRunsPerMonth,
    monthlyFinalSpendUsd,
    monthlyBudgetSoftUsd: cfg.monthlyBudgetSoftUsd,
    lastPeriodicAt,
    nextScheduledAt,
    cooldownUntil,
    reason,
    dueStage,
    hasBaseline: radar.hasBaseline,
    authorizedActionableStaleFlagsCount,
    unauthorizedStaleFlagsCount,
    radarSummary: {
      hasBaseline: radar.hasBaseline,
      baselineSavedAt: radar.baselineSavedAt,
      pressureScore: radar.pressureScore,
      deltaChangedCount: radar.delta.changedCount,
      deltaAdded: radar.delta.added.length,
      deltaModified: radar.delta.modified.length,
      deltaDeleted: radar.delta.deleted.length,
      ...radar.summary,
    },
    candidates: candidates.slice(0, 50),
  };
}

// Shared Stage-4 strong-model backend resolver (honors BOTH policy.models.finalLearning & policy.dreaming)
export function resolveStage2Backend(policy = {}, { explicitProfileId = null } = {}) {
  const dream = policy?.dreaming ?? {};
  const finalRole = policy?.models?.finalLearning ?? {};
  const dreamBackend = normalizeStage2BackendName(dream.stage2Backend);
  const roleBackend = normalizeStage2BackendName(finalRole.backend);
  const configured = dreamBackend !== 'auto' ? dreamBackend : (roleBackend !== 'auto' ? roleBackend : 'auto');
  const sovId = explicitProfileId || finalRole.profile || dream.sovereignProfile || null;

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
  // 'auto' (default): honor sovereignProfile / models.finalLearning.profile if configured, else work_model handoff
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
  const stage2Res = resolveStage2Backend(policy);
  const sovereignProfile = stage2Res.autoDispatch ? stage2Res.profileId : null;
  const finalLearningAvailable = Boolean(stage2Res.autoDispatch && sovereignProfile);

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

  // Independent low-frequency strong-model scheduler (adjudication / relearn_audit / periodic distillation & synthesis)
  const finalLearningSchedule = evaluateFinalLearningSchedule({
    root,
    stateDb,
    indexDb,
    policy,
    now,
    forceRun,
    host,
    runtimeDir,
  });
  const distillationChanged = Boolean(finalLearningSchedule.candidates?.some((c) => c.subtask === 'domain_distillation'));
  const relearnAuditEligible = Boolean(finalLearningSchedule.relearnAuditDue);
  const periodicFinalEligible = Boolean(finalLearningSchedule.periodicDue);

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
  const finalEligible = finalLearningSchedule.adjudicationDue ? pendingFinalCount : 0;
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

  if (totalWorkEligible === 0 && feedbackEligible === 0 && finalEligible === 0 && queuedRelearnEligible === 0 && !relearnAuditEligible && !periodicFinalEligible) {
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
      finalLearningSchedule,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  if (!forceRun && runsToday >= (trigger.maxRunsPerDay ?? 100) && !relearnAuditEligible && !periodicFinalEligible) {
    return {
      shouldRun: false,
      reason: 'daily_run_cap_reached',
      runsToday,
      finalLearningSchedule,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const thresholdEnabled = trigger.thresholdEnabled !== false;
  const scheduleEnabled = trigger.scheduleEnabled !== false;
  if (!forceRun && !thresholdEnabled && !scheduleEnabled && !relearnAuditEligible && !periodicFinalEligible) {
    return {
      shouldRun: false,
      reason: 'triggers_disabled',
      finalLearningSchedule,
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
  const thresholdMet = workThresholdMet || feedbackThresholdMet || finalThresholdMet || queuedRelearnMet;

  const cooldownMs = Math.max(0, Number(trigger.cooldownMinutes ?? 60)) * 60_000;
  const cooldownUntil = lastDreamAt != null && cooldownMs > 0 ? lastDreamAt + cooldownMs : null;
  const inThresholdCooldown = Boolean(!forceRun && cooldownUntil && now < cooldownUntil);
  const scheduleEligibleNow = Boolean(scheduleEnabled && scheduleDue);
  const fastWorkOrFeedbackScheduled = scheduleEligibleNow && (totalWorkEligible > 0 || feedbackEligible > 0 || queuedRelearnEligible > 0 || finalEligible > 0);

  let triggerReason = null;
  if (forceRun) {
    triggerReason = 'manual';
  } else if (fastWorkOrFeedbackScheduled) {
    triggerReason = scheduleSpec.mode === 'daily' ? 'daily' : 'interval';
  } else if (thresholdEnabled && thresholdMet && !inThresholdCooldown) {
    triggerReason = workThresholdMet
      ? 'work-threshold'
      : feedbackThresholdMet
        ? 'feedback-threshold'
        : queuedRelearnMet
          ? 'queued-relearn'
          : 'pending-final';
  } else if (relearnAuditEligible) {
    triggerReason = 'relearn-audit';
  } else if (periodicFinalEligible) {
    triggerReason = 'final-schedule';
  } else if (thresholdEnabled && thresholdMet && inThresholdCooldown) {
    return {
      shouldRun: false,
      reason: 'cooldown_active',
      nextEligibleAt: cooldownUntil,
      cooldownUntil,
      finalLearningSchedule,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  } else {
    return {
      shouldRun: false,
      reason: scheduleEnabled && !thresholdEnabled ? 'not_scheduled' : 'below_threshold',
      finalLearningSchedule,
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
      finalLearningSchedule,
      nextScheduledAt,
      scheduleSpec,
      stages: [],
      counts,
    };
  }

  const stages = [];
  // When ONLY final_learning triggered (e.g. final-schedule / relearn-audit / pending-final), do NOT let fast stages starve it or bypass cooldowns!
  if ((triggerReason === 'final-schedule' || triggerReason === 'relearn-audit' || triggerReason === 'pending-final') && finalLearningSchedule.dueStage) {
    stages.push(finalLearningSchedule.dueStage);
  } else {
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
    if (finalLearningSchedule.dueStage) {
      stages.push(finalLearningSchedule.dueStage);
    }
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
    finalLearningSchedule,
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
