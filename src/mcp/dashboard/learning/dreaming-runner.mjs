import { getDeviceId } from '../../../core/constants.mjs';
import { loadPolicy, resolveRoleModelConfig } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { LearningScheduler, reapOrphanedRunningTasks, STAGE2_LEARNING_MODES } from '../../../learning/scheduler.mjs';
import { evaluateDreamingSchedule, evaluateHistoricalBacklogPlan, writeLastDreamCheck } from '../../../learning/dreaming.mjs';
import { LeaseManager } from '../../../storage/leases.mjs';
import { assertWriterVersionCompatible } from '../../../storage/sqlite-db.mjs';
import { runAutoCollection } from '../corpus-actions.mjs';
import { drainPendingDownstreamRechecks } from '../../../governance/downstream-recheck.mjs';
import { correlateMaintenanceAuditsWithCorpus } from '../../../governance/evidence-lineage.mjs';
import { getDashCtx } from '../shared.mjs';
import { collectLiveTaskIds, selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';
import {
  chainPostClassificationTask,
  runDreamFinalLearningStage,
  runHistoricalPrelearningStage,
  runQueuedRelearnStage,
} from './dreaming-helpers.mjs';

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
      return await runQueuedRelearnStage({
        root, stateDb, indexDb, policy, formalProfileId, evalRes, wait, host, runtimeDir, deps, releaseLease,
      });
    }

    // H01: Automatic frozen historical backlog run (reuses one runId across scheduling cycles!)
    if (execStage.mode === 'historical_prelearning') {
      return await runHistoricalPrelearningStage({
        root, stateDb, indexDb, policy, execStage, preProfileId, formalProfileId, evalRes, wait, host, runtimeDir, deps, recordOutcome, releaseLease,
      });
    }

    if (execStage.mode === 'final_learning') {
      return await runDreamFinalLearningStage({
        root, stateDb, indexDb, policy, execStage, evalRes, forceRun, wait, host, runtimeDir, deps, recordOutcome, releaseLease,
      });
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
          const chained = await chainPostClassificationTask({
            root, stateDb, indexDb, sched, maxMaterials, forceRun, host, runtimeDir, deps,
          });
          if (chained) {
            chainedTaskId = chained.chainedTaskId;
            chainedTargetCount = chained.chainedTargetCount;
            lastTaskId = chained.lastTaskId;
            lastMode = chained.lastMode;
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
