import { sha256Canonical } from '../../core/constants.mjs';
import { normalizeClaims } from '../../domain/claims.mjs';
import { applyMarkdownPatchOps } from '../../domain/markdown-patch.mjs';
import { readRetrievalAliases } from '../../domain/retrieval-aliases.mjs';
import { isUserProtectedEntry, normalizeSingleTrackMeta } from '../../domain/types.mjs';
import { verifyQuantitativeFacts, verifyRevisionStructuredConsistency } from '../../governance/fact-verifier.mjs';
import { validateFinalLearningContentSafety } from './constants.mjs';
import {
  computeActiveAdverseObsHash,
  loadCanonicalEntryForUpdate,
  loadEntryAndClaims,
  pruneStaleBelongsToRelations,
  validateFinalLearningStructuralRedLines,
} from './premises.mjs';
import {
  checkPremisesForOp,
  dedupBasis,
  dedupRelations,
  enforceRangeAntiDestruction,
  sanitizeMergedSourceBody,
  unionByJson,
  verifyAndLoadRangeRefs,
  verifyRangeMutationQuantitativeFacts,
} from './range-helpers.mjs';

function loadActiveProjectIdSet(indexDb) {
  if (!indexDb) return new Set();
  try {
    return new Set(
      indexDb.prepare(`
        SELECT id FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind = 'project'
      `).all().map((r) => String(r.id || '').toLowerCase()).filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

export function stageMergeIntoOp(ctx, op) {
  const {
    root, indexDb, manifest, reqId, nowIso, isUserRuling, host, runtimeDir,
    targetVersions, pendingDocs, deletedEntries, acceptedMerges, blockedOps, aliasUpdates, evCtx,
  } = ctx;
  const sourceId = String(op.sourceId || op.id || '').trim();
  const targetId = String(op.targetId || '').trim();
  const srcOrig = loadCanonicalEntryForUpdate({ root, indexDb, id: sourceId, version: targetVersions[sourceId], host, runtimeDir });
  const tgtOrig = loadCanonicalEntryForUpdate({ root, indexDb, id: targetId, version: targetVersions[targetId], host, runtimeDir });
  if (!srcOrig.row || !tgtOrig.row) {
    return { abort: { ok: false, code: 'TARGET_NOT_FOUND', entryId: !srcOrig.row ? sourceId : targetId } };
  }
  if (!isUserRuling && isUserProtectedEntry(tgtOrig.row)) {
    return {
      abort: {
        ok: false,
        code: 'PROTECTED_USER_INTENT_VIOLATION',
        entryId: targetId,
        message: '禁止通过 merge_into 直接修改 user_maintained 受保护目标条目；请通过 escalations[] 移交裁决。',
      },
    };
  }
  if (srcOrig.row.form === 'cognition' || isUserProtectedEntry(srcOrig.row)) {
    return { abort: { ok: false, code: 'CANNOT_MERGE_PROTECTED_SOURCE', entryId: sourceId, message: '禁止合并 cognition 或受保护源条目。' } };
  }
  const srcRed = validateFinalLearningStructuralRedLines({
    existingRow: srcOrig.row,
    existingClaims: srcOrig.claims,
    proposedOp: { ...op, action: 'merge_into', _mergeRole: 'source' },
    isUserRuling,
    isRangeTask: true,
  });
  if (!srcRed.ok) {
    return { abort: { ok: false, code: 'CANNOT_MERGE_PROTECTED_SOURCE', entryId: sourceId, violations: srcRed.violations } };
  }
  const tgtRed = validateFinalLearningStructuralRedLines({
    existingRow: tgtOrig.row,
    existingClaims: tgtOrig.claims,
    proposedOp: { ...op, action: 'revise', _mergeRole: 'target' },
    isUserRuling,
    isRangeTask: true,
  });
  if (!tgtRed.ok) {
    return { abort: { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: targetId, violations: tgtRed.violations } };
  }
  if (
    (op.expectedSourceVersion && String(op.expectedSourceVersion) !== srcOrig.row.version)
    || (op.expectedTargetVersion && String(op.expectedTargetVersion) !== tgtOrig.row.version)
    || (targetVersions[sourceId] && srcOrig.row.version !== targetVersions[sourceId])
    || (targetVersions[targetId] && tgtOrig.row.version !== targetVersions[targetId])
  ) {
    blockedOps.push({ entryId: targetId, code: 'STALE_TARGET_VERSION', sourceId });
    return { ok: true };
  }
  const srcWorking = pendingDocs.get(sourceId);
  const srcMeta = srcWorking ? srcWorking.meta : srcOrig.meta;
  const srcBody = srcWorking ? srcWorking.body : srcOrig.body;
  const srcClaims = srcWorking ? srcWorking.claims : srcOrig.claims;
  const srcExtraBacking = srcWorking ? srcWorking.extraBackingTexts : [];
  const srcExpected = srcWorking ? srcWorking.expectedVersions : { [sourceId]: srcOrig.row.version };
  const srcMergedFrom = srcWorking ? [...srcWorking.mergedFromIds] : [];

  const tgtWorking = pendingDocs.get(targetId);
  const tgtMetaBase = tgtWorking ? tgtWorking.meta : tgtOrig.meta;
  const tgtBody = tgtWorking ? tgtWorking.body : tgtOrig.body;
  const tgtClaims = tgtWorking ? tgtWorking.claims : tgtOrig.claims;
  const tgtExtraBacking = tgtWorking ? tgtWorking.extraBackingTexts : [];
  const tgtExpected = tgtWorking ? tgtWorking.expectedVersions : { [targetId]: tgtOrig.row.version };
  const tgtMergedFrom = tgtWorking ? [...tgtWorking.mergedFromIds] : [];

  const srcTitle = String(srcMeta?.title ?? '').trim();
  let nextTargetBody;
  let mergeHasExplicitRewrite = false;
  if (Array.isArray(op.patchOps) && op.patchOps.length > 0) {
    const pr = applyMarkdownPatchOps(tgtBody, op.patchOps);
    if (!pr.ok) return { abort: { ok: false, code: 'PATCH_REVISE_FAILED', entryId: targetId, message: pr.error } };
    nextTargetBody = pr.body;
    mergeHasExplicitRewrite = true;
  } else if (typeof op.content === 'string' && op.content.trim()) {
    nextTargetBody = op.content;
    mergeHasExplicitRewrite = true;
  } else {
    const cleanedSrc = sanitizeMergedSourceBody(srcBody);
    const srcHeading = srcTitle && srcTitle !== sourceId ? `${srcTitle}（${sourceId}）` : sourceId;
    nextTargetBody = `${String(tgtBody ?? '').trim()}\n\n## 合并来源：${srcHeading}\n${cleanedSrc}`.trim();
  }
  const guardM = enforceRangeAntiDestruction(tgtBody, nextTargetBody, { ...op, action: Array.isArray(op.patchOps) ? 'patch_revise' : 'revise' }, targetId);
  if (!guardM.ok) return { abort: guardM };

  const mergedClaimsMap = new Map();
  for (const c of [...(Array.isArray(tgtClaims) ? tgtClaims : []), ...(Array.isArray(srcClaims) ? srcClaims : [])]) {
    const key = c?.claimId || sha256Canonical(c?.statement ?? '');
    if (!mergedClaimsMap.has(key)) mergedClaimsMap.set(key, c);
  }
  const nextTargetClaims = Array.isArray(op.claims)
    ? normalizeClaims(op.claims, tgtOrig.row.verification ?? 'pending')
    : [...mergedClaimsMap.values()];
  const safetyM = validateFinalLearningContentSafety(nextTargetBody, nextTargetClaims, targetId);
  if (!safetyM.ok) return { abort: safetyM };

  if (mergeHasExplicitRewrite) {
    const mergeExplicitRefs = [
      ...(Array.isArray(op.basis) ? op.basis : []),
      ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : []),
    ];
    const mergeFactCheck = verifyRangeMutationQuantitativeFacts(evCtx, {
      nextBody: nextTargetBody,
      origBody: tgtBody,
      extraSourceTexts: [srcBody, ...srcExtraBacking, ...tgtExtraBacking],
      parameters: op.parameters ?? tgtMetaBase?.parameters ?? {},
      existingBasis: [
        ...(Array.isArray(tgtMetaBase?.basis) ? tgtMetaBase.basis : []),
        ...(Array.isArray(srcMeta?.basis) ? srcMeta.basis : []),
      ],
      explicitRefs: mergeExplicitRefs,
      entryId: targetId,
    });
    if (!mergeFactCheck.ok) return { abort: mergeFactCheck };
  }

  const mergedBasis = dedupBasis([...(Array.isArray(tgtMetaBase?.basis) ? tgtMetaBase.basis : []), ...(Array.isArray(srcMeta?.basis) ? srcMeta.basis : [])]);
  const mergedTags = unionByJson(tgtMetaBase?.tags, srcMeta?.tags);
  const inheritedAliases = [srcTitle, sourceId].filter((x) => x && x !== tgtMetaBase?.title && x !== targetId);
  const mergedAliases = unionByJson(unionByJson(tgtMetaBase?.aliases, srcMeta?.aliases), inheritedAliases);
  const mergedRelations = dedupRelations([
    ...(Array.isArray(tgtMetaBase?.relations) ? tgtMetaBase.relations : []),
    { type: 'supersedes', target: sourceId, reason: op.reason || 'merged duplicate' },
    ...(Array.isArray(srcMeta?.relations) ? srcMeta.relations : []).filter((r) => r?.target && r.type !== 'belongs_to' && r.target !== targetId && r.target !== sourceId),
  ]);
  const mergedFromList = [...new Set([
    ...(Array.isArray(tgtMetaBase?.provenance?.mergedFrom) ? tgtMetaBase.provenance.mergedFrom : []),
    ...(Array.isArray(srcMeta?.provenance?.mergedFrom) ? srcMeta.provenance.mergedFrom : []),
    ...tgtMergedFrom,
    ...srcMergedFrom,
    sourceId,
  ])];
  const tgtMeta = normalizeSingleTrackMeta({
    ...tgtMetaBase,
    tags: mergedTags,
    aliases: mergedAliases,
    basis: mergedBasis,
    relations: mergedRelations,
    ...(op.title !== undefined ? { title: op.title } : {}),
    ...(op.purpose !== undefined ? { purpose: op.purpose } : {}),
    ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
    previous: tgtOrig.row.version,
    baseVersion: tgtOrig.row.version,
    provenance: { ...(tgtMetaBase?.provenance ?? {}), lastRefinedBy: manifest.subtask, mergedFrom: mergedFromList, requestId: reqId, refinedAt: nowIso },
  }, { id: targetId });
  let srcSidecarAliases = [];
  try {
    srcSidecarAliases = readRetrievalAliases(root, { host, runtimeDir }).entries?.[sourceId] ?? [];
  } catch {}
  const inheritedSearchAliases = [
    ...srcSidecarAliases,
    ...(aliasUpdates[sourceId] ?? []),
    ...(srcTitle && srcTitle !== tgtMeta?.title ? [srcTitle] : []),
    ...(Array.isArray(op.searchAliases) ? op.searchAliases : []),
  ].filter(Boolean);
  if (inheritedSearchAliases.length > 0) {
    aliasUpdates[targetId] = [...new Set([...(aliasUpdates[targetId] ?? []), ...inheritedSearchAliases])];
  }
  delete aliasUpdates[sourceId];

  pendingDocs.set(targetId, {
    id: targetId,
    isNew: false,
    row: tgtOrig.row,
    origVersion: tgtOrig.row.version,
    origBody: tgtOrig.body,
    meta: tgtMeta,
    body: nextTargetBody,
    claims: nextTargetClaims,
    expectedVersions: { ...tgtExpected, ...srcExpected, [targetId]: tgtOrig.row.version, [sourceId]: srcOrig.row.version },
    recheckTriggers: [...(tgtWorking?.recheckTriggers ?? [])],
    extraBackingTexts: [...tgtExtraBacking, srcBody, ...srcExtraBacking],
    mergedFromIds: new Set([...tgtMergedFrom, ...srcMergedFrom, sourceId]),
  });
  pendingDocs.delete(sourceId);
  deletedEntries.set(sourceId, { expectedVersions: { ...srcExpected, [sourceId]: srcOrig.row.version } });
  acceptedMerges.set(sourceId, targetId);
  return { ok: true };
}

export function stageCreateOp(ctx, op, tid) {
  const { indexDb, manifest, reqId, nowIso, pendingDocs, blockedOps, aliasUpdates, premiseCtx, evCtx } = ctx;
  const { row: existCheck } = loadEntryAndClaims(indexDb, tid);
  if (existCheck || pendingDocs.has(tid)) return { abort: { ok: false, code: 'CREATE_TARGET_ALREADY_EXISTS', entryId: tid } };
  const { stalePremises, opPremiseExpected } = checkPremisesForOp(premiseCtx, { tid, op });
  if (stalePremises.length > 0) {
    blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
    return { ok: true };
  }
  const nextClaims = Array.isArray(op.claims) ? normalizeClaims(op.claims, 'pending') : [];
  const createBody = op.content ?? '';
  const safety = validateFinalLearningContentSafety(createBody, nextClaims, tid);
  if (!safety.ok) return { abort: safety };

  // P0-3: Verify basis & claim evidenceRefs exist AND run quantitative fact verification on create!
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

  const meta = normalizeSingleTrackMeta({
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
    privacy: op.privacy ?? 'private',
    provenance: { createdBy: manifest.subtask, requestId: reqId, createdAt: nowIso },
  }, { id: tid });
  if (meta.zone !== 'knowledge' && meta.memType !== 'knowledge') {
    meta.knowledgeKind = null;
  }
  const createActiveProjSet = loadActiveProjectIdSet(indexDb);
  if (meta.zone === 'knowledge' && meta.form === 'memory') {
    if (meta.memType === 'decision' || meta.memType === 'experience' || meta.timelineModule || /-timeline-\d{6,8}/i.test(tid)) {
      return {
        abort: {
          ok: false,
          code: 'TIMELINE_OR_DECISION_FORBIDDEN_IN_KNOWLEDGE',
          entryId: tid,
          message: `${tid} 含时间轴标记或为 ${meta.memType} 类型，禁止写入 zone="knowledge"，请改写入 zone="project"。`,
        },
      };
    }
    const badProjMem = (meta.memberships ?? []).find((m) => m && m.id && !String(m.id).startsWith('domain-') && createActiveProjSet.has(String(m.id).toLowerCase()));
    if (badProjMem) {
      return {
        abort: {
          ok: false,
          code: 'PROJECT_ID_IN_KNOWLEDGE_MEMBERSHIPS',
          entryId: tid,
          message: `${tid} 为 zone="knowledge" 却挂入具体项目 "${badProjMem.id}"；纯知识应挂入 "domain-*" 或改为 zone="project"。`,
        },
      };
    }
    if (meta.memType === 'knowledge' && !meta.knowledgeKind) {
      meta.knowledgeKind = 'fact';
    }
  }
  meta.relations = pruneStaleBelongsToRelations(meta.relations, meta.memberships, createActiveProjSet);
  if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
    aliasUpdates[tid] = [...(aliasUpdates[tid] ?? []), ...op.searchAliases];
  }
  pendingDocs.set(tid, {
    id: tid,
    isNew: true,
    row: null,
    origVersion: null,
    origBody: '',
    meta,
    body: createBody,
    claims: nextClaims,
    expectedVersions: { ...opPremiseExpected },
    recheckTriggers: [],
    extraBackingTexts: [],
    mergedFromIds: new Set(),
  });
  return { ok: true };
}

export function stageUpdateOp(ctx, op, tid) {
  const {
    root, indexDb, manifest, reqId, nowIso, isUserRuling, host, runtimeDir,
    allowedIds, targetVersions, targetAdverseObsHashes, creatingIds,
    pendingDocs, deletedEntries, acceptedDiscardOps, blockedOps, aliasUpdates, premiseCtx, evCtx,
  } = ctx;
  if (!allowedIds.has(tid)) return { abort: { ok: false, code: 'OP_TARGET_OUT_OF_SCOPE', entryId: tid } };
  const { row: existingRow, claims: existingClaims, meta: origMeta, body: origBody } = loadCanonicalEntryForUpdate({
    root, indexDb, id: tid, version: targetVersions[tid], host, runtimeDir,
  });
  if (!existingRow) return { abort: { ok: false, code: 'TARGET_NOT_FOUND', entryId: tid } };
  if (op.expectedVersion && String(op.expectedVersion) !== existingRow.version) {
    blockedOps.push({
      entryId: tid,
      code: 'STALE_TARGET_VERSION',
      expectedVersion: String(op.expectedVersion),
      actualVersion: existingRow.version,
    });
    return { ok: true };
  }
  if (targetVersions[tid] && existingRow.version !== targetVersions[tid]) {
    blockedOps.push({
      entryId: tid,
      code: 'STALE_TARGET_VERSION',
      expectedVersion: targetVersions[tid],
      actualVersion: existingRow.version,
    });
    return { ok: true };
  }
  if (targetAdverseObsHashes[tid] !== undefined) {
    const liveTargetObs = computeActiveAdverseObsHash(indexDb, tid);
    if (liveTargetObs && liveTargetObs !== targetAdverseObsHashes[tid]) {
      blockedOps.push({
        entryId: tid,
        code: 'STALE_TARGET_VERSION',
        reason: 'target_revoked_or_refuted',
        expectedVersion: targetVersions[tid] ?? existingRow.version,
        actualVersion: existingRow.version,
      });
      return { ok: true };
    }
  }
  const redLine = validateFinalLearningStructuralRedLines({ existingRow, existingClaims, proposedOp: op, isUserRuling, isRangeTask: true });
  if (!redLine.ok) {
    return { abort: { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: tid, violations: redLine.violations } };
  }
  const { stalePremises, opPremiseExpected } = checkPremisesForOp(premiseCtx, {
    tid,
    op,
    origMeta,
    existingClaims,
    existingVersion: existingRow.version,
  });
  if (stalePremises.length > 0) {
    blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
    return { ok: true };
  }

  const opExpectedVersions = { ...opPremiseExpected, [tid]: existingRow.version };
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
    let nextRels = existingRels.filter((r) => !rmKeySet.has(`${r?.type ?? ''}|${resolveRelTarget(r)}`));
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
      return {
        abort: {
          ok: false,
          code: 'EMPTY_RELATION_OP',
          entryId: tid,
          message: 'link_relations 未产生任何实际关系变更（待删边不存在或待增边已存在），请核对后重试。',
        },
      };
    }
    const meta = normalizeSingleTrackMeta({
      ...curMeta,
      relations: nextRels,
      previous: existingRow.version,
      baseVersion: existingRow.version,
      provenance: { ...(curMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
    }, { id: tid });
    pendingDocs.set(tid, {
      id: tid,
      isNew: false,
      row: existingRow,
      origVersion: existingRow.version,
      origBody: working ? working.origBody : origBody,
      meta,
      body: curBody,
      claims: curClaims,
      expectedVersions: { ...(working?.expectedVersions ?? {}), ...opExpectedVersions },
      recheckTriggers: [...(working?.recheckTriggers ?? [])],
      extraBackingTexts: [...curExtraBacking],
      mergedFromIds: new Set(working?.mergedFromIds ?? []),
    });
    return { ok: true };
  }

  // eventAt monotonic lock (P0-1)
  if (op.eventAt !== undefined && curMeta.eventAt && op.eventAt) {
    const oldD = String(curMeta.eventAt).slice(0, 10);
    const newD = String(op.eventAt).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(oldD) && /^\d{4}-\d{2}-\d{2}$/.test(newD) && newD < oldD && op.allowEventAtRewind !== true) {
      return {
        abort: {
          ok: false,
          code: 'EVENT_AT_REWIND_BLOCKED',
          entryId: tid,
          oldEventAt: oldD,
          newEventAt: newD,
          message: `禁止将 eventAt 从 ${oldD} 回退到 ${newD}。`,
        },
      };
    }
  }

  // Silent claims wipe guard (P0-1)
  if (curClaims.length > 0 && Array.isArray(op.claims) && op.claims.length === 0 && !op.allowClearClaims) {
    return {
      abort: {
        ok: false,
        code: 'SILENT_CLAIMS_WIPE_BLOCKED',
        entryId: tid,
        message: '禁止在未显式声明 allowClearClaims 时静默清空原有 claims[]。',
      },
    };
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

  const meta = normalizeSingleTrackMeta({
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
    ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
    ...(op.track !== undefined ? { track: op.track } : {}),
    ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
    ...(op.falsifiedReason !== undefined ? { falsifiedReason: op.falsifiedReason } : {}),
    ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
    ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
    previous: existingRow.version,
    baseVersion: existingRow.version,
    provenance: { ...(curMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
  }, { id: tid });
  if (meta.zone !== 'knowledge' && meta.memType !== 'knowledge') {
    meta.knowledgeKind = null;
  }
  const activeProjectSet = loadActiveProjectIdSet(indexDb);
  if (meta.zone === 'knowledge' && meta.form === 'memory') {
    if (meta.memType === 'decision' || meta.memType === 'experience' || meta.timelineModule || /-timeline-\d{6,8}/i.test(tid)) {
      return {
        abort: {
          ok: false,
          code: 'TIMELINE_OR_DECISION_FORBIDDEN_IN_KNOWLEDGE',
          entryId: tid,
          message: `${tid} 含时间轴标记或为 ${meta.memType} 类型，禁止写入 zone="knowledge"，请改写入 zone="project"。`,
        },
      };
    }
    const badProjMem = (meta.memberships ?? []).find((m) => m && m.id && !String(m.id).startsWith('domain-') && activeProjectSet.has(String(m.id).toLowerCase()));
    if (badProjMem) {
      return {
        abort: {
          ok: false,
          code: 'PROJECT_ID_IN_KNOWLEDGE_MEMBERSHIPS',
          entryId: tid,
          message: `${tid} 为 zone="knowledge" 却挂入具体项目 "${badProjMem.id}"；纯知识应挂入 "domain-*" 或改为 zone="project"。`,
        },
      };
    }
    if (meta.memType === 'knowledge' && !meta.knowledgeKind) {
      meta.knowledgeKind = 'fact';
    }
  }
  meta.relations = pruneStaleBelongsToRelations(meta.relations, meta.memberships, activeProjectSet);
  const consistency = verifyRevisionStructuredConsistency({
    oldBody: curBody,
    newBody: nextBody,
    oldParameters: curMeta.parameters ?? {},
    proposedParameters: meta.parameters ?? {},
    parametersExplicitlyProvided: op.parameters !== undefined,
    oldClaims: curClaims,
    proposedClaims: nextClaims,
    claimsExplicitlyProvided: Array.isArray(op.claims),
  });
  if (Array.isArray(consistency?.conflicts) && consistency.conflicts.length > 0) {
    return {
      abort: {
        ok: false,
        code: 'REVISION_STRUCTURED_INCONSISTENCY',
        entryId: tid,
        conflicts: consistency.conflicts,
        message: '正文修改后与 parameters/claims 存在数值不一致，请同步更新。',
      },
    };
  }
  // P0-3: Verify evidence refs & quantitative facts on revise/patch_revise (even when basis is omitted!)
  const explicitUpdateRefs = [
    ...(Array.isArray(op.basis) ? op.basis : []),
    ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : []),
    ...(Array.isArray(op.claims) ? op.claims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
  ];
  if (op.action !== 'patch_meta') {
    const updateFactCheck = verifyRangeMutationQuantitativeFacts(evCtx, {
      nextBody,
      origBody: curBody,
      extraSourceTexts: curExtraBacking,
      parameters: op.parameters ?? curMeta.parameters ?? {},
      existingBasis: Array.isArray(curMeta.basis) ? curMeta.basis : [],
      explicitRefs: explicitUpdateRefs,
      entryId: tid,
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
    id: tid,
    isNew: false,
    row: existingRow,
    origVersion: existingRow.version,
    origBody: working ? working.origBody : origBody,
    meta,
    body: nextBody,
    claims: nextClaims,
    expectedVersions: { ...(working?.expectedVersions ?? {}), ...opExpectedVersions },
    recheckTriggers: nextTriggers,
    extraBackingTexts: [...curExtraBacking],
    mergedFromIds: new Set(working?.mergedFromIds ?? []),
  });
  return { ok: true };
}
