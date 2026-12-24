import { loadPolicy } from '../../../core/policy.mjs';
import { computeDataAccessHash, normalizeProfileDataAccess } from '../../../core/data-access.mjs';
import { resolveStageModelConfig } from '../../../learning/providers.mjs';
import { ModelGateway } from '../../../learning/gateway.mjs';
import { LearningSessionManager } from '../../../learning/session-pec.mjs';
import { LearningUnitRunner } from '../../../learning/learning-unit.mjs';
import { LearningScheduler, STAGE2_LEARNING_MODES } from '../../../learning/scheduler.mjs';
import { resolveStage2Backend } from '../../../learning/dreaming.mjs';
import { executeLearnerUnitLoop } from '../../../learning/learner-loop.mjs';
import { readCredentialAsync } from '../../../platform/win-powershell.mjs';
import { drainPendingDownstreamRechecks } from '../../../governance/downstream-recheck.mjs';
import {
  computeDistillationFingerprint,
  DISTILLATION_SCHEMA_VERSION,
  saveDistillationFingerprint,
} from '../../../governance/evidence-lineage.mjs';
import { getDashCtx, sanitizeError } from '../shared.mjs';
import { isTaskCancelledInDb, packSessionConsolidatedChunks } from './target-selection.mjs';
import { buildLockedTargetsForSlice, runClassificationTask } from './background-task-helpers.mjs';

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
      await runClassificationTask({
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
      });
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
            const lockedTargets = buildLockedTargetsForSlice({
              root,
              indexDb,
              slice,
              profile,
              effectivePolicy,
              mode,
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
