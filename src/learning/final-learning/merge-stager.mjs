import { sha256Canonical } from '../../core/constants.mjs';
import { classifyLocalPrivacyFloor } from '../../core/data-access.mjs';
import { normalizeClaims, normalizePlainDict } from '../../domain/claims.mjs';
import { applyMarkdownPatchOps } from '../../domain/markdown-patch.mjs';
import { readRetrievalAliases } from '../../domain/retrieval-aliases.mjs';
import { isUserProtectedEntry, slugifyId, validClaimId } from '../../domain/types.mjs';
import { verifyRevisionStructuredConsistency } from '../../governance/fact-verifier.mjs';
import { validateFinalLearningContentSafety } from './constants.mjs';
import {
  finalizeFinalLearningEntry,
  loadActiveDomainIdSet,
  loadActiveProjectIdSet,
  normalizeMembershipList,
} from './entry-finalize-gate.mjs';
import {
  computeActiveAdverseObsHash,
  loadCanonicalEntryForUpdate,
  validateFinalLearningStructuralRedLines,
} from './premises.mjs';
import {
  checkPremisesForOp,
  dedupBasis,
  dedupRelations,
  enforceRangeAntiDestruction,
  sanitizeMergedSourceBody,
  unionByJson,
  verifyRangeMutationQuantitativeFacts,
} from './range-helpers.mjs';

function claimSemanticKey(claim) {
  const optStr = (val, lower = false) => {
    if (typeof val !== 'string' || !val.trim()) return null;
    const t = val.trim();
    return lower ? t.toLowerCase() : t;
  };
  return sha256Canonical({
    statement: String(claim?.statement ?? '').trim().replace(/\s+/g, ' ').toLowerCase(),
    conditions: normalizePlainDict(claim?.conditions),
    parameters: normalizePlainDict(claim?.parameters),
    claimKind: optStr(claim?.claimKind ?? claim?.claim_kind),
    subject: optStr(claim?.subject, true),
    metric: optStr(claim?.metric, true),
    result: claim?.result !== undefined && claim?.result !== null && String(claim.result).trim() !== '' ? String(claim.result).trim() : null,
    unit: optStr(claim?.unit),
    validFrom: optStr(claim?.validFrom ?? claim?.valid_from),
    validTo: optStr(claim?.validTo ?? claim?.valid_to),
  });
}

function allocateMergedClaimId(rawId, sourceId, semKey, usedIds) {
  const base = slugifyId(rawId || 'claim', 'claim').slice(0, 52);
  const srcSlug = slugifyId(sourceId || 'src', 'src').slice(0, 28);
  for (const raw of [`${base}-${srcSlug}`, `${base}-${srcSlug}-${semKey.slice(0, 6)}`]) {
    const cand = slugifyId(raw, 'claim').slice(0, 96).replace(/-+$/g, '');
    if (cand && validClaimId(cand) && !usedIds.has(cand)) return cand;
  }
  for (let n = 2; ; n += 1) {
    const cand = slugifyId(`${base.slice(0, 44)}-${srcSlug}-${semKey.slice(0, 6)}-${n}`, 'claim').slice(0, 96).replace(/-+$/g, '');
    if (cand && validClaimId(cand) && !usedIds.has(cand)) return cand;
  }
}

function mergeStructuredClaims(tgtClaims, srcClaims, { sourceId }) {
  const merged = [];
  const bySemKey = new Map();
  const usedIds = new Set();

  const pushClaim = (claim, fallbackPrefix) => {
    const rawId = String(claim.claimId ?? '').trim();
    const semKey = claimSemanticKey(claim);
    if (rawId && validClaimId(rawId) && !usedIds.has(rawId)) {
      usedIds.add(rawId);
      bySemKey.set(semKey, merged.length);
      merged.push(claim);
      return;
    }
    const nextId = allocateMergedClaimId(rawId, fallbackPrefix, semKey, usedIds);
    const { claimVersion: _dropVer, ...rest } = claim;
    usedIds.add(nextId);
    bySemKey.set(semKey, merged.length);
    merged.push({ ...rest, claimId: nextId });
  };

  for (const tc of Array.isArray(tgtClaims) ? tgtClaims : []) {
    if (tc && typeof tc === 'object') pushClaim(tc, 'target');
  }
  for (const sc of Array.isArray(srcClaims) ? srcClaims : []) {
    if (!sc || typeof sc !== 'object') continue;
    const semKey = claimSemanticKey(sc);
    if (bySemKey.has(semKey)) {
      const idx = bySemKey.get(semKey);
      const existing = merged[idx];
      const existingRefs = Array.isArray(existing.evidenceRefs) ? existing.evidenceRefs : [];
      const unionRefs = unionByJson(existingRefs, sc.evidenceRefs);
      if (unionRefs.length !== existingRefs.length) {
        const { claimVersion: _dropVer, ...rest } = existing;
        merged[idx] = { ...rest, evidenceRefs: unionRefs };
      }
      continue;
    }
    pushClaim(sc, sourceId);
  }
  return merged;
}

function resolveMergeIntoMemberships({ op, sourceId, targetId, srcMeta, tgtMetaBase, activeDomainSet }) {
  const srcMemberships = normalizeMembershipList(srcMeta?.memberships);
  const tgtMemberships = normalizeMembershipList(tgtMetaBase?.memberships);
  const srcActiveDomains = srcMemberships.map((m) => m.id).filter((id) => activeDomainSet.has(id));
  const tgtActiveDomains = tgtMemberships.map((m) => m.id).filter((id) => activeDomainSet.has(id));
  const hadActiveDomains = srcActiveDomains.length > 0 || tgtActiveDomains.length > 0;

  if (op.memberships !== undefined) {
    return { ok: true, nextMemberships: op.memberships, hadActiveDomains };
  }
  const tgtActiveDomainSet = new Set(tgtActiveDomains);
  const extraSrcActiveDomains = srcActiveDomains.filter((id) => !tgtActiveDomainSet.has(id));
  if (extraSrcActiveDomains.length === 0) {
    return { ok: true, nextMemberships: tgtMemberships, hadActiveDomains };
  }
  if (srcActiveDomains.some((id) => tgtActiveDomainSet.has(id))) {
    return {
      ok: true,
      nextMemberships: normalizeMembershipList([
        ...tgtMemberships,
        ...extraSrcActiveDomains.map((id) => ({ space: 'main', id })),
      ]),
      hadActiveDomains,
    };
  }
  return {
    abort: {
      ok: false,
      code: 'CROSS_DOMAIN_MERGE_MEMBERSHIPS_REQUIRED',
      entryId: targetId,
      sourceId,
      sourceDomains: srcActiveDomains,
      targetDomains: tgtActiveDomains,
      message: `跨领域合并（${sourceId} 属于 [${srcActiveDomains.join(', ')}]，${targetId} 属于 [${tgtActiveDomains.join(', ') || '无活跃领域'}]）必须在 merge_into 中显式提供 memberships，明确保留单一目标领域（纠偏）或双挂多个领域（如 [{"space":"main","id":"${tgtActiveDomains[0] || srcActiveDomains[0]}"}]）。`,
    },
  };
}

export function stageMergeIntoOp(ctx, op) {
  const {
    root, indexDb, manifest, reqId, nowIso, isUserRuling, host, runtimeDir,
    targetVersions, targetAdverseObsHashes, pendingDocs, deletedEntries, acceptedMerges, blockedOps, aliasUpdates, premiseCtx, evCtx,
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
    existingRow: srcOrig.row, existingClaims: srcOrig.claims,
    proposedOp: { ...op, action: 'merge_into', _mergeRole: 'source' }, isUserRuling, isRangeTask: true,
  });
  if (!srcRed.ok) return { abort: { ok: false, code: 'CANNOT_MERGE_PROTECTED_SOURCE', entryId: sourceId, violations: srcRed.violations } };
  const tgtRed = validateFinalLearningStructuralRedLines({
    existingRow: tgtOrig.row, existingClaims: tgtOrig.claims,
    proposedOp: { ...op, action: 'revise', _mergeRole: 'target' }, isUserRuling, isRangeTask: true,
  });
  if (!tgtRed.ok) return { abort: { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: targetId, violations: tgtRed.violations } };

  if (
    (op.expectedSourceVersion && String(op.expectedSourceVersion) !== srcOrig.row.version)
    || (op.expectedTargetVersion && String(op.expectedTargetVersion) !== tgtOrig.row.version)
    || (targetVersions[sourceId] && srcOrig.row.version !== targetVersions[sourceId])
    || (targetVersions[targetId] && tgtOrig.row.version !== targetVersions[targetId])
  ) {
    blockedOps.push({ entryId: targetId, code: 'STALE_TARGET_VERSION', sourceId });
    return { ok: true };
  }
  for (const [eid, reason] of [[sourceId, 'source_revoked_or_refuted'], [targetId, 'target_revoked_or_refuted']]) {
    if (targetAdverseObsHashes?.[eid] === undefined) continue;
    const liveObs = computeActiveAdverseObsHash(indexDb, eid);
    if (liveObs && liveObs !== targetAdverseObsHashes[eid]) {
      const origVer = eid === sourceId ? srcOrig.row.version : tgtOrig.row.version;
      blockedOps.push({ entryId: targetId, sourceId, code: 'STALE_TARGET_VERSION', reason, expectedVersion: targetVersions[eid] ?? origVer, actualVersion: origVer });
      return { ok: true };
    }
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

  const srcPremiseCheck = checkPremisesForOp(premiseCtx, { tid: sourceId, op, origMeta: srcMeta, existingClaims: srcClaims, existingVersion: srcOrig.row.version });
  const tgtPremiseCheck = checkPremisesForOp(premiseCtx, { tid: targetId, op, origMeta: tgtMetaBase, existingClaims: tgtClaims, existingVersion: tgtOrig.row.version });
  const combinedStaleMap = new Map();
  for (const sp of [...srcPremiseCheck.stalePremises, ...tgtPremiseCheck.stalePremises]) {
    const sk = `${sp.id}|${sp.reason}`;
    if (!combinedStaleMap.has(sk)) combinedStaleMap.set(sk, sp);
  }
  if (combinedStaleMap.size > 0) {
    blockedOps.push({ entryId: targetId, sourceId, code: 'STALE_PREMISE_VERSION', stalePremises: [...combinedStaleMap.values()] });
    return { ok: true };
  }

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

  const nextTargetClaims = Array.isArray(op.claims)
    ? normalizeClaims(op.claims, tgtOrig.row.verification ?? 'pending')
    : mergeStructuredClaims(tgtClaims, srcClaims, { sourceId });
  const safetyM = validateFinalLearningContentSafety(nextTargetBody, nextTargetClaims, targetId);
  if (!safetyM.ok) return { abort: safetyM };

  if (mergeHasExplicitRewrite) {
    const mergeFactCheck = verifyRangeMutationQuantitativeFacts(evCtx, {
      nextBody: nextTargetBody,
      origBody: tgtBody,
      extraSourceTexts: [srcBody, ...srcExtraBacking, ...tgtExtraBacking],
      parameters: op.parameters ?? tgtMetaBase?.parameters ?? {},
      existingBasis: [...(Array.isArray(tgtMetaBase?.basis) ? tgtMetaBase.basis : []), ...(Array.isArray(srcMeta?.basis) ? srcMeta.basis : [])],
      explicitRefs: [...(Array.isArray(op.basis) ? op.basis : []), ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : [])],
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
    ...tgtMergedFrom, ...srcMergedFrom, sourceId,
  ])];
  const srcPrivacy = srcMeta?.privacy ?? srcOrig.row.privacy ?? 'private';
  const tgtPrivacy = tgtMetaBase?.privacy ?? tgtOrig.row.privacy ?? 'private';
  const srcFloor = classifyLocalPrivacyFloor({
    text: `${srcTitle}\n${srcBody}\n${JSON.stringify(srcClaims ?? [])}`,
    privacy: srcPrivacy,
    tags: srcMeta?.tags ?? [],
    policy: evCtx?.policy ?? null,
  });

  const activeProjectSet = loadActiveProjectIdSet(indexDb);
  const activeDomainSet = loadActiveDomainIdSet(indexDb);
  const memPlan = resolveMergeIntoMemberships({ op, sourceId, targetId, srcMeta, tgtMetaBase, activeDomainSet });
  if (memPlan.abort) return { abort: memPlan.abort };

  const finalized = finalizeFinalLearningEntry({
    entryId: targetId,
    metaInput: {
      ...tgtMetaBase,
      memberships: memPlan.nextMemberships,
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
    },
    body: nextTargetBody,
    claims: nextTargetClaims,
    indexDb,
    policy: evCtx?.policy ?? null,
    pendingDocs,
    existingPrivacy: tgtPrivacy,
    sourcePrivacies: [srcPrivacy, srcFloor.privacyLevel],
    prevRefs: [
      ...(Array.isArray(tgtMetaBase?.basis) ? tgtMetaBase.basis : []),
      ...(Array.isArray(tgtClaims) ? tgtClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
    ],
    requestedPrivacy: op.privacy ?? null,
    isUserRuling,
    enforceKnowledgeGuards: true,
    rawOpMemberships: op.memberships,
    validateExplicitDomains: op.memberships !== undefined,
    hadActiveDomains: memPlan.hadActiveDomains,
    activeProjectSet,
    activeDomainSet,
  });
  if (!finalized.ok) return { abort: finalized };
  const tgtMeta = finalized.meta;

  if (mergeHasExplicitRewrite) {
    const consistency = verifyRevisionStructuredConsistency({
      oldBody: tgtBody, newBody: nextTargetBody,
      oldParameters: tgtMetaBase?.parameters ?? {}, proposedParameters: tgtMeta.parameters ?? {},
      parametersExplicitlyProvided: op.parameters !== undefined,
      oldClaims: tgtClaims, proposedClaims: nextTargetClaims,
      claimsExplicitlyProvided: Array.isArray(op.claims),
    });
    if (Array.isArray(consistency?.conflicts) && consistency.conflicts.length > 0) {
      return { abort: { ok: false, code: 'REVISION_STRUCTURED_INCONSISTENCY', entryId: targetId, conflicts: consistency.conflicts, message: '合并正文修改后与 parameters/claims 存在数值不一致，请同步更新。' } };
    }
  }

  let srcSidecarAliases = [];
  try { srcSidecarAliases = readRetrievalAliases(root, { host, runtimeDir }).entries?.[sourceId] ?? []; } catch {}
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
    id: targetId, isNew: false, row: tgtOrig.row, origVersion: tgtOrig.row.version, origBody: tgtOrig.body,
    meta: tgtMeta, body: nextTargetBody, claims: nextTargetClaims,
    expectedVersions: {
      ...tgtExpected, ...srcExpected,
      ...srcPremiseCheck.opPremiseExpected, ...tgtPremiseCheck.opPremiseExpected,
      [targetId]: tgtOrig.row.version, [sourceId]: srcOrig.row.version,
    },
    recheckTriggers: [...(tgtWorking?.recheckTriggers ?? [])],
    extraBackingTexts: [...tgtExtraBacking, srcBody, ...srcExtraBacking],
    mergedFromIds: new Set([...tgtMergedFrom, ...srcMergedFrom, sourceId]),
  });
  pendingDocs.delete(sourceId);
  deletedEntries.set(sourceId, {
    expectedVersions: { ...srcExpected, ...srcPremiseCheck.opPremiseExpected, [sourceId]: srcOrig.row.version },
  });
  acceptedMerges.set(sourceId, targetId);
  return { ok: true };
}
