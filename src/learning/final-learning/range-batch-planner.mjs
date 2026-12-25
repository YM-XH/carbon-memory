import { getDeviceId, sha256Canonical } from '../../core/constants.mjs';
import { computeEventId } from '../../domain/observations.mjs';
import { checkOrphanedBasisOnDiscard } from '../../governance/basis-guard.mjs';
import { normalizeEvidenceRef } from './constants.mjs';
import { loadEntryAndClaims } from './premises.mjs';
import { stageCreateOp } from './create-stager.mjs';
import { stageMergeIntoOp } from './merge-stager.mjs';
import { stageUpdateOp } from './update-stager.mjs';
import { resolveAndRenderRangeBatch } from './range-redirect-renderer.mjs';

// Pre-flight batch conflict & merge-graph validation + topological sort (sources first).
function validateAndOrderRangeBatch(ops, allowedIds) {
  const mergeOpsRaw = [];
  const mergeSourceMap = new Map();
  const discardIds = new Set();
  const editIds = new Set();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op?.action === 'merge_into') {
      const sourceId = String(op.sourceId || op.id || '').trim();
      const targetId = String(op.targetId || '').trim();
      if (!sourceId || !targetId || sourceId === targetId) {
        return { ok: false, code: 'MISSING_OP_TARGET_ID', message: 'merge_into 需要不同的 sourceId 和 targetId。' };
      }
      if (!allowedIds.has(sourceId) || !allowedIds.has(targetId)) {
        return { ok: false, code: 'OP_TARGET_OUT_OF_SCOPE', entryId: !allowedIds.has(sourceId) ? sourceId : targetId };
      }
      if (mergeSourceMap.has(sourceId)) {
        return {
          ok: false,
          code: 'DUPLICATE_MERGE_SOURCE',
          entryId: sourceId,
          message: `同一批次禁止对同一源条目 "${sourceId}" 执行多次 merge_into。`,
        };
      }
      mergeSourceMap.set(sourceId, targetId);
      mergeOpsRaw.push({ op, index: i, sourceId, targetId });
    } else if (op?.action === 'discard') {
      const did = String(op.id || '').trim();
      if (did) discardIds.add(did);
    } else if (op?.action !== 'create') {
      const eid = String(op?.id || '').trim();
      if (eid) editIds.add(eid);
    }
  }
  for (const startSrc of mergeSourceMap.keys()) {
    const pathNodes = [startSrc];
    const visitedInPath = new Set([startSrc]);
    let cur = mergeSourceMap.get(startSrc);
    while (cur) {
      if (visitedInPath.has(cur)) {
        const cycle = [...pathNodes.slice(pathNodes.indexOf(cur)), cur];
        return {
          ok: false,
          code: 'MERGE_CYCLE_DETECTED',
          entryId: startSrc,
          cycle,
          message: `merge_into 存在循环合并链路：${cycle.join(' -> ')}。`,
        };
      }
      pathNodes.push(cur);
      visitedInPath.add(cur);
      cur = mergeSourceMap.get(cur) ?? null;
    }
  }
  for (const [src, tgt] of mergeSourceMap.entries()) {
    if (discardIds.has(src)) {
      return { ok: false, code: 'CONFLICTING_BATCH_OP', entryId: src, message: `同一批次禁止对 "${src}" 同时执行 merge_into 与 discard。` };
    }
    if (discardIds.has(tgt)) {
      return { ok: false, code: 'CONFLICTING_BATCH_OP', entryId: tgt, message: `禁止 merge_into 合并到同批次将被 discard 的目标 "${tgt}"。` };
    }
  }
  for (const eid of editIds) {
    if (mergeSourceMap.has(eid) || discardIds.has(eid)) {
      return { ok: false, code: 'CONFLICTING_BATCH_OP', entryId: eid, message: `同一批次禁止同时修改并删除或合并源条目 "${eid}"。` };
    }
  }
  const mergeInDegree = new Map();
  const mergeBySource = new Map();
  for (const m of mergeOpsRaw) {
    mergeInDegree.set(m.sourceId, 0);
    mergeBySource.set(m.sourceId, m);
  }
  for (const m of mergeOpsRaw) {
    if (mergeInDegree.has(m.targetId)) {
      mergeInDegree.set(m.targetId, (mergeInDegree.get(m.targetId) ?? 0) + 1);
    }
  }
  const topoQueue = mergeOpsRaw.filter((m) => (mergeInDegree.get(m.sourceId) ?? 0) === 0);
  const sortedMergeOps = [];
  while (topoQueue.length > 0) {
    const curM = topoQueue.shift();
    sortedMergeOps.push(curM.op);
    if (mergeInDegree.has(curM.targetId)) {
      const nextDeg = (mergeInDegree.get(curM.targetId) ?? 1) - 1;
      mergeInDegree.set(curM.targetId, nextDeg);
      if (nextDeg === 0) {
        const nextM = mergeBySource.get(curM.targetId);
        if (nextM) topoQueue.push(nextM);
      }
    }
  }
  const orderedOps = [...ops];
  for (let mi = 0; mi < mergeOpsRaw.length; mi++) {
    orderedOps[mergeOpsRaw[mi].index] = sortedMergeOps[mi];
  }
  return { ok: true, orderedOps };
}

// Post-loop fixed-point orphan validation over accepted discards:
// - Uses actual surviving deletedEntries & pendingDocs (so stale blocked ops never mask orphans)
// - Also detects references inherited onto merge targets or added by same-batch create/edit ops
function validateAcceptedDiscardOrphans({
  indexDb,
  acceptedDiscardOps,
  deletedEntries,
  pendingDocs,
  rawBatchDiscardIds,
  blockedOps,
  allowPartial,
}) {
  if (acceptedDiscardOps.length === 0) return { ok: true };
  let orphanChanged = true;
  while (orphanChanged) {
    orphanChanged = false;
    const skipInDbScan = new Set([...deletedEntries.keys(), ...pendingDocs.keys()]);
    for (const dOp of acceptedDiscardOps) {
      const did = dOp.tid;
      if (!deletedEntries.has(did)) continue;
      const dbOrphan = checkOrphanedBasisOnDiscard(indexDb, did, { batchDiscardIds: skipInDbScan });
      const pendingDependents = [];
      const seenPendingDep = new Set();
      const addPendingDep = (depId, kind) => {
        const k = `${depId}|${kind}`;
        if (!seenPendingDep.has(k)) {
          seenPendingDep.add(k);
          pendingDependents.push({ id: depId, kind });
        }
      };
      for (const doc of pendingDocs.values()) {
        if (!doc || doc.id === did) continue;
        for (const m of Array.isArray(doc.meta?.memberships) ? doc.meta.memberships : []) {
          if (String(m?.id ?? m ?? '').trim() === did) addPendingDep(doc.id, 'membership');
        }
        for (const b of Array.isArray(doc.meta?.basis) ? doc.meta.basis : []) {
          const norm = normalizeEvidenceRef(b);
          const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
          if ((norm?.space || (typeof b === 'object' ? (b?.space || 'main') : null)) === 'main' && rawId === did) {
            addPendingDep(doc.id, 'basis');
          }
        }
        for (const rel of Array.isArray(doc.meta?.relations) ? doc.meta.relations : []) {
          if (!rel || !rel.target || rel.type === 'supersedes') continue;
          if (String(rel.target).trim() === did) addPendingDep(doc.id, `relation:${rel.type}`);
        }
        for (const c of Array.isArray(doc.claims) ? doc.claims : []) {
          for (const rawRef of Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : []) {
            const norm = normalizeEvidenceRef(rawRef);
            const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
            if (norm?.space === 'main' && rawId === did) addPendingDep(doc.id, 'claim_evidence');
          }
        }
      }
      const dependents = [...dbOrphan.dependents, ...pendingDependents];
      if (dependents.length > 0) {
        const onlyBlockedSameBatchDeps = allowPartial === true
          && dependents.every((d) => d?.id && rawBatchDiscardIds.has(d.id) && !pendingDocs.has(d.id));
        if (onlyBlockedSameBatchDeps) {
          deletedEntries.delete(did);
          blockedOps.push({ entryId: did, code: 'ORPHANED_BASIS_ON_DISCARD', dependents });
          orphanChanged = true;
          break;
        }
        return {
          ok: false,
          code: 'ORPHANED_BASIS_ON_DISCARD',
          entryId: did,
          dependents,
          message: '存在存活依赖引用，禁止直接 discard；请改用 merge_into 合并并重定向引用。',
        };
      }
    }
  }
  return { ok: true };
}

// Range-task escalations[] -> companion review_cases(status='pending_final')
function buildRangeEscalationEvents({ indexDb, escalations, reqId, summary, host, now }) {
  const companionEvents = [];
  const deviceIdForEsc = getDeviceId(host);
  for (let ei = 0; ei < escalations.length; ei++) {
    const esc = escalations[ei];
    const tIds = Array.isArray(esc?.targetIds) ? esc.targetIds.filter(Boolean) : (esc?.id ? [esc.id] : []);
    if (tIds.length === 0) continue;
    const escId = `esc-fl-${sha256Canonical([reqId, ei, tIds]).slice(0, 14)}`;
    const existingVers = {};
    for (const etid of tIds) {
      const erow = loadEntryAndClaims(indexDb, etid).row;
      if (erow?.version) existingVers[etid] = erow.version;
    }
    const escSig = sha256Canonical({ kind: 'escalation', escId, tIds, evidence: esc.evidence ?? '' });
    const evId = computeEventId({ deviceId: deviceIdForEsc, feedbackId: escId, parentEventIds: [], signature: escSig, observedAt: now });
    companionEvents.push({
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId: evId,
      feedbackId: escId,
      parentEventIds: [],
      feedbackRevision: 1,
      boundCommitId: null,
      deviceId: deviceIdForEsc,
      reviewId: escId,
      escalationId: escId,
      id: tIds[0],
      existingVersion: existingVers[tIds[0]] ?? null,
      targetIds: tIds,
      existingVersions: existingVers,
      escalationKind: esc.escalationKind || 'user_maintained_challenge',
      flagType: esc.escalationKind || 'user_maintained_challenge',
      evidence: String(esc.evidence || summary || 'range task escalation'),
      direction: 'final_learning',
      sources: Array.isArray(esc.sources) ? esc.sources : [],
      proposedOps: Array.isArray(esc.proposedOps) ? esc.proposedOps : [],
      dependencyImpact: {},
      status: 'pending_final',
      caseVersion: 1,
      createdAt: now,
      signature: escSig,
      observedAt: now,
    });
  }
  return companionEvents;
}

export function planRangeBatch({
  root,
  stateDb,
  indexDb,
  manifest,
  ops,
  escalations,
  summary,
  reqId,
  deliveredEvidenceKeys,
  settleRecipient,
  policy,
  allowPartial,
  isUserRuling,
  host,
  runtimeDir,
  now,
  nowIso,
}) {
  const allowedIds = new Set(manifest.allowedTargetIds ?? []);
  const targetVersions = manifest.targetVersions ?? {};
  const targetAdverseObsHashes = manifest.targetAdverseObsHashes ?? {};
  const premiseVersions = manifest.premiseVersions ?? {};
  const premiseAdverseObsHashes = manifest.premiseAdverseObsHashes ?? {};
  const frozenTargetPremises = manifest.targetPremises ?? {};

  const deliveredMainVersions = new Map();
  for (const k of [...(manifest.deliveredEvidenceKeys ?? []), ...(deliveredEvidenceKeys ?? [])]) {
    const m = typeof k === 'string' ? k.match(/^main:([^@]+)@(.+)$/) : null;
    if (m && m[1] && m[2]) deliveredMainVersions.set(m[1], m[2]);
  }
  const creatingIds = new Set(ops.filter((o) => o?.action === 'create').map((o) => String(o?.id ?? '').trim()).filter(Boolean));
  const rawBatchDiscardIds = new Set(
    ops
      .filter((o) => o?.action === 'discard' || o?.action === 'merge_into')
      .map((o) => String(o?.action === 'merge_into' ? (o?.sourceId || o?.id || '') : (o?.id || '')).trim())
      .filter(Boolean),
  );

  const pendingDocs = new Map();
  const deletedEntries = new Map();
  const acceptedMerges = new Map();
  const acceptedDiscardOps = [];
  const blockedOps = [];
  const aliasUpdates = {};

  const premiseCtx = {
    indexDb,
    root,
    host,
    runtimeDir,
    frozenTargetPremises,
    creatingIds,
    targetVersions,
    premiseVersions,
    deliveredMainVersions,
    premiseAdverseObsHashes,
    targetAdverseObsHashes,
  };
  const evCtx = {
    indexDb,
    stateDb,
    root,
    settleRecipient,
    policy,
    deliveredEvidenceKeys,
    host,
    runtimeDir,
    cachedSessionReadBackingTexts: null,
  };
  const stageCtx = {
    root,
    indexDb,
    manifest,
    reqId,
    nowIso,
    isUserRuling,
    host,
    runtimeDir,
    allowedIds,
    targetVersions,
    targetAdverseObsHashes,
    creatingIds,
    pendingDocs,
    deletedEntries,
    acceptedMerges,
    acceptedDiscardOps,
    blockedOps,
    aliasUpdates,
    premiseCtx,
    evCtx,
  };

  const orderRes = validateAndOrderRangeBatch(ops, allowedIds);
  if (!orderRes.ok) return orderRes;

  const candidateSubstantiveIds = new Set();
  for (const op of orderRes.orderedOps) {
    if (op?.action === 'merge_into') {
      const res = stageMergeIntoOp(stageCtx, op);
      if (res.abort) return res.abort;
      const srcId = String(op.sourceId || op.id || '').trim();
      const tgtId = String(op.targetId || '').trim();
      if (srcId) candidateSubstantiveIds.add(srcId);
      if (tgtId) candidateSubstantiveIds.add(tgtId);
      continue;
    }
    const tid = String(op?.id ?? '').trim();
    if (!tid) return { ok: false, code: 'MISSING_OP_TARGET_ID' };
    if (op.action === 'create') {
      const res = stageCreateOp(stageCtx, op, tid);
      if (res.abort) return res.abort;
      candidateSubstantiveIds.add(tid);
      continue;
    }
    const res = stageUpdateOp(stageCtx, op, tid);
    if (res.abort) return res.abort;
    if (op.action !== 'link_relations') {
      candidateSubstantiveIds.add(tid);
    }
  }

  const orphanRes = validateAcceptedDiscardOrphans({
    indexDb,
    acceptedDiscardOps,
    deletedEntries,
    pendingDocs,
    rawBatchDiscardIds,
    blockedOps,
    allowPartial,
  });
  if (!orphanRes.ok) return orphanRes;

  const hasAcceptedMutation = pendingDocs.size > 0 || deletedEntries.size > 0;
  if (blockedOps.length > 0 && (!allowPartial || !hasAcceptedMutation)) {
    const first = blockedOps[0];
    return {
      ok: false,
      code: first.code,
      entryId: first.entryId,
      ...(first.stalePremises ? { stalePremises: first.stalePremises } : {}),
      ...(first.expectedVersion !== undefined ? { expectedVersion: first.expectedVersion } : {}),
      ...(first.actualVersion !== undefined ? { actualVersion: first.actualVersion } : {}),
      ...(first.reason ? { reason: first.reason } : {}),
      blockedOps,
      eligibleIndependentIds: [...new Set([...pendingDocs.keys(), ...deletedEntries.keys()])],
    };
  }

  const companionEvents = buildRangeEscalationEvents({ indexDb, escalations, reqId, summary, host, now });
  const rendered = resolveAndRenderRangeBatch({
    root,
    indexDb,
    pendingDocs,
    deletedEntries,
    acceptedMerges,
    aliasUpdates,
    reqId,
    nowIso,
    host,
    runtimeDir,
  });
  const untouchedRedirectIds = rendered.untouchedRedirects.map((u) => u.id);
  const untouchedSet = new Set(untouchedRedirectIds);
  const survivingMutatedSet = new Set([...pendingDocs.keys(), ...deletedEntries.keys()]);
  const explicitlyAddressedIds = [...candidateSubstantiveIds].filter((id) => survivingMutatedSet.has(id) && !untouchedSet.has(id));

  return {
    ok: true,
    blockedOps,
    aliasUpdates,
    companionEvents,
    snapshotOps: rendered.snapshotOps,
    expectedVersions: rendered.expectedVersions,
    expectedAbsentIds: rendered.expectedAbsentIds,
    recheckTriggers: rendered.recheckTriggers,
    committedVersions: rendered.committedVersions,
    deletedIds: rendered.deletedIds,
    explicitlyAddressedIds,
    untouchedRedirectIds,
  };
}
