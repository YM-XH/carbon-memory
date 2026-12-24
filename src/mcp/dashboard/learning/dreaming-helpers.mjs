import crypto from 'node:crypto';
import { loadPolicy, resolveRoleModelConfig } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { LearningScheduler } from '../../../learning/scheduler.mjs';
import { evaluateHistoricalBacklogPlan } from '../../../learning/dreaming.mjs';
import { getDashCtx } from '../shared.mjs';
import { selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';
import { runAutomaticFinalLearningStage } from './auto-final-stage.mjs';
import { executeRelearnRun, resolveQueuedTargetsWithVersionCheck } from './drain-relearn.mjs';

export async function runQueuedRelearnStage({
  root,
  stateDb,
  indexDb,
  policy,
  formalProfileId,
  evalRes,
  wait,
  host,
  runtimeDir,
  deps,
  releaseLease,
}) {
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

export async function runHistoricalPrelearningStage({
  root,
  stateDb,
  indexDb,
  policy,
  execStage,
  preProfileId,
  formalProfileId,
  evalRes,
  wait,
  host,
  runtimeDir,
  deps,
  recordOutcome,
  releaseLease,
}) {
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

export async function runDreamFinalLearningStage({
  root,
  stateDb,
  indexDb,
  policy,
  execStage,
  evalRes,
  forceRun,
  wait,
  host,
  runtimeDir,
  deps,
  recordOutcome,
  releaseLease,
}) {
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

export async function chainPostClassificationTask({
  root,
  stateDb,
  indexDb,
  sched,
  maxMaterials,
  forceRun,
  host,
  runtimeDir,
  deps,
}) {
  const ctx = getDashCtx(root);
  const livePolicy = loadPolicy(root, { host, runtimeDir });
  const holdsNow = stateDb.prepare("SELECT COUNT(*) AS c FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'").get().c;
  if (livePolicy.learning?.paused || holdsNow !== 0) return null;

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
  if (!chainMode || !chainProfile || chainTargets.length === 0) return null;

  const nextTaskId = sched.createTask({
    mode: chainMode,
    origin: 'dream',
    profileId: chainProfile.id,
    modelVersion: chainProfile.model ?? null,
    includeMemoryContext: livePolicy.dreaming?.includeMemoryContext !== false,
    atomicClaim: true,
    targets: chainTargets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })),
  });
  if (!nextTaskId) return null;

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
  return { chainedTaskId: nextTaskId, chainedTargetCount: nextClaimedTargets.length, lastTaskId: nextTaskId, lastMode: chainMode };
}
