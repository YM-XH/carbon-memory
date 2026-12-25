import crypto from 'node:crypto';
import { getDeviceId, sha256Canonical } from '../../core/constants.mjs';
import { normalizeClaims } from '../../domain/claims.mjs';
import { renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { materializeIndex } from '../../domain/materializer.mjs';
import { computeEventId } from '../../domain/observations.mjs';
import { commitSnapshot, recoverCommitFromJournal } from '../../domain/snapshot-committer.mjs';
import { isUserProtectedEntry, normalizeSingleTrackMeta } from '../../domain/types.mjs';
import { enqueueDownstreamRecheck } from '../../governance/downstream-recheck.mjs';
import {
  parseJson,
  VALID_ADJUDICATION_OUTCOMES,
  validateSixElements,
} from './constants.mjs';
import {
  finalizeFinalLearningEntry,
  loadActiveDomainIdSet,
  normalizeMembershipList,
} from './entry-finalize-gate.mjs';
import { verifyAdjudicationEvidence } from './evidence-materials.mjs';
import {
  loadCanonicalEntryForUpdate,
  loadEntryAndClaims,
  validateFinalLearningStructuralRedLines,
} from './premises.mjs';

// Unified Adjudication Settlement Path (used by automatic Final Learning, ym_final_learning_pack & Dashboard user ruling!)
export function adjudicateCases({
  root,
  stateDb,
  indexDb,
  requestId,
  runId = null,
  taskId = null,
  adjudications = [],
  operations = [],
  actor = 'final_learning',
  isUserRuling = false,
  recipientProfile = null,
  policy = null,
  deliveredEvidenceKeys = null,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const reqId = requestId || `adj-${now}-${crypto.randomBytes(4).toString('hex')}`;
  const payloadHash = sha256Canonical({ adjudications, operations, actor, isUserRuling });

  // 1. Idempotency check in learning_receipts AND tx_journal crash recovery (§6.4 / Audit #6)
  if (stateDb) {
    const existingRcpt = stateDb.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(reqId);
    if (existingRcpt) {
      if (existingRcpt.payload_hash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      return {
        ok: true,
        idempotentReplay: true,
        requestId: reqId,
        receiptId: existingRcpt.receipt_id,
        commitId: existingRcpt.commit_id,
        adjudications: parseJson(existingRcpt.results_json, []),
      };
    }

    let txRow = null;
    try {
      txRow = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(reqId);
    } catch {}
    if (txRow) {
      const plan = parseJson(txRow.plan_json, {});
      const summary = parseJson(txRow.summary_json, {});
      const storedHash = plan?.payloadHash ?? summary?.payloadHash ?? null;
      if (storedHash && storedHash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      if (txRow.phase !== 'COMMITTED') {
        try {
          recoverCommitFromJournal({ root, stateDb, requestId: reqId, expectedPayloadHash: payloadHash, host, runtimeDir, now });
          txRow = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(reqId);
        } catch {}
      }
      if (txRow?.phase === 'COMMITTED') {
        materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
        const rm = plan?.receiptMeta ?? summary?.receiptMeta ?? {};
        const recId = rm.receiptId ?? `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
        const savedResults = Array.isArray(rm.results) ? rm.results : [];
        stateDb.prepare(`
          INSERT OR IGNORE INTO learning_receipts (
            receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(recId, reqId, storedHash ?? payloadHash, rm.runId ?? runId, rm.taskId ?? taskId ?? 'final_learning', txRow.commit_id, JSON.stringify(savedResults), now);
        const recheckQueues = [];
        for (const rt of Array.isArray(rm.recheckTriggers) ? rm.recheckTriggers : []) {
          try {
            recheckQueues.push(enqueueDownstreamRecheck(stateDb, indexDb, {
              originCommitId: txRow.commit_id ?? reqId,
              ...rt,
              now,
            }));
          } catch {}
        }
        return {
          ok: true,
          idempotentReplay: true,
          recoveredFromJournal: true,
          requestId: reqId,
          receiptId: recId,
          commitId: txRow.commit_id,
          snapshotId: txRow.target_snapshot_id,
          adjudications: savedResults,
          recheckQueues,
        };
      }
    }
  }

  if (!Array.isArray(adjudications) || adjudications.length === 0) {
    return { ok: false, code: 'EMPTY_ADJUDICATIONS', message: 'adjudications must be a non-empty array.' };
  }

  const opsById = new Map();
  for (let i = 0; i < (operations ?? []).length; i++) {
    const op = operations[i];
    const key = String(op?.opId || `op-${i}`);
    opsById.set(key, { ...op, opId: key });
  }
  const usedOpIds = new Set();

  const snapshotOps = [];
  const expectedVersions = {};
  const expectedAbsentIds = [];
  const companionEvents = [];
  const summaryList = [];
  const recheckTriggers = [];
  const deviceId = getDeviceId(host);
  const nowIso = new Date(now).toISOString();

  for (const adj of adjudications) {
    const escalationId = String(adj?.escalationId ?? adj?.reviewId ?? '').trim();
    if (!escalationId) return { ok: false, code: 'MISSING_ESCALATION_ID' };

    const caseRow = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(escalationId);
    if (!caseRow) return { ok: false, code: 'CASE_NOT_FOUND', escalationId };

    if (caseRow.status === 'resolved' || caseRow.status === 'dismissed') {
      return { ok: false, code: 'CASE_ALREADY_RESOLVED', escalationId, status: caseRow.status };
    }
    if (!isUserRuling && caseRow.status === 'awaiting_user') {
      return { ok: false, code: 'AWAITING_USER_CANNOT_AUTO_CLOSE', escalationId };
    }

    // Check live target versions against frozen case existingVersions BEFORE caseVersion (more specific conflict reason!)
    const frozenVersions = {
      ...parseJson(caseRow.existing_versions_json, {}),
      ...(adj.existingVersions && typeof adj.existingVersions === 'object' ? adj.existingVersions : {}),
    };
    for (const [tid, frozenVer] of Object.entries(frozenVersions)) {
      if (!frozenVer) continue;
      const { row: liveRow } = loadEntryAndClaims(indexDb, tid);
      if (!liveRow || liveRow.version !== frozenVer) {
        return {
          ok: false,
          code: 'STALE_TARGET_VERSION',
          escalationId,
          entryId: tid,
          expectedVersion: frozenVer,
          actualVersion: liveRow?.version ?? null,
        };
      }
    }

    const liveCaseVer = Number(caseRow.case_version ?? 1);
    if (Number.isInteger(adj.caseVersion) && adj.caseVersion !== liveCaseVer) {
      return { ok: false, code: 'CASE_VERSION_CONFLICT', escalationId, expectedVersion: liveCaseVer, providedVersion: adj.caseVersion };
    }

    const outcome = String(adj.outcome ?? '').trim();
    if (!VALID_ADJUDICATION_OUTCOMES.has(outcome)) {
      return { ok: false, code: 'INVALID_ADJUDICATION_OUTCOME', escalationId, outcome };
    }
    const appliedOpIds = Array.isArray(adj.appliedOpIds) ? adj.appliedOpIds.map(String) : [];

    // Check duplicate op reuse across cases
    for (const opId of appliedOpIds) {
      if (!opsById.has(opId)) return { ok: false, code: 'UNKNOWN_ADJUDICATION_OP', escalationId, opId };
      if (usedOpIds.has(opId)) return { ok: false, code: 'DUPLICATE_ADJUDICATION_OP', escalationId, opId };
      usedOpIds.add(opId);
    }

    let nextStatus = 'resolved';
    let nextCaseVer = liveCaseVer + 1;
    let sixElements = null;
    const appliedVersions = {};

    if (outcome === 'uphold_original') {
      if (appliedOpIds.length > 0) {
        return { ok: false, code: 'UNEXPECTED_OPERATIONS_FOR_UPHOLD', escalationId };
      }
      // F02: User personally upholding original preserves ALL original metadata (including relations, memberships, basis, tags, claims)
      // while ONLY appending userMaintained protection & audit history! Final Learning does NOT add new protection.
      if (isUserRuling) {
        const targetIds = parseJson(caseRow.target_ids_json, []);
        const idsToProtect = targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []);
        for (const tid of idsToProtect) {
          const { row, claims, meta: origMeta, body: origBody } = loadCanonicalEntryForUpdate({
            root, indexDb, id: tid, host, runtimeDir,
          });
          if (!row) continue;
          const prevProv = origMeta.provenance ?? parseJson(row.provenance_json, {});
          const prevUm = prevProv?.userMaintained ?? {};
          const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
          const meta = normalizeSingleTrackMeta({
            ...origMeta,
            userMaintained: true,
            previous: row.version,
            baseVersion: row.version,
            provenance: {
              ...prevProv,
              userMaintained: {
                markedBy: prevUm.markedBy ?? 'user_ruling',
                markedAt: prevUm.markedAt ?? nowIso,
                directiveRef: prevUm.directiveRef ?? escalationId,
                originalExpression: prevUm.originalExpression || adj.evidenceSummary || row.title,
                history: [...prevHist, { at: nowIso, actor: 'user', action: 'upheld_ruling', escalationId, prevVersion: row.version }],
              },
            },
          }, { id: tid });
          const rendered = renderCanonicalMarkdown(meta, origBody, { claims });
          snapshotOps.push({ kind: 'verified', id: tid, content: rendered.content });
          appliedVersions[tid] = rendered.version;
        }
      }
    } else if (outcome === 'escalate_to_user') {
      if (appliedOpIds.length > 0) {
        return { ok: false, code: 'UNEXPECTED_OPERATIONS_FOR_ESCALATE', escalationId };
      }
      const sixCheck = validateSixElements(adj.sixElements);
      if (!sixCheck.ok) {
        return { ok: false, code: 'MISSING_SIX_ELEMENTS', escalationId, missing: sixCheck.missing };
      }
      sixElements = adj.sixElements;
      nextStatus = 'awaiting_user';
    } else {
      // 'narrow_conditions' | 'correct_objective' -> MUST supply non-empty appliedOpIds!
      if (appliedOpIds.length === 0) {
        return { ok: false, code: 'ADJUDICATION_MISSING_OPERATIONS', escalationId, outcome };
      }
      const authorizedTargetIds = new Set([
        ...parseJson(caseRow.target_ids_json, []),
        ...(caseRow.id ? [caseRow.id] : []),
      ].filter(Boolean));
      const allowedSet = Array.isArray(adj.allowedTargetIds) && adj.allowedTargetIds.length > 0
        ? new Set([...authorizedTargetIds].filter((x) => adj.allowedTargetIds.includes(x)))
        : authorizedTargetIds;
      const caseSources = parseJson(caseRow.sources_json, []);
      void caseSources;

      for (const opId of appliedOpIds) {
        const op = opsById.get(opId);
        const tid = String(op.id ?? caseRow.id ?? '').trim();
        if (!tid) return { ok: false, code: 'MISSING_OP_TARGET_ID', escalationId, opId };

        const { row: existingRow, claims: existingClaims } = loadEntryAndClaims(indexDb, tid);

        // Anti-spoofing create: NEVER allow create to overwrite an existing entry (Audit #2)!
        if (op.action === 'create') {
          if (existingRow) {
            return {
              ok: false,
              code: 'CREATE_TARGET_ALREADY_EXISTS',
              escalationId,
              entryId: tid,
              opId,
            };
          }
          expectedAbsentIds.push(tid);
        } else {
          // Hard per-case write-scope enforcement (blocks out-of-pack & cross-case writes!)
          if (!allowedSet.has(tid)) {
            return {
              ok: false,
              code: 'OP_TARGET_OUT_OF_CASE_SCOPE',
              escalationId,
              entryId: tid,
              opId,
              authorizedTargetIds: [...allowedSet],
            };
          }
          if (!existingRow) {
            return { ok: false, code: 'TARGET_NOT_FOUND', escalationId, entryId: tid, opId };
          }
          expectedVersions[tid] = existingRow.version;
          const redLine = validateFinalLearningStructuralRedLines({
            existingRow,
            existingClaims,
            proposedOp: op,
            isUserRuling,
          });
          if (!redLine.ok) {
            return {
              ok: false,
              code: 'PROTECTED_USER_INTENT_VIOLATION',
              escalationId,
              entryId: tid,
              opId,
              violations: redLine.violations,
            };
          }
        }

        // Substantive verified-evidence gate for non-user objective corrections / narrowings (R3):
        // Resolves EVERY cited source against real corpus_records / entries / observation_events, checks version, access & case relevance!
        if (!isUserRuling && (outcome === 'correct_objective' || outcome === 'narrow_conditions')) {
          const evCheck = verifyAdjudicationEvidence({
            op,
            adj,
            caseRow,
            existingRow,
            indexDb,
            stateDb,
            root,
            recipientProfile,
            policy,
            deliveredEvidenceKeys,
            host,
            runtimeDir,
          });
          if (!evCheck.ok) {
            return {
              ok: false,
              code: evCheck.code,
              escalationId,
              entryId: tid,
              opId,
              ...(evCheck.unresolvedRefs ? { unresolvedRefs: evCheck.unresolvedRefs } : {}),
            };
          }
        }

        if (op.action === 'discard') {
          snapshotOps.push({ kind: 'delete_verified', id: tid });
          appliedVersions[tid] = null;
          continue;
        }

        const prevProv = existingRow ? parseJson(existingRow.provenance_json, {}) : {};
        const prevUm = prevProv?.userMaintained ?? null;
        const keepProtected = Boolean(isUserRuling || isUserProtectedEntry(existingRow));
        const nextUm = keepProtected
          ? {
              markedBy: prevUm?.markedBy ?? (isUserRuling ? 'user_ruling' : 'user'),
              markedAt: prevUm?.markedAt ?? nowIso,
              directiveRef: prevUm?.directiveRef ?? escalationId,
              // ALWAYS preserve immutable originalExpression verbatim!
              originalExpression: prevUm?.originalExpression || op.originalExpression || existingRow?.title || tid,
              history: [
                ...(Array.isArray(prevUm?.history) ? prevUm.history : []),
                {
                  at: nowIso,
                  actor: isUserRuling ? 'user' : actor,
                  action: outcome,
                  escalationId,
                  prevVersion: existingRow?.version ?? null,
                },
              ],
            }
          : prevUm;

        const loadedOrig = existingRow
          ? loadCanonicalEntryForUpdate({ root, indexDb, id: tid, version: existingRow.version, host, runtimeDir })
          : { meta: {}, body: '' };
        const origMeta = loadedOrig.meta ?? {};
        const nextClaims = Array.isArray(op.claims)
          ? normalizeClaims(op.claims, existingRow?.verification ?? 'pending')
          : existingClaims;
        const adjBody = op.content ?? loadedOrig.body ?? existingRow?.body ?? '';
        const activeDomainSet = op.memberships !== undefined ? loadActiveDomainIdSet(indexDb) : null;
        const hadActiveDomains = Boolean(
          activeDomainSet && normalizeMembershipList(origMeta?.memberships).some((m) => activeDomainSet.has(m.id)),
        );
        const finalizedAdj = finalizeFinalLearningEntry({
          entryId: tid,
          metaInput: {
            ...origMeta,
            ...(op.form !== undefined ? { form: op.form } : {}),
            ...(op.type !== undefined ? { type: op.type } : {}),
            ...(op.cognitionKind !== undefined ? { cognitionKind: op.cognitionKind } : {}),
            ...(op.knowledgeKind !== undefined ? { knowledgeKind: op.knowledgeKind } : {}),
            ...(op.ruleKind !== undefined ? { ruleKind: op.ruleKind } : {}),
            ...(op.strength !== undefined ? { strength: op.strength } : {}),
            ...(op.principleScope !== undefined ? { principleScope: op.principleScope } : {}),
            title: op.title ?? origMeta.title ?? existingRow?.title ?? tid,
            purpose: op.purpose ?? origMeta.purpose ?? existingRow?.purpose ?? '',
            ...(op.tags !== undefined ? { tags: op.tags } : {}),
            ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
            ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
            ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
            ...(op.memberships !== undefined ? { memberships: op.memberships } : {}),
            ...(op.relations !== undefined ? { relations: op.relations } : {}),
            ...(op.basis !== undefined ? { basis: op.basis } : {}),
            ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
            ...(op.outcome !== undefined ? { outcome: op.outcome } : {}),
            ...(op.zone !== undefined ? { zone: op.zone } : {}),
            ...(op.track !== undefined ? { track: op.track } : {}),
            ...(op.projectStatus !== undefined ? { projectStatus: op.projectStatus } : {}),
            ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
            ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
            ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
            ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
            userMaintained: keepProtected,
            ...(op.selfKind !== undefined ? { selfKind: op.selfKind } : {}),
            ...(op.craftKind !== undefined ? { craftKind: op.craftKind } : {}),
            ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
            ...(op.falsifiedReason !== undefined ? { falsifiedReason: op.falsifiedReason } : {}),
            ...(op.historical !== undefined ? { historical: op.historical } : {}),
            previous: existingRow?.version ?? null,
            baseVersion: existingRow?.version ?? null,
            provenance: {
              ...prevProv,
              ...(op.provenance ?? {}),
              ...(nextUm ? { userMaintained: nextUm } : {}),
              adjudicatedBy: isUserRuling ? 'user' : actor,
              escalationId,
              requestId: reqId,
            },
          },
          body: adjBody,
          claims: nextClaims,
          indexDb,
          policy,
          existingPrivacy: existingRow ? (origMeta?.privacy ?? existingRow.privacy ?? 'private') : null,
          prevRefs: [
            ...(Array.isArray(origMeta?.basis) ? origMeta.basis : []),
            ...(Array.isArray(existingClaims) ? existingClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
          ],
          requestedPrivacy: op.privacy ?? null,
          isUserRuling,
          enforceKnowledgeGuards: true,
          rawOpMemberships: op.memberships,
          validateExplicitDomains: op.memberships !== undefined,
          hadActiveDomains,
          activeDomainSet,
        });
        if (!finalizedAdj.ok) return { ...finalizedAdj, escalationId, opId };

        const rendered = renderCanonicalMarkdown(finalizedAdj.meta, adjBody, { claims: nextClaims });
        snapshotOps.push({ kind: 'verified', id: tid, content: rendered.content });
        snapshotOps.push({ kind: 'delete_candidate', id: tid });
        appliedVersions[tid] = rendered.version;

        if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
          recheckTriggers.push({
            sourceId: tid,
            prevVersion: existingRow?.version ?? null,
            nextVersion: rendered.version,
            affectedClaims: op.invalidatesClaims ?? [],
          });
        }
      }
    }

    const evSig = sha256Canonical({ kind: 'adjudication', escalationId, outcome, nextStatus, nextCaseVer, appliedVersions, sixElements });
    const eventId = computeEventId({ deviceId, feedbackId: escalationId, parentEventIds: [], signature: evSig, observedAt: now });
    companionEvents.push({
      schema: 'ym-ledger-event-v1',
      kind: 'adjudication',
      eventId,
      feedbackId: escalationId,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: escalationId,
      escalationId,
      id: caseRow.id ?? '',
      existingVersion: caseRow.existing_version ?? '',
      status: nextStatus,
      caseVersion: nextCaseVer,
      adjudicationOutcome: outcome,
      adjudicatedBy: isUserRuling ? 'user' : actor,
      resolution: outcome,
      resolutionReason: String(adj.evidenceSummary ?? adj.reason ?? ''),
      resolvedVersion: Object.values(appliedVersions).find(Boolean) ?? null,
      sixElements,
      resolvedAt: nextStatus === 'resolved' ? now : null,
      signature: evSig,
      observedAt: now,
    });

    summaryList.push({
      escalationId,
      outcome,
      status: nextStatus,
      caseVersion: nextCaseVer,
      appliedOpIds,
      appliedVersions,
      ...(sixElements ? { sixElements } : {}),
    });
  }

  // Reject orphan ops not referenced by any adjudication
  for (const opId of opsById.keys()) {
    if (!usedOpIds.has(opId)) {
      return { ok: false, code: 'ORPHAN_ADJUDICATION_OP', opId };
    }
  }

  const receiptId = `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
  let commitResult;
  try {
    commitResult = commitSnapshot({
      root,
      stateDb,
      requestId: reqId,
      taskId,
      txKind: 'final_learning',
      operations: snapshotOps,
      companionEvents,
      expectedVersions,
      expectedAbsentIds,
      payloadHash,
      receiptMeta: { receiptId, runId, taskId, results: summaryList, recheckTriggers },
      host,
      runtimeDir,
      now,
    });
  } catch (err) {
    if (err?.code === 'VERSION_CONFLICT' || err?.code === 'EXPECTED_ABSENT_CONFLICT' || err?.code === 'STALE_TARGET_VERSION') {
      return { ok: false, code: err.code, message: err.message, requestId: reqId };
    }
    throw err;
  }
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });

  // Persist receipt atomically
  if (stateDb) {
    stateDb.prepare(`
      INSERT OR IGNORE INTO learning_receipts (
        receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receiptId, reqId, payloadHash, runId, taskId ?? 'final_learning', commitResult?.commitId ?? null, JSON.stringify(summaryList), now);
  }

  // Trigger §6.6 downstream recheck queues for any premise-breaking adjudications
  const recheckQueues = [];
  for (const rt of recheckTriggers) {
    recheckQueues.push(enqueueDownstreamRecheck(stateDb, indexDb, {
      originCommitId: commitResult?.commitId ?? reqId,
      ...rt,
      now,
    }));
  }

  return {
    ok: true,
    requestId: reqId,
    receiptId,
    commitId: commitResult?.commitId ?? null,
    snapshotId: commitResult?.snapshotId ?? null,
    adjudications: summaryList,
    committed: snapshotOps.filter((o) => o.kind === 'verified').map((o) => o.id),
    recheckQueues,
  };
}

export function groupCasesBySharedTargets(cases) {
  const n = cases.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const owner = new Map();
  for (let i = 0; i < n; i++) {
    for (const tid of cases[i].targetIds ?? []) {
      if (owner.has(tid)) union(owner.get(tid), i);
      else owner.set(tid, i);
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(cases[i]);
  }
  return [...groups.values()];
}

export function markCaseNeedsRematerialize({ root, stateDb, indexDb, caseRow, staleDetails, host, runtimeDir, now }) {
  const deviceId = getDeviceId(host);
  const nextCaseVer = Number(caseRow.case_version ?? 1) + 1;
  const targetIds = parseJson(caseRow.target_ids_json, []);
  const existingVersions = parseJson(caseRow.existing_versions_json, {});
  const evidenceNote = `${caseRow.evidence ?? ''}\n[needs_rematerialize] ${JSON.stringify(staleDetails)}`.trim();
  const sig = sha256Canonical({ kind: 'escalation', escalationId: caseRow.review_id, status: 'needs_rematerialize', nextCaseVer, staleDetails });
  const eventId = computeEventId({ deviceId, feedbackId: caseRow.review_id, parentEventIds: [], signature: sig, observedAt: now });
  commitSnapshot({
    root,
    stateDb,
    requestId: `stale-case:${caseRow.review_id}:v${nextCaseVer}`,
    taskId: `stale:${caseRow.review_id}`,
    txKind: 'final_learning',
    operations: [],
    companionEvents: [{
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId,
      feedbackId: caseRow.review_id,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: caseRow.review_id,
      escalationId: caseRow.review_id,
      id: caseRow.id,
      existingVersion: caseRow.existing_version,
      targetIds: targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []),
      existingVersions,
      escalationKind: caseRow.escalation_kind ?? caseRow.flag_type ?? 'escalation',
      flagType: caseRow.flag_type ?? 'escalation',
      evidence: evidenceNote,
      direction: 'final_learning',
      sources: parseJson(caseRow.sources_json, []),
      proposedOps: parseJson(caseRow.proposed_ops_json, []),
      dependencyImpact: parseJson(caseRow.dependency_impact_json, {}),
      status: 'needs_rematerialize',
      caseVersion: nextCaseVer,
      createdAt: caseRow.created_at ?? now,
      signature: sig,
      observedAt: now,
    }],
    host,
    runtimeDir,
    now,
  });
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
}

// F05: Rematerialize a stale/needs_rematerialize case against current live entry versions and return it to pending_final.
export function rematerializeStaleCase({ root, stateDb, indexDb, escalationId, host = null, runtimeDir = null, now = Date.now() } = {}) {
  const caseRow = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(escalationId);
  if (!caseRow) return { ok: false, code: 'CASE_NOT_FOUND', escalationId };
  const targetIds = parseJson(caseRow.target_ids_json, []);
  const allIds = targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []);
  const freshVersions = {};
  for (const tid of allIds) {
    const { row } = loadEntryAndClaims(indexDb, tid);
    if (row?.version) freshVersions[tid] = row.version;
  }
  const nextCaseVer = Number(caseRow.case_version ?? 1) + 1;
  const deviceId = getDeviceId(host);
  const sig = sha256Canonical({ kind: 'escalation', escalationId, status: 'pending_final', nextCaseVer, freshVersions });
  const eventId = computeEventId({ deviceId, feedbackId: escalationId, parentEventIds: [], signature: sig, observedAt: now });
  commitSnapshot({
    root,
    stateDb,
    requestId: `remat:${escalationId}:v${nextCaseVer}`,
    taskId: `remat:${escalationId}`,
    txKind: 'final_learning',
    operations: [],
    companionEvents: [{
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId,
      feedbackId: escalationId,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: escalationId,
      escalationId,
      id: allIds[0] ?? caseRow.id,
      existingVersion: allIds[0] ? (freshVersions[allIds[0]] ?? caseRow.existing_version) : caseRow.existing_version,
      targetIds: allIds,
      existingVersions: freshVersions,
      escalationKind: caseRow.escalation_kind ?? caseRow.flag_type ?? 'escalation',
      flagType: caseRow.flag_type ?? 'escalation',
      evidence: caseRow.evidence ?? '',
      direction: 'final_learning',
      sources: parseJson(caseRow.sources_json, []),
      proposedOps: parseJson(caseRow.proposed_ops_json, []),
      dependencyImpact: parseJson(caseRow.dependency_impact_json, {}),
      status: 'pending_final',
      caseVersion: nextCaseVer,
      createdAt: caseRow.created_at ?? now,
      signature: sig,
      observedAt: now,
    }],
    host,
    runtimeDir,
    now,
  });
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
  return { ok: true, escalationId, status: 'pending_final', caseVersion: nextCaseVer, existingVersions: freshVersions };
}
