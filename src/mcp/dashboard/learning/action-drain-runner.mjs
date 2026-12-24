import crypto from 'node:crypto';
import { getDeviceId } from '../../../core/constants.mjs';
import { loadPolicy } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { LearningScheduler, reapOrphanedRunningTasks } from '../../../learning/scheduler.mjs';
import { evaluateHistoricalBacklogPlan } from '../../../learning/dreaming.mjs';
import { LeaseManager } from '../../../storage/leases.mjs';
import { sanitizeError } from '../shared.mjs';
import { collectLiveTaskIds, selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';
import { buildDrainExecutionPlan } from './drain-relearn.mjs';

// Full-queue drain pipeline: full classification -> sandbox prelearning -> continuous formal_learning waves until empty / cancel / budget hit
export function startDrainPipeline({
  args,
  profileId,
  profile,
  root,
  stateDb,
  indexDb,
  host,
  runtimeDir,
  deps,
  policy,
  ctx,
}) {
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

    const runDrainPrelearningWave = async () => {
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
      if (preCandidates.length === 0) return { runId: null, stopReason: null };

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
      if (!preTaskId) return { runId: null, stopReason: null };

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
        return {
          runId: runId2,
          stopReason: pRow?.last_error === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : (pRow?.status || 'stopped'),
        };
      }
      return { runId: runId2, stopReason: null };
    };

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
          const preRes = await runDrainPrelearningWave();
          if (preRes.runId) drainPreRunId = preRes.runId;
          if (preRes.stopReason) {
            drainState.stopReason = preRes.stopReason;
            return;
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
              const preRes2 = await runDrainPrelearningWave();
              if (preRes2.runId) drainPreRunId = preRes2.runId;
              if (preRes2.stopReason) {
                drainState.stopReason = preRes2.stopReason;
                break;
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
