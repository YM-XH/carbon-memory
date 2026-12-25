import { sha256Canonical } from '../../core/constants.mjs';
import { evaluateAntiDestructionGuards } from '../../domain/markdown-patch.mjs';
import { normalizeSingleTrackMeta } from '../../domain/types.mjs';
import { verifyQuantitativeFacts } from '../../governance/fact-verifier.mjs';
import { normalizeEvidenceRef } from './constants.mjs';
import { lookupCorpusInfo, resolveOneEvidenceRef } from './evidence-materials.mjs';
import {
  collectTransitivePremises,
  computeActiveAdverseObsHash,
  extractDirectPremiseRefs,
  loadCanonicalEntryForUpdate,
  loadEntryAndClaims,
  recordPremiseSeed,
} from './premises.mjs';

export function unionByJson(a, b) {
  const seen = new Set();
  const out = [];
  for (const it of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const k = sha256Canonical(it);
    if (!seen.has(k)) { seen.add(k); out.push(it); }
  }
  return out;
}

function dedupMemberships(mems) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(mems) ? mems : []) {
    if (!m) continue;
    const mid = String(m?.id ?? m ?? '').trim();
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    out.push(m);
  }
  return out;
}

export function dedupBasis(basisList) {
  const out = [];
  const idxByKey = new Map();
  for (const b of Array.isArray(basisList) ? basisList : []) {
    if (!b) continue;
    const norm = normalizeEvidenceRef(b);
    const key = norm
      ? `${norm.space || 'main'}|${norm.id}|${typeof b === 'object' ? (b.part ?? '') : ''}|${typeof b === 'object' ? (b.start ?? '') : ''}|${typeof b === 'object' ? (b.end ?? '') : ''}`
      : `raw|${sha256Canonical(b)}`;
    if (idxByKey.has(key)) {
      const prevIdx = idxByKey.get(key);
      const prev = out[prevIdx];
      const prevVer = typeof prev === 'object' ? (prev?.version ?? null) : null;
      const nextVer = typeof b === 'object' ? (b?.version ?? null) : null;
      if ((nextVer && nextVer !== prevVer) || (!prevVer && typeof b === 'object')) {
        out[prevIdx] = b;
      }
    } else {
      idxByKey.set(key, out.length);
      out.push(b);
    }
  }
  return out;
}

export function dedupRelations(rels) {
  const out = [];
  const idxByKey = new Map();
  for (const rel of Array.isArray(rels) ? rels : []) {
    if (!rel || !rel.target) continue;
    const key = `${rel.type ?? ''}|${rel.target ?? ''}|${rel.targetVersion ?? ''}`;
    if (idxByKey.has(key)) {
      const prevIdx = idxByKey.get(key);
      if (!out[prevIdx]?.reason && rel.reason) {
        out[prevIdx] = { ...out[prevIdx], reason: rel.reason };
      }
    } else {
      idxByKey.set(key, out.length);
      out.push(rel);
    }
  }
  return out;
}

export function hasExactSpanRef(ref) {
  if (!ref || typeof ref !== 'object') return false;
  if (ref.start != null || ref.end != null) return true;
  if (ref.range && typeof ref.range === 'object' && (ref.range.start != null || ref.range.end != null)) return true;
  if (typeof ref.part === 'string' && ref.part.trim() && ref.part.trim() !== 'body') return true;
  return false;
}

export function rewriteDocReferences({ id, meta, claims, redirectMap, targetFinalVersions, sourceOrigVersions = null, deferTargetVersion = false, finalTargets = null }) {
  let changed = false;
  let claimsChanged = false;
  const appliedRedirects = [];
  const appliedKeys = new Set();
  const recordRedirect = (from, to) => {
    const k = `${from}|${to}`;
    if (!appliedKeys.has(k)) {
      appliedKeys.add(k);
      appliedRedirects.push({ from, to });
    }
  };

  const origMems = Array.isArray(meta?.memberships) ? meta.memberships : [];
  const rwMemsRaw = [];
  for (const m of origMems) {
    const mid = String(m?.id ?? m ?? '').trim();
    if (mid && redirectMap.has(mid)) {
      const mapped = redirectMap.get(mid);
      changed = true;
      recordRedirect(mid, mapped);
      if (mapped === id) continue;
      rwMemsRaw.push(typeof m === 'object' ? { ...m, id: mapped } : mapped);
    } else {
      rwMemsRaw.push(m);
    }
  }
  const memberships = dedupMemberships(rwMemsRaw);
  if (memberships.length !== origMems.length) changed = true;

  const origBasis = Array.isArray(meta?.basis) ? meta.basis : [];
  const rwBasisRaw = [];
  for (const b of origBasis) {
    if (!b) continue;
    if (typeof b === 'string') {
      const norm = normalizeEvidenceRef(b);
      const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
      if (norm?.space === 'main' && rawId && redirectMap.has(rawId)) {
        const mapped = redirectMap.get(rawId);
        changed = true;
        recordRedirect(rawId, mapped);
        if (mapped === id) continue;
        const nextVer = targetFinalVersions?.get(mapped);
        rwBasisRaw.push({ space: 'main', id: mapped, ...(nextVer ? { version: nextVer } : {}) });
        continue;
      }
      rwBasisRaw.push(b);
    } else if (typeof b === 'object' && (b.space || 'main') === 'main' && b.id && redirectMap.has(b.id)) {
      if (hasExactSpanRef(b)) {
        const pinnedVer = b.version || sourceOrigVersions?.get(b.id) || null;
        if (!b.version && pinnedVer) {
          changed = true;
          rwBasisRaw.push({ ...b, space: 'main', id: b.id, version: pinnedVer });
        } else {
          rwBasisRaw.push(b);
        }
        continue;
      }
      const mapped = redirectMap.get(b.id);
      changed = true;
      recordRedirect(b.id, mapped);
      if (mapped === id) continue;
      const nextVer = targetFinalVersions?.get(mapped);
      rwBasisRaw.push({ ...b, id: mapped, ...(nextVer ? { version: nextVer } : {}) });
    } else {
      rwBasisRaw.push(b);
    }
  }
  const basis = dedupBasis(rwBasisRaw);
  if (basis.length !== origBasis.length) changed = true;

  const origRels = Array.isArray(meta?.relations) ? meta.relations : [];
  const rwRelsRaw = [];
  for (const rel of origRels) {
    if (!rel || !rel.target) continue;
    const relTarget = String(rel.target).trim();
    if (rel.type === 'supersedes' && redirectMap.get(relTarget) === id) {
      rwRelsRaw.push(rel);
      continue;
    }
    if (redirectMap.has(relTarget)) {
      const mapped = redirectMap.get(relTarget);
      changed = true;
      recordRedirect(relTarget, mapped);
      if (mapped === id) continue;
      const { targetVersion: oldTv, ...relRest } = rel;
      if (oldTv !== undefined) {
        const nextTv = targetFinalVersions?.get(mapped);
        if (nextTv) {
          rwRelsRaw.push({ ...relRest, target: mapped, targetVersion: nextTv });
        } else if (deferTargetVersion && finalTargets?.has(mapped)) {
          rwRelsRaw.push({ ...relRest, target: mapped, targetVersion: oldTv });
        } else {
          rwRelsRaw.push({ ...relRest, target: mapped });
        }
      } else {
        rwRelsRaw.push({ ...relRest, target: mapped });
      }
      continue;
    }
    if (relTarget === id) {
      changed = true;
      continue;
    }
    rwRelsRaw.push(rel);
  }
  const relations = dedupRelations(rwRelsRaw);
  if (relations.length !== origRels.length) changed = true;

  const origClaims = Array.isArray(claims) ? claims : [];
  const nextClaims = origClaims.map((c) => {
    if (!c || !Array.isArray(c.evidenceRefs) || c.evidenceRefs.length === 0) return c;
    let thisClaimChanged = false;
    const nextRefsRaw = [];
    for (const rawRef of c.evidenceRefs) {
      if (!rawRef) continue;
      const norm = normalizeEvidenceRef(rawRef);
      const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
      if (norm?.space === 'main' && rawId && redirectMap.has(rawId)) {
        if (hasExactSpanRef(rawRef)) {
          const pinnedVer = rawRef.version || sourceOrigVersions?.get(rawId) || null;
          if (!rawRef.version && pinnedVer) {
            thisClaimChanged = true;
            nextRefsRaw.push({ ...rawRef, space: 'main', id: rawId, version: pinnedVer });
          } else {
            nextRefsRaw.push(rawRef);
          }
          continue;
        }
        const mapped = redirectMap.get(rawId);
        thisClaimChanged = true;
        recordRedirect(rawId, mapped);
        if (mapped === id) continue;
        const nextVer = targetFinalVersions?.get(mapped);
        const baseObj = typeof rawRef === 'object' ? { ...rawRef } : {};
        nextRefsRaw.push({ ...baseObj, space: 'main', id: mapped, ...(nextVer ? { version: nextVer } : {}) });
      } else {
        nextRefsRaw.push(rawRef);
      }
    }
    const nextRefs = unionByJson(nextRefsRaw, []);
    if (thisClaimChanged || nextRefs.length !== c.evidenceRefs.length) {
      claimsChanged = true;
      changed = true;
      const { claimVersion: _dropVer, ...rest } = c;
      return { ...rest, evidenceRefs: nextRefs };
    }
    return c;
  });

  return {
    changed,
    memberships,
    basis,
    relations,
    claims: claimsChanged ? nextClaims : origClaims,
    claimsChanged,
    appliedRedirects,
  };
}

export function applyRedirectMetadata(meta, rw, { id, isUntouchedReferrer, origVersion, reqId, nowIso }) {
  const nextProv = { ...(meta?.provenance ?? {}) };
  if (rw.appliedRedirects.length > 0) {
    const last = rw.appliedRedirects[rw.appliedRedirects.length - 1];
    nextProv.redirectedFrom = last.from;
    nextProv.redirectedTo = last.to;
    nextProv.redirects = unionByJson(meta?.provenance?.redirects, rw.appliedRedirects);
    nextProv.requestId = reqId;
    nextProv.refinedAt = nowIso;
  }
  return normalizeSingleTrackMeta({
    ...meta,
    memberships: rw.memberships,
    basis: rw.basis,
    relations: rw.relations,
    ...(isUntouchedReferrer ? { previous: origVersion, baseVersion: origVersion } : {}),
    provenance: nextProv,
  }, { id });
}

export function sanitizeMergedSourceBody(rawBody) {
  const lines = String(rawBody ?? '').trim().split('\n');
  if (lines.length > 0 && /^#\s+/.test(lines[0])) {
    lines.shift();
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
  }
  let inFence = false;
  const out = lines.map((line) => {
    if (/^(```|~~~)/.test(line.trim())) {
      inFence = !inFence;
      return line;
    }
    if (!inFence && /^##\s+/.test(line)) {
      return `#${line}`;
    }
    return line;
  });
  return out.join('\n').trim();
}

function countNonWs(s) {
  return Array.from(String(s ?? '').replace(/\s+/g, '')).length;
}

export function enforceRangeAntiDestruction(origBodyText, nextBodyText, opObj, entryId) {
  const removedHeadings = Array.isArray(opObj.removedHeadings) ? [...opObj.removedHeadings] : [];
  if (opObj.action === 'patch_revise' && Array.isArray(opObj.patchOps)) {
    for (const po of opObj.patchOps) {
      if (po?.op === 'delete_section' && po?.confirmDelete === true && po?.heading) {
        removedHeadings.push(po.heading);
      }
    }
  }
  const oldCp = countNonWs(origBodyText);
  const newCp = countNonWs(nextBodyText);
  if (oldCp >= 400 && newCp < Math.floor(oldCp * 0.35)) {
    return {
      ok: false,
      code: 'SHRINKAGE_GUARD_TRIGGERED',
      entryId,
      oldLength: oldCp,
      newLength: newCp,
      message: `正文严重缩水（${oldCp} -> ${newCp} 非空白字符，超过 65% 硬上限），已拦截。`,
    };
  }
  const allowShrinkage = Boolean(opObj.allowShrink && String(opObj.shrinkReason || '').trim().length >= 6);
  const guardRes = evaluateAntiDestructionGuards(origBodyText, nextBodyText, {
    maxShrinkRatio: 0.25,
    removedHeadings,
    allowShrinkage,
  });
  if (!guardRes.ok) return { ...guardRes, entryId };
  return { ok: true };
}

export function checkPremisesForOp(ctx, { tid, op, origMeta = null, existingClaims = [], existingVersion = null }) {
  const {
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
  } = ctx;
  const seedMap = new Map();
  for (const fp of Array.isArray(frozenTargetPremises[tid]) ? frozenTargetPremises[tid] : []) {
    recordPremiseSeed(seedMap, fp?.id, fp?.relationType ?? 'depends_on', null, tid);
  }
  const liveSeeds = extractDirectPremiseRefs({
    meta: origMeta,
    claims: existingClaims,
    op,
    indexDb,
    entryId: tid,
    entryVersion: existingVersion,
  });
  for (const [sid, sinfo] of liveSeeds.entries()) {
    recordPremiseSeed(seedMap, sid, sinfo.relationType, sinfo.explicitVersion, tid);
  }
  const expanded = collectTransitivePremises(seedMap, { indexDb, root, host, runtimeDir, excludeId: tid });
  const mergedMap = new Map(expanded.map((p) => [p.id, p]));
  // Also merge frozen transitive premises of any discovered premise (blocks stale premise even if relation was stripped)
  for (const p of [...expanded]) {
    for (const fp of Array.isArray(frozenTargetPremises[p.id]) ? frozenTargetPremises[p.id] : []) {
      if (!fp?.id || fp.id === tid || mergedMap.has(fp.id)) continue;
      mergedMap.set(fp.id, { id: fp.id, relationType: fp.relationType ?? 'depends_on', explicitVersion: null, depth: (p.depth ?? 1) + (fp.depth ?? 1), viaId: p.id });
    }
  }
  const stalePremises = [];
  const opPremiseExpected = {};
  for (const p of mergedMap.values()) {
    const pid = p.id;
    if (!pid || pid === tid || creatingIds.has(pid)) continue;
    const frozenVer = p.explicitVersion ?? targetVersions[pid] ?? premiseVersions[pid] ?? deliveredMainVersions.get(pid) ?? null;
    const { row: liveP } = loadEntryAndClaims(indexDb, pid);
    if (frozenVer) {
      if (!liveP || liveP.version !== frozenVer) {
        stalePremises.push({
          id: pid,
          relationType: p.relationType,
          reason: !liveP ? 'premise_missing_or_archived' : 'premise_version_changed',
          expectedVersion: frozenVer,
          actualVersion: liveP?.version ?? null,
        });
      } else {
        const frozenObs = premiseAdverseObsHashes[pid] ?? targetAdverseObsHashes[pid];
        const liveObs = computeActiveAdverseObsHash(indexDb, pid);
        if (frozenObs !== undefined && liveObs && liveObs !== frozenObs) {
          stalePremises.push({
            id: pid,
            relationType: p.relationType,
            reason: 'premise_revoked_or_refuted',
            expectedVersion: frozenVer,
            actualVersion: liveP.version,
          });
        } else {
          opPremiseExpected[pid] = frozenVer;
        }
      }
    } else if (!liveP) {
      stalePremises.push({
        id: pid,
        relationType: p.relationType,
        reason: 'premise_not_found',
        expectedVersion: null,
        actualVersion: null,
      });
    } else {
      opPremiseExpected[pid] = liveP.version;
    }
  }
  return { stalePremises, opPremiseExpected };
}

export function verifyAndLoadRangeRefs(evCtx, rawRefs = [], entryId = '') {
  const { indexDb, stateDb, root, settleRecipient, policy, host, runtimeDir } = evCtx;
  const normalized = (Array.isArray(rawRefs) ? rawRefs : []).map(normalizeEvidenceRef).filter(Boolean);
  const unresolvedRefs = [];
  const resolvedRefs = [];
  const backingTexts = [];
  for (const ref of normalized) {
    const res = resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile: settleRecipient, policy, host, runtimeDir });
    if (!res.ok) {
      unresolvedRefs.push(res);
      continue;
    }
    resolvedRefs.push(res);
    if (res.space === 'corpus') {
      const info = lookupCorpusInfo(indexDb, stateDb, root, res.id);
      if (info?.text) backingTexts.push(info.text);
    } else if (res.space === 'main') {
      const loadedRef = loadCanonicalEntryForUpdate({ root, indexDb, id: res.id, version: res.version, host, runtimeDir });
      if (loadedRef.body) backingTexts.push(`${loadedRef.meta?.title ?? ''}\n${loadedRef.body}`);
    } else if (res.space === 'feedback' && indexDb) {
      try {
        const ev = indexDb.prepare('SELECT evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(res.id);
        if (ev?.evidence) backingTexts.push(String(ev.evidence));
      } catch {}
    }
  }
  if (unresolvedRefs.length > 0) {
    return { ok: false, code: 'UNVERIFIED_RANGE_EVIDENCE', entryId, unresolvedRefs };
  }
  return { ok: true, resolvedRefs, backingTexts };
}

function getSessionReadBackingTexts(evCtx) {
  if (evCtx.cachedSessionReadBackingTexts !== null) return evCtx.cachedSessionReadBackingTexts;
  const { indexDb, stateDb, root, deliveredEvidenceKeys, host, runtimeDir } = evCtx;
  const out = [];
  const seen = new Set();
  for (const k of (Array.isArray(deliveredEvidenceKeys) ? deliveredEvidenceKeys : (deliveredEvidenceKeys instanceof Set ? [...deliveredEvidenceKeys] : []))) {
    if (out.length >= 20) break;
    const m = typeof k === 'string' ? k.match(/^(main|corpus):([^@]+)(?:@(.+))?$/) : null;
    if (!m) continue;
    const [, sp, rid, ver] = m;
    const dk = `${sp}:${rid}`;
    if (seen.has(dk)) continue;
    seen.add(dk);
    try {
      if (sp === 'main') {
        const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: rid, version: ver || undefined, host, runtimeDir });
        if (loaded?.body) out.push(`${loaded.meta?.title ?? ''}\n${loaded.body}`);
      } else if (sp === 'corpus') {
        const info = lookupCorpusInfo(indexDb, stateDb, root, rid);
        if (info?.text) out.push(info.text);
      }
    } catch {}
  }
  evCtx.cachedSessionReadBackingTexts = out;
  return out;
}

function loadSilentBasisTexts(evCtx, rawRefs = []) {
  const { indexDb, stateDb, root, host, runtimeDir } = evCtx;
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(rawRefs) ? rawRefs : [])) {
    if (out.length >= 12) break;
    const ref = normalizeEvidenceRef(raw);
    if (!ref) continue;
    const dk = `${ref.space || 'corpus'}:${ref.id}`;
    if (seen.has(dk)) continue;
    seen.add(dk);
    try {
      const sp = ref.space || 'corpus';
      if (sp === 'corpus') {
        const info = lookupCorpusInfo(indexDb, stateDb, root, ref.id);
        if (info?.text) out.push(info.text);
      } else if (sp === 'main') {
        const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: ref.id, version: ref.version || undefined, host, runtimeDir });
        if (loaded?.body) out.push(`${loaded.meta?.title ?? ''}\n${loaded.body}`);
      } else if (sp === 'feedback' && indexDb) {
        const ev = indexDb.prepare('SELECT evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(ref.id);
        if (ev?.evidence) out.push(String(ev.evidence));
      }
    } catch {}
  }
  return out;
}

export function verifyRangeMutationQuantitativeFacts(evCtx, {
  nextBody,
  origBody,
  extraSourceTexts = [],
  parameters = {},
  existingBasis = [],
  explicitRefs = [],
  entryId = '',
}) {
  let explicitBacking = [];
  if (Array.isArray(explicitRefs) && explicitRefs.length > 0) {
    const refCheck = verifyAndLoadRangeRefs(evCtx, explicitRefs, entryId);
    if (!refCheck.ok) return refCheck;
    explicitBacking = refCheck.backingTexts;
  }
  if (String(nextBody ?? '').trim() === String(origBody ?? '').trim()) {
    return { ok: true };
  }
  const hasExplicitBacking = explicitBacking.length > 0;
  const primarySources = hasExplicitBacking
    ? [...explicitBacking, ...loadSilentBasisTexts(evCtx, existingBasis), ...getSessionReadBackingTexts(evCtx)]
    : [String(origBody ?? ''), ...extraSourceTexts.filter(Boolean).map(String), ...loadSilentBasisTexts(evCtx, existingBasis), ...getSessionReadBackingTexts(evCtx)];
  const preservedSources = hasExplicitBacking
    ? [String(origBody ?? ''), ...extraSourceTexts.filter(Boolean).map(String)].filter((s) => s.trim().length > 0)
    : [];
  const sourceTexts = primarySources.filter((s) => s.trim().length > 0);
  if (sourceTexts.length === 0 && preservedSources.length === 0) return { ok: true };
  const fv = verifyQuantitativeFacts({
    proposedContent: nextBody,
    proposedParameters: parameters ?? {},
    sourceTexts,
    preservedSourceTexts: preservedSources,
  });
  if (fv.status === 'contradicted') {
    return { ok: false, code: 'FACT_CONTRADICTION', entryId, contradictions: fv.contradictions, message: '修订内容与引用依据存在定量事实矛盾。' };
  }
  if (fv.status === 'insufficient_evidence') {
    const realUnbacked = (fv.missingEvidence ?? []).filter((m) => (
      m.kind === 'unbacked_measurement' && !/^-?[1-9]\/[2-9]$/.test(String(m.value ?? '').trim())
    ));
    if (realUnbacked.length > 0) {
      return { ok: false, code: 'FACT_INSUFFICIENT_EVIDENCE', entryId, missingEvidence: realUnbacked, message: '修订内容包含已有正文与已读依据中未出现的定量测量值。' };
    }
  }
  return { ok: true };
}
