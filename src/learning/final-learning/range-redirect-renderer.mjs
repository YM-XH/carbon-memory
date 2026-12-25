import { renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { normalizeSingleTrackMeta } from '../../domain/types.mjs';
import { normalizeEvidenceRef, parseJson } from './constants.mjs';
import { loadCanonicalEntryForUpdate } from './premises.mjs';
import { applyRedirectMetadata, dedupBasis, dedupRelations, hasExactSpanRef, rewriteDocReferences } from './range-helpers.mjs';

// Unified transitive redirect resolution & 2-pass single-write rendering for range-task batches.
export function resolveAndRenderRangeBatch({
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
}) {
  const redirectMap = new Map();
  for (const srcId of acceptedMerges.keys()) {
    const seen = new Set([srcId]);
    let cur = acceptedMerges.get(srcId);
    while (cur && acceptedMerges.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = acceptedMerges.get(cur);
    }
    if (cur && cur !== srcId) redirectMap.set(srcId, cur);
  }
  const sourceOrigVersions = new Map();
  for (const [srcId, delInfo] of deletedEntries.entries()) {
    const origVer = delInfo?.expectedVersions?.[srcId]
      ?? loadCanonicalEntryForUpdate({ root, indexDb, id: srcId, host, runtimeDir })?.row?.version
      ?? null;
    if (origVer) sourceOrigVersions.set(srcId, origVer);
  }
  const finalTargets = new Set(redirectMap.values());
  const targetFinalVersions = new Map();
  const renderedPending = new Map();

  // Pass 1a: Render merge targets (rewrite refs pointing to merged sources while preserving supersedes lineage
  // and deferring cross-target targetVersion resolution to Pass 1b so iteration order never drops edges)
  const emptyTargetVersions = new Map();
  for (const tid of finalTargets) {
    const doc = pendingDocs.get(tid);
    if (!doc) continue;
    if (redirectMap.size > 0) {
      const rw = rewriteDocReferences({
        id: tid,
        meta: doc.meta,
        claims: doc.claims,
        redirectMap,
        targetFinalVersions: emptyTargetVersions,
        sourceOrigVersions,
        deferTargetVersion: true,
        finalTargets,
      });
      if (rw.changed) {
        doc.meta = applyRedirectMetadata(doc.meta, rw, { id: tid, isUntouchedReferrer: false, origVersion: doc.origVersion, reqId, nowIso });
        doc.claims = rw.claims;
      }
    }
    const rendered = renderCanonicalMarkdown(doc.meta, doc.body, { claims: doc.claims });
    targetFinalVersions.set(tid, rendered.version);
    renderedPending.set(tid, { rendered, doc });
  }

  // Pass 1b: Propagate exact final versions across cross-target DAGs; strip version/targetVersion on mutual cycles
  if (finalTargets.size > 1) {
    const crossDeps = new Map();
    for (const tid of finalTargets) {
      const doc = pendingDocs.get(tid);
      const deps = new Set();
      if (doc) {
        for (const b of Array.isArray(doc.meta?.basis) ? doc.meta.basis : []) {
          if (b && typeof b === 'object' && (b.space || 'main') === 'main' && b.id && b.id !== tid && finalTargets.has(b.id) && !hasExactSpanRef(b)) {
            deps.add(b.id);
          }
        }
        for (const c of Array.isArray(doc.claims) ? doc.claims : []) {
          for (const ref of Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : []) {
            if (ref && typeof ref === 'object' && ref.space === 'main' && ref.id && ref.id !== tid && finalTargets.has(ref.id) && !hasExactSpanRef(ref)) {
              deps.add(ref.id);
            }
          }
        }
        for (const rel of Array.isArray(doc.meta?.relations) ? doc.meta.relations : []) {
          if (rel && rel.targetVersion !== undefined && rel.target && rel.target !== tid && finalTargets.has(rel.target)) {
            deps.add(rel.target);
          }
        }
      }
      crossDeps.set(tid, deps);
    }
    const canReach = (start, goal) => {
      const queue = [start];
      const visited = new Set([start]);
      while (queue.length > 0) {
        const cur = queue.shift();
        if (cur === goal) return true;
        for (const nxt of crossDeps.get(cur) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      return false;
    };
    const isCyclicEdge = (from, to) => canReach(to, from);
    const postOrder = [];
    const visitedDfs = new Set();
    const visitDfs = (u) => {
      if (visitedDfs.has(u)) return;
      visitedDfs.add(u);
      for (const dep of crossDeps.get(u) ?? []) {
        if (!isCyclicEdge(u, dep)) visitDfs(dep);
      }
      postOrder.push(u);
    };
    for (const tid of finalTargets) visitDfs(tid);

    for (const tid of postOrder) {
      const doc = pendingDocs.get(tid);
      if (!doc) continue;
      let versionChanged = false;
      const nextBasis = (Array.isArray(doc.meta?.basis) ? doc.meta.basis : []).map((b) => {
        if (b && typeof b === 'object' && (b.space || 'main') === 'main' && b.id && b.id !== tid && finalTargets.has(b.id) && !hasExactSpanRef(b)) {
          if (isCyclicEdge(tid, b.id)) {
            if (b.version !== undefined) {
              versionChanged = true;
              const { version: _drop, ...bRest } = b;
              return bRest;
            }
            return b;
          }
          const fv = targetFinalVersions.get(b.id);
          if (fv && b.version !== fv) {
            versionChanged = true;
            return { ...b, version: fv };
          }
        }
        return b;
      });
      const nextRelations = (Array.isArray(doc.meta?.relations) ? doc.meta.relations : []).map((rel) => {
        if (rel && rel.targetVersion !== undefined && rel.target && rel.target !== tid && finalTargets.has(rel.target)) {
          if (isCyclicEdge(tid, rel.target)) {
            versionChanged = true;
            const { targetVersion: _dropTv, ...rRest } = rel;
            return rRest;
          }
          const fv = targetFinalVersions.get(rel.target);
          if (fv && rel.targetVersion !== fv) {
            versionChanged = true;
            return { ...rel, targetVersion: fv };
          }
        }
        return rel;
      });
      const nextClaims = (Array.isArray(doc.claims) ? doc.claims : []).map((c) => {
        if (!c || !Array.isArray(c.evidenceRefs) || c.evidenceRefs.length === 0) return c;
        let cChanged = false;
        const nextRefs = c.evidenceRefs.map((ref) => {
          if (ref && typeof ref === 'object' && ref.space === 'main' && ref.id && ref.id !== tid && finalTargets.has(ref.id) && !hasExactSpanRef(ref)) {
            if (isCyclicEdge(tid, ref.id)) {
              if (ref.version !== undefined) {
                cChanged = true;
                const { version: _dropRv, ...refRest } = ref;
                return refRest;
              }
              return ref;
            }
            const fv = targetFinalVersions.get(ref.id);
            if (fv && ref.version !== fv) {
              cChanged = true;
              return { ...ref, version: fv };
            }
          }
          return ref;
        });
        if (cChanged) {
          versionChanged = true;
          const { claimVersion: _dropVer, ...rest } = c;
          return { ...rest, evidenceRefs: nextRefs };
        }
        return c;
      });
      if (versionChanged) {
        doc.meta = normalizeSingleTrackMeta({ ...doc.meta, basis: dedupBasis(nextBasis), relations: dedupRelations(nextRelations) }, { id: tid });
        doc.claims = nextClaims;
        const rendered = renderCanonicalMarkdown(doc.meta, doc.body, { claims: doc.claims });
        targetFinalVersions.set(tid, rendered.version);
        renderedPending.set(tid, { rendered, doc });
      }
    }
  }

  // Pass 2a: All other pendingDocs (create, revise, patch_revise, patch_meta, link_relations)
  for (const [id, doc] of pendingDocs.entries()) {
    if (renderedPending.has(id)) continue;
    if (redirectMap.size > 0) {
      const rw = rewriteDocReferences({ id, meta: doc.meta, claims: doc.claims, redirectMap, targetFinalVersions, sourceOrigVersions });
      if (rw.changed) {
        doc.meta = applyRedirectMetadata(doc.meta, rw, { id, isUntouchedReferrer: false, origVersion: doc.origVersion, reqId, nowIso });
        doc.claims = rw.claims;
      }
    }
    const rendered = renderCanonicalMarkdown(doc.meta, doc.body, { claims: doc.claims });
    renderedPending.set(id, { rendered, doc });
  }

  // Pass 2b: Untouched active published vault referrers in indexDb (single unified scan & write)
  const untouchedRedirects = [];
  if (redirectMap.size > 0) {
    const mergedSrcIds = [...redirectMap.keys()];
    const placeholders = mergedSrcIds.map(() => '?').join(',');
    const refCandidateIds = new Set();
    const edgeRefs = indexDb.prepare(`
      SELECT DISTINCT g.from_id
      FROM graph_edges g
      JOIN entries e ON e.space = g.space AND e.id = g.from_id AND e.version = g.from_version
      WHERE g.space = 'main' AND e.lifecycle = 'active' AND e.publication = 'published'
        AND g.to_id IN (${placeholders})
    `).all(...mergedSrcIds).map((r) => r.from_id);
    for (const rid of edgeRefs) refCandidateIds.add(rid);

    const allActive = indexDb.prepare(
      "SELECT id, memberships_json, basis_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'",
    ).all();
    for (const r of allActive) {
      const mems = parseJson(r.memberships_json, []);
      const bs = parseJson(r.basis_json, []);
      const hitsMem = mems.some((m) => redirectMap.has(String(m?.id ?? m ?? '').trim()));
      const hitsBasis = bs.some((b) => {
        const norm = normalizeEvidenceRef(b);
        const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
        return (norm?.space || (typeof b === 'object' ? (b?.space || 'main') : null)) === 'main' && rawId && redirectMap.has(rawId);
      });
      if (hitsMem || hitsBasis) refCandidateIds.add(r.id);
    }

    const activeClaimRows = indexDb.prepare(`
      SELECT ec.entry_id, ec.evidence_refs_json
      FROM entry_claims ec
      JOIN entries e ON e.space = ec.space AND e.id = ec.entry_id AND e.version = ec.entry_version
      WHERE ec.space = 'main' AND e.lifecycle = 'active' AND e.publication = 'published'
    `).all();
    for (const cr of activeClaimRows) {
      const refs = parseJson(cr.evidence_refs_json, []);
      if (refs.some((rawRef) => {
        const norm = normalizeEvidenceRef(rawRef);
        const rawId = norm?.id ? String(norm.id).split('@')[0].trim() : '';
        return norm?.space === 'main' && rawId && redirectMap.has(rawId);
      })) {
        refCandidateIds.add(cr.entry_id);
      }
    }

    for (const refId of refCandidateIds) {
      if (!refId || deletedEntries.has(refId) || pendingDocs.has(refId)) continue;
      const refLoaded = loadCanonicalEntryForUpdate({ root, indexDb, id: refId, host, runtimeDir });
      if (!refLoaded.row || refLoaded.row.lifecycle !== 'active' || refLoaded.row.publication !== 'published') continue;
      const rw = rewriteDocReferences({ id: refId, meta: refLoaded.meta, claims: refLoaded.claims, redirectMap, targetFinalVersions, sourceOrigVersions });
      if (!rw.changed) continue;
      const refMeta = applyRedirectMetadata(refLoaded.meta, rw, { id: refId, isUntouchedReferrer: true, origVersion: refLoaded.row.version, reqId, nowIso });
      const refRendered = renderCanonicalMarkdown(refMeta, refLoaded.body, { claims: rw.claims });
      untouchedRedirects.push({ id: refId, version: refRendered.version, content: refRendered.content, expectedVersion: refLoaded.row.version });
    }
  }

  const snapshotOps = [];
  const expectedVersions = {};
  const expectedAbsentIds = [];
  const recheckTriggers = [];
  const committedVersions = {};
  const deletedIds = [...deletedEntries.keys()];
  for (const { rendered, doc } of renderedPending.values()) {
    snapshotOps.push({ kind: 'verified', id: doc.id, content: rendered.content });
    committedVersions[doc.id] = rendered.version;
    Object.assign(expectedVersions, doc.expectedVersions);
    if (doc.isNew) expectedAbsentIds.push(doc.id);
    for (const rt of doc.recheckTriggers) {
      recheckTriggers.push({ ...rt, nextVersion: rendered.version });
    }
  }
  for (const [delId, delInfo] of deletedEntries.entries()) {
    snapshotOps.push({ kind: 'delete_verified', id: delId });
    Object.assign(expectedVersions, delInfo.expectedVersions);
    delete aliasUpdates[delId];
  }
  for (const u of untouchedRedirects) {
    snapshotOps.push({ kind: 'verified', id: u.id, content: u.content });
    committedVersions[u.id] = u.version;
    expectedVersions[u.id] = u.expectedVersion;
  }

  return { renderedPending, untouchedRedirects, snapshotOps, expectedVersions, expectedAbsentIds, recheckTriggers, committedVersions, deletedIds };
}
