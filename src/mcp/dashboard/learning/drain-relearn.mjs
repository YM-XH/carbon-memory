import { loadPolicy, resolveRoleModelConfig } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { LearningScheduler } from '../../../learning/scheduler.mjs';
import { evaluateHistoricalBacklogPlan } from '../../../learning/dreaming.mjs';
import { summarizeRelearnRun } from '../../../learning/relearn.mjs';
import { getDashCtx } from '../shared.mjs';
import { loadCorpusJoined, selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';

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
export function resolveQueuedTargetsWithVersionCheck(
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
