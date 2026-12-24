import { CARBON_VERSION, resolveLayout } from '../../core/constants.mjs';
import { loadPolicy } from '../../core/policy.mjs';
import { readVisibilityState } from '../../storage/sqlite-db.mjs';
import { listProviderProfiles, resolveStageModelConfig, STAGE_MODEL_DEFAULTS } from '../../learning/providers.mjs';
import { evaluateDreamingSchedule, readLastDreamCheck, resolveDreamingScheduleSpec, resolveFinalLearningConfig } from '../../learning/dreaming.mjs';
import { isTaskOrphanedRunning } from '../../learning/scheduler.mjs';
import { VALID_TARGET_ZONES } from '../../learning/classifier.mjs';
import { queryActiveWorkCheckpoints } from '../../domain/work-progress.mjs';
import { readLastCollectionState, resolveAllCorpusSources } from '../../corpus/source-resolver.mjs';
import { readCachedUpdateStatus } from '../../platform/updater.mjs';
import {
  countBy,
  CORPUS_PLATFORMS,
  DASHBOARD_REVISION,
  defaultHomes,
  deriveCandidateKind,
  deriveUiType,
  getCredentialStatusCached,
  getDashCtx,
  getScheduleStatusCached,
  hashObject,
  loadAliasesMap,
  MEMORY_GROUPS,
  MEMORY_TYPE_SPECS,
  memoryGroup,
  microsToUsd,
  parseJsonSafe,
  summarizeUsageFromSqlite,
  UI_MEMORY_TYPES,
} from './shared.mjs';

function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function summarizeCorpusProgress(stateDb, indexDb) {
  const rows = stateDb.prepare('SELECT * FROM corpus_progress').all();
  const counts = {
    total: rows.length,
    unclassified: 0,
    classified: 0,
    readyToLearn: 0,
    readyToPrelearn: 0,
    prelearned: 0,
    learned: 0,
    noChange: 0,
    insufficientEvidence: 0,
    skipped: 0,
    retryWait: 0,
    blocked: 0,
    failedClassification: 0,
  };
  const categoryCounts = {};
  const projectMap = new Map();

  // Pull project names from indexDb corpus_records when available
  const nameByKey = new Map();
  if (indexDb) {
    try {
      const pRows = indexDb.prepare('SELECT project_key, MAX(project_name) AS name, MAX(project_path) AS ppath, COUNT(*) AS cnt FROM corpus_records GROUP BY project_key').all();
      for (const pr of pRows) {
        nameByKey.set(pr.project_key, { name: pr.name || pr.project_key, path: pr.ppath || null, count: pr.cnt });
      }
    } catch {}
  }

  for (const r of rows) {
    const st = r.learn_status || 'pending';
    const isTerminal = st === 'skipped' || st === 'learned' || st === 'no_change' || st === 'insufficient_evidence' || st === 'blocked';
    const isUnclassified = !isTerminal && (!r.classified_hash || r.classified_hash !== r.content_hash);
    if (isUnclassified) {
      counts.unclassified++;
      if (r.last_error && String(r.last_error).includes('CLASSIFIER_')) counts.failedClassification++;
    } else if (r.classified_hash && r.classified_hash === r.content_hash) {
      counts.classified++;
    }
    const cat = r.category_id || 'general';
    if (!categoryCounts[cat]) {
      categoryCounts[cat] = { total: 0, readyToLearn: 0, learned: 0, noChange: 0, unclassified: 0, skipped: 0 };
    }
    const cc = categoryCounts[cat];
    cc.total++;
    if (isUnclassified) cc.unclassified++;

    if (st === 'pending' && !isUnclassified) { counts.readyToLearn++; cc.readyToLearn++; }
    if (st === 'pending' && !isUnclassified && !r.prelearned_hash) counts.readyToPrelearn++;
    if (r.prelearned_hash && st !== 'skipped') counts.prelearned++;
    if (st === 'learned') { counts.learned++; cc.learned++; }
    else if (st === 'no_change') { counts.noChange++; cc.noChange++; }
    else if (st === 'insufficient_evidence') counts.insufficientEvidence++;
    else if (st === 'skipped') { counts.skipped++; cc.skipped++; }
    else if (st === 'retry_wait') counts.retryWait++;
    else if (st === 'blocked' || st === 'unconfirmed_hold') counts.blocked++;

    const pk = r.project_key || 'unassigned';
    if (!projectMap.has(pk)) {
      const meta = nameByKey.get(pk);
      const dispName = meta?.name || (pk === 'unassigned' ? '未归属项目' : pk);
      projectMap.set(pk, {
        projectKey: pk,
        key: pk,
        name: dispName,
        label: dispName,
        path: meta?.path ?? null,
        total: 0,
        unclassified: 0,
        readyToLearn: 0,
        learned: 0,
        noChange: 0,
        skipped: 0,
        blocked: 0,
        retryWait: 0,
      });
    }
    const p = projectMap.get(pk);
    p.total++;
    if (isUnclassified) p.unclassified++;
    if (st === 'pending' && !isUnclassified) p.readyToLearn++;
    if (st === 'learned') p.learned++;
    if (st === 'no_change') p.noChange++;
    if (st === 'skipped') p.skipped++;
    if (st === 'blocked' || st === 'unconfirmed_hold') p.blocked++;
    if (st === 'retry_wait') p.retryWait++;
  }

  const projects = [...projectMap.values()].sort((a, b) => b.total - a.total);
  return { counts, categoryCounts, projects };
}

function summarizeFeedbackJobs(stateDb) {
  const rows = stateDb.prepare('SELECT status FROM feedback_jobs').all();
  return {
    total: rows.length,
    pending: rows.filter((r) => r.status === 'pending').length,
    retryWait: rows.filter((r) => r.status === 'retry_wait').length,
    blocked: rows.filter((r) => r.status === 'blocked').length,
    done: rows.filter((r) => ['learned', 'no_change', 'completed'].includes(r.status)).length,
  };
}

function summarizeRecentTasks(stateDb, limit = 12) {
  const tasks = stateDb.prepare('SELECT * FROM learning_tasks ORDER BY created_at DESC LIMIT ?').all(limit);
  return tasks.map((t) => {
    const targets = stateDb.prepare('SELECT status FROM learning_targets WHERE task_id = ?').all(t.task_id);
    const total = targets.length;
    const completed = targets.filter((x) => x.status === 'completed').length;
    const failed = targets.filter((x) => ['isolated', 'failed', 'blocked'].includes(x.status)).length;
    const reqCount = stateDb.prepare('SELECT COUNT(*) AS c FROM usage_operations WHERE task_id = ?').get(t.task_id)?.c ?? 0;
    return {
      id: t.task_id,
      taskId: t.task_id,
      mode: t.mode,
      subtask: t.subtask ?? null,
      scope: parseJsonSafe(t.scope_json, null),
      origin: t.origin,
      profileId: t.profile_id,
      includeMemoryContext: Boolean(t.include_memory_context),
      status: t.status,
      createdAt: t.created_at,
      startedAt: t.created_at,
      updatedAt: t.updated_at,
      endedAt: t.ended_at,
      lastError: t.last_error,
      memoryOps: parseJsonSafe(t.memory_ops_json, {}),
      requestsCount: reqCount,
      progress: { total, completed, failed, remaining: Math.max(0, total - completed - failed) },
      completedCount: completed,
      targetCount: total,
    };
  });
}

function summarizeMemoryInventory(indexDb, stateDb = null) {
  const activeRows = indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active'").all();
  const openReviews = indexDb.prepare("SELECT * FROM review_cases WHERE status = 'open'").all();
  const activeNegs = indexDb.prepare("SELECT DISTINCT id, version FROM observation_events WHERE is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')").all();

  const publishedIds = new Set(activeRows.filter((r) => r.publication === 'published').map((r) => r.id));
  const flaggedPublishedIds = new Set(activeNegs.map((n) => n.id));
  const conflictIds = new Set(openReviews.filter((r) => r.flag_type === 'version_conflict').map((r) => r.id));
  const byId = new Map();
  for (const r of activeRows) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }

  const annotated = activeRows.map((r) => {
    const uiType = deriveUiType(r);
    const hasPub = publishedIds.has(r.id);
    const candKind = deriveCandidateKind(r, hasPub);
    return {
      row: r,
      uiType,
      group: memoryGroup(uiType),
      candKind,
      hasConflict: conflictIds.has(r.id),
      isFlaggedPub: r.publication === 'published' && flaggedPublishedIds.has(r.id),
    };
  });

  const makeReviewSummary = (subset) => {
    const cands = subset.filter((x) => x.row.publication === 'candidate');
    const kc = countBy(cands.map((x) => x.candKind));
    const versionConflicts = subset.filter((x) => x.hasConflict).length;
    const flaggedPublished = subset.filter((x) => x.isFlaggedPub).length;
    const authNew = kc.authorization_new ?? 0;
    const authRev = kc.authorization_revision ?? 0;
    return {
      knowledgeToVerifyNew: kc.knowledge_new ?? 0,
      knowledgeToVerifyRevision: kc.knowledge_revision ?? 0,
      authorizationNew: authNew,
      authorizationRevision: authRev,
      versionConflicts,
      flaggedPublished,
      manualActionRequired: authNew + authRev + versionConflicts + flaggedPublished,
    };
  };

  const groups = {};
  for (const g of MEMORY_GROUPS) {
    const sub = annotated.filter((x) => x.group === g);
    groups[g] = {
      items: new Set(sub.map((x) => x.row.id)).size,
      versions: sub.length,
      published: sub.filter((x) => x.row.publication === 'published').length,
      candidates: sub.filter((x) => x.row.publication === 'candidate').length,
      review: makeReviewSummary(sub),
      ...(g === 'knowledge_network' ? {
        verification: {
          verified: sub.filter((x) => x.row.verification === 'verified').length,
          to_verify: sub.filter((x) => x.row.verification === 'to_verify').length,
          unknown: sub.filter((x) => x.row.verification === 'unknown').length,
        },
      } : {}),
    };
  }

  const types = {};
  for (const t of UI_MEMORY_TYPES) {
    const sub = annotated.filter((x) => x.uiType === t);
    const stat = {
      label: MEMORY_TYPE_SPECS[t]?.label ?? t,
      group: memoryGroup(t),
      items: new Set(sub.map((x) => x.row.id)).size,
      versions: sub.length,
      published: sub.filter((x) => x.row.publication === 'published').length,
      candidates: sub.filter((x) => x.row.publication === 'candidate').length,
      review: makeReviewSummary(sub),
    };
    if (memoryGroup(t) === 'knowledge_network') {
      stat.verification = {
        verified: sub.filter((x) => x.row.verification === 'verified').length,
        to_verify: sub.filter((x) => x.row.verification === 'to_verify').length,
        unknown: sub.filter((x) => x.row.verification === 'unknown').length,
      };
    }
    if (t === 'principle') {
      const scopes = ['personal', 'work', 'unclassified'];
      stat.principleScopes = Object.fromEntries(scopes.map((ps) => [
        ps,
        sub.filter((x) => (x.row.principle_scope || 'unclassified') === ps).length,
      ]));
      stat.byScope = Object.fromEntries(scopes.map((ps) => {
        const sSub = sub.filter((x) => (x.row.principle_scope || 'unclassified') === ps);
        return [ps, {
          items: new Set(sSub.map((x) => x.row.id)).size,
          versions: sSub.length,
          published: sSub.filter((x) => x.row.publication === 'published').length,
          candidates: sSub.filter((x) => x.row.publication === 'candidate').length,
          review: makeReviewSummary(sSub),
        }];
      }));
    }
    types[t] = stat;
  }

  const globalRev = makeReviewSummary(annotated);
  globalRev.v2Conflicts = openReviews.length;
  const multiVersionIds = [...byId.entries()].filter(([, rows]) => new Set(rows.map((r) => r.version)).size > 1).map(([id]) => id);
  const candidatesCount = annotated.filter((x) => x.row.publication === 'candidate').length;

  const inferZone = (r) => r.zone || (r.form === 'skill' || r.mem_type === 'rule' ? 'craft' : r.mem_type === 'idea' ? 'idea' : r.knowledge_kind ? 'knowledge' : (r.cognition_kind === 'project' || r.mem_type === 'experience') ? 'project' : 'knowledge');
  const zones = {};
  for (const z of ['self', 'project', 'knowledge', 'idea', 'craft']) {
    const sub = activeRows.filter((r) => inferZone(r) === z);
    zones[z] = {
      items: new Set(sub.map((r) => r.id)).size,
      published: sub.filter((r) => r.publication === 'published' && !r.historical).length,
      candidates: sub.filter((r) => r.publication === 'candidate').length,
      historical: sub.filter((r) => Boolean(r.historical)).length,
    };
  }
  const tracks = {};
  for (const tr of ['research', 'tool', 'teaching', 'investing', 'life']) {
    tracks[tr] = activeRows.filter((r) => r.publication === 'published' && r.track === tr).length;
  }
  const projectNodesMap = new Map();
  for (const r of activeRows) {
    if (r.publication !== 'published') continue;
    const pIds = parseJsonSafe(r.project_ids_json, []);
    const mems = parseJsonSafe(r.memberships_json, []).map((m) => m?.id ?? m).filter(Boolean);
    for (const pid of new Set([...pIds, ...mems])) {
      projectNodesMap.set(pid, (projectNodesMap.get(pid) ?? 0) + (r.id === pid ? 0 : 1));
    }
  }
  const statusOrder = { active: 0, parked: 1, planned: 2, done: 3 };
  const projectRows = activeRows
    .filter((r) => r.publication === 'published' && r.form === 'cognition' && r.cognition_kind === 'project')
    .map((r) => ({
      id: r.id,
      version: r.version,
      title: r.title || r.id,
      zone: inferZone(r),
      track: r.track || 'research',
      projectStatus: r.project_status || 'active',
      currentStage: r.current_stage || null,
      nextStep: r.next_step || null,
      openQuestions: parseJsonSafe(r.open_questions_json, []),
      eventAt: r.event_at || null,
      updatedAt: r.updated_at || null,
      nodeCount: projectNodesMap.get(r.id) ?? 0,
    }))
    .sort((a, b) => (statusOrder[a.projectStatus] ?? 9) - (statusOrder[b.projectStatus] ?? 9) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const projectStatusCounts = countBy(projectRows.map((p) => p.projectStatus));
  const ideaStatusCounts = countBy(activeRows.filter((r) => inferZone(r) === 'idea' && r.publication === 'published').map((r) => r.idea_status || 'incubating'));
  const coldSkippedCount = (() => {
    try {
      if (!stateDb) return 0;
      return stateDb.prepare("SELECT COUNT(*) AS c FROM corpus_progress WHERE value_level = 'cold_archive' OR triage_reason LIKE 'cold_archive%' OR learn_status = 'skipped'").get().c;
    } catch {
      return 0;
    }
  })();
  const corpusRecTotal = (() => {
    try {
      return indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;
    } catch {
      return 0;
    }
  })();

  return {
    counts: countBy(annotated.map((x) => x.uiType)),
    total: activeRows.length,
    logicalItems: byId.size,
    versionCount: activeRows.length,
    multiVersionIds,
    published: activeRows.filter((r) => r.publication === 'published').length,
    candidates: candidatesCount,
    conflicts: conflictIds.size,
    flaggedVerified: annotated.filter((x) => x.isFlaggedPub).length,
    reviewPending: globalRev.manualActionRequired,
    reviewFlagsCount: openReviews.length,
    groups,
    types,
    fivePlusOne: {
      zones,
      tracks,
      projects: projectRows,
      projectStatusCounts: {
        active: projectStatusCounts.active ?? 0,
        parked: projectStatusCounts.parked ?? 0,
        planned: projectStatusCounts.planned ?? 0,
        done: projectStatusCounts.done ?? 0,
      },
      ideaStatusCounts: {
        incubating: ideaStatusCounts.incubating ?? 0,
        promoted: ideaStatusCounts.promoted ?? 0,
        falsified: ideaStatusCounts.falsified ?? 0,
        parked: ideaStatusCounts.parked ?? 0,
      },
      coldCorpus: {
        total: corpusRecTotal,
        skippedColdArchive: coldSkippedCount,
      },
    },
    verification: groups.knowledge_network.verification,
    identityConflicts: [],
    review: {
      ...globalRev,
      candidates: candidatesCount,
      conflicts: conflictIds.size,
      flaggedVerified: annotated.filter((x) => x.isFlaggedPub).length,
      pendingTotal: globalRev.manualActionRequired,
    },
  };
}

function findEffectiveActiveTask(stateDb, tasks, ctx, now) {
  const activeInMemoryTaskIds = new Set(
    [...(ctx?.learningTasks?.values?.() ?? [])]
      .filter((t) => t && t.status === 'running')
      .map((t) => t.taskId || t.id)
      .filter(Boolean),
  );
  const activeDrainTaskId = ctx?.activeDrain && !ctx.activeDrain.done ? (ctx.activeDrain.activeTaskId ?? null) : null;
  const dbActive = tasks.find((t) => t.status === 'running' && !isTaskOrphanedRunning(
    stateDb,
    { task_id: t.taskId, status: t.status, origin: t.origin, created_at: t.createdAt, updated_at: t.updatedAt },
    { activeInMemoryTaskIds, activeDrainTaskId, now },
  ));
  return dbActive ?? [...(ctx?.learningTasks?.values?.() ?? [])].find((t) => t && t.status === 'running') ?? null;
}

function computeDashboardWatermark({
  stateDb,
  indexDb,
  policy,
  corpusCounts,
  feedbackCounts,
  openConflictsCount,
  unconfirmedHoldsCount,
  latestTask,
  now,
}) {
  const vis = readVisibilityState(stateDb);
  const entryStats = indexDb.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN publication = 'published' THEN 1 ELSE 0 END), 0) AS published,
           COALESCE(SUM(CASE WHEN publication = 'candidate' THEN 1 ELSE 0 END), 0) AS candidates,
           COALESCE(SUM(CASE WHEN form = 'skill' THEN 1 ELSE 0 END), 0) AS skills,
           COALESCE(MAX(updated_at), 0) AS maxUpdatedAt
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active'
  `).get() ?? { total: 0, published: 0, candidates: 0, skills: 0, maxUpdatedAt: 0 };
  const corpusRecordsCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get()?.c ?? 0;
  const todayOpsCount = stateDb.prepare('SELECT COUNT(*) AS c FROM usage_operations WHERE created_at >= ?').get(startOfLocalDay(now))?.c ?? 0;

  const total = Number(entryStats.total ?? 0);
  const published = Number(entryStats.published ?? 0);
  const candidates = Number(entryStats.candidates ?? 0);
  const skills = Number(entryStats.skills ?? 0);
  const maxUpdatedAt = Number(entryStats.maxUpdatedAt ?? 0);

  const dataRevision = [
    vis.snapshot_id ?? '',
    vis.indexed_snapshot_id ?? '',
    vis.alias_epoch ?? 0,
    vis.feedback_epoch ?? 0,
    policy?.policyEpoch ?? 1,
    total,
    published,
    candidates,
    skills,
    maxUpdatedAt,
    corpusRecordsCount,
    corpusCounts.unclassified ?? 0,
    corpusCounts.readyToLearn ?? 0,
    corpusCounts.learned ?? 0,
    corpusCounts.noChange ?? 0,
    corpusCounts.skipped ?? 0,
    corpusCounts.blocked ?? 0,
    corpusCounts.retryWait ?? 0,
    openConflictsCount ?? 0,
    unconfirmedHoldsCount ?? 0,
    feedbackCounts.pending ?? 0,
    feedbackCounts.done ?? 0,
    latestTask?.taskId ?? '',
    latestTask?.status ?? '',
    latestTask?.completedCount ?? 0,
    todayOpsCount,
  ].join('|');

  return {
    dataRevision,
    todayOpsCount,
    visibility: {
      snapshotId: vis.snapshot_id,
      indexedSnapshotId: vis.indexed_snapshot_id,
      aliasEpoch: vis.alias_epoch,
      feedbackEpoch: vis.feedback_epoch,
    },
    entryCounts: {
      total,
      published,
      candidates,
      skills,
      maxUpdatedAt,
    },
  };
}

export function buildDashboardPulse({ root, stateDb, indexDb, host, runtimeDir, now = Date.now() }) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const { counts: corpusCounts } = summarizeCorpusProgress(stateDb, indexDb);
  const feedbackCounts = summarizeFeedbackJobs(stateDb);
  const tasks = summarizeRecentTasks(stateDb, 5);
  const ctx = getDashCtx(root);
  const rawActiveTask = findEffectiveActiveTask(stateDb, tasks, ctx, now);
  const activeTask = rawActiveTask && ctx.activeDrain && !ctx.activeDrain.done
    ? { ...rawActiveTask, drain: true, drainPhase: ctx.activeDrain.phase, drainWave: ctx.activeDrain.wave }
    : rawActiveTask;
  const latestTask = tasks[0] ?? null;
  const openConflictsCount = indexDb.prepare("SELECT COUNT(*) AS c FROM review_cases WHERE status = 'open'").get().c;
  const unconfirmedHoldsCount = stateDb.prepare("SELECT COUNT(*) AS c FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'").get().c;
  const leaseRow = stateDb.prepare('SELECT * FROM leases WHERE expires_at > ? ORDER BY expires_at DESC LIMIT 1').get(now);
  const importJob = ctx.importJob ?? null;
  const busy = Boolean(activeTask) || importJob?.status === 'importing' || Boolean(leaseRow);
  const watermark = computeDashboardWatermark({
    stateDb,
    indexDb,
    policy,
    corpusCounts,
    feedbackCounts,
    openConflictsCount,
    unconfirmedHoldsCount,
    latestTask,
    now,
  });

  return {
    generatedAt: now,
    dataRevision: watermark.dataRevision,
    todayOpsCount: watermark.todayOpsCount,
    visibility: watermark.visibility,
    entryCounts: watermark.entryCounts,
    paused: Boolean(policy.learning?.paused),
    busy,
    lease: leaseRow ? { taskId: leaseRow.lease_scope, holder: leaseRow.owner_id, live: true, expiresAt: leaseRow.expires_at } : null,
    activeTask,
    latestTask,
    openConflictsCount,
    classificationFailuresCount: corpusCounts.failedClassification,
    unconfirmedHoldsCount,
    corpusCounts,
    feedbackCounts,
    importJob,
  };
}

export async function buildDashboardSnapshot({ root, stateDb, indexDb, workHandlers, host, runtimeDir, now = Date.now(), deps = {} }) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const policy = loadPolicy(root, { host, runtimeDir });
  const profiles = listProviderProfiles(root, { host, runtimeDir });
  const activeProfileId = policy.dreaming?.profile ?? profiles[0]?.id ?? null;
  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;

  const [learnerProfiles, scheduleStatus] = await Promise.all([
    Promise.all(
      profiles.map(async (p) => {
        const cred = await getCredentialStatusCached(root, p.credentialRef ?? p.id, { deps, host, runtimeDir });
        return {
          id: p.id,
          provider: p.provider,
          model: p.model,
          outputMode: p.outputMode ?? 'json',
          endpoint: p.endpoint,
          thinking: p.thinking ?? null,
          reasoningEffort: p.reasoningEffort ?? null,
          maxInputTokens: p.maxInputTokens ?? 160000,
          maxOutputTokens: p.maxOutputTokens ?? 64000,
          contextWindow: p.contextWindow ?? null,
          limits: p.limits ?? {},
          limitsUsd: Object.fromEntries(Object.entries(p.limits ?? {}).map(([k, v]) => [k, microsToUsd(v)])),
          price: p.price ? { id: p.price.id, source: p.price.source, checkedAt: p.price.sourceCheckedAt } : null,
          credential: cred,
        };
      }),
    ),
    getScheduleStatusCached(root, { deps, host, runtimeDir }),
  ]);

  const activeCred = activeProfile ? (learnerProfiles.find((x) => x.id === activeProfile.id)?.credential ?? null) : null;

  const { counts: corpusCounts, categoryCounts, projects: v2Projects } = summarizeCorpusProgress(stateDb, indexDb);
  const feedbackCounts = summarizeFeedbackJobs(stateDb);
  const recentTasks = summarizeRecentTasks(stateDb, 12);
  const ctx = getDashCtx(root);
  const rawActiveTask = findEffectiveActiveTask(stateDb, recentTasks, ctx, now);
  const activeTask = rawActiveTask && ctx.activeDrain && !ctx.activeDrain.done
    ? { ...rawActiveTask, drain: true, drainPhase: ctx.activeDrain.phase, drainWave: ctx.activeDrain.wave }
    : rawActiveTask;

  const inventory = summarizeMemoryInventory(indexDb, stateDb);
  const workStatus = workHandlers.handleStatus({}, { fast: true });

  const iso = new Date(now).toISOString();
  const today = summarizeUsageFromSqlite(stateDb, { period: iso.slice(0, 10) });
  const month = summarizeUsageFromSqlite(stateDb, { period: iso.slice(0, 7) });
  const todayUsedMicros = today.costMicros.knownTotal;
  const dailyLimitMicros = activeProfile?.limits?.dayMicros ?? null;
  const remainingMicros = dailyLimitMicros == null ? null : Math.max(0, dailyLimitMicros - today.budgetMicros);

  const holds = stateDb.prepare(`
    SELECT attempt_id, operation_id, profile_id, provider, model, lifecycle_state,
           reserved_micros, http_status, error_code, created_at
    FROM usage_attempts
    WHERE lifecycle_state IN ('dispatched_unconfirmed', 'response_persisted', 'settled_uncommitted')
    ORDER BY created_at DESC LIMIT 50
  `).all().map((h) => ({
    ...h,
    attemptId: h.attempt_id,
    operationId: h.operation_id,
    profileId: h.profile_id,
    lifecycleState: h.lifecycle_state,
    reservedMicros: Number(h.reserved_micros ?? 0),
    httpStatus: h.http_status ?? null,
    errorCode: h.error_code ?? null,
    createdAt: h.created_at ?? null,
  }));

  const dreamEval = evaluateDreamingSchedule({ root, stateDb, indexDb, now, host, runtimeDir });
  const dreamSpec = resolveDreamingScheduleSpec(policy.dreaming?.trigger ?? {});
  const lastDreamCheck = readLastDreamCheck(stateDb);
  const lastAutoSuccessAt = stateDb
    .prepare("SELECT MAX(ended_at) AS ts FROM learning_tasks WHERE origin IN ('dream', 'scheduled', 'dream_manual') AND status = 'completed'")
    .get()?.ts ?? null;
  const collectionPolicy = policy.dreaming?.collection ?? { enabled: true, checkMinutes: 15, maxFilesPerRun: 500, sources: { codex: { enabled: true, home: null }, antigravity: { enabled: true, home: null } } };
  const detectedSources = resolveAllCorpusSources({
    root,
    host,
    runtimeDir,
    overrides: {
      codex: collectionPolicy.sources?.codex?.home ?? null,
      antigravity: collectionPolicy.sources?.antigravity?.home ?? null,
    },
  });
  const lastCollectionRun = readLastCollectionState(root, { host, runtimeDir });
  const collectionActive = Boolean(collectionPolicy.enabled);
  const learningActive = Boolean(policy.dreaming?.enabled && policy.dreaming?.allowRemote);

  // Compute readiness
  let readiness;
  if (!profiles.length || !activeProfile) {
    readiness = { state: 'unconfigured', label: '未配置', reason: '尚未配置学习模型档案。' };
  } else if (activeCred && !activeCred.configured) {
    readiness = { state: 'missing_credential', label: '缺凭据', reason: `未检测到凭据 ${activeCred.credentialRef}。` };
  } else if (holds.some((h) => h.lifecycle_state === 'dispatched_unconfirmed')) {
    readiness = { state: 'blocked', label: '存在未确认付费请求', reason: `有 ${holds.length} 笔外部请求处于 dispatched_unconfirmed，请核对账单后处置。` };
  } else if (activeTask) {
    readiness = { state: 'running', label: '运行中', reason: `正在执行 ${activeTask.mode} 任务。` };
  } else if (!learningActive) {
    readiness = { state: 'unauthorized', label: '未授权自动学习', reason: '自动学习未启用；可在「语料与学习」页手动预览并启动。' };
  } else if (dreamEval.shouldRun) {
    readiness = { state: 'pending', label: '等待触发', reason: `待学 ${corpusCounts.readyToLearn} 条 · 未分类 ${corpusCounts.unclassified} 条 · 反馈 ${feedbackCounts.pending} 条（后台巡检满足空闲条件后自动启动）。` };
  } else if (dreamEval.reason === 'cooldown_active') {
    const waitMin = dreamEval.cooldownUntil ? Math.max(1, Math.ceil((dreamEval.cooldownUntil - now) / 60_000)) : 1;
    readiness = { state: 'completed', label: '冷却中', reason: `冷却期约 ${waitMin} 分钟后可再次按量触发；定时周期为 ${dreamSpec.label}。` };
  } else if (dreamEval.reason === 'not_scheduled') {
    readiness = { state: 'completed', label: '等待定时', reason: `按时间策略（${dreamSpec.label}）等待下一次定时窗口。` };
  } else {
    readiness = { state: 'completed', label: '就绪', reason: `后台巡检运行中（周期：${dreamSpec.label}），Carbon 双 SQLite 正常。` };
  }

  const automationState = !collectionActive && !learningActive
    ? { code: 'collection_off', label: '自动采集关闭 · 自动学习关闭', collectionActive: false, learningActive: false }
    : collectionActive && !learningActive
      ? { code: 'collection_only', label: '自动采集已启用 · 自动学习关闭（仅本地入库，不调用 API）', collectionActive: true, learningActive: false }
      : { code: activeTask ? 'running' : 'learning_waiting', label: `自动学习已启用（${readiness.label}）`, collectionActive, learningActive: true };

  // Corpus record stats from indexDb
  const corpusRecCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;
  const corpusSessions = indexDb.prepare("SELECT COUNT(DISTINCT platform || '::' || session_id) AS c FROM corpus_records").get().c;
  const platRows = indexDb.prepare('SELECT platform, COUNT(*) AS c FROM corpus_records GROUP BY platform').all();
  const platforms = Object.fromEntries(platRows.map((r) => [r.platform, r.c]));
  const addedToday = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records WHERE completed_at >= ?').get(startOfLocalDay(now)).c;
  const ingestDiags = indexDb.prepare('SELECT COUNT(*) AS c FROM ingest_cursors WHERE partial != 0').get().c;
  const sessionsCount = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_sessions WHERE status = 'active'").get().c;
  const prelearnRunsCount = stateDb.prepare('SELECT COUNT(*) AS c FROM preknowledge_runs').get().c;
  const openConflictsCount = indexDb.prepare("SELECT COUNT(*) AS c FROM review_cases WHERE status = 'open'").get().c;

  const customCats = Array.isArray(policy.learning?.categories) ? policy.learning.categories : [];
  const allCats = [
    ...VALID_TARGET_ZONES.map((id) => ({ id, name: id, enabled: true, builtIn: true, count: categoryCounts[id]?.total ?? 0 })),
    ...customCats.filter((c) => !VALID_TARGET_ZONES.includes(c.id)).map((c) => ({ ...c, count: categoryCounts[c.id]?.total ?? 0 })),
  ];
  const pendingSovereignCount = stateDb.prepare(
    "SELECT COUNT(*) AS c FROM corpus_progress WHERE classified_hash = content_hash AND sensitivity = 'sovereign' AND learn_status IN ('pending','retry_wait')"
  ).get()?.c ?? 0;
  const candidateRowsForBuckets = indexDb.prepare(
    "SELECT hold_reasons_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'candidate'"
  ).all();
  const holdBuckets = { sovereign_gate: 0, auth_approval: 0, fact_review: 0, general_draft: 0 };
  for (const cr of candidateRowsForBuckets) {
    const reasons = parseJsonSafe(cr.hold_reasons_json, []);
    if (reasons.some((r) => String(r).startsWith('SOVEREIGN_'))) holdBuckets.sovereign_gate++;
    else if (reasons.some((r) => String(r).startsWith('AUTH_REQUIRED'))) holdBuckets.auth_approval++;
    else if (reasons.some((r) => String(r).startsWith('FACT_') || String(r).includes('CONFLICT') || String(r).includes('EVIDENCE'))) holdBuckets.fact_review++;
    else holdBuckets.general_draft++;
  }
  const leaseRow = stateDb.prepare('SELECT * FROM leases WHERE expires_at > ? ORDER BY expires_at DESC LIMIT 1').get(now);
  const recoveryCount = stateDb.prepare('SELECT COUNT(*) AS c FROM tx_journal').get().c;

  const stageMatrix = Object.fromEntries(
    Object.keys(STAGE_MODEL_DEFAULTS).map((st) => [
      st,
      resolveStageModelConfig(activeProfile ?? {}, st, { policyStageConfig: policy.learning?.stageConfig }),
    ]),
  );

  const telemetry = stateDb.prepare(`
    SELECT COALESCE(SUM(system_stale_delivery_count), 0) AS staleDeliveries,
           COALESCE(SUM(adopted_unobserved_count), 0) AS unobservedAdoptions,
           COALESCE(SUM(adopted_supported_count), 0) AS supportedAdoptions,
           COALESCE(SUM(adopted_refuted_count), 0) AS refutedAdoptions
    FROM memory_value_telemetry
  `).get();

  const aliasesMap = loadAliasesMap(root, { host, runtimeDir });
  const activeWorks = queryActiveWorkCheckpoints(stateDb);
  const runsToday = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_tasks WHERE origin = 'dream' AND created_at >= ?").get(Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`)).c;
  const maxRunsPerDay = policy.dreaming?.trigger?.maxRunsPerDay ?? 100;
  const latestTask = recentTasks[0] ?? null;
  const unconfirmedHoldsCount = stateDb.prepare("SELECT COUNT(*) AS c FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'").get()?.c ?? 0;
  const watermark = computeDashboardWatermark({
    stateDb,
    indexDb,
    policy,
    corpusCounts,
    feedbackCounts,
    openConflictsCount,
    unconfirmedHoldsCount,
    latestTask,
    now,
  });

  return {
    dataRevision: watermark.dataRevision,
    todayOpsCount: watermark.todayOpsCount,
    system: {
      version: CARBON_VERSION,
      status: workStatus.status,
      revision: DASHBOARD_REVISION,
      library: layout.root,
      state: layout.runtimeDir,
      source: 'Codex / Antigravity',
      scopeNote: `YM-memory ${CARBON_VERSION} · 纯 5+1 架构 · 自主正式与方案 C 强模型学习 · 原生 Dashboard v5。`,
      update: readCachedUpdateStatus(root, { policy, host, runtimeDir }),
    },
    profile: activeProfileId,
    activeProfile: activeProfile ? {
      id: activeProfile.id,
      provider: activeProfile.provider,
      model: activeProfile.model,
      thinking: activeProfile.thinking ?? null,
      reasoningEffort: activeProfile.reasoningEffort ?? null,
      version: hashObject(activeProfile),
      credential: activeCred,
    } : null,
    readiness,
    learner: learnerProfiles,
    corpus: {
      records: corpusRecCount,
      addedToday,
      sessions: corpusSessions,
      platforms,
      projects: Object.fromEntries(v2Projects.map((p) => [p.name, p.total])),
      projectCategories: v2Projects,
      modes: {
        backfill: { pending: corpusCounts.readyToLearn, done: corpusCounts.learned + corpusCounts.noChange },
        incremental: { pending: corpusCounts.readyToLearn, done: corpusCounts.learned + corpusCounts.noChange },
      },
      feedback: feedbackCounts,
      paused: Boolean(policy.learning?.paused),
      indexProblem: !workStatus.sqlite?.indexHealthy,
      import: ctx.importJob ?? null,
      collectionDiagnostics: { active: ingestDiags, activeCount: ingestDiags, items: [] },
      autoCollection: {
        policy: collectionPolicy,
        policyVersion: hashObject(policy),
        lastRun: lastCollectionRun,
        defaultHomes: { codex: detectedSources.codex.home, antigravity: detectedSources.antigravity.home },
        detectedSources,
        scheduler: scheduleStatus,
      },
    },
    memory: {
      ...inventory,
      automation: {
        integrated: inventory.published,
        pendingFeedback: feedbackCounts.pending + feedbackCounts.retryWait,
        usableCandidates: inventory.review.knowledgeToVerifyNew + inventory.review.knowledgeToVerifyRevision,
        heldConstraints: inventory.review.authorizationNew + inventory.review.authorizationRevision,
        conflicts: inventory.conflicts + openConflictsCount,
        counterEvidence: inventory.flaggedVerified,
      },
    },
    usage: { timezone: 'UTC', today, month },
    dreaming: {
      enabled: Boolean(policy.dreaming?.enabled),
      triggers: {
        threshold: Boolean(policy.dreaming?.enabled && policy.dreaming?.trigger?.thresholdEnabled !== false),
        schedule: Boolean(policy.dreaming?.enabled && policy.dreaming?.trigger?.scheduleEnabled !== false),
      },
      allowRemote: Boolean(policy.dreaming?.allowRemote),
      sovereignProfile: policy.dreaming?.sovereignProfile ?? null,
      stage2Backend: policy.dreaming?.stage2Backend ?? 'auto',
      finalLearning: resolveFinalLearningConfig(policy),
      finalLearningSchedule: dreamEval.finalLearningSchedule ?? null,
      pendingSovereignCount,
      collectionEnabled: collectionActive,
      profileChanged: false,
      trigger: policy.dreaming?.trigger ?? null,
      autoSources: CORPUS_PLATFORMS.filter((p) => collectionPolicy.sources?.[p]?.enabled),
      feedbackOnly: Boolean(policy.dreaming?.useFeedbackTriggers && !policy.dreaming?.useCollectedWork),
      schedule: scheduleStatus,
      scheduleSpec: dreamSpec,
      scheduleSummary: dreamSpec.label,
      automationState,
      lastCheck: lastDreamCheck,
      activity: {
        kind: activeTask ? 'learning' : holds.length > 0 ? 'blocked' : 'idle',
        stage: activeTask?.mode ?? null,
        reason: readiness.reason,
        lastCheckAt: lastDreamCheck?.checkedAt ?? now,
        lastAutomaticSuccessAt: lastAutoSuccessAt,
        nextCheckAt: lastDreamCheck?.nextCheckAt ?? dreamEval.nextEligibleAt ?? dreamEval.nextScheduledAt ?? null,
      },
      eligibility: {
        workThreshold: policy.dreaming?.trigger?.workItems ?? 5,
        work: { incremental: corpusCounts.readyToLearn, backfill: 0, excluded: { blocked: corpusCounts.blocked } },
        feedback: { eligible: feedbackCounts.pending, threshold: policy.dreaming?.trigger?.feedbackItems ?? 1 },
        cooldownUntil: dreamEval.cooldownUntil ?? null,
        nextScheduledAt: dreamEval.nextScheduledAt ?? null,
        nextRetryAt: null,
      },
      runsToday,
      remainingRunsToday: Math.max(0, maxRunsPerDay - runsToday),
      budget: {
        todayUsedMicros,
        todayUsedUsd: microsToUsd(todayUsedMicros),
        todayUnknownCount: today.costMicros.unknown,
        frozenMicros: today.costMicros.frozenMicros,
        dailyLimitMicros,
        dailyLimitUsd: microsToUsd(dailyLimitMicros),
        remainingMicros,
        remainingUsd: microsToUsd(remainingMicros),
      },
      activeLearning: activeTask,
      runs: recentTasks,
      automaticRuns: recentTasks.filter((t) => ['dream', 'scheduled', 'check', 'dream_manual'].includes(t.origin)).slice(0, 8),
    },
    v2: {
      corpus: corpusCounts,
      feedback: feedbackCounts,
      categories: allCats,
      categoryCounts,
      projects: v2Projects,
      activeTask,
      recentTasks,
      openConflictsCount,
      classificationFailuresCount: corpusCounts.failedClassification,
      sessionsCount,
      prelearningRunsCount: prelearnRunsCount,
      lease: leaseRow ? { taskId: leaseRow.lease_scope, holder: leaseRow.owner_id, live: true, expiresAt: leaseRow.expires_at } : null,
      recoveryCount,
      classifierConfig: {
        profileId: policy.learning?.classifierProfileId ?? activeProfileId ?? '',
        batchSize: policy.learning?.classifierBatchSize ?? 10,
      },
    },
    // Carbon 0.12.0 native telemetry & views
      carbon: {
      visibility: workStatus.visibility,
      sqlite: workStatus.sqlite,
      holds,
      holdBuckets,
      pendingSovereignCount,
      workProgress: activeWorks,
      stageMatrix,
      aliasesCount: Object.keys(aliasesMap).length,
      telemetry,
      alerts: workStatus.alerts,
    },
  };
}
