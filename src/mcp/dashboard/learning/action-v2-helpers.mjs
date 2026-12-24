import { getDeviceId, sha256Canonical } from '../../../core/constants.mjs';
import { resolveRoleModelConfig } from '../../../core/policy.mjs';
import { appendLedgerEvent, computeEventId } from '../../../domain/observations.mjs';
import { loadProviderProfile, resolveStageModelConfig } from '../../../learning/providers.mjs';
import { LearningScheduler } from '../../../learning/scheduler.mjs';
import { adjudicateCases } from '../../../learning/final-learning.mjs';
import { parseJsonSafe } from '../shared.mjs';
import { selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';

export function handleV2ConflictsAction(args, { root, stateDb, indexDb, host, runtimeDir }) {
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

export function handleV2PrelearnAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx }) {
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
