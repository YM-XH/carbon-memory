import { formatCorpusRecordText, readCorpusRecordAt } from '../../corpus/session-window.mjs';
import { evaluateClaimContinuation, normalizeClaims } from '../../domain/claims.mjs';
import { computeEvidenceKey } from '../../domain/observations.mjs';
import { canonicalParamKey, normalizeParamValue } from '../../search/tokenizer.mjs';
import { verifyUserAuthorization } from '../authorization.mjs';
import { findDirectPremiseDependents } from '../downstream-recheck.mjs';
import { verifyQuantitativeFacts, verifyRevisionStructuredConsistency } from '../fact-verifier.mjs';
import { normalizeBodyForDiff, parseJson } from './helpers.mjs';

const STRONG_REL_DEPS = new Set(['belongs_to', 'depends_on', 'supports', 'supported_by', 'extends', 'applicable_to']);

function normParamSig(v) {
  if (Array.isArray(v)) return JSON.stringify(v.map((x) => normalizeParamValue(x)).sort());
  if (v === undefined || v === null || v === '') return '';
  return normalizeParamValue(v);
}

// Rule 5 first-party user auth, Rule 6 quantitative FactVerifier + per-claim span checks,
// Rule 7 counterexample rewrite + addresses + claimLineage, Rule 4 cross-channel evidenceKey dedup
// & pre:* unwrap, and intra-batch strong dependency collection.
export function evaluateFactAndLineageForOp({
  root,
  stateDb,
  indexDb,
  op,
  idx,
  entryId,
  existingRow,
  existingClaimRowsMapped,
  existingProv,
  isDynProjectRefresh,
  isDirectWrite,
  isRevisionAction,
  activeNegatives,
  meta,
  normalizedOpContent,
  holdReasons,
  wantsPublish,
  deliveredRefs,
  deliveredSourceTexts,
  deliveredUserMessages,
  requestId,
  taskId,
}) {
  const opAdvisories = [];
  let nextWantsPublish = wantsPublish;

  // Rule 5: First-party user authorization check
  const authCheck = verifyUserAuthorization({
    object: { ...meta, title: op.title ?? existingRow?.title ?? entryId },
    operation: op,
    deliveredUserMessages,
    existing: existingRow ? { id: existingRow.id, title: existingRow.title } : null,
  });
  if (!authCheck.ok) {
    // If model supplied a malformed subpath authorityRef (e.g. "C1/message:...") while requesting publish, return retriable field error!
    if (op.publishRequested && authCheck.reason === 'AUTHORITY_REF_NOT_IN_SOURCES') {
      return {
        ok: false,
        code: 'AUTHORITY_REF_NOT_IN_SOURCES',
        index: idx,
        id: entryId,
        expectedFields: ['authorityRef', 'sourceIds'],
        message: `operations[${idx}] 的 authorityRef="${op.authorityRef ?? ''}" 不在 sourceIds 中。authorityRef 必须是 sourceIds 中的裸短引用（如 "C1"），严禁附带 "/message:..." 等子路径后缀。`,
      };
    }
    nextWantsPublish = false;
    holdReasons.push(`AUTH_REQUIRED:${authCheck.reason}`);
  }

  // Rule 6: Quantitative FactVerifier (tri-state + v0.16 §6.3 per-claim span verification)
  const sourceTexts = (op.sourceIds ?? []).map((sRef) => deliveredSourceTexts.get(sRef)).filter(Boolean);
  const sourceByRef = new Map();
  for (const sRef of op.sourceIds ?? []) {
    const txt = deliveredSourceTexts.get(sRef);
    if (!txt) continue;
    sourceByRef.set(sRef, txt);
    const dr = deliveredRefs.get(sRef);
    if (dr?.id) {
      sourceByRef.set(dr.id, txt);
      sourceByRef.set(`${dr.space ?? 'corpus'}:${dr.id}`, txt);
    }
  }
  const deliveredMainSourceTexts = (op.sourceIds ?? [])
    .filter((sRef) => deliveredRefs.get(sRef)?.space === 'main')
    .map((sRef) => deliveredSourceTexts.get(sRef))
    .filter(Boolean);
  const preservedSourceTexts = isRevisionAction && activeNegatives.length === 0
    ? [...(existingRow?.body ? [existingRow.body] : []), ...deliveredMainSourceTexts]
    : [];
  if (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0 && stateDb) {
    const seenBasisKeys = new Set(
      (Array.isArray(meta.basis) ? meta.basis : []).map((b) => `${b?.space ?? 'corpus'}:${b?.id ?? ''}`),
    );
    const draftIdsToInherit = [...new Set(op.resolvesDraftIds.map((d) => String(d ?? '').trim()).filter(Boolean))];
    for (const draftId of draftIdsToInherit) {
      let draftRow = null;
      try {
        draftRow = stateDb
          .prepare('SELECT draft_id, title, summary, payload_json, source_corpus_ids_json FROM session_drafts WHERE draft_id = ?')
          .get(draftId);
      } catch {}
      if (!draftRow) continue;
      if (draftRow.title && String(draftRow.title).trim()) preservedSourceTexts.push(String(draftRow.title));
      if (draftRow.summary && String(draftRow.summary).trim()) preservedSourceTexts.push(String(draftRow.summary));
      const draftPayload = parseJson(draftRow.payload_json, {});
      if (draftPayload?.content && String(draftPayload.content).trim()) {
        preservedSourceTexts.push(String(draftPayload.content));
      }
      const draftSrcIds = parseJson(draftRow.source_corpus_ids_json, []);
      if (Array.isArray(draftSrcIds) && indexDb) {
        for (const rawCid of draftSrcIds) {
          const cid = String(rawCid ?? '').trim();
          if (!cid) continue;
          let cRow = null;
          try {
            cRow = indexDb
              .prepare('SELECT corpus_id, content_hash, part_rel_path, byte_offset, byte_length FROM corpus_records WHERE corpus_id = ? LIMIT 1')
              .get(cid);
          } catch {}
          if (!cRow) continue;
          const rec = readCorpusRecordAt(root, cRow);
          const recText = rec ? formatCorpusRecordText(rec) : '';
          if (recText && recText.trim()) {
            preservedSourceTexts.push(recText);
            if (!sourceByRef.has(cid)) sourceByRef.set(cid, recText);
            if (!sourceByRef.has(`corpus:${cid}`)) sourceByRef.set(`corpus:${cid}`, recText);
          }
          const bKey = `corpus:${cid}`;
          if (!seenBasisKeys.has(bKey)) {
            seenBasisKeys.add(bKey);
            if (!Array.isArray(meta.basis)) meta.basis = [];
            meta.basis.push({ space: 'corpus', id: cid, version: cRow.content_hash });
          }
        }
      }
    }
  }
  const proposedContent = normalizedOpContent ?? existingRow?.body ?? '';
  if (!isDirectWrite && isRevisionAction && existingRow && !isDynProjectRefresh) {
    const consRes = verifyRevisionStructuredConsistency({
      oldBody: existingRow.body ?? '',
      newBody: proposedContent,
      oldParameters: parseJson(existingRow.parameters_json, {}),
      proposedParameters: meta.parameters ?? {},
      parametersExplicitlyProvided: op.parameters !== undefined,
      oldClaims: existingClaimRowsMapped,
      proposedClaims: meta.claims ?? [],
      claimsExplicitlyProvided: op.claims !== undefined,
    });
    if (!consRes.ok) {
      return {
        ok: false,
        code: 'STRUCTURED_BODY_CONFLICT',
        index: idx,
        id: entryId,
        conflicts: consRes.conflicts.slice(0, 12),
        expectedFields: ['parameters', 'claims'],
        message: `operations[${idx}] (${entryId}) 正文修订与既有结构化参数或 claims 不一致（${JSON.stringify(consRes.conflicts.slice(0, 4))}）。请区分三种情况：① 新增独立小节可省略并保留旧结构；② 补充/收窄请同步更新受影响的 parameters/claims；③ 纠正或推翻旧结论必须同步更新 parameters 与 claims（若保留历史结论，请给旧 claim 设 validTo/conditions）。`,
      };
    }
  }
  const oldEntryParams = existingRow ? parseJson(existingRow.parameters_json, {}) : {};
  const explicitUpdatedParamKeys = new Set();
  if (isRevisionAction && existingRow) {
    const oldTopByCanon = new Map();
    for (const [okKey, okVal] of Object.entries(oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams) ? oldEntryParams : {})) {
      oldTopByCanon.set(canonicalParamKey(okKey), normParamSig(okVal));
    }
    if (op.parameters !== undefined && op.parameters && typeof op.parameters === 'object' && !Array.isArray(op.parameters)) {
      for (const [nk, nv] of Object.entries(op.parameters)) {
        const ck = canonicalParamKey(nk);
        const oldSig = oldTopByCanon.get(ck);
        if (oldSig !== undefined && oldSig !== normParamSig(nv)) {
          explicitUpdatedParamKeys.add(ck);
        }
      }
    }
    if (op.claims !== undefined) {
      const oldClaimById = new Map(existingClaimRowsMapped.map((c) => [c.claimId, c]));
      for (const nc of meta.claims ?? []) {
        const oc = oldClaimById.get(nc.claimId);
        const ocParams = oc?.parameters && typeof oc.parameters === 'object' ? oc.parameters : {};
        const oldByCanon = new Map();
        for (const [okKey, okVal] of Object.entries(ocParams)) {
          oldByCanon.set(canonicalParamKey(okKey), normParamSig(okVal));
        }
        const ncParams = nc?.parameters && typeof nc.parameters === 'object' ? nc.parameters : {};
        for (const [nk, nv] of Object.entries(ncParams)) {
          const ck = canonicalParamKey(nk);
          const oldSig = oldByCanon.get(ck);
          if (oldSig !== undefined && oldSig !== normParamSig(nv)) {
            explicitUpdatedParamKeys.add(ck);
          }
        }
      }
    }
  }
  const preservedParameters = {};
  if (isRevisionAction && activeNegatives.length === 0 && existingRow) {
    if (oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams)) {
      for (const [pk, pv] of Object.entries(oldEntryParams)) {
        if (explicitUpdatedParamKeys.has(canonicalParamKey(pk))) continue;
        preservedParameters[pk] = pv;
      }
    }
    for (const cr of existingClaimRowsMapped) {
      if (cr.statement && explicitUpdatedParamKeys.size === 0) preservedSourceTexts.push(cr.statement);
      const cp = cr.parameters;
      if (cp && typeof cp === 'object' && !Array.isArray(cp)) {
        for (const [pk, pv] of Object.entries(cp)) {
          if (explicitUpdatedParamKeys.has(canonicalParamKey(pk))) continue;
          if (!Object.hasOwn(preservedParameters, pk)) preservedParameters[pk] = pv;
        }
      }
    }
  }
  if (sourceTexts.length > 0 && proposedContent) {
    const fv = verifyQuantitativeFacts({
      proposedContent,
      proposedParameters: meta.parameters,
      proposedClaims: meta.claims,
      sourceByRef,
      sourceTexts,
      preservedSourceTexts,
      preservedParameters,
      updatedParamKeys: explicitUpdatedParamKeys.size > 0 ? explicitUpdatedParamKeys : null,
    });
    if (fv.status === 'contradicted') {
      return {
        ok: false,
        code: 'FACT_CONTRADICTED',
        index: idx,
        id: entryId,
        contradictions: fv.contradictions,
        expectedFields: ['content', 'parameters'],
        message: `operations[${idx}] 定量事实核查发现字面矛盾（${entryId}）：${JSON.stringify(fv.contradictions)}。请严格抄录原文原始数字、单位与比较方向，勿自行换算或反转。`,
      };
    }
    if (fv.status === 'insufficient_evidence' && meta.memType !== 'idea') {
      nextWantsPublish = false;
      holdReasons.push('FACT_INSUFFICIENT_EVIDENCE');
      opAdvisories.push({
        code: 'FACT_INSUFFICIENT_EVIDENCE',
        id: entryId,
        missingEvidence: (fv.missingEvidence ?? []).slice(0, 12),
      });
    }
  }

  // Rule 7: Substantive counterexample rewrite + addresses + claimLineage conservation!
  if (isRevisionAction && activeNegatives.length > 0) {
    const addresses = Array.isArray(op.addresses) ? op.addresses : [];
    const addressedIds = new Set(addresses.flatMap((a) => [a.eventId, a.feedbackId, deliveredRefs.get(a.ref)?.id].filter(Boolean)));
    const unaddressed = activeNegatives.filter((neg) => !addressedIds.has(neg.event_id) && !addressedIds.has(neg.feedback_id));

    if (nextWantsPublish && unaddressed.length > 0) {
      nextWantsPublish = false;
      holdReasons.push('UNADDRESSED_COUNTEREXAMPLES');
    }

    // Reject title-only edit when active counterexamples exist!
    const oldNormBody = normalizeBodyForDiff(existingRow?.body ?? '');
    const newNormBody = normalizeBodyForDiff(proposedContent);
    if (oldNormBody === newNormBody) {
      return {
        ok: false,
        code: 'TITLE_ONLY_REVISION_REJECTED',
        index: idx,
        id: entryId,
        expectedFields: ['content', 'addresses'],
        message: `operations[${idx}] 存在活跃反例时仅修改标题/空白不能消除争议，必须在 content 中实质重写适用条件与结论，并在 addresses 中逐项说明处置方式。`,
      };
    }

    // Check claimLineage conservation on multi-claim entries
    const prevClaims = indexDb
      .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
      .all('main', entryId, existingRow.version)
      .map((c) => ({
        claimId: c.claim_id,
        claimVersion: c.claim_version,
        statement: c.statement,
        conditions: parseJson(c.conditions_json, {}),
        parameters: parseJson(c.parameters_json, {}),
        evidenceRefs: parseJson(c.evidence_refs_json, []),
      }));
    const nextClaims = normalizeClaims(meta.claims, 'pending');
    if (prevClaims.length > 0) {
      const cont = evaluateClaimContinuation({
        prevClaims,
        nextClaims,
        activeNegativeEvents: activeNegatives,
        addresses: addresses.map((a) => ({
          ...a,
          eventId: a.eventId ?? deliveredRefs.get(a.ref)?.id,
        })),
        claimLineage: meta.claimLineage ?? [],
      });
      if (!cont.ok) {
        nextWantsPublish = false;
        holdReasons.push(...cont.conservationViolations.map((v) => v.code));
      }
    }
  }

  // Rule 4: Cross-channel evidenceKey dedup when building basis (+ unwrap pre:* fragments into underlying corpus refs!)
  const dedupBasis = [];
  const seenEvKeys = new Set();
  const pushBasisRef = (entry) => {
    if (!entry || !entry.id) return;
    const evKey = computeEvidenceKey({ space: entry.space, id: entry.id, version: entry.version, source: entry.source });
    if (seenEvKeys.has(evKey)) return;
    seenEvKeys.add(evKey);
    dedupBasis.push({ space: entry.space, id: entry.id, version: entry.version });
  };
  for (const sRef of op.sourceIds ?? []) {
    const bound = deliveredRefs.get(sRef);
    if (!bound) continue;
    if (String(bound.space || '').startsWith('pre:') && indexDb) {
      let unwrapped = false;
      try {
        const pRow = indexDb
          .prepare('SELECT basis_json FROM entries WHERE space = ? AND id = ? AND version = ? LIMIT 1')
          .get(bound.space, bound.id, bound.version);
        const pBasis = pRow?.basis_json ? JSON.parse(pRow.basis_json) : [];
        for (const pb of pBasis) {
          if (pb?.id) {
            pushBasisRef({ space: pb.space || 'corpus', id: pb.id, version: pb.version ?? '1' });
            unwrapped = true;
          }
        }
      } catch {}
      if (unwrapped) continue;
    }
    pushBasisRef(bound);
  }

  // Resolve & validate addresses against indexDb.observation_events (+ unmaterialized recent_feedback_buffer)
  let resolvedAddresses = null;
  if (Array.isArray(op.addresses) && op.addresses.length > 0) {
    const bufferEvents = [];
    if (stateDb) {
      try {
        const bufRows = stateDb.prepare('SELECT event_json FROM recent_feedback_buffer').all();
        for (const br of bufRows) {
          try { bufferEvents.push(JSON.parse(br.event_json)); } catch {}
        }
      } catch {}
    }
    resolvedAddresses = [];
    for (let aIdx = 0; aIdx < op.addresses.length; aIdx++) {
      const a = op.addresses[aIdx];
      const resolvedEvId = a.eventId ?? deliveredRefs.get(a.ref)?.id ?? null;
      let evMeta = null;
      if (resolvedEvId && indexDb) {
        evMeta = indexDb
          .prepare('SELECT event_id, id, version, feedback_id, feedback_revision, claim_id FROM observation_events WHERE event_id = ?')
          .get(resolvedEvId);
      } else if (a.feedbackId && indexDb) {
        evMeta = indexDb
          .prepare('SELECT event_id, id, version, feedback_id, feedback_revision, claim_id FROM observation_events WHERE feedback_id = ? ORDER BY feedback_revision DESC, observed_at DESC LIMIT 1')
          .get(a.feedbackId);
      }
      if (!evMeta && bufferEvents.length > 0) {
        const foundBuf = bufferEvents.find((ev) =>
          (resolvedEvId && ev.eventId === resolvedEvId) ||
          (a.feedbackId && ev.feedbackId === a.feedbackId),
        );
        if (foundBuf) {
          evMeta = {
            event_id: foundBuf.eventId,
            id: foundBuf.id,
            version: foundBuf.version,
            feedback_id: foundBuf.feedbackId,
            feedback_revision: foundBuf.feedbackRevision,
            claim_id: foundBuf.claimId ?? '',
          };
        }
      }
      if ((resolvedEvId || a.feedbackId) && (!evMeta || evMeta.id !== entryId)) {
        return {
          ok: false,
          code: 'INVALID_ADDRESS_EVENT',
          index: idx,
          id: entryId,
          addressIndex: aIdx,
          expectedFields: ['addresses'],
          message: `operations[${idx}].addresses[${aIdx}] 指定的反例事件 (${resolvedEvId ?? a.feedbackId}) 不存在或不属于条目 "${entryId}"。`,
        };
      }
      resolvedAddresses.push({
        ...a,
        eventId: resolvedEvId ?? evMeta?.event_id ?? null,
        feedbackId: a.feedbackId ?? evMeta?.feedback_id ?? null,
        revision: a.revision ?? evMeta?.feedback_revision ?? null,
        ...(a.claimId == null && evMeta?.claim_id ? { claimId: evMeta.claim_id } : {}),
      });
    }
  }

  meta.basis = [...(meta.basis ?? []), ...dedupBasis];
  meta.provenance = {
    ...(isDynProjectRefresh && existingProv ? existingProv : {}),
    ...(meta.provenance ?? {}),
    requestId,
    taskId,
    operation: op.action,
    ...(resolvedAddresses?.length ? { addresses: resolvedAddresses } : {}),
  };
  if (holdReasons.length > 0) meta.holdReasons = holdReasons;

  const normalizedClaims = normalizeClaims(meta.claims, 'pending');

  // Collect intra-batch STRONG dependencies for Rule 8b connected-subgraph cascade downgrade (exclude weak `related_to`!)
  const dependsOn = [
    ...(meta.memberships ?? []).map((m) => m.id),
    ...(meta.relations ?? []).filter((r) => STRONG_REL_DEPS.has(r.type)).map((r) => r.target),
    ...(meta.basis ?? []).filter((b) => b.space === 'main').map((b) => b.id),
  ];

  let recheckTrigger = null;
  if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
    recheckTrigger = {
      sourceId: entryId,
      prevVersion: existingRow?.version ?? null,
      affectedClaims: op.invalidatesClaims ?? [],
    };
  } else if (isRevisionAction && existingRow && indexDb) {
    const autoChangedClaimIds = [];
    const nextClaimMap = new Map(normalizedClaims.map((c) => [c.claimId, c]));
    for (const oc of existingClaimRowsMapped) {
      const nc = nextClaimMap.get(oc.claimId);
      if (!nc) {
        autoChangedClaimIds.push(oc.claimId);
        continue;
      }
      const changed = String(oc.result ?? '') !== String(nc.result ?? '')
        || JSON.stringify(oc.parameters ?? {}) !== JSON.stringify(nc.parameters ?? {})
        || JSON.stringify(oc.conditions ?? {}) !== JSON.stringify(nc.conditions ?? {});
      if (changed) autoChangedClaimIds.push(oc.claimId);
    }
    const nextParamsObj = meta.parameters && typeof meta.parameters === 'object' && !Array.isArray(meta.parameters) ? meta.parameters : {};
    const oldParamsObj = oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams) ? oldEntryParams : {};
    const nextCanonMap = new Map();
    for (const [nk, nv] of Object.entries(nextParamsObj)) nextCanonMap.set(canonicalParamKey(nk), normParamSig(nv));
    let topParamsChanged = false;
    for (const [okKey, okVal] of Object.entries(oldParamsObj)) {
      const ck = canonicalParamKey(okKey);
      if (!nextCanonMap.has(ck) || nextCanonMap.get(ck) !== normParamSig(okVal)) {
        topParamsChanged = true;
        break;
      }
    }
    if (autoChangedClaimIds.length > 0 || topParamsChanged) {
      const depScan = findDirectPremiseDependents(indexDb, entryId);
      if (depScan.premiseDependents.length > 0 || depScan.rawObservations.length > 0) {
        recheckTrigger = {
          sourceId: entryId,
          prevVersion: existingRow.version,
          affectedClaims: [...new Set([...(op.invalidatesClaims ?? []), ...autoChangedClaimIds])],
        };
      }
    }
  }

  let draftResolution = null;
  if (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0) {
    const cleanIds = [...new Set(op.resolvesDraftIds.map((d) => String(d ?? '').trim()).filter(Boolean))];
    if (cleanIds.length > 0) {
      draftResolution = { draftIds: cleanIds, status: 'promoted', promotedEntryId: entryId };
    }
  }

  return {
    ok: true,
    wantsPublish: nextWantsPublish,
    proposedContent,
    normalizedClaims,
    dependsOn,
    opAdvisories,
    recheckTrigger,
    draftResolution,
  };
}
