import { sha256Canonical } from '../../../core/constants.mjs';
import { loadPolicy } from '../../../core/policy.mjs';
import { ModelGateway } from '../../../learning/gateway.mjs';
import { extractJsonObject } from '../../../learning/classifier.mjs';
import { LearningScheduler } from '../../../learning/scheduler.mjs';
import { buildFinalLearningSystemPrompt } from '../../../learning/learner-prompts.mjs';
import { readCredentialAsync } from '../../../platform/win-powershell.mjs';
import { buildLearnerToolSchemas } from '../../../contracts/schemas.mjs';
import { WorkHandlers } from '../../work-handlers.mjs';
import { exportFinalLearningPack, settleFinalLearningPack } from '../../../learning/final-learning.mjs';
import { drainPendingDownstreamRechecks } from '../../../governance/downstream-recheck.mjs';
import { getDashCtx, sanitizeError } from '../shared.mjs';
import {
  collectFinalLearningDataAccessMaterials,
  executeFinalLearningReadOnlyTool,
} from './auto-final-helpers.mjs';

// Automatic Final Learning Stage (R2 + R3 + F05 + F10):
// Exports adjudication OR range pack with full-field dataAccess check -> bounded read-only re-verification tool loop
// -> settles through unified settleFinalLearningPack with verified evidence & deliveredEvidenceKeys!
export const REPAIRABLE_FINAL_ERRORS = new Set([
  'INVALID_FINAL_LEARNING_JSON',
  'INVALID_PACK_SUBMISSION',
  'INVALID_RANGE_SUBMISSION',
  'CONTRADICTORY_RANGE_SUBMISSION',
  'RANGE_APPLIED_WITHOUT_OPERATIONS',
  'INVALID_LATEX_OR_CONTROL_CHAR',
  'PATCH_REVISE_FAILED',
  'REVISION_STRUCTURED_INCONSISTENCY',
  'SHRINKAGE_GUARD_TRIGGERED',
  'HEADING_LOSS_GUARD_TRIGGERED',
  'EVENT_AT_REWIND_BLOCKED',
  'SILENT_CLAIMS_WIPE_BLOCKED',
  'ORPHANED_BASIS_ON_DISCARD',
  'COGNITION_DISCARD_FORBIDDEN',
  'RELATION_TARGET_NOT_FOUND',
  'INVALID_RELATION_PAYLOAD',
  'EMPTY_RELATION_OP',
  'CANNOT_MERGE_PROTECTED_SOURCE',
  'CREATE_MISSING_BASIS',
  'FACT_CONTRADICTION',
  'FACT_INSUFFICIENT_EVIDENCE',
  'MISSING_SIX_ELEMENTS',
  'MISSING_OP_TARGET_ID',
  'OP_TARGET_OUT_OF_SCOPE',
  'UNREFERENCED_OPERATIONS',
  'INVALID_ADJUDICATION_OUTCOME',
  'APPLIED_OPS_MISMATCH',
]);

export async function runAutomaticFinalLearningStage({
  root,
  stateDb,
  indexDb,
  profile,
  subtask = 'adjudication',
  domain = null,
  project = null,
  entryIds = null,
  runId = null,
  since = null,
  until = null,
  maxTargets = 40,
  force = false,
  policy = null,
  stageOverride = null,
  origin = 'dream',
  taskId: explicitTaskId = null,
  maxTurns = 6,
  maxRepairTurns = 2,
  host,
  runtimeDir,
  deps = {},
} = {}) {
  const effPolicy = policy ?? loadPolicy(root, { host, runtimeDir });
  const exported = exportFinalLearningPack({
    root,
    stateDb,
    indexDb,
    subtask,
    domain,
    project,
    entryIds,
    runId,
    since,
    until,
    maxTargets,
    force,
    recipientProfile: profile,
    policy: effPolicy,
    host,
    runtimeDir,
  });
  const pack = exported.pack;
  if (!pack || (subtask === 'adjudication' ? pack.caseCount === 0 : (pack.targetCount === 0 && !pack.auditScope))) {
    return {
      ok: true,
      status: 'empty',
      subtask,
      scope: pack?.scope ?? null,
      caseCount: 0,
      targetCount: 0,
      settledCount: 0,
      emptyReason: pack?.emptyReason ?? null,
      staleCases: exported.staleCases ?? [],
    };
  }
  const dataAccessMaterials = collectFinalLearningDataAccessMaterials({
    subtask,
    pack,
    manifest: exported.manifest,
    indexDb,
    stateDb,
    root,
    effPolicy,
    host,
    runtimeDir,
  });

  // Register real learning_tasks row & in-memory tracker (AFTER exportFinalLearningPack dataAccess gate!)
  const flTaskId = explicitTaskId || `final-${pack.packId}`;
  const effRunId = pack.auditScope?.runId ?? runId ?? null;
  const taskTargets = subtask === 'adjudication'
    ? pack.cases.map((c) => ({ id: c.escalationId, kind: 'review_case', version: String(c.caseVersion ?? 1) }))
    : (pack.scopeTargets && pack.scopeTargets.length > 0
        ? pack.scopeTargets.map((t) => ({ id: t.id, kind: 'memory', version: String(t.version ?? '') }))
        : [{ id: effRunId || pack.packId, kind: subtask === 'vault_atlas_synthesis' ? 'vault_atlas' : 'relearn_run', version: '1' }]);
  const dashCtx = getDashCtx(root);
  const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
  let dbTaskCreated = false;
  try {
    sched.createTask({
      taskId: flTaskId,
      runId: effRunId,
      purpose: subtask,
      subtask,
      scope: pack.scope ?? { domain, project, runId: effRunId },
      mode: 'final_learning',
      origin,
      profileId: profile?.id ?? null,
      modelVersion: profile?.model ?? null,
      policyEpoch: String(effPolicy.policyEpoch ?? '0.16.0'),
      includeMemoryContext: true,
      targets: taskTargets,
      atomicClaim: false,
      initialStatus: 'running',
    });
    dbTaskCreated = true;
  } catch {}
  const tracker = {
    id: flTaskId,
    taskId: flTaskId,
    mode: 'final_learning',
    subtask,
    origin,
    profileId: profile?.id ?? null,
    status: 'running',
    startedAt: Date.now(),
    targetCount: taskTargets.length,
    completedCount: 0,
    cancelled: false,
  };
  dashCtx?.learningTasks?.set(flTaskId, tracker);

  const finalizeFlTask = (nextStatus, { lastError = null, memoryOps = null, targetOutcome = null } = {}) => {
    const endTs = Date.now();
    tracker.status = nextStatus;
    tracker.endedAt = endTs;
    if (nextStatus === 'completed') tracker.completedCount = taskTargets.length;
    if (dbTaskCreated) {
      try {
        stateDb.prepare(
          'UPDATE learning_tasks SET status = ?, last_error = ?, memory_ops_json = COALESCE(?, memory_ops_json), ended_at = ?, updated_at = ? WHERE task_id = ?',
        ).run(
          nextStatus,
          lastError,
          memoryOps ? JSON.stringify(memoryOps) : null,
          endTs,
          endTs,
          flTaskId,
        );
        const tgtSt = nextStatus === 'completed' ? 'completed' : (nextStatus === 'cancelled' ? 'cancelled' : (nextStatus === 'unconfirmed_hold' ? 'unconfirmed_hold' : 'failed'));
        stateDb.prepare(
          'UPDATE learning_targets SET status = ?, outcome = COALESCE(?, outcome), error_detail = ?, updated_at = ? WHERE task_id = ?',
        ).run(tgtSt, targetOutcome, lastError, endTs, flTaskId);
      } catch {}
    }
  };

  const isCancelledNow = () => {
    if (tracker.cancelled) return true;
    if (!dbTaskCreated) return false;
    try {
      const st = stateDb.prepare('SELECT status FROM learning_tasks WHERE task_id = ?').get(flTaskId)?.status;
      return st === 'cancelled';
    } catch {
      return false;
    }
  };

  try {
    const credReader = deps.readCredential ?? ((ref) => readCredentialAsync(ref));
    const gw = new ModelGateway({
      root,
      stateDb,
      transport: deps.transport ?? null,
      credentialReader: credReader,
      host,
      runtimeDir,
    });
    const wh = new WorkHandlers({ root, stateDb, indexDb, host, runtimeDir });
    const readOnlyTools = buildLearnerToolSchemas(profile?.provider)
      .filter((t) => {
        const n = t?.function?.name ?? t?.name;
        return n === 'memory_catalog' || n === 'memory_search' || n === 'memory_read';
      });
    const deliveredEvidenceKeys = new Set();
    const systemPrompt = buildFinalLearningSystemPrompt({ subtask, scope: pack.scope });
    // Scheme C: Byte-0 frozen full-vault 5+1 atlas goes into messages[0] so Gemini 95% prefix cache hits across all turns!
    const messages = subtask === 'vault_atlas_synthesis'
      ? [
          { role: 'system', content: `${systemPrompt}\n\n## 冻结全库 5+1 图谱（100% 覆盖）\n${pack.frozenAtlasText ?? ''}` },
          { role: 'user', content: JSON.stringify(pack.dynamicPayload ?? {}) },
        ]
      : [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(pack) },
        ];
    const maxReadEntries = Math.max(3, Number(effPolicy.dreaming?.finalLearning?.maxReadEntriesPerRun ?? 15));
    const readEntryIdsSeen = new Set();
    const safeStageOverride = stageOverride && typeof stageOverride === 'object' ? stageOverride : {};
    let repairAttempts = 0;
    let lastErrorRes = null;

    for (let turn = 0; turn < maxTurns; turn++) {
      if (isCancelledNow()) {
        finalizeFlTask('cancelled', { lastError: 'CANCELLED_BY_USER' });
        return { ok: false, status: 'cancelled', errorCode: 'CANCELLED_BY_USER', taskId: flTaskId, packId: pack.packId, subtask };
      }
      const isFinalTurn = turn === maxTurns - 1;
      if (isFinalTurn && messages[messages.length - 1]?.role === 'tool') {
        messages.push({
          role: 'user',
          content: '已到达只读核查轮次上限，请立即基于已查证证据返回严格 JSON 裁决结果，不要再调用任何工具。',
        });
      }
      const isGeminiProvider = profile?.provider === 'gemini';
      const turnTools = readOnlyTools.length > 0
        ? (isGeminiProvider ? readOnlyTools : (!isFinalTurn ? readOnlyTools : undefined))
        : undefined;
      const turnToolChoice = (isGeminiProvider && isFinalTurn && readOnlyTools.length > 0) ? 'none' : undefined;
      const gwRes = await gw.executeOperation({
        operationId: `final-${pack.packId}-t${turn}`,
        fingerprint: sha256Canonical({
          packId: pack.packId,
          subtask,
          turn,
          cases: (pack.cases ?? []).map((c) => [c.escalationId, c.caseVersion]),
        }),
        taskId: flTaskId,
        origin,
        stage: 'final_learning',
        profile,
        policyStageConfig: effPolicy.learning?.stageConfig,
        ...(safeStageOverride.thinking ? { thinking: safeStageOverride.thinking } : {}),
        ...(safeStageOverride.reasoningEffort ? { reasoningEffort: safeStageOverride.reasoningEffort } : {}),
        ...(safeStageOverride.maxOutputTokens ? { maxOutputTokens: safeStageOverride.maxOutputTokens } : {}),
        messages,
        tools: turnTools,
        ...(turnToolChoice ? { toolChoice: turnToolChoice } : {}),
        responseFormat: 'json_object',
        dataAccessMaterials,
        policy: effPolicy,
        recipient: 'final_learning',
        now: Date.now(),
      });
      if (gwRes.status !== 'committed') {
        const errCode = gwRes.errorCode || 'FINAL_LEARNING_GATEWAY_ERROR';
        const failTaskStatus = gwRes.status === 'unconfirmed_hold' ? 'unconfirmed_hold' : 'failed';
        finalizeFlTask(failTaskStatus, { lastError: errCode });
        return { ok: false, status: gwRes.status, errorCode: errCode, taskId: flTaskId, packId: pack.packId, subtask };
      }
      const resp = gwRes.response ?? {};
      const assistantExtra = resp.extraContent
        ?? (typeof resp.thoughtSignature === 'string' && resp.thoughtSignature.length > 0
          ? { google: { thought_signature: resp.thoughtSignature } }
          : null);
      const toolCalls = Array.isArray(resp.toolCalls) ? resp.toolCalls : [];
      if (toolCalls.length === 0) {
        const rawContent = resp.content ?? '{}';
        let parsed;
        let parseFailed = false;
        let parseErrMsg = '';
        if (typeof rawContent === 'string') {
          const extracted = extractJsonObject(rawContent);
          if (!extracted.ok) {
            parseFailed = true;
            parseErrMsg = extracted.error || '无法解析 JSON 对象';
          } else {
            parsed = extracted.value;
          }
        } else {
          parsed = rawContent;
        }

        if (parseFailed) {
          lastErrorRes = { ok: false, status: 'failed', errorCode: 'INVALID_FINAL_LEARNING_JSON', message: parseErrMsg, taskId: flTaskId, packId: pack.packId, subtask };
          if (repairAttempts < maxRepairTurns && !isFinalTurn) {
            repairAttempts += 1;
            messages.push({
              role: 'assistant',
              content: String(rawContent).slice(0, 4000),
              ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
              ...(assistantExtra ? { extra_content: assistantExtra } : {}),
            });
            messages.push({
              role: 'user',
              content: `上次输出 JSON 解析失败（INVALID_FINAL_LEARNING_JSON: ${parseErrMsg}）。请立即重新输出一个严格合法的 JSON 对象，注意 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等），不要附带多余文本。`,
            });
            continue;
          }
          finalizeFlTask('failed', { lastError: 'INVALID_FINAL_LEARNING_JSON' });
          return lastErrorRes;
        }

        const settled = settleFinalLearningPack({
          root,
          stateDb,
          indexDb,
          packId: pack.packId,
          requestId: `auto-final:${pack.packId}`,
          submission: parsed,
          recipientProfile: profile,
          allowPartial: subtask !== 'adjudication',
          policy: effPolicy,
          deliveredEvidenceKeys,
          host,
          runtimeDir,
        });
        if (!settled.ok) {
          lastErrorRes = { ok: false, status: 'failed', errorCode: settled.code, message: settled.message, taskId: flTaskId, packId: pack.packId, subtask };
          if (REPAIRABLE_FINAL_ERRORS.has(settled.code) && repairAttempts < maxRepairTurns && !isFinalTurn) {
            repairAttempts += 1;
            const detailHint = settled.conflicts
              ? ` conflicts=${JSON.stringify(settled.conflicts).slice(0, 800)}`
              : (settled.missing ? ` missing=${JSON.stringify(settled.missing)}` : '');
            messages.push({
              role: 'assistant',
              content: typeof rawContent === 'string' ? rawContent.slice(0, 4000) : JSON.stringify(parsed).slice(0, 4000),
              ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
              ...(assistantExtra ? { extra_content: assistantExtra } : {}),
            });
            messages.push({
              role: 'user',
              content: `上次提交被校验拒绝：code=${settled.code}${settled.entryId ? `, entryId=${settled.entryId}` : ''}${settled.message ? `, message=${settled.message}` : ''}${detailHint}。请仅针对该校验错误修正后重新返回严格合法的完整 JSON。`,
            });
            continue;
          }
          finalizeFlTask('failed', { lastError: settled.code });
          return lastErrorRes;
        }

        try {
          await drainPendingDownstreamRechecks({ root, stateDb, indexDb, host, runtimeDir });
        } catch {}
        const outcomeVal = settled.outcome ?? (subtask === 'adjudication' ? 'adjudicated' : 'applied');
        const committedIds = settled.committed ?? [];
        const summaryText = typeof parsed?.summary === 'string' ? parsed.summary : '';
        finalizeFlTask('completed', {
          targetOutcome: outcomeVal,
          memoryOps: {
            subtask,
            packId: pack.packId,
            scope: pack.scope ?? null,
            outcome: outcomeVal,
            committed: committedIds,
            committedCount: committedIds.length,
            caseCount: pack.caseCount ?? 0,
            targetCount: pack.targetCount ?? 0,
            summary: summaryText.slice(0, 500),
            repairAttempts,
          },
        });
        return {
          ok: true,
          status: 'completed',
          taskId: flTaskId,
          packId: pack.packId,
          subtask,
          scope: pack.scope ?? null,
          caseCount: pack.caseCount ?? 0,
          targetCount: pack.targetCount ?? 0,
          outcome: outcomeVal,
          committed: committedIds,
          receiptId: settled.receiptId,
          commitId: settled.commitId,
          adjudications: settled.adjudications ?? [],
          summary: summaryText,
          repairAttempts,
          staleCases: exported.staleCases ?? [],
        };
      }

      messages.push({
        role: 'assistant',
        content: resp.content ?? '',
        ...(resp.reasoningContent !== undefined && resp.reasoningContent !== null ? { reasoning_content: resp.reasoningContent } : {}),
        ...(assistantExtra ? { extra_content: assistantExtra } : {}),
        tool_calls: toolCalls.map((tc) => {
          const fnName = tc.function?.name ?? tc.name;
          const rawArgs = tc.function?.arguments ?? tc.arguments ?? {};
          const fnArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
          return {
            id: tc.id,
            type: 'function',
            function: { name: fnName, arguments: fnArgs },
            ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
          };
        }),
      });
      for (const tc of toolCalls) {
        messages.push(executeFinalLearningReadOnlyTool({
          tc,
          wh,
          flTaskId,
          indexDb,
          profile,
          effPolicy,
          subtask,
          maxReadEntries,
          readEntryIdsSeen,
          dataAccessMaterials,
          deliveredEvidenceKeys,
        }));
      }
    }
    const maxErr = lastErrorRes?.errorCode || 'FINAL_LEARNING_MAX_TURNS_EXCEEDED';
    finalizeFlTask('failed', { lastError: maxErr });
    return lastErrorRes ?? { ok: false, status: 'failed', errorCode: 'FINAL_LEARNING_MAX_TURNS_EXCEEDED', taskId: flTaskId, packId: pack.packId, subtask };
  } catch (err) {
    finalizeFlTask('failed', { lastError: sanitizeError(err) });
    throw err;
  }
}
