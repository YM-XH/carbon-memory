import { sha256Canonical } from '../../core/constants.mjs';
import { computeEvidenceKey } from '../../domain/observations.mjs';
import { slugifyId, validEntryId } from '../../domain/types.mjs';
import { checkOrphanedBasisOnDiscard } from '../basis-guard.mjs';
import { classifyDerivedEcho, expandRootEvidenceKeys, listPriorSessionDeliveries } from '../evidence-lineage.mjs';
import { parseJson, STAGE2_TX_KINDS } from './helpers.mjs';

// Pre-pass: assign canonical IDs for `create` ops, reject ID collisions against active main entries or intra-batch duplicates
export function preResolveCreateIds({ indexDb, operations, txKind }) {
  const tempRefMap = new Map();
  const preResolvedIds = new Map();
  const batchCreateIds = new Set();
  const isStage1Tx = !STAGE2_TX_KINDS.has(txKind) && txKind !== 'remember' && txKind !== 'remember_direct';

  for (let idx = 0; idx < operations.length; idx++) {
    const op = operations[idx];
    if (op?.action !== 'create') continue;
    if (isStage1Tx) {
      const rawId = typeof op.id === 'string' ? op.id.trim() : '';
      if (rawId && (!validEntryId(rawId) || /^(?:entry|note|item|temp)-\d+$/i.test(rawId))) {
        return {
          ok: false,
          code: 'INVALID_OR_PLACEHOLDER_ID',
          index: idx,
          id: rawId,
          expectedFields: ['id'],
          message: `operations[${idx}] (create) 使用了无效或占位 ID "${rawId}"；请使用有语义的 lowercase-kebab-case 英文 ID（如 "demo-solver-timeline-20261201-benchmark"）。`,
        };
      }
      if (!rawId) {
        const candidateSlug = slugifyId(op.title || '', '');
        if (!candidateSlug || /^(?:entry|note|item|temp)-\d+$/i.test(candidateSlug)) {
          return {
            ok: false,
            code: 'INVALID_OR_PLACEHOLDER_ID',
            index: idx,
            expectedFields: ['id'],
            message: `operations[${idx}] (create) 缺少语义英文 ID（中文标题无法自动生成有效 slug）；请显式提供 lowercase-kebab-case ID。`,
          };
        }
      }
    }
    const cid = op.id && validEntryId(op.id) ? op.id : slugifyId(op.title || `entry-${idx}`, `entry-${idx}`);
    if (batchCreateIds.has(cid)) {
      return {
        ok: false,
        code: 'ID_COLLISION',
        index: idx,
        id: cid,
        expectedFields: ['id'],
        message: `operations[${idx}] (create) 与同批前面操作 ID "${cid}" 冲突，整批拒绝。`,
      };
    }
    const collisionRow = indexDb
      ?.prepare("SELECT id, version, publication FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1")
      .get(cid);
    if (collisionRow) {
      return {
        ok: false,
        code: 'ID_COLLISION',
        index: idx,
        id: cid,
        existingVersion: collisionRow.version,
        existingPublication: collisionRow.publication,
        expectedFields: ['action', 'id', 'targetRef'],
        message: `operations[${idx}] (create) 目标 ID "${cid}" 已存在于主库（${collisionRow.publication}），严禁用 create 覆盖既有条目；如需更新请先读取该条目并改用 revise。`,
      };
    }
    batchCreateIds.add(cid);
    preResolvedIds.set(idx, cid);
    if (op.tempRef) tempRefMap.set(String(op.tempRef), cid);
  }

  return { ok: true, tempRefMap, preResolvedIds };
}

export function createRefResolver({ tempRefMap, deliveredRefs }) {
  return (rawRef, rawId) => {
    if (rawRef && tempRefMap.has(String(rawRef))) return { space: 'main', id: tempRefMap.get(String(rawRef)) };
    if (rawRef && deliveredRefs.has(String(rawRef))) {
      const b = deliveredRefs.get(String(rawRef));
      return { space: b.space || 'main', id: b.id };
    }
    if (rawId && tempRefMap.has(String(rawId))) return { space: 'main', id: tempRefMap.get(String(rawId)) };
    if (rawId && deliveredRefs.has(String(rawId))) {
      const b = deliveredRefs.get(String(rawId));
      return { space: b.space || 'main', id: b.id };
    }
    return rawId ? { space: 'main', id: String(rawId) } : null;
  };
}

// Isolated cross-session draft buffer (zero main snapshot mutation)
export function buildStageDraftPlan({ indexDb, op, idx, requestId, context, deliveredRefs, lockedTargets }) {
  const srcList = Array.isArray(op.sourceIds) ? op.sourceIds.filter(Boolean) : [];
  const srcCorpusIds = [];
  let draftPlatform = context.platform ?? null;
  let draftSessionId = context.sessionId ?? null;
  let draftProjectKey = typeof op.projectKey === 'string' && op.projectKey.trim() ? op.projectKey.trim() : null;
  for (const sRef of srcList) {
    const bound = deliveredRefs.get(sRef);
    if (bound?.space === 'corpus' && bound.id) {
      srcCorpusIds.push(bound.id);
      if ((!draftPlatform || !draftSessionId || !draftProjectKey) && indexDb) {
        try {
          const cRec = indexDb
            .prepare('SELECT platform, session_id, project_key FROM corpus_records WHERE corpus_id = ? LIMIT 1')
            .get(bound.id);
          if (cRec) {
            if (!draftPlatform && cRec.platform) draftPlatform = cRec.platform;
            if (!draftSessionId && cRec.session_id) draftSessionId = cRec.session_id;
            if (!draftProjectKey && cRec.project_key && cRec.project_key !== 'unassigned') draftProjectKey = cRec.project_key;
          }
        } catch {}
      }
    }
    if (!draftProjectKey) {
      const lt = lockedTargets.find((t) => t.ref === sRef);
      const ltProj = lt?.targetProjectId || lt?.projectKey || null;
      if (ltProj && ltProj !== 'unassigned') draftProjectKey = ltProj;
    }
  }
  if (!draftProjectKey) {
    const fallbackProj = lockedTargets.map((t) => t.targetProjectId || t.projectKey).find((p) => p && p !== 'unassigned');
    draftProjectKey = fallbackProj || 'unassigned';
  }
  const draftId = `draft-${sha256Canonical([requestId, idx, op.title, srcCorpusIds]).slice(0, 16)}`;
  const draftSummary = String(op.summary ?? op.content ?? '').trim().slice(0, 600);
  const draftZone = op.zone || 'knowledge';
  const draftTags = Array.isArray(op.tags) ? op.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : [];
  const draftPayload = {
    title: String(op.title).trim(),
    summary: draftSummary,
    content: op.content ? String(op.content) : draftSummary,
    zone: draftZone,
    form: op.form ?? 'memory',
    type: op.type ?? 'knowledge',
    targetId: op.targetId ?? op.id ?? null,
    sourceRefs: srcList,
    sourceCorpusIds: srcCorpusIds,
    tags: draftTags,
    privacy: op.privacy ?? 'private',
  };
  return {
    draftId,
    platform: draftPlatform,
    sessionId: draftSessionId,
    projectKey: draftProjectKey,
    zone: draftZone,
    targetId: op.targetId ?? op.id ?? null,
    title: String(op.title).trim(),
    summary: draftSummary,
    tags: draftTags,
    payload: draftPayload,
    sourceCorpusIds: srcCorpusIds,
    sourceRefs: srcList,
  };
}

// Pure session_drafts discard without touching main entries
export function extractPureDraftDiscard(op) {
  if (
    op.action !== 'discard' ||
    op.targetRef ||
    op.id ||
    !(op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))
  ) {
    return { matched: false, resolution: null };
  }
  const ids = [
    ...(op.draftId ? [String(op.draftId).trim()] : []),
    ...(Array.isArray(op.resolvesDraftIds) ? op.resolvesDraftIds.map((d) => String(d).trim()) : []),
  ].filter(Boolean);
  return {
    matched: true,
    resolution: ids.length > 0
      ? {
          draftIds: [...new Set(ids)],
          status: 'discarded',
          promotedEntryId: null,
          sourceRefs: Array.isArray(op.sourceIds) ? [...op.sourceIds] : [],
        }
      : null,
  };
}

// Resolve target existing entry strictly bound to deliveredRefs for revise / patch_revise / reinforce / discard
export function bindAndLoadExistingTarget({ indexDb, op, idx, deliveredRefs, preResolvedId }) {
  if (op.action === 'create') {
    return { ok: true, targetBound: null, entryId: preResolvedId, existingRow: null };
  }
  let targetBound = null;
  if (op.targetRef) {
    targetBound = deliveredRefs.get(op.targetRef) ?? null;
    if (!targetBound) {
      return {
        ok: false,
        code: 'TARGET_NOT_READ',
        index: idx,
        id: op.id ?? null,
        expectedFields: ['targetRef'],
        message: `operations[${idx}] (${op.action}) 的 targetRef="${op.targetRef}" 未在本会话读取绑定，整批拒绝。`,
      };
    }
  } else if (op.id) {
    const matches = [...deliveredRefs.values()].filter((b) => (b.space ?? 'main') === 'main' && b.id === op.id);
    targetBound = matches.find((b) => b.deliveredLevel === 'full_body') ?? matches[0] ?? null;
    if (!targetBound) {
      return {
        ok: false,
        code: 'TARGET_NOT_READ',
        index: idx,
        id: op.id,
        expectedFields: ['targetRef'],
        message: `operations[${idx}] (${op.action} ${op.id}) 目标未在本学习单元内读取，严禁按裸 ID 修改或归档未读条目。`,
      };
    }
  } else {
    return {
      ok: false,
      code: 'TARGET_NOT_READ',
      index: idx,
      expectedFields: ['targetRef'],
      message: `operations[${idx}] (${op.action}) 缺少已读目标引用 targetRef。`,
    };
  }
  if ((targetBound.space ?? 'main') !== 'main') {
    return {
      ok: false,
      code: 'CROSS_SPACE_TARGET_FORBIDDEN',
      index: idx,
      id: targetBound.id,
      expectedFields: ['targetRef'],
      message: `operations[${idx}] (${op.action}) 目标位于空间 "${targetBound.space}"，不允许跨空间修改主库。`,
    };
  }
  if ((op.action === 'revise' || op.action === 'patch_revise' || op.action === 'discard') && targetBound.deliveredLevel !== 'full_body') {
    return {
      ok: false,
      code: 'TARGET_NOT_READ',
      index: idx,
      id: targetBound.id,
      expectedFields: ['memory_read', 'targetRef'],
      message: `operations[${idx}] (${op.action} ${targetBound.id}) 仅处于 "${targetBound.deliveredLevel ?? 'unread'}"，必须先通过 memory_read 读完正文（full_body）后才允许修订或归档。`,
    };
  }

  const entryId = targetBound.id;
  const boundVersion = targetBound?.version ?? null;
  let existingRow = null;
  if (boundVersion) {
    existingRow = indexDb
      .prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND version = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
      .get(entryId, boundVersion);
  }
  if (!existingRow) {
    return {
      ok: false,
      code: 'TARGET_VERSION_MISMATCH',
      index: idx,
      id: entryId,
      expectedVersion: boundVersion,
      expectedFields: ['memory_read', 'targetRef'],
      message: `operations[${idx}] (${op.action} ${entryId}) 已读版本 ${boundVersion ?? '空'} 与当前活跃版本不匹配或条目不存在，整批拒绝。`,
    };
  }
  return { ok: true, targetBound, entryId, existingRow };
}

// Action: reinforce -> append commit-bound `supports` evidence WITHOUT mutating Markdown version!
export function handleReinforceOp({ stateDb, indexDb, op, idx, entryId, existingRow, deliveredRefs, context, requestId, taskId, now }) {
  if (!entryId || !existingRow) {
    return {
      ok: false,
      code: 'TARGET_NOT_FOUND',
      index: idx,
      id: entryId ?? null,
      expectedFields: ['targetRef', 'id'],
      message: `operations[${idx}] (reinforce) 未找到目标条目（targetRef=${op.targetRef ?? '空'}, id=${op.id ?? '空'}）。请提供已读条目的 M# 短引用（targetRef）或有效永久 id。`,
    };
  }
  const reinforceEvidence = String(op.evidence ?? op.reason ?? '').trim();
  const srcList = Array.isArray(op.sourceIds) ? op.sourceIds.filter(Boolean) : [];
  if (!reinforceEvidence || srcList.length === 0) {
    return {
      ok: false,
      code: 'MISSING_REINFORCE_EVIDENCE',
      index: idx,
      id: entryId,
      expectedFields: ['evidence', 'sourceIds'],
      message: `operations[${idx}] (reinforce ${entryId}) 缺少必填字段：请用 evidence（或 reason）说明新增独立证据，并在 sourceIds 填入已读裸短引用（如 ["C1"]）。`,
    };
  }
  const firstSrc = deliveredRefs.get(srcList[0]);
  const evKey = computeEvidenceKey({
    space: firstSrc?.space ?? 'corpus',
    id: firstSrc?.id ?? srcList[0],
    version: firstSrc?.version ?? requestId,
  });
  // Check derived echo lineage so echoed summaries NEVER inflate independent support (Audit #9)
  if (stateDb && firstSrc?.space === 'corpus' && firstSrc?.id) {
    try {
      const expanded = expandRootEvidenceKeys(indexDb, [{ space: 'corpus', id: firstSrc.id, version: firstSrc.version ?? '' }]);
      let priorDeliveries = [];
      let turnStartedAt = now + 1;
      const cRec = indexDb
        ? indexDb.prepare('SELECT platform, session_id, started_at FROM corpus_records WHERE corpus_id = ? LIMIT 1').get(firstSrc.id)
        : null;
      if (cRec?.session_id) {
        if (Number.isFinite(cRec.started_at)) turnStartedAt = Number(cRec.started_at);
        priorDeliveries = listPriorSessionDeliveries(stateDb, {
          platform: cRec.platform || 'unknown',
          sessionId: cRec.session_id,
          beforeTimestamp: turnStartedAt,
        });
      } else if (context.sessionId) {
        priorDeliveries = listPriorSessionDeliveries(stateDb, {
          platform: context.platform || 'unknown',
          sessionId: context.sessionId,
          beforeTimestamp: context.turnStartedAt ?? turnStartedAt,
        });
        if (Number.isFinite(context.turnStartedAt)) turnStartedAt = context.turnStartedAt;
      }
      const existingBasis = parseJson(existingRow?.basis_json, []);
      const priorRoot = expandRootEvidenceKeys(indexDb, existingBasis);
      const echoRes = classifyDerivedEcho({
        deliveredEvents: priorDeliveries,
        turnStartedAt,
        newRootEvidenceKeys: expanded.rootEvidenceKeys,
        priorRootEvidenceKeys: priorRoot.rootEvidenceKeys,
        sessionStatus: priorDeliveries.length > 0 ? 'linked' : 'session_unknown',
      });
      if (echoRes.isDerivedEcho && echoRes.independentEvidenceDelta === 0) {
        return {
          ok: true,
          companionEvent: null,
          reinforcedNode: {
            id: entryId,
            version: existingRow.version,
            action: 'reinforce',
            claimId: op.claimId ?? '',
            evidenceKey: evKey,
            derivedEcho: true,
            independentEvidenceDelta: 0,
            sourceIds: [...srcList],
          },
        };
      }
    } catch {}
  }
  const fbId = `reinforce-${sha256Canonical([requestId, idx, entryId, existingRow.version]).slice(0, 16)}`;
  return {
    ok: true,
    companionEvent: {
      kind: 'feedback',
      feedbackId: fbId,
      parentEventIds: [],
      feedbackRevision: 1,
      id: entryId,
      version: existingRow.version,
      claimId: op.claimId ?? '',
      claimVersion: existingRow.version,
      taskId,
      shortRef: op.targetRef ?? null,
      verdict: 'supports',
      method: 'primary-source',
      scope: {},
      parameters: op.parameters ?? {},
      evidence: reinforceEvidence,
      evidenceKey: evKey,
      source: firstSrc ? { record: `${firstSrc.space}:${firstSrc.id}`, revision: firstSrc.version ?? '' } : null,
      signature: sha256Canonical([fbId, entryId, existingRow.version, reinforceEvidence]),
      observedAt: now,
    },
    reinforcedNode: {
      id: entryId,
      version: existingRow.version,
      action: 'reinforce',
      publication: existingRow.publication,
      holdReasons: [],
      sourceIds: [...srcList],
    },
  };
}

// Rule 8a: orphanedBasis discard guard
export function handleDiscardOp({ indexDb, op, idx, entryId, existingRow, batchDiscardIds }) {
  if (!entryId || !existingRow) {
    return {
      ok: true,
      rejectedOp: { index: idx, code: 'TARGET_NOT_FOUND', id: entryId },
      plannedNode: null,
      recheckTrigger: null,
    };
  }
  const guard = checkOrphanedBasisOnDiscard(indexDb, entryId, { batchDiscardIds });
  if (guard.blocked) {
    return {
      ok: false,
      code: 'ORPHANED_BASIS',
      index: idx,
      id: entryId,
      dependents: guard.dependents,
      expectedFields: ['operations'],
      message: `operations[${idx}] 归档 ${entryId} 将破坏存活对象的引用关系（dependents: ${guard.dependents.map((d) => d.id ?? d).join(', ')}），已拦截。`,
    };
  }
  const recheckTrigger = (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0))
    ? {
        sourceId: entryId,
        prevVersion: existingRow?.version ?? null,
        affectedClaims: op.invalidatesClaims ?? [],
      }
    : null;
  return {
    ok: true,
    rejectedOp: null,
    recheckTrigger,
    plannedNode: {
      key: `op-${idx}`,
      action: 'discard',
      id: entryId,
      version: existingRow.version,
      discardPublication: existingRow.publication,
      targetPublication: 'archived',
      dependsOn: [],
      holdReasons: [],
      sourceIds: Array.isArray(op.sourceIds) && op.sourceIds.length > 0 ? [...op.sourceIds] : null,
    },
  };
}
