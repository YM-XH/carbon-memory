import { getDeviceId, sha256Canonical } from '../../core/constants.mjs';
import { renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { computeEventId } from '../../domain/observations.mjs';
import { applyDependencyClosureDowngrade } from '../basis-guard.mjs';

// Rule 8b cascade downgrade, canonical Markdown rendering, snapshot ops construction,
// durable review_flags / escalations ledger events, and per-target receipt results.
export function buildCascadeSnapshotAndLedger({
  plannedNodes,
  reinforcedNodes,
  stagedDraftPlans,
  draftResolutions,
  reviewFlags,
  escalations,
  lockedTargets,
  targetResultMap,
  deliveredRefs,
  indexDb,
  host,
  requestId,
  taskId,
  now,
}) {
  // Rule 8b: Connected dependency subgraph cascade downgrade!
  const { nodes: finalNodes, cascaded } = applyDependencyClosureDowngrade(plannedNodes);

  // Render canonical Markdown AFTER dependency closure downgrade so `DEPENDENCY_DOWNGRADED:<id>` & `MODEL_REQUESTED_DRAFT` persist in frontmatter!
  for (const node of finalNodes) {
    if (node.action === 'discard') continue;
    if (node.targetPublication === 'candidate' && (!Array.isArray(node.holdReasons) || node.holdReasons.length === 0)) {
      node.holdReasons = ['MODEL_REQUESTED_DRAFT'];
    }
    if (Array.isArray(node.holdReasons) && node.holdReasons.length > 0) {
      node.meta.holdReasons = [...new Set(node.holdReasons)];
    }
    const rendered = renderCanonicalMarkdown(node.meta, node.proposedContent, { claims: node.normalizedClaims });
    node.version = rendered.version;
    node.content = rendered.content;
  }

  // Build snapshot operations
  const snapshotOps = [];
  for (const node of finalNodes) {
    if (node.action === 'discard') {
      if (node.discardPublication === 'published') {
        snapshotOps.push({ kind: 'delete_verified', id: node.id });
      } else {
        snapshotOps.push({ kind: 'delete_candidate', id: node.id });
      }
    } else if (node.targetPublication === 'published') {
      snapshotOps.push({ kind: 'verified', id: node.id, content: node.content });
      snapshotOps.push({ kind: 'delete_candidate', id: node.id });
    } else {
      snapshotOps.push({ kind: 'candidate', id: node.id, content: node.content });
    }
  }

  // Build durable ledger events for review_flags (deduplicated by (id, flag_type) for status='open'!)
  const deviceId = getDeviceId(host);
  const preparedReviewEvents = [];
  const seenReviewKeys = new Set();
  for (let rIdx = 0; rIdx < reviewFlags.length; rIdx++) {
    const rf = reviewFlags[rIdx];
    const resolved = deliveredRefs.get(rf.targetRef);
    const targetId = resolved?.id ?? rf.targetRef;
    if (!targetId) continue;
    const revKey = `${targetId}::${rf.flagType}`;
    if (seenReviewKeys.has(revKey)) continue;
    if (indexDb) {
      const existingOpen = indexDb
        .prepare("SELECT review_id FROM review_cases WHERE id = ? AND flag_type = ? AND status = 'open' LIMIT 1")
        .get(targetId, rf.flagType);
      if (existingOpen) continue;
    }
    seenReviewKeys.add(revKey);
    let existingVersion = resolved?.version ?? '';
    if (!existingVersion && indexDb) {
      const row = indexDb
        .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
        .get(targetId);
      existingVersion = row?.version ?? '';
    }
    const reviewId = `rev-${sha256Canonical([requestId, rIdx, targetId, rf.flagType]).slice(0, 16)}`;
    const direction = String(rf.direction ?? '').trim() || String(rf.flagType || 'review');
    const evidence = String(rf.evidence ?? '');
    const sources = Array.isArray(rf.sourceIds) ? rf.sourceIds : [];
    const signature = sha256Canonical({
      kind: 'review',
      reviewId,
      id: targetId,
      existingVersion,
      flagType: rf.flagType,
      direction,
      evidence,
      sources,
    });
    const eventId = computeEventId({
      deviceId,
      feedbackId: reviewId,
      parentEventIds: [],
      signature,
      observedAt: now,
    });
    preparedReviewEvents.push({
      schema: 'ym-ledger-event-v1',
      kind: 'review',
      eventId,
      feedbackId: reviewId,
      parentEventIds: [],
      feedbackRevision: 1,
      boundCommitId: null,
      deviceId,
      reviewId,
      requestId,
      taskId,
      id: targetId,
      existingVersion,
      claimId: rf.claimId ?? '',
      claimVersion: rf.claimVersion ?? null,
      flagType: rf.flagType,
      evidence,
      direction,
      sources,
      status: 'open',
      createdAt: now,
      signature,
      observedAt: now,
    });
  }

  // Build durable ledger events for v0.16 escalations (status='pending_final')
  const preparedEscalationEvents = [];
  for (let eIdx = 0; eIdx < escalations.length; eIdx++) {
    const esc = escalations[eIdx];
    if (!esc || typeof esc !== 'object') continue;
    const targetIds = Array.isArray(esc.targetIds)
      ? [...new Set(esc.targetIds.map((t) => String(t ?? '').trim()).filter(Boolean))]
      : (esc.targetId ? [String(esc.targetId)] : []);
    const existingVersions = {};
    if (indexDb) {
      for (const tid of targetIds) {
        const row = indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
          .get(tid);
        if (row?.version) existingVersions[tid] = row.version;
      }
    }
    const escKind = esc.kind ?? esc.escalationKind ?? 'major_modification';
    const escalationId = esc.escalationId
      ? String(esc.escalationId)
      : `esc-${sha256Canonical([requestId, eIdx, escKind, targetIds]).slice(0, 16)}`;
    const sourceIds = Array.isArray(esc.sourceIds) ? esc.sourceIds : [];
    const resolvedSources = sourceIds.map((s) => {
      if (s && typeof s === 'object' && s.id) return s;
      const bound = typeof s === 'string' ? deliveredRefs.get(s) : null;
      if (bound?.id) {
        return { space: bound.space ?? 'corpus', id: bound.id, version: bound.version ?? null };
      }
      return s;
    });
    const impactSummary = String(esc.impactSummary ?? esc.evidence ?? '').trim();
    const proposedOps = Array.isArray(esc.proposedOps) ? esc.proposedOps : [];
    const dependencyImpact = esc.dependencyImpact && typeof esc.dependencyImpact === 'object' ? esc.dependencyImpact : {};
    const signature = sha256Canonical({
      kind: 'escalation',
      escalationId,
      escKind,
      targetIds,
      existingVersions,
      sourceIds,
      resolvedSources,
      impactSummary,
      proposedOps,
    });
    const eventId = computeEventId({
      deviceId,
      feedbackId: escalationId,
      parentEventIds: [],
      signature,
      observedAt: now,
    });
    preparedEscalationEvents.push({
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId,
      feedbackId: escalationId,
      parentEventIds: [],
      feedbackRevision: 1,
      boundCommitId: null,
      deviceId,
      reviewId: escalationId,
      escalationId,
      requestId,
      taskId,
      id: targetIds[0] ?? null,
      existingVersion: targetIds[0] ? (existingVersions[targetIds[0]] ?? null) : null,
      targetIds,
      existingVersions,
      escalationKind: escKind,
      flagType: escKind,
      evidence: impactSummary,
      impactSummary,
      direction: 'final_learning',
      sources: resolvedSources,
      sourceIds,
      proposedOps,
      dependencyImpact,
      sixElements: esc.sixElements ?? null,
      status: 'pending_final',
      caseVersion: 1,
      createdAt: now,
      signature,
      observedAt: now,
    });
  }

  // Build per-target receipt results summary
  const escalationIdsBySourceRef = new Map();
  for (const ev of preparedEscalationEvents) {
    for (const sRef of ev.sourceIds ?? []) {
      if (!escalationIdsBySourceRef.has(sRef)) escalationIdsBySourceRef.set(sRef, []);
      escalationIdsBySourceRef.get(sRef).push(ev.escalationId);
    }
  }
  const perTargetResults = lockedTargets.map((t) => {
    const tr = targetResultMap.get(t.ref);
    const outcome = tr?.outcome ?? 'contributed';
    const matchesTarget = (refs) => (Array.isArray(refs) && refs.length > 0 ? refs.includes(t.ref) : lockedTargets.length === 1);
    const applied = outcome === 'contributed'
      ? [
          ...finalNodes
            .filter((n) => matchesTarget(n.sourceIds))
            .map((n) => ({ id: n.id, version: n.version ?? null, action: n.action ?? 'create' })),
          ...reinforcedNodes
            .filter((r) => matchesTarget(r.sourceIds))
            .map((r) => ({ id: r.id, version: r.version ?? null, action: 'reinforce' })),
          ...stagedDraftPlans
            .filter((d) => matchesTarget(d.sourceRefs))
            .map((d) => ({ id: d.draftId, version: null, action: 'stage_draft', publication: 'draft' })),
          ...draftResolutions
            .filter((dr) => dr.status === 'discarded' && matchesTarget(dr.sourceRefs))
            .flatMap((dr) => dr.draftIds.map((dId) => ({ id: dId, version: null, action: 'discard_draft', publication: 'draft' }))),
        ]
      : [];
    return {
      ref: t.ref,
      space: t.space ?? 'corpus',
      targetId: t.id,
      targetVersion: t.version ?? null,
      outcome,
      applied,
      escalationIds: escalationIdsBySourceRef.get(t.ref) ?? [],
    };
  });

  return {
    finalNodes,
    cascaded,
    snapshotOps,
    preparedReviewEvents,
    preparedEscalationEvents,
    perTargetResults,
  };
}
