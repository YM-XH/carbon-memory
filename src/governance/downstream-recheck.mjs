// Downstream Premise Recheck Queue (v0.16 §6.6, T17)
// Persists durable premise-recheck queues in stateDb.runtime_kv (`recheck_queue:<originCommitId>`).
// Distinguishes premise_dependency vs raw_observation vs background_reference; stops on independent basis
// or raw observations; cycle-safe deduplication by (targetId, targetVersion); survives restarts cleanly.

import { getDeviceId, sha256Canonical } from '../core/constants.mjs';
import { computeEventId } from '../domain/observations.mjs';
import { commitSnapshot } from '../domain/snapshot-committer.mjs';
import { materializeIndex } from '../domain/materializer.mjs';

const RECHECK_PREFIX = 'recheck_queue:';
const PREMISE_REL_TYPES = new Set(['depends_on', 'supported_by', 'extends']);
const BACKGROUND_REL_TYPES = new Set(['related_to', 'applicable_to']);
const VALID_RECHECK_OUTCOMES = new Set([
  'independent_basis_exists',
  'raw_observation_preserved',
  'insufficient_evidence',
  'narrowed_or_revised',
  'escalated',
]);

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function isRawExperimentalObservation(row) {
  if (!row) return false;
  if (row.knowledge_kind === 'benchmark') return true;
  if (row.mem_type === 'experience') {
    const basis = parseJson(row.basis_json, []);
    if (Array.isArray(basis) && basis.some((b) => b?.space === 'corpus' || b?.space === 'experiment')) {
      return true;
    }
  }
  return false;
}

// Classify direct dependents of `sourceId` into premise dependents, raw observations & background references.
export function findDirectPremiseDependents(indexDb, sourceId) {
  const premiseDependents = [];
  const rawObservations = [];
  const backgroundReferences = [];
  if (!indexDb || !sourceId) {
    return { premiseDependents, rawObservations, backgroundReferences };
  }

  const seenIds = new Map(); // id -> strongest rel class

  // 1. Incoming graph_edges pointing TO sourceId
  let edges = [];
  try {
    edges = indexDb.prepare(`
      SELECT from_id, from_version, rel_type, reason
      FROM graph_edges
      WHERE space = 'main' AND to_id = ?
    `).all(sourceId);
  } catch {}

  for (const e of edges) {
    if (!e?.from_id || e.from_id === sourceId) continue;
    if (PREMISE_REL_TYPES.has(e.rel_type)) {
      seenIds.set(e.from_id, e.rel_type);
    } else if (BACKGROUND_REL_TYPES.has(e.rel_type)) {
      if (!seenIds.has(e.from_id)) seenIds.set(e.from_id, `bg:${e.rel_type}`);
    }
  }

  // 2. Active entries whose basis_json references { space: 'main', id: sourceId }
  let activeRows = [];
  try {
    activeRows = indexDb.prepare(`
      SELECT id, version, title, form, mem_type, knowledge_kind, basis_json, lifecycle, publication
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
    `).all();
  } catch {}
  const rowById = new Map(activeRows.map((r) => [r.id, r]));

  for (const r of activeRows) {
    if (r.id === sourceId) continue;
    const basis = parseJson(r.basis_json, []);
    if (Array.isArray(basis) && basis.some((b) => (b?.space || 'main') === 'main' && b?.id === sourceId)) {
      if (!seenIds.has(r.id) || String(seenIds.get(r.id)).startsWith('bg:')) {
        seenIds.set(r.id, 'basis');
      }
    }
  }

  for (const [depId, relKind] of seenIds.entries()) {
    const row = rowById.get(depId);
    if (!row) continue;
    if (String(relKind).startsWith('bg:')) {
      backgroundReferences.push({
        targetId: row.id,
        targetVersion: row.version,
        title: row.title,
        relationType: relKind.slice(3),
        relationClass: 'background_reference',
      });
      continue;
    }
    if (isRawExperimentalObservation(row)) {
      rawObservations.push({
        targetId: row.id,
        targetVersion: row.version,
        title: row.title,
        relationType: relKind,
        relationClass: 'raw_observation',
        preserveRawObservation: true,
      });
      continue;
    }
    premiseDependents.push({
      targetId: row.id,
      targetVersion: row.version,
      title: row.title,
      relationType: relKind,
      relationClass: 'premise_dependency',
    });
  }

  return { premiseDependents, rawObservations, backgroundReferences };
}

function kvKeyOf(queueId) {
  return `${RECHECK_PREFIX}${queueId}`;
}

function makeVisitKey(targetId, targetVersion) {
  return `${targetId}\0${targetVersion || ''}`;
}

export function loadDownstreamRecheckQueue(stateDb, queueId) {
  if (!stateDb || !queueId) return null;
  const row = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(kvKeyOf(queueId));
  return parseJson(row?.value_json, null);
}

export function listPendingRecheckQueues(stateDb) {
  if (!stateDb) return [];
  try {
    const rows = stateDb.prepare('SELECT key, value_json FROM runtime_kv WHERE key LIKE ? ORDER BY updated_at ASC')
      .all(`${RECHECK_PREFIX}%`);
    return rows
      .map((r) => parseJson(r.value_json, null))
      .filter((q) => q && Array.isArray(q.pending) && q.pending.length > 0);
  } catch {
    return [];
  }
}

function saveQueue(stateDb, queue, now = Date.now()) {
  queue.updatedAt = now;
  stateDb.prepare(`
    INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at)
    VALUES (?, ?, ?)
  `).run(kvKeyOf(queue.queueId), JSON.stringify(queue), now);
}

export function enqueueDownstreamRecheck(
  stateDb,
  indexDb,
  {
    originCommitId,
    sourceId,
    prevVersion = null,
    nextVersion = null,
    affectedClaims = [],
    affectedConditions = null,
    now = Date.now(),
  } = {},
) {
  if (!stateDb || stateDb._isReadOnly || !indexDb || !originCommitId || !sourceId) {
    return { queued: false, queueId: null, initialPendingCount: 0, rawObservationsPreserved: [] };
  }
  const queueId = `${originCommitId}:${sourceId}`;
  const existing = loadDownstreamRecheckQueue(stateDb, queueId);
  const { premiseDependents, rawObservations, backgroundReferences } = findDirectPremiseDependents(indexDb, sourceId);

  const visitedSet = new Set(existing?.visited ?? []);
  // Seed root source as already visited so cyclic paths back to root stop immediately!
  visitedSet.add(makeVisitKey(sourceId, prevVersion));
  visitedSet.add(makeVisitKey(sourceId, nextVersion));

  const pending = [...(existing?.pending ?? [])];
  const queuedKeys = new Set(pending.map((p) => makeVisitKey(p.targetId, p.targetVersion)));
  let added = 0;

  for (const dep of premiseDependents) {
    const vk = makeVisitKey(dep.targetId, dep.targetVersion);
    if (visitedSet.has(vk) || queuedKeys.has(vk)) continue;
    queuedKeys.add(vk);
    pending.push({
      targetId: dep.targetId,
      targetVersion: dep.targetVersion,
      title: dep.title,
      parentId: sourceId,
      relationType: dep.relationType,
      depth: 1,
      affectedClaims,
      affectedConditions,
    });
    added++;
  }

  const queue = {
    queueId,
    originCommitId,
    rootSourceId: sourceId,
    prevVersion,
    nextVersion,
    affectedClaims,
    affectedConditions,
    pending,
    completed: existing?.completed ?? [],
    visited: [...visitedSet],
    escalated: existing?.escalated ?? [],
    stoppedAt: existing?.stoppedAt ?? [],
    rawObservationsPreserved: rawObservations.map((r) => ({ targetId: r.targetId, targetVersion: r.targetVersion, title: r.title })),
    backgroundSkipped: backgroundReferences.map((b) => ({ targetId: b.targetId, relationType: b.relationType })),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  saveQueue(stateDb, queue, now);
  return {
    queued: added > 0 || rawObservations.length > 0,
    queueId,
    initialPendingCount: pending.length,
    addedCount: added,
    rawObservationsPreserved: queue.rawObservationsPreserved,
  };
}

// Process ONE pending item atomically (leaves item in pending until evaluatorFn returns & state persists).
export async function processDownstreamRecheckStep(
  stateDb,
  indexDb,
  { queueId, evaluatorFn, now = Date.now() } = {},
) {
  if (!stateDb || stateDb._isReadOnly || !queueId) {
    return { done: true, item: null, outcome: 'none', remainingCount: 0, visitedCount: 0, stoppedAt: [], escalated: [] };
  }
  const queue = loadDownstreamRecheckQueue(stateDb, queueId);
  if (!queue || !Array.isArray(queue.pending) || queue.pending.length === 0) {
    return {
      done: true,
      item: null,
      outcome: 'empty',
      remainingCount: 0,
      visitedCount: queue?.visited?.length ?? 0,
      stoppedAt: queue?.stoppedAt ?? [],
      escalated: queue?.escalated ?? [],
    };
  }

  const item = queue.pending[0];
  const vk = makeVisitKey(item.targetId, item.targetVersion);
  const visitedSet = new Set(queue.visited ?? []);
  if (visitedSet.has(vk)) {
    // Already visited (cycle or duplicate) -> pop safely without re-evaluating
    queue.pending.shift();
    queue.stoppedAt.push({ targetId: item.targetId, targetVersion: item.targetVersion, reason: 'cycle_or_duplicate_skipped' });
    saveQueue(stateDb, queue, now);
    return {
      done: queue.pending.length === 0,
      item,
      outcome: 'cycle_or_duplicate_skipped',
      remainingCount: queue.pending.length,
      visitedCount: visitedSet.size,
      stoppedAt: queue.stoppedAt,
      escalated: queue.escalated,
    };
  }

  // R4: Never silently pop & drop unevaluated dependents!
  if (typeof evaluatorFn !== 'function') {
    return {
      done: false,
      deferred: true,
      item,
      outcome: 'deferred_no_evaluator',
      remainingCount: queue.pending.length,
      visitedCount: visitedSet.size,
      stoppedAt: queue.stoppedAt,
      escalated: queue.escalated,
    };
  }
  const evalRes = await evaluatorFn(item, queue);
  const outcome = evalRes?.outcome || '';
  if (!VALID_RECHECK_OUTCOMES.has(outcome)) {
    return {
      done: false,
      deferred: true,
      item,
      outcome: 'deferred_invalid_outcome',
      attemptedOutcome: outcome || null,
      remainingCount: queue.pending.length,
      visitedCount: visitedSet.size,
      stoppedAt: queue.stoppedAt,
      escalated: queue.escalated,
    };
  }
  if (outcome === 'escalated') {
    const escId = evalRes?.escalationId ?? null;
    const existsInDb = Boolean(
      escId && indexDb?.prepare('SELECT 1 FROM review_cases WHERE review_id = ?').get(escId),
    );
    if (!escId || (indexDb && !existsInDb)) {
      return {
        done: false,
        deferred: true,
        item,
        outcome: 'deferred_missing_escalation_case',
        remainingCount: queue.pending.length,
        visitedCount: visitedSet.size,
        stoppedAt: queue.stoppedAt,
        escalated: queue.escalated,
      };
    }
  }

  // Pop item & persist atomically AFTER evaluator finishes so crashes resume cleanly!
  queue.pending.shift();
  visitedSet.add(vk);
  const propagatedTo = [];

  if (outcome === 'independent_basis_exists' || outcome === 'raw_observation_preserved' || outcome === 'insufficient_evidence') {
    queue.stoppedAt.push({
      targetId: item.targetId,
      targetVersion: item.targetVersion,
      reason: outcome,
      ...(evalRes?.note ? { note: String(evalRes.note).slice(0, 400) } : {}),
    });
  } else if (outcome === 'escalated') {
    queue.escalated.push({
      targetId: item.targetId,
      targetVersion: item.targetVersion,
      escalationId: evalRes?.escalationId ?? null,
      reason: evalRes?.note ?? 'escalated_for_final_learning',
    });
  } else if (outcome === 'narrowed_or_revised') {
    const { premiseDependents, rawObservations } = findDirectPremiseDependents(indexDb, item.targetId);
    const queuedKeys = new Set(queue.pending.map((p) => makeVisitKey(p.targetId, p.targetVersion)));
    for (const dep of premiseDependents) {
      const dKey = makeVisitKey(dep.targetId, dep.targetVersion);
      if (visitedSet.has(dKey) || queuedKeys.has(dKey)) continue;
      queuedKeys.add(dKey);
      queue.pending.push({
        targetId: dep.targetId,
        targetVersion: dep.targetVersion,
        title: dep.title,
        parentId: item.targetId,
        relationType: dep.relationType,
        depth: (item.depth ?? 1) + 1,
        affectedClaims: evalRes?.affectedClaims ?? item.affectedClaims ?? [],
        affectedConditions: evalRes?.affectedConditions ?? item.affectedConditions ?? null,
      });
      propagatedTo.push(dep.targetId);
    }
    for (const ro of rawObservations) {
      if (!queue.rawObservationsPreserved.some((x) => x.targetId === ro.targetId)) {
        queue.rawObservationsPreserved.push({ targetId: ro.targetId, targetVersion: ro.targetVersion, title: ro.title });
      }
    }
  }

  queue.visited = [...visitedSet];
  queue.completed.push({
    targetId: item.targetId,
    targetVersion: item.targetVersion,
    parentId: item.parentId,
    outcome,
    propagatedTo,
    processedAt: now,
  });

  saveQueue(stateDb, queue, now);
  return {
    done: queue.pending.length === 0,
    item,
    outcome,
    propagatedTo,
    remainingCount: queue.pending.length,
    visitedCount: queue.visited.length,
    stoppedAt: queue.stoppedAt,
    escalated: queue.escalated,
  };
}

// Drain pending downstream recheck queues inside background executor (R4).
// - When evaluatorFn is provided, executes it (only popping items with a valid terminal/escalation outcome).
// - When no evaluatorFn is provided AND `root` is passed, creates a durable, index-rebuild-safe `review_cases`
//   escalation (`downstream_recheck`, status='pending_final') via commitSnapshot + materializeIndex.
// - When neither evaluatorFn nor root is available, leaves items safely in `pending` (NEVER silently drops them!).
export async function drainPendingDownstreamRechecks({
  root = null,
  stateDb,
  indexDb,
  evaluatorFn = null,
  maxSteps = 20,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  if (!stateDb || stateDb._isReadOnly || !indexDb) {
    return { ok: true, queuesChecked: 0, stepsProcessed: 0, remainingQueues: 0, errors: [] };
  }
  const queues = listPendingRecheckQueues(stateDb);
  if (typeof evaluatorFn !== 'function' && !root) {
    return {
      ok: true,
      deferred: true,
      reason: 'evaluator_or_root_required',
      queuesChecked: queues.length,
      stepsProcessed: 0,
      remainingQueues: queues.length,
      errors: [],
    };
  }
  const deviceId = getDeviceId(host);
  const effEval = typeof evaluatorFn === 'function'
    ? evaluatorFn
    : async (item, queue) => {
        const reviewId = `rc-recheck-${sha256Canonical([queue.originCommitId, item.targetId, item.targetVersion]).slice(0, 12)}`;
        const existingCase = indexDb.prepare('SELECT review_id FROM review_cases WHERE review_id = ?').get(reviewId);
        if (!existingCase) {
          const evidenceText = `Downstream premise recheck queued after '${item.parentId}' changed (${queue.prevVersion ?? 'unknown'} -> ${queue.nextVersion ?? 'unknown'}); relation='${item.relationType}'.`;
          const sources = [{ space: 'main', id: item.parentId, version: queue.nextVersion ?? null }];
          const signature = sha256Canonical({ kind: 'escalation', reviewId, id: item.targetId, version: item.targetVersion, sources, evidenceText });
          const eventId = computeEventId({ deviceId, feedbackId: reviewId, parentEventIds: [], signature, observedAt: now });
          commitSnapshot({
            root,
            stateDb,
            requestId: `recheck-esc:${reviewId}`,
            taskId: `recheck:${queue.queueId}`,
            txKind: 'downstream_recheck',
            operations: [],
            companionEvents: [{
              schema: 'ym-ledger-event-v1',
              kind: 'escalation',
              eventId,
              feedbackId: reviewId,
              parentEventIds: [],
              feedbackRevision: 1,
              boundCommitId: null,
              deviceId,
              reviewId,
              escalationId: reviewId,
              requestId: `recheck-esc:${reviewId}`,
              taskId: `recheck:${queue.queueId}`,
              id: item.targetId,
              existingVersion: item.targetVersion,
              targetIds: [item.targetId],
              existingVersions: { [item.targetId]: item.targetVersion },
              escalationKind: 'downstream_recheck',
              flagType: 'downstream_recheck',
              evidence: evidenceText,
              impactSummary: evidenceText,
              direction: 'final_learning',
              sources,
              sourceIds: [item.parentId],
              proposedOps: [],
              dependencyImpact: { parentId: item.parentId, relationType: item.relationType, affectedClaims: item.affectedClaims ?? [] },
              status: 'pending_final',
              caseVersion: 1,
              createdAt: now,
              signature,
              observedAt: now,
            }],
            host,
            runtimeDir,
            now,
          });
          materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
        }
        return {
          outcome: 'escalated',
          escalationId: reviewId,
          note: `downstream_recheck_escalated_from:${item.parentId}`,
        };
      };
  let stepsProcessed = 0;
  let deferredCount = 0;
  const errors = [];
  for (const q of queues) {
    while (stepsProcessed < maxSteps) {
      try {
        const step = await processDownstreamRecheckStep(stateDb, indexDb, {
          queueId: q.queueId,
          evaluatorFn: effEval,
          now,
        });
        if (step.deferred) {
          deferredCount++;
          break;
        }
        if (step.item) stepsProcessed++;
        if (step.done) break;
      } catch (err) {
        errors.push({ queueId: q.queueId, error: err?.message ?? String(err) });
        break;
      }
    }
    if (stepsProcessed >= maxSteps) break;
  }
  const remainingQueues = listPendingRecheckQueues(stateDb).length;
  return {
    ok: errors.length === 0,
    ...(deferredCount > 0 ? { deferred: true, deferredCount } : {}),
    queuesChecked: queues.length,
    stepsProcessed,
    remainingQueues,
    errors,
  };
}
