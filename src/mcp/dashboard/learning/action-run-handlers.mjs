import { resolveRoleModelConfig } from '../../../core/policy.mjs';
import { loadProviderProfile, resolveStageModelConfig } from '../../../learning/providers.mjs';
import { LearningScheduler, STAGE2_LEARNING_MODES } from '../../../learning/scheduler.mjs';
import { resolveStage2Backend } from '../../../learning/dreaming.mjs';
import { previewRelearn, startRelearn, summarizeRelearnRun } from '../../../learning/relearn.mjs';
import { hashObject, parseJsonSafe } from '../shared.mjs';
import {
  countTaskRequests,
  hasUnconfirmedHoldForTask,
  MEMORY_TARGET_MODES,
  selectLearningTargets,
  selectMemoryLearningTargets,
} from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';
import { buildDrainExecutionPlan, executeRelearnRun, resolveQueuedTargetsWithVersionCheck } from './drain-relearn.mjs';
import { startDrainPipeline } from './action-drain-runner.mjs';

export function handleLearningPreviewAction(args, { root, stateDb, indexDb, host, runtimeDir, policy }) {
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

export function handleLearningStartAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx }) {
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

  if (args.drain === true) {
    return startDrainPipeline({
      args, profileId, profile, root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx,
    });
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

export function handleRelearnAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, policy }) {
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

export function handleLearningStatusAction(args, { root, stateDb, host, runtimeDir, ctx }) {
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

export function handleLearningResumeAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, ctx }) {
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

export function handleLearningCancelAction(args, { stateDb, ctx }) {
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
