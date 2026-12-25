import { normalizeClaims } from '../../domain/claims.mjs';
import { applyMarkdownPatchOps } from '../../domain/markdown-patch.mjs';
import { normalizeSingleTrackMeta } from '../../domain/types.mjs';
import { verifyRevisionStructuredConsistency } from '../../governance/fact-verifier.mjs';
import { validateFinalLearningContentSafety } from './constants.mjs';
import {
  finalizeFinalLearningEntry,
  loadActiveDomainIdSet,
  normalizeMembershipList,
} from './entry-finalize-gate.mjs';
import {
  computeActiveAdverseObsHash,
  loadCanonicalEntryForUpdate,
  loadEntryAndClaims,
  validateFinalLearningStructuralRedLines,
} from './premises.mjs';
import {
  checkPremisesForOp,
  enforceRangeAntiDestruction,
  verifyAndLoadRangeRefs,
  verifyRangeMutationQuantitativeFacts,
} from './range-helpers.mjs';

function validateUpdatePreconditions(ctx, op, tid) {
  const {
    root, indexDb, isUserRuling, host, runtimeDir,
    allowedIds, targetVersions, targetAdverseObsHashes, blockedOps, premiseCtx,
  } = ctx;
  if (!allowedIds.has(tid)) return { abort: { ok: false, code: 'OP_TARGET_OUT_OF_SCOPE', entryId: tid } };
  const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: tid, version: targetVersions[tid], host, runtimeDir });
  const { row: existingRow, claims: existingClaims, meta: origMeta } = loaded;
  if (!existingRow) return { abort: { ok: false, code: 'TARGET_NOT_FOUND', entryId: tid } };
  if (op.expectedVersion && String(op.expectedVersion) !== existingRow.version) {
    blockedOps.push({ entryId: tid, code: 'STALE_TARGET_VERSION', expectedVersion: String(op.expectedVersion), actualVersion: existingRow.version });
    return { blocked: true };
  }
  if (targetVersions[tid] && existingRow.version !== targetVersions[tid]) {
    blockedOps.push({ entryId: tid, code: 'STALE_TARGET_VERSION', expectedVersion: targetVersions[tid], actualVersion: existingRow.version });
    return { blocked: true };
  }
  if (targetAdverseObsHashes[tid] !== undefined) {
    const liveTargetObs = computeActiveAdverseObsHash(indexDb, tid);
    if (liveTargetObs && liveTargetObs !== targetAdverseObsHashes[tid]) {
      blockedOps.push({
        entryId: tid, code: 'STALE_TARGET_VERSION', reason: 'target_revoked_or_refuted',
        expectedVersion: targetVersions[tid] ?? existingRow.version, actualVersion: existingRow.version,
      });
      return { blocked: true };
    }
  }
  if (op.historical === true && existingRow.form === 'cognition') {
    return { abort: { ok: false, code: 'HISTORICAL_COGNITION_FORBIDDEN', entryId: tid, message: '禁止将 core/domain/project 认知卡标记为 historical: true。' } };
  }
  const redLine = validateFinalLearningStructuralRedLines({ existingRow, existingClaims, proposedOp: op, isUserRuling, isRangeTask: true });
  if (!redLine.ok) {
    return { abort: { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: tid, violations: redLine.violations } };
  }
  const { stalePremises, opPremiseExpected } = checkPremisesForOp(premiseCtx, {
    tid, op, origMeta, existingClaims, existingVersion: existingRow.version,
  });
  if (stalePremises.length > 0) {
    blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
    return { blocked: true };
  }
  return { loaded, opExpectedVersions: { ...opPremiseExpected, [tid]: existingRow.version } };
}

function stageLinkRelationsOp(ctx, op, tid, { existingRow, origBody, working, curMeta, curBody, curClaims, curExtraBacking, opExpectedVersions }) {
  const { indexDb, manifest, reqId, nowIso, creatingIds, pendingDocs } = ctx;
  const resolveRelTarget = (r) => String(r?.target ?? r?.targetId ?? r?.relationTarget ?? r?.id ?? '').trim();
  const existingRels = Array.isArray(curMeta.relations) ? curMeta.relations : [];
  const rmList = Array.isArray(op.removeRelations) ? op.removeRelations : [];
  const addList = Array.isArray(op.addRelations) ? op.addRelations : [];
  if (rmList.length === 0 && addList.length === 0) {
    return { abort: { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'link_relations 必须提供非空 addRelations 或 removeRelations。' } };
  }
  const rmKeySet = new Set();
  for (const rm of rmList) {
    const rType = String(rm?.type ?? '').trim();
    const tgt = resolveRelTarget(rm);
    if (!rType || !tgt) {
      return { abort: { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'removeRelations 每项必须包含非空 type 与 target。' } };
    }
    rmKeySet.add(`${rType}|${tgt}`);
  }
  const nextRels = existingRels.filter((r) => !rmKeySet.has(`${r?.type ?? ''}|${resolveRelTarget(r)}`));
  const removedCount = existingRels.length - nextRels.length;
  const seenKey = new Set(nextRels.map((r) => `${r?.type ?? ''}|${resolveRelTarget(r)}`));
  let addedCount = 0;
  for (const nr of addList) {
    const tgt = resolveRelTarget(nr);
    const rType = String(nr?.type ?? 'related_to').trim();
    if (!tgt) {
      return { abort: { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'addRelations 每项必须包含非空 target。' } };
    }
    const existsTarget = creatingIds.has(tgt) || Boolean(loadEntryAndClaims(indexDb, tgt).row);
    if (!existsTarget) {
      return { abort: { ok: false, code: 'RELATION_TARGET_NOT_FOUND', entryId: tid, target: tgt, message: `relation target "${tgt}" 不存在。` } };
    }
    const k = `${rType}|${tgt}`;
    if (!seenKey.has(k)) {
      seenKey.add(k);
      nextRels.push({ type: rType, target: tgt, ...(nr?.reason ? { reason: nr.reason } : {}) });
      addedCount += 1;
    }
  }
  if (removedCount === 0 && addedCount === 0) {
    return { abort: { ok: false, code: 'EMPTY_RELATION_OP', entryId: tid, message: 'link_relations 未产生任何实际关系变更（待删边不存在或待增边已存在），请核对后重试。' } };
  }
  const meta = normalizeSingleTrackMeta({
    ...curMeta,
    relations: nextRels,
    previous: existingRow.version,
    baseVersion: existingRow.version,
    provenance: { ...(curMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
  }, { id: tid });
  pendingDocs.set(tid, {
    id: tid, isNew: false, row: existingRow, origVersion: existingRow.version, origBody: working ? working.origBody : origBody,
    meta, body: curBody, claims: curClaims,
    expectedVersions: { ...(working?.expectedVersions ?? {}), ...opExpectedVersions },
    recheckTriggers: [...(working?.recheckTriggers ?? [])],
    extraBackingTexts: [...curExtraBacking],
    mergedFromIds: new Set(working?.mergedFromIds ?? []),
  });
  return { ok: true };
}

export function stageUpdateOp(ctx, op, tid) {
  const { indexDb, manifest, reqId, nowIso, isUserRuling, pendingDocs, deletedEntries, acceptedDiscardOps, aliasUpdates, evCtx } = ctx;
  const pre = validateUpdatePreconditions(ctx, op, tid);
  if (pre.abort) return { abort: pre.abort };
  if (pre.blocked) return { ok: true };

  const { loaded: { row: existingRow, claims: existingClaims, meta: origMeta, body: origBody }, opExpectedVersions } = pre;
  if (op.action === 'discard') {
    if (existingRow.form === 'cognition') {
      return { abort: { ok: false, code: 'COGNITION_DISCARD_FORBIDDEN', entryId: tid, message: '禁止直接 discard core/domain/project 认知卡。' } };
    }
    acceptedDiscardOps.push({ tid, expectedVersions: opExpectedVersions });
    deletedEntries.set(tid, { expectedVersions: opExpectedVersions });
    return { ok: true };
  }

  const working = pendingDocs.get(tid);
  const curMeta = working ? working.meta : origMeta;
  const curBody = working ? working.body : origBody;
  const curClaims = working ? working.claims : existingClaims;
  const curExtraBacking = working ? working.extraBackingTexts : [];

  if (op.action === 'link_relations') {
    return stageLinkRelationsOp(ctx, op, tid, { existingRow, origBody, working, curMeta, curBody, curClaims, curExtraBacking, opExpectedVersions });
  }

  if (op.eventAt !== undefined && curMeta.eventAt && op.eventAt) {
    const oldD = String(curMeta.eventAt).slice(0, 10);
    const newD = String(op.eventAt).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(oldD) && /^\d{4}-\d{2}-\d{2}$/.test(newD) && newD < oldD && op.allowEventAtRewind !== true) {
      return { abort: { ok: false, code: 'EVENT_AT_REWIND_BLOCKED', entryId: tid, oldEventAt: oldD, newEventAt: newD, message: `禁止将 eventAt 从 ${oldD} 回退到 ${newD}。` } };
    }
  }
  if (curClaims.length > 0 && Array.isArray(op.claims) && op.claims.length === 0 && !op.allowClearClaims) {
    return { abort: { ok: false, code: 'SILENT_CLAIMS_WIPE_BLOCKED', entryId: tid, message: '禁止在未显式声明 allowClearClaims 时静默清空原有 claims[]。' } };
  }

  let nextBody = op.action === 'patch_meta' ? curBody : (op.content ?? curBody);
  if (op.action === 'patch_revise') {
    const patchOps = Array.isArray(op.patchOps) ? op.patchOps : (Array.isArray(op.patches) ? op.patches : null);
    if (!patchOps || patchOps.length === 0) {
      return { abort: { ok: false, code: 'PATCH_REVISE_FAILED', entryId: tid, message: 'patch_revise 必须提供非空 patchOps 数组。' } };
    }
    const patchRes = applyMarkdownPatchOps(curBody, patchOps);
    if (!patchRes.ok) {
      return { abort: { ok: false, code: 'PATCH_REVISE_FAILED', entryId: tid, message: patchRes.error || 'patch_revise failed', details: patchRes } };
    }
    nextBody = patchRes.body;
  }
  const nextClaims = Array.isArray(op.claims) ? normalizeClaims(op.claims, existingRow.verification ?? 'pending') : curClaims;
  const safety = validateFinalLearningContentSafety(nextBody, nextClaims, tid);
  if (!safety.ok) return { abort: safety };
  if (op.action === 'revise' || op.action === 'patch_revise') {
    const guardRes = enforceRangeAntiDestruction(curBody, nextBody, op, tid);
    if (!guardRes.ok) return { abort: guardRes };
  }

  const activeDomainSet = op.memberships !== undefined ? loadActiveDomainIdSet(indexDb) : null;
  const hadActiveDomains = Boolean(
    activeDomainSet && normalizeMembershipList(curMeta?.memberships).some((m) => activeDomainSet.has(m.id)),
  );
  const finalizedUpdate = finalizeFinalLearningEntry({
    entryId: tid,
    metaInput: {
      ...curMeta,
      ...(op.title !== undefined ? { title: op.title } : {}),
      ...(op.purpose !== undefined ? { purpose: op.purpose } : {}),
      ...(op.tags !== undefined ? { tags: op.tags } : {}),
      ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
      ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
      ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
      ...(op.memberships !== undefined ? { memberships: op.memberships } : {}),
      ...(op.relations !== undefined ? { relations: op.relations } : {}),
      ...(op.basis !== undefined ? { basis: op.basis } : {}),
      ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
      ...(op.zone !== undefined ? { zone: op.zone } : {}),
      ...(op.type !== undefined || op.memType !== undefined ? { type: op.type ?? op.memType, memType: op.type ?? op.memType } : {}),
      ...(op.ruleKind !== undefined ? { ruleKind: op.ruleKind } : {}),
      ...(op.strength !== undefined ? { strength: op.strength } : {}),
      ...(op.craftKind !== undefined ? { craftKind: op.craftKind } : {}),
      ...(op.selfKind !== undefined ? { selfKind: op.selfKind } : {}),
      ...(op.outcome !== undefined ? { outcome: op.outcome } : {}),
      ...(op.knowledgeKind !== undefined ? { knowledgeKind: op.knowledgeKind } : {}),
      ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
      ...(op.historical !== undefined ? { historical: Boolean(op.historical) } : {}),
      ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
      ...(op.track !== undefined ? { track: op.track } : {}),
      ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
      ...(op.falsifiedReason !== undefined ? { falsifiedReason: op.falsifiedReason } : {}),
      ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
      ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
      previous: existingRow.version,
      baseVersion: existingRow.version,
      provenance: { ...(curMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
    },
    body: nextBody,
    claims: nextClaims,
    indexDb,
    policy: evCtx?.policy ?? null,
    pendingDocs,
    existingPrivacy: curMeta?.privacy ?? existingRow.privacy ?? 'private',
    prevRefs: [
      ...(Array.isArray(curMeta?.basis) ? curMeta.basis : []),
      ...(Array.isArray(curClaims) ? curClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
    ],
    requestedPrivacy: op.privacy ?? null,
    isUserRuling,
    enforceKnowledgeGuards: true,
    rawOpMemberships: op.memberships,
    validateExplicitDomains: op.memberships !== undefined,
    hadActiveDomains,
    activeDomainSet,
  });
  if (!finalizedUpdate.ok) return { abort: finalizedUpdate };
  const meta = finalizedUpdate.meta;

  const consistency = verifyRevisionStructuredConsistency({
    oldBody: curBody, newBody: nextBody,
    oldParameters: curMeta.parameters ?? {}, proposedParameters: meta.parameters ?? {},
    parametersExplicitlyProvided: op.parameters !== undefined,
    oldClaims: curClaims, proposedClaims: nextClaims,
    claimsExplicitlyProvided: Array.isArray(op.claims),
  });
  if (Array.isArray(consistency?.conflicts) && consistency.conflicts.length > 0) {
    return { abort: { ok: false, code: 'REVISION_STRUCTURED_INCONSISTENCY', entryId: tid, conflicts: consistency.conflicts, message: '正文修改后与 parameters/claims 存在数值不一致，请同步更新。' } };
  }

  const explicitUpdateRefs = [
    ...(Array.isArray(op.basis) ? op.basis : []),
    ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : []),
    ...(Array.isArray(op.claims) ? op.claims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
  ];
  if (op.action !== 'patch_meta') {
    const updateFactCheck = verifyRangeMutationQuantitativeFacts(evCtx, {
      nextBody, origBody: curBody, extraSourceTexts: curExtraBacking,
      parameters: op.parameters ?? curMeta.parameters ?? {},
      existingBasis: Array.isArray(curMeta.basis) ? curMeta.basis : [],
      explicitRefs: explicitUpdateRefs, entryId: tid,
    });
    if (!updateFactCheck.ok) return { abort: updateFactCheck };
  } else if (explicitUpdateRefs.length > 0) {
    const refCheck = verifyAndLoadRangeRefs(evCtx, explicitUpdateRefs, tid);
    if (!refCheck.ok) return { abort: refCheck };
  }

  if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
    aliasUpdates[tid] = [...(aliasUpdates[tid] ?? []), ...op.searchAliases];
  }
  const nextTriggers = [...(working?.recheckTriggers ?? [])];
  if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
    nextTriggers.push({ sourceId: tid, prevVersion: existingRow.version, affectedClaims: op.invalidatesClaims ?? [] });
  }
  pendingDocs.set(tid, {
    id: tid, isNew: false, row: existingRow, origVersion: existingRow.version, origBody: working ? working.origBody : origBody,
    meta, body: nextBody, claims: nextClaims,
    expectedVersions: { ...(working?.expectedVersions ?? {}), ...opExpectedVersions },
    recheckTriggers: nextTriggers,
    extraBackingTexts: [...curExtraBacking],
    mergedFromIds: new Set(working?.mergedFromIds ?? []),
  });
  return { ok: true };
}
