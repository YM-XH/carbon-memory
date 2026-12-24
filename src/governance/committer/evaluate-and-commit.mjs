import { sha256Canonical } from '../../core/constants.mjs';
import { buildCascadeSnapshotAndLedger } from './cascade-and-ledger.mjs';
import { evaluateDualEscalationThresholds } from './escalation-thresholds.mjs';
import { validateAndPlanOperations } from './op-validator.mjs';
import { checkIdempotencyAndRecoverJournal, commitAndPersistOutcome } from './persistence.mjs';
import { commitPrelearningSandbox } from './prelearn-sandbox.mjs';

function validateTargetResults({ lockedTargets, submission }) {
  // Rule 3: Locked target 100% codepoint coverage check + no missing target_results!
  const missingReads = lockedTargets.filter((t) => !t.coveredComplete);
  if (missingReads.length > 0) {
    return {
      ok: false,
      code: 'NEEDS_MATERIAL',
      missingTargets: missingReads.map((t) => t.ref),
      expectedFields: ['memory_read'],
      message: `锁定目标 [${missingReads.map((t) => t.ref).join(', ')}] 尚未 100% 读完码点区间，拒绝提交。请先调用 memory_read 完整读取全部目标后再提交。`,
    };
  }
  const targetResults = Array.isArray(submission?.target_results) ? submission.target_results : [];
  const targetResultMap = new Map();
  const lockedRefSet = new Set(lockedTargets.map((t) => t.ref));
  for (let i = 0; i < targetResults.length; i++) {
    const tr = targetResults[i];
    if (!tr || typeof tr.ref !== 'string') continue;
    if (targetResultMap.has(tr.ref)) {
      return {
        ok: false,
        code: 'DUPLICATE_TARGET_RESULT',
        index: i,
        expectedFields: ['target_results'],
        message: `target_results 重复包含目标 "${tr.ref}"。`,
      };
    }
    if (lockedRefSet.size > 0 && !lockedRefSet.has(tr.ref)) {
      return {
        ok: false,
        code: 'UNKNOWN_TARGET_RESULT',
        index: i,
        expectedFields: ['target_results'],
        message: `target_results[${i}].ref="${tr.ref}" 不在锁定目标集合中。`,
      };
    }
    targetResultMap.set(tr.ref, tr);
  }
  const missingAnswers = lockedTargets.filter((t) => !targetResultMap.has(t.ref));
  if (missingAnswers.length > 0) {
    return {
      ok: false,
      code: 'MISSING_TARGET_RESULTS',
      missingTargets: missingAnswers.map((t) => t.ref),
      expectedFields: ['target_results'],
      message: `target_results 缺少锁定目标 [${missingAnswers.map((t) => t.ref).join(', ')}]，严禁自动补成 no_change。请为每个锁定目标提供 {"ref":"C#","outcome":"contributed|no_change|insufficient_evidence"}。`,
    };
  }

  const operations = Array.isArray(submission?.operations) ? submission.operations : [];
  const reviewFlags = Array.isArray(submission?.review_flags) ? submission.review_flags : [];
  const escalations = Array.isArray(submission?.escalations) ? submission.escalations : [];

  // Enforce strict 1-to-1 consistency between target_results and operations/escalations/review_flags
  if (targetResultMap.size > 0) {
    const citedSources = new Set();
    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];
      for (const sRef of op?.sourceIds ?? []) {
        citedSources.add(sRef);
        const tr = targetResultMap.get(sRef);
        if (tr && tr.outcome !== 'contributed') {
          return {
            ok: false,
            code: 'INVALID_NO_CHANGE_SOURCE',
            index: idx,
            expectedFields: ['target_results', 'operations'],
            message: `operations[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为知识操作来源。`,
          };
        }
      }
    }
    for (let idx = 0; idx < escalations.length; idx++) {
      const esc = escalations[idx];
      for (const sRef of esc?.sourceIds ?? []) {
        citedSources.add(sRef);
        const tr = targetResultMap.get(sRef);
        if (tr && tr.outcome !== 'contributed') {
          return {
            ok: false,
            code: 'INVALID_NON_CONTRIB_SOURCE',
            index: idx,
            expectedFields: ['target_results', 'escalations'],
            message: `escalations[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为移交来源。`,
          };
        }
      }
    }
    for (let idx = 0; idx < reviewFlags.length; idx++) {
      const rf = reviewFlags[idx];
      for (const sRef of rf?.sourceIds ?? []) {
        citedSources.add(sRef);
        const tr = targetResultMap.get(sRef);
        if (tr && tr.outcome !== 'contributed') {
          return {
            ok: false,
            code: 'INVALID_NON_CONTRIB_SOURCE',
            index: idx,
            expectedFields: ['target_results', 'review_flags'],
            message: `review_flags[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为审查来源。`,
          };
        }
      }
    }
    const contributedRefs = [...targetResultMap.entries()].filter(([, tr]) => tr.outcome === 'contributed').map(([r]) => r);
    if (contributedRefs.length === 0 && (operations.length > 0 || escalations.length > 0)) {
      return {
        ok: false,
        code: 'NO_CHANGE_WITH_OPERATIONS',
        expectedFields: ['target_results', 'operations'],
        message: '全部锁定目标为 no_change / insufficient_evidence 时严禁写入或移交（operations 与 escalations 必须为空）。',
      };
    }
    if (contributedRefs.length > 0) {
      if (operations.length === 0 && reviewFlags.length === 0 && escalations.length === 0) {
        return {
          ok: false,
          code: 'FALSE_CONTRIBUTION',
          expectedFields: ['target_results', 'operations'],
          message: `目标 [${contributedRefs.join(', ')}] 标为 contributed，但 operations、escalations 与 review_flags 均为空。`,
        };
      }
      const uncited = contributedRefs.filter((r) => !citedSources.has(r));
      const hasUnsourcedOp = operations.some((op) => !Array.isArray(op?.sourceIds) || op.sourceIds.length === 0);
      if (uncited.length > 0 && !(contributedRefs.length === 1 && hasUnsourcedOp)) {
        return {
          ok: false,
          code: 'FALSE_CONTRIBUTION',
          missingTargets: uncited,
          expectedFields: ['target_results', 'operations'],
          message: `目标 [${uncited.join(', ')}] 标为 contributed，但没有任何 operation、escalation 或 review_flag 引用它。`,
        };
      }
    }
  }

  return { ok: true, targetResultMap, operations, reviewFlags, escalations };
}

// Evaluate and commit a learning submission atomically
export function evaluateAndCommitImpl(committer, {
  requestId,
  taskId,
  runId = null,
  unitId = null,
  modelVersion = null,
  payloadHash = null,
  receiptId = null,
  txKind = 'formal_learning',
  submission,
  context = {},
  now = Date.now(),
}) {
  const {
    lockedTargets = [],
    deliveredRefs = new Map(),
    deliveredSourceTexts = new Map(),
    deliveredUserMessages = [],
    comparisonIncomplete = false,
    supplementarySearchDone = false,
    indexIncomplete = false,
    budgetExceeded = false,
    writeSpace = 'main',
    expectedVersions = null,
    expectedAbsentIds = [],
  } = context;

  const effPayloadHash = payloadHash ?? sha256Canonical({ submission, writeSpace, taskId: taskId ?? null });
  const effReceiptId = receiptId ?? `rcpt-${sha256Canonical([String(requestId ?? ''), effPayloadHash]).slice(0, 16)}`;

  // Phase 1: Idempotency & tx_journal crash recovery guard BEFORE any mutation
  const replay = checkIdempotencyAndRecoverJournal(committer, {
    requestId,
    effReceiptId,
    effPayloadHash,
    runId,
    taskId,
    unitId,
    modelVersion,
    writeSpace,
    draftTtlHours: context.draftTtlHours,
    now,
  });
  if (replay) return replay;

  // Phase 2: Rule 3 coverage & target_results 1-to-1 consistency check
  const trCheck = validateTargetResults({ lockedTargets, submission });
  if (!trCheck.ok) return trCheck;
  const { targetResultMap, reviewFlags } = trCheck;
  let { operations, escalations } = trCheck;

  // Phase 3: Isolated prelearning sandbox (`pre:*`) whole-batch validation & commit
  if (typeof writeSpace === 'string' && writeSpace !== 'main') {
    return commitPrelearningSandbox({
      root: committer.root,
      stateDb: committer.stateDb,
      indexDb: committer.indexDb,
      host: committer.host,
      runtimeDir: committer.runtimeDir,
      writeSpace,
      requestId,
      taskId,
      effReceiptId,
      effPayloadHash,
      operations,
      reviewFlags,
      escalations,
      deliveredRefs,
      lockedTargets,
      now,
    });
  }

  // Phase 4: Dual escalation thresholds & read/write dependency grouping
  const existingRowsByIdx = new Map();
  const resolvedOpsForEsc = operations.map((op, i) => {
    if (!op || typeof op !== 'object') return op;
    const bound = op.targetRef ? deliveredRefs.get(op.targetRef) : null;
    const resolvedId = op.id ?? bound?.id ?? null;
    if (resolvedId && committer.indexDb && op.action !== 'create') {
      const row = committer.indexDb
        .prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
        .get(resolvedId);
      if (row) existingRowsByIdx.set(i, row);
    }
    return resolvedId && !op.id ? { ...op, id: resolvedId } : op;
  });
  const dualGate = evaluateDualEscalationThresholds({
    indexDb: committer.indexDb,
    operations: resolvedOpsForEsc,
    existingRowsById: existingRowsByIdx,
    txKind,
    writeSpace,
  });
  if (!dualGate.ok) return dualGate;
  if (dualGate.escalationGroups.length > 0) {
    operations = dualGate.independentOps;
    escalations = [...escalations, ...dualGate.escalationGroups];
  }

  // Phase 5: Per-op validation, normalization, Gates A/T1, structural & fact/lineage checks
  const planRes = validateAndPlanOperations({
    root: committer.root,
    stateDb: committer.stateDb,
    indexDb: committer.indexDb,
    operations,
    txKind,
    writeSpace,
    context,
    lockedTargets,
    deliveredRefs,
    deliveredSourceTexts,
    deliveredUserMessages,
    comparisonIncomplete,
    supplementarySearchDone,
    indexIncomplete,
    budgetExceeded,
    requestId,
    taskId,
    now,
  });
  if (!planRes.ok) return planRes;

  // Phase 6: Rule 8b cascade downgrade, canonical rendering, snapshot ops, ledger events & per-target results
  const cascadeRes = buildCascadeSnapshotAndLedger({
    plannedNodes: planRes.plannedNodes,
    reinforcedNodes: planRes.reinforcedNodes,
    stagedDraftPlans: planRes.stagedDraftPlans,
    draftResolutions: planRes.draftResolutions,
    reviewFlags,
    escalations,
    lockedTargets,
    targetResultMap,
    deliveredRefs,
    indexDb: committer.indexDb,
    host: committer.host,
    requestId,
    taskId,
    now,
  });

  // Phase 7: Pre-link guard, alias_backfill, snapshot commit (Path A) / zero-snapshot persist (Path B), review verification & recheck
  return commitAndPersistOutcome(committer, {
    requestId,
    taskId,
    runId,
    unitId,
    modelVersion,
    effReceiptId,
    effPayloadHash,
    txKind,
    writeSpace,
    expectedVersions,
    expectedAbsentIds,
    draftTtlHours: context.draftTtlHours,
    aliasBackfillMap: planRes.aliasBackfillMap,
    companionEvents: planRes.companionEvents,
    stagedDraftPlans: planRes.stagedDraftPlans,
    draftResolutions: planRes.draftResolutions,
    finalNodes: cascadeRes.finalNodes,
    reinforcedNodes: planRes.reinforcedNodes,
    cascaded: cascadeRes.cascaded,
    snapshotOps: cascadeRes.snapshotOps,
    preparedReviewEvents: cascadeRes.preparedReviewEvents,
    preparedEscalationEvents: cascadeRes.preparedEscalationEvents,
    perTargetResults: cascadeRes.perTargetResults,
    advisories: planRes.advisories,
    recheckTriggers: planRes.recheckTriggers,
    rejectedOps: planRes.rejectedOps,
    now,
  });
}
