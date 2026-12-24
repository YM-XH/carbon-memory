import crypto from 'node:crypto';
import { sha256Canonical } from '../../core/constants.mjs';
import {
  assertProfileDataAccess,
  computeDataAccessHash,
  normalizeProfileDataAccess,
} from '../../core/data-access.mjs';
import { buildLearnerToolSchemas } from '../../contracts/schemas.mjs';
import { WorkHandlers } from '../../mcp/work-handlers.mjs';
import { ProviderError, resolveStageModelConfig } from '../providers.mjs';
import { buildSessionModelKey } from '../session-pec.mjs';
import {
  normalizeSubmissionBeforeValidation,
  parseToolArgumentsJson,
} from './json-repair.mjs';
import { validateLearnerSubmission } from './submission-validator.mjs';
import { collectTargetAccessMaterials } from './access-filter.mjs';
import { executeLearnerReadTool } from './read-tool.mjs';
import {
  prepareLearnerLoopContext,
  prepareLearnerSessionSegment,
} from './loop-context.mjs';

// Live LLM Tool-Calling Loop adapted for DeepSeek-V4.1-Flash-1214 (Eval §4 P0-4):
// 1. Native parallel tool_calls execution with per-call token budget splitting
// 2. Rejects mixed submit_learning_result + read tools while answering EVERY tool_call_id (0 HTTP 400s)
// 3. Preserves same-turn `reasoning_content` on assistant messages, strips prior-turn `reasoning_content`
// 4. Escalates `maxOutputTokens` on `finish_reason === 'length'` BEFORE triggering SPLIT_TARGETS
// 5. Preserves atomic tool groups across PEC/APEC sessions
// 6. Actionable field-level validation retries capped at `maxValidationErrors` (default 3)
export async function executeLearnerUnitLoop({
  root,
  stateDb,
  indexDb,
  gateway,
  profile,
  unitRunner,
  unit,
  workHandlers = null,
  sessionManager = null,
  scheduler = null,
  convId = null,
  policy = null,
  mode = unit.mode ?? 'formal_learning',
  maxToolTurns = 12,
  maxValidationErrors = 3,
  maxOutputTokens = null,
  thinking = null,
  reasoningEffort = null,
  isCancelled = null,
  host,
  runtimeDir,
  now = Date.now(),
}) {
  const wh = workHandlers ?? new WorkHandlers({ root, stateDb, indexDb, host, runtimeDir });
  const stageCfg = resolveStageModelConfig(profile, mode, {
    policyStageConfig: policy?.learning?.stageConfig ?? null,
    targetCount: unit.boundTargets.length,
    thinking,
    reasoningEffort,
    maxOutputTokens,
  });

  let currentMaxOut = stageCfg.maxOutputTokens;
  const profileCap = stageCfg.profileMaxOutputTokens;
  const tools = buildLearnerToolSchemas(profile.provider, { mode });

  const loopWallStart = Date.now();
  const currentModelKey = buildSessionModelKey(profile);
  const effectiveNow = () => (Number.isFinite(now) ? now + Math.max(0, Date.now() - loopWallStart) : Date.now());

  const isRestrictedProfile = normalizeProfileDataAccess(profile).explicit;
  const profileAccessHash = isRestrictedProfile ? computeDataAccessHash(profile) : 'default';
  const {
    accessScopeMismatch,
    pecSummary,
    priorTurns,
    frozenPrefixMessages,
    cognitionInFrozenPrefix,
    domainOutlineInFrozenPrefix,
    preRolloverInfo,
  } = prepareLearnerSessionSegment({
    stateDb,
    indexDb,
    sessionManager,
    convId,
    unit,
    mode,
    profile,
    policy,
    isRestrictedProfile,
    profileAccessHash,
    currentModelKey,
    now,
  });

  const metrics = {
    mode,
    effectiveThinking: stageCfg.thinking,
    effectiveReasoningEffort: stageCfg.reasoningEffort,
    initialMaxOutputTokens: currentMaxOut,
    finalMaxOutputTokens: currentMaxOut,
    requests: 0,
    settledMicros: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    truncations: 0,
    escalations: 0,
    totalToolTurns: 0,
    parallelToolTurns: 0,
    validationErrors: 0,
    preRollover: preRolloverInfo,
  };

  const targetMaterials = collectTargetAccessMaterials(unit, { policy });
  try {
    if (targetMaterials.length > 0) {
      assertProfileDataAccess(profile, targetMaterials, { recipient: mode, policy });
    }
  } catch (daErr) {
    return {
      status: 'blocked',
      code: daErr.code || 'DATA_ACCESS_NOT_AUTHORIZED',
      unitId: unit.unitId,
      restrictedCategories: daErr.restrictedCategories ?? [],
      blockedIds: daErr.blockedIds ?? [],
      metrics,
    };
  }

  const {
    outboundMaterials,
    messages,
    unitTurnStartIdx,
  } = prepareLearnerLoopContext({
    root,
    indexDb,
    unit,
    unitRunner,
    profile,
    policy,
    mode,
    isRestrictedProfile,
    frozenPrefixMessages,
    priorTurns,
    pecSummary,
    cognitionInFrozenPrefix,
    domainOutlineInFrozenPrefix,
    now,
  });

  let validationErrors = 0;
  let lastError = null;
  let turnSeq = 0;

  const checkCancelled = () => {
    if (typeof isCancelled === 'function' && isCancelled()) return true;
    const parentId = unit.parentTaskId ?? null;
    if (parentId && stateDb) {
      try {
        const row = stateDb.prepare('SELECT status FROM learning_tasks WHERE task_id = ?').get(parentId);
        if (row?.status === 'cancelled') return true;
      } catch {}
    }
    return false;
  };

  const checkStaleCorpusTargets = () => {
    if (!stateDb) return null;
    for (const bt of unit.boundTargets ?? []) {
      if (bt.space !== 'corpus' || !bt.version) continue;
      const cur = stateDb.prepare('SELECT content_hash FROM corpus_progress WHERE corpus_id = ?').get(bt.id);
      if (cur && cur.content_hash && cur.content_hash !== bt.version) {
        return { corpusId: bt.id, expectedHash: bt.version, actualHash: cur.content_hash };
      }
    }
    return null;
  };

  while (turnSeq < maxToolTurns) {
    if (checkCancelled()) {
      return { status: 'cancelled', code: 'CANCELLED', unitId: unit.unitId, metrics };
    }
    const stalePre = checkStaleCorpusTargets();
    if (stalePre) {
      return {
        status: 'failed',
        code: 'SOURCE_VERSION_STALE',
        lastError: { code: 'SOURCE_VERSION_STALE', message: `源语料 ${stalePre.corpusId} 版本已变更，中止旧学习单元。`, ...stalePre },
        unitId: unit.unitId,
        metrics,
      };
    }

    turnSeq++;
    // Deterministic operationId (P0 #4): resume hits exact prior usage_operations row -> zero blind resend on dispatched_unconfirmed!
    const turnOpId = `unit-${unit.unitId}-t${turnSeq}-m${currentMaxOut}`;
    const fingerprint = sha256Canonical({
      unitId: unit.unitId,
      turnSeq,
      maxOut: currentMaxOut,
      msgCount: messages.length,
    });

    let gwRes;
    try {
      gwRes = await gateway.executeOperation({
        operationId: turnOpId,
        fingerprint,
        taskId: unit.parentTaskId ?? unit.unitTaskId,
        batchId: unit.unitId,
        stage: mode,
        profile,
        messages,
        tools,
        maxOutputTokens: currentMaxOut,
        thinking: stageCfg.thinking,
        reasoningEffort: stageCfg.reasoningEffort,
        targetCount: unit.boundTargets.length,
        policyStageConfig: policy?.learning?.stageConfig ?? null,
        dataAccessMaterials: outboundMaterials,
        policy,
        recipient: mode,
        now: Date.now(),
      });
    } catch (gwErr) {
      if (gwErr?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
        return {
          status: 'blocked',
          code: 'DATA_ACCESS_NOT_AUTHORIZED',
          unitId: unit.unitId,
          restrictedCategories: gwErr.restrictedCategories ?? [],
          blockedIds: gwErr.blockedIds ?? [],
          metrics,
        };
      }
      throw gwErr;
    }

    metrics.requests += gwRes.externalCalls ?? 0;
    metrics.settledMicros += gwRes.settledMicros ?? 0;
    metrics.finalMaxOutputTokens = currentMaxOut;

    if (gwRes.status === 'unconfirmed_hold') {
      return {
        status: 'unconfirmed_hold',
        unitId: unit.unitId,
        operationId: gwRes.operationId,
        frozenMicros: gwRes.frozenMicros,
        metrics,
      };
    }
    if (
      gwRes.status === 'blocked' ||
      gwRes.errorCode === 'HTTP_402_INSUFFICIENT_BALANCE' ||
      gwRes.errorCode === 'HTTP_401' ||
      gwRes.errorCode === 'HTTP_403'
    ) {
      return {
        status: 'blocked',
        code: gwRes.errorCode || 'PROVIDER_BLOCKED',
        unitId: unit.unitId,
        operationId: gwRes.operationId,
        metrics,
      };
    }
    if (gwRes.status !== 'committed') {
      throw new ProviderError(gwRes.errorCode || 'LEARNER_GATEWAY_ERROR', `ModelGateway returned ${gwRes.status}: ${gwRes.errorCode ?? ''}`);
    }

    const resp = gwRes.response ?? {};
    const usage = resp.usage ?? {};
    metrics.inputTokens += Number(usage.inputTokens ?? 0);
    metrics.cachedInputTokens += Number(usage.cachedInputTokens ?? 0);
    metrics.outputTokens += Number(usage.outputTokens ?? 0);
    metrics.reasoningTokens += Number(usage.reasoningTokens ?? 0);

    // P0-4.4: Handle finish_reason === 'length' by escalating maxOutputTokens FIRST before SPLIT_TARGETS!
    if (resp.finishReason === 'length') {
      metrics.truncations++;
      const nextCap = Math.min(profileCap, Math.max(currentMaxOut * 2, 32768));
      if (nextCap > currentMaxOut) {
        currentMaxOut = nextCap;
        metrics.escalations++;
        metrics.finalMaxOutputTokens = currentMaxOut;
        continue; // Retry same messages with higher max_tokens (do NOT append truncated assistant frame!)
      }
      throw Object.assign(
        new Error(`Model output truncated (finish_reason=length) even at maxOutputTokens=${currentMaxOut}; SPLIT_TARGETS required.`),
        { code: 'OUTPUT_TRUNCATED_SPLIT_REQUIRED', finishReason: 'length', maxOutputTokens: currentMaxOut, metrics },
      );
    }

    const toolCalls = Array.isArray(resp.toolCalls) ? resp.toolCalls : [];

    // P0-4.3: Preserve same-turn `reasoning_content` (DeepSeek) and `extra_content`/`thought_signature` (Gemini 3/4)
    const assistantMsg = {
      role: 'assistant',
      content: resp.content ?? '',
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(typeof resp.reasoningContent === 'string' && resp.reasoningContent.length > 0
        ? { reasoning_content: resp.reasoningContent }
        : {}),
      ...(resp.extraContent && typeof resp.extraContent === 'object'
        ? { extra_content: resp.extraContent }
        : typeof resp.thoughtSignature === 'string' && resp.thoughtSignature.length > 0
          ? { thought_signature: resp.thoughtSignature }
          : {}),
    };
    messages.push(assistantMsg);

    if (toolCalls.length === 0) {
      validationErrors++;
      metrics.validationErrors = validationErrors;
      lastError = { code: 'NO_TOOL_CALL', message: '模型未调用任何工具。请先用 memory_read 读完锁定目标，再调用 submit_learning_result。' };
      if (validationErrors > maxValidationErrors) {
        return { status: 'failed', code: 'INVALID_OUTPUT', lastError, unitId: unit.unitId, metrics };
      }
      messages.push({ role: 'user', content: lastError.message });
      continue;
    }

    metrics.totalToolTurns++;
    if (toolCalls.length > 1) metrics.parallelToolTurns++;

    const getCallName = (c) => c.function?.name ?? c.name ?? '';
    const hasSubmit = toolCalls.some((c) => getCallName(c) === 'submit_learning_result');
    const mixedSubmit = hasSubmit && toolCalls.length > 1;
    const readCallsCount = toolCalls.filter((c) => getCallName(c) !== 'submit_learning_result').length;

    const remainingInputBudget = Math.max(1600, Math.floor((profile.maxInputTokens ?? 160_000) * 0.25));
    const perCallBudget = readCallsCount > 0
      ? Math.max(400, Math.min(16000, Math.floor(remainingInputBudget / readCallsCount)))
      : 4000;

    let committedResult = null;
    let committedSubmission = null;

    // P0-4.1 & P0-4.2: Execute EVERY tool_call in order and guarantee a `role: "tool"` reply for EVERY `call.id`!
    for (const call of toolCalls) {
      const name = getCallName(call);
      const callId = call.id || `call_${turnSeq}_${crypto.randomBytes(3).toString('hex')}`;

      let parsedArgs;
      const rawArgs = call.function?.arguments ?? call.arguments ?? '{}';
      try {
        parsedArgs = parseToolArgumentsJson(rawArgs);
      } catch (parseErr) {
        validationErrors++;
        metrics.validationErrors = validationErrors;
        lastError = {
          code: 'TOOL_ARGS_INVALID_JSON',
          tool: name,
          message: `工具 ${name} 的 JSON 参数解析失败：${parseErr.message}。请重新生成合法 JSON 参数。`,
        };
        messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify({ ok: false, ...lastError }) });
        continue;
      }

      if (name === 'submit_learning_result') {
        if (checkCancelled()) {
          return { status: 'cancelled', code: 'CANCELLED', unitId: unit.unitId, metrics };
        }
        const staleBeforeCommit = checkStaleCorpusTargets();
        if (staleBeforeCommit) {
          return {
            status: 'failed',
            code: 'SOURCE_VERSION_STALE',
            lastError: { code: 'SOURCE_VERSION_STALE', message: `提交前检测到源语料 ${staleBeforeCommit.corpusId} 版本已变更，拒绝落库。`, ...staleBeforeCommit },
            unitId: unit.unitId,
            metrics,
          };
        }
        if (mixedSubmit) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = {
            code: 'MIXED_SUBMIT_TOOL_CALL',
            message: 'submit_learning_result 必须是本轮唯一工具调用，不得与读取/检索工具并行发出。本轮只读工具结果已返回，请在下一轮单独调用 submit_learning_result。',
          };
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify({ ok: false, ...lastError }) });
          continue;
        }

        const normalizedArgs = normalizeSubmissionBeforeValidation(parsedArgs, { lockedTargets: unit.boundTargets, mode });
        const refsList = unitRunner.sessionMgr.listRefs(unit.unitTaskId);
        const deliveredRefs = new Map(refsList.map((r) => [r.shortRef, r]));
        const preCheck = validateLearnerSubmission(normalizedArgs, { lockedTargets: unit.boundTargets, deliveredRefs });
        if (!preCheck.ok) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = preCheck;
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(preCheck) });
          continue;
        }

        const reqId = `submit-${unit.unitId}-${turnSeq}`;
        const normalizedSubmission = {
          ...normalizedArgs,
          review_flags: Array.isArray(normalizedArgs.review_flags) ? normalizedArgs.review_flags : [],
          escalations: Array.isArray(normalizedArgs.escalations) ? normalizedArgs.escalations : [],
        };
        let commitRes;
        try {
          commitRes = unitRunner.submitUnitResult(unit, {
            requestId: reqId,
            submission: normalizedSubmission,
            modelVersion: profile?.model ?? null,
            now: Date.now(),
          });
        } catch (commitErr) {
          commitRes = {
            ok: false,
            code: commitErr.code || 'COMMIT_VALIDATION_ERROR',
            message: `提交校验失败：${commitErr.message}`,
          };
        }

        if (!commitRes.ok) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = commitRes;
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(commitRes) });
          continue;
        }

        committedResult = commitRes;
        committedSubmission = normalizedSubmission;
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          name,
          content: JSON.stringify({
            ok: true,
            snapshotId: commitRes.snapshotId,
            committed: commitRes.committed,
            aliasResult: commitRes.aliasResult ? { changedCount: commitRes.aliasResult.changedCount } : null,
          }),
        });
        continue;
      }

      // Read-only tool: memory_catalog / memory_search / memory_read
      let toolOut;
      try {
        toolOut = executeLearnerReadTool({
          name,
          args: parsedArgs,
          perCallBudget,
          unit,
          unitRunner,
          workHandlers: wh,
          root,
          indexDb,
          profile,
          policy,
          recipient: mode,
          outboundMaterials,
        });
      } catch (err) {
        if (err?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
          return {
            status: 'blocked',
            code: 'DATA_ACCESS_NOT_AUTHORIZED',
            unitId: unit.unitId,
            restrictedCategories: err.restrictedCategories ?? [],
            blockedIds: err.blockedIds ?? [],
            metrics,
          };
        }
        toolOut = { ok: false, code: err.code || 'TOOL_EXEC_ERROR', message: err.message };
      }
      messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(toolOut) });
    }

    if (committedResult) {
      // Record deferred_gaps for any insufficient_evidence target outcomes
      if (scheduler) {
        for (const tr of committedSubmission.target_results ?? []) {
          if (tr.outcome === 'insufficient_evidence' && tr.missingCondition) {
            const bt = unit.boundTargets.find((x) => x.ref === tr.ref);
            if (bt) {
              scheduler.recordDeferredGap({
                projectKey: tr.relatedEntryId ?? 'unassigned',
                targetKind: bt.space === 'feedback' ? 'feedback' : 'corpus',
                targetId: bt.id,
                targetVersion: bt.version ?? '',
                relatedEntryId: tr.relatedEntryId ?? null,
                missingCondition: tr.missingCondition,
                wakeTerms: tr.wakeTerms ?? [],
                now: Date.now(),
              });
            }
          }
        }
      }

      // Persist committed turns into continuous Dynamic-EOQ PEC/APEC session & Brotli audit archive
      let compressionResult = null;
      if (sessionManager && convId && !accessScopeMismatch) {
        const commitNow = effectiveNow();
        const unitTurns = messages.slice(unitTurnStartIdx);
        sessionManager.appendCommittedTurns(convId, unitTurns, { now: commitNow, modelKey: currentModelKey });
        const committedAnchors = (committedResult.committed ?? []).map((c) => ({
          id: c.id,
          action: c.action,
          publication: c.publication,
          version: c.version ?? null,
          title: c.title ?? null,
        }));
        const deferredGapAnchors = (committedSubmission.target_results ?? [])
          .filter((tr) => tr.outcome === 'insufficient_evidence' && tr.missingCondition)
          .map((tr) => ({ relatedEntryId: tr.relatedEntryId ?? null, missingCondition: tr.missingCondition }));
        const counterexampleRefs = (unit.peers ?? [])
          .flatMap((p) => (p.activeCounterexamples ?? []).map((ce) => `${p.id}:${ce.eventId}`))
          .filter(Boolean);
        compressionResult = sessionManager.checkAndApplyCompression({
          convId,
          profile,
          indexDb,
          maxInputTokens: profile.maxInputTokens ?? 160_000,
          apecRatio: policy?.learning?.apecTriggerRatio ?? 0.55,
          pecRatio: policy?.learning?.pecTriggerRatio ?? 0.79,
          qualityCapTokens: policy?.learning?.pecQualityCapTokens ?? null,
          sourceHashes: unit.boundTargets.map((t) => t.version).filter(Boolean),
          counterexampleRefs,
          committedEntries: committedAnchors,
          deferredGaps: deferredGapAnchors,
          now: commitNow,
        });
        sessionManager.compactAndArchiveUnit(unit.unitId, {
          convId,
          segId: unit.segId ?? null,
          taskId: unit.unitTaskId,
          mode,
          turns: unitTurns,
          finalSummary: { committed: committedResult.committed, metrics, compression: compressionResult?.action ?? 'none' },
        });
      }

      return {
        status: 'completed',
        unitId: unit.unitId,
        submission: committedSubmission,
        commitResult: committedResult,
        compression: compressionResult,
        metrics,
        messages,
      };
    }

    if (validationErrors > maxValidationErrors) {
      return {
        status: 'failed',
        code: 'INVALID_OUTPUT',
        lastError,
        unitId: unit.unitId,
        metrics,
        messages,
      };
    }
  }

  return {
    status: 'failed',
    code: 'MAX_TURNS_EXCEEDED',
    lastError,
    unitId: unit.unitId,
    metrics,
    messages,
  };
}
