import { normalizeClaims } from '../../domain/claims.mjs';
import { verifyQuantitativeFacts } from '../../governance/fact-verifier.mjs';
import { validateFinalLearningContentSafety } from './constants.mjs';
import { finalizeFinalLearningEntry } from './entry-finalize-gate.mjs';
import { loadEntryAndClaims } from './premises.mjs';
import { checkPremisesForOp, verifyAndLoadRangeRefs } from './range-helpers.mjs';

export function stageCreateOp(ctx, op, tid) {
  const { indexDb, manifest, reqId, nowIso, pendingDocs, blockedOps, aliasUpdates, premiseCtx, evCtx } = ctx;
  const { row: existCheck } = loadEntryAndClaims(indexDb, tid);
  if (existCheck || pendingDocs.has(tid)) {
    return { abort: { ok: false, code: 'CREATE_TARGET_ALREADY_EXISTS', entryId: tid } };
  }
  const { stalePremises, opPremiseExpected } = checkPremisesForOp(premiseCtx, { tid, op });
  if (stalePremises.length > 0) {
    blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
    return { ok: true };
  }
  const nextClaims = Array.isArray(op.claims) ? normalizeClaims(op.claims, 'pending') : [];
  const createBody = op.content ?? '';
  const safety = validateFinalLearningContentSafety(createBody, nextClaims, tid);
  if (!safety.ok) return { abort: safety };

  const allCreateRefs = [
    ...(Array.isArray(op.basis) ? op.basis : []),
    ...nextClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])),
  ];
  const allowUnbackedIdea = Boolean(op.allowUnbackedIdea === true && op.zone === 'idea');
  if (allCreateRefs.length === 0 && !allowUnbackedIdea) {
    return { abort: { ok: false, code: 'CREATE_MISSING_BASIS', entryId: tid, message: '范围任务 create 必须提供至少一条真实存在的 basis 或 evidenceRefs。' } };
  }
  const refCheck = verifyAndLoadRangeRefs(evCtx, allCreateRefs, tid);
  if (!refCheck.ok) return { abort: refCheck };
  if (refCheck.backingTexts.length > 0) {
    const fv = verifyQuantitativeFacts({
      proposedContent: createBody,
      proposedParameters: op.parameters ?? {},
      sourceTexts: refCheck.backingTexts,
    });
    if (fv.status === 'contradicted') {
      return { abort: { ok: false, code: 'FACT_CONTRADICTION', entryId: tid, contradictions: fv.contradictions, message: '新建内容与引用依据存在定量事实矛盾。' } };
    }
    if (fv.status === 'insufficient_evidence' && (fv.missingEvidence ?? []).some((m) => m.kind === 'unbacked_measurement')) {
      return { abort: { ok: false, code: 'FACT_INSUFFICIENT_EVIDENCE', entryId: tid, missingEvidence: fv.missingEvidence, message: '新建内容包含引用依据中未出现的定量测量值。' } };
    }
  }

  if (Boolean(op.historical) && (op.form ?? 'memory') === 'cognition') {
    return {
      abort: {
        ok: false,
        code: 'HISTORICAL_COGNITION_FORBIDDEN',
        entryId: tid,
        message: '禁止将 core/domain/project 认知卡标记为 historical: true。',
      },
    };
  }

  const finalizedCreate = finalizeFinalLearningEntry({
    entryId: tid,
    metaInput: {
      form: op.form ?? 'memory',
      type: op.type ?? op.memType ?? 'knowledge',
      zone: op.zone ?? 'knowledge',
      ...(op.cognitionKind !== undefined ? { cognitionKind: op.cognitionKind } : {}),
      ...(op.knowledgeKind !== undefined ? { knowledgeKind: op.knowledgeKind } : {}),
      title: op.title ?? tid,
      purpose: op.purpose ?? '',
      ...(op.tags !== undefined ? { tags: op.tags } : {}),
      ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
      ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
      ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
      ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
      ...(op.historical !== undefined ? { historical: Boolean(op.historical) } : {}),
      ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
      ...(op.track !== undefined ? { track: op.track } : {}),
      ...(op.projectStatus !== undefined ? { projectStatus: op.projectStatus } : {}),
      ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
      ...(op.outcome !== undefined ? { outcome: op.outcome } : {}),
      ...(op.ruleKind !== undefined ? { ruleKind: op.ruleKind } : {}),
      ...(op.strength !== undefined ? { strength: op.strength } : {}),
      ...(op.craftKind !== undefined ? { craftKind: op.craftKind } : {}),
      ...(op.selfKind !== undefined ? { selfKind: op.selfKind } : {}),
      ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
      ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
      ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
      memberships: op.memberships ?? [],
      relations: op.relations ?? [],
      basis: op.basis ?? [],
      provenance: { createdBy: manifest.subtask, requestId: reqId, createdAt: nowIso },
    },
    body: createBody,
    claims: nextClaims,
    indexDb,
    policy: evCtx?.policy ?? null,
    pendingDocs,
    existingPrivacy: null,
    prevRefs: [],
    requestedPrivacy: op.privacy ?? 'private',
    isUserRuling: Boolean(ctx.isUserRuling),
    enforceKnowledgeGuards: true,
    rawOpMemberships: op.memberships,
    validateExplicitDomains: op.memberships !== undefined,
  });
  if (!finalizedCreate.ok) return { abort: finalizedCreate };

  if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
    aliasUpdates[tid] = [...(aliasUpdates[tid] ?? []), ...op.searchAliases];
  }
  pendingDocs.set(tid, {
    id: tid,
    isNew: true,
    row: null,
    origVersion: null,
    origBody: '',
    meta: finalizedCreate.meta,
    body: createBody,
    claims: nextClaims,
    expectedVersions: { ...opPremiseExpected },
    recheckTriggers: [],
    extraBackingTexts: [],
    mergedFromIds: new Set(),
  });
  return { ok: true };
}
