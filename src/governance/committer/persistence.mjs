import { materializeIndex, refreshAliasIndex } from '../../domain/materializer.mjs';
import { INDEPENDENT_METHODS } from '../../domain/observations.mjs';
import { batchUpsertAliases } from '../../domain/retrieval-aliases.mjs';
import { commitSnapshot, recoverCommitFromJournal } from '../../domain/snapshot-committer.mjs';
import { enqueueDownstreamRecheck } from '../downstream-recheck.mjs';

export function validateTaskAndTargetLinks(stateDb, { taskId, effReceiptId, perTargetResults }) {
  if (!stateDb || !Array.isArray(perTargetResults) || perTargetResults.length === 0) {
    return { ok: true };
  }
  const hasRegisteredTask = Boolean(
    taskId && stateDb.prepare('SELECT 1 FROM learning_tasks WHERE task_id = ?').get(taskId),
  );
  for (const res of perTargetResults) {
    if (hasRegisteredTask && res.targetId) {
      const tgtRow = stateDb.prepare(`
        SELECT target_id, target_version, status, receipt_id
        FROM learning_targets
        WHERE task_id = ? AND target_id = ?
        LIMIT 1
      `).get(taskId, res.targetId);
      if (!tgtRow) {
        return {
          ok: false,
          code: 'LEARNING_TARGET_LINK_MISMATCH',
          taskId,
          targetId: res.targetId,
          expectedVersion: null,
          targetVersion: res.targetVersion ?? null,
        };
      }
      if (tgtRow.target_version && tgtRow.target_version !== (res.targetVersion ?? '')) {
        return {
          ok: false,
          code: 'LEARNING_TARGET_LINK_MISMATCH',
          taskId,
          targetId: res.targetId,
          expectedVersion: tgtRow.target_version,
          targetVersion: res.targetVersion ?? null,
        };
      }
      if (tgtRow.receipt_id && tgtRow.receipt_id !== effReceiptId) {
        return {
          ok: false,
          code: 'TARGET_ALREADY_LINKED_TO_OTHER_RECEIPT',
          taskId,
          targetId: res.targetId,
          existingReceiptId: tgtRow.receipt_id,
        };
      }
    }
    if (res.targetId && res.targetVersion && (!res.space || res.space === 'corpus')) {
      const cp = stateDb.prepare('SELECT content_hash FROM corpus_progress WHERE corpus_id = ?').get(res.targetId);
      if (cp && cp.content_hash && cp.content_hash !== res.targetVersion) {
        return {
          ok: false,
          code: 'CORPUS_VERSION_STALE',
          taskId,
          targetId: res.targetId,
          expectedVersion: res.targetVersion,
          actualVersion: cp.content_hash,
        };
      }
    }
  }
  return { ok: true };
}

export function persistReceiptAndTargets(stateDb, {
  requestId,
  effReceiptId,
  effPayloadHash,
  runId,
  taskId,
  unitId,
  modelVersion,
  commitId,
  perTargetResults,
  writeSpace,
  stagedDraftPlans = [],
  draftResolutions = [],
  draftTtlHours = 720,
  now,
}) {
  if (!stateDb || !requestId) return { ok: true, persistedDrafts: [], resolvedDraftIds: [] };
  let receiptCols = null;
  try {
    receiptCols = new Set(stateDb.prepare('PRAGMA table_info(learning_receipts)').all().map((c) => c.name));
  } catch {}
  const hasModelVerCol = Boolean(receiptCols?.has('model_version'));
  const hasRegisteredTask = Boolean(
    taskId && stateDb.prepare('SELECT 1 FROM learning_tasks WHERE task_id = ?').get(taskId),
  );
  const isPreSpace = typeof writeSpace === 'string' && writeSpace.startsWith('pre:');

  try {
    stateDb.exec('BEGIN IMMEDIATE');
    if (hasModelVerCol) {
      stateDb.prepare(`
        INSERT OR IGNORE INTO learning_receipts (
          receipt_id, request_id, payload_hash, run_id, task_id, unit_id, model_version, commit_id, results_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        effReceiptId,
        requestId,
        effPayloadHash,
        runId,
        taskId ?? 'adhoc',
        unitId,
        modelVersion,
        commitId ?? null,
        JSON.stringify(perTargetResults),
        now,
      );
    } else {
      stateDb.prepare(`
        INSERT OR IGNORE INTO learning_receipts (
          receipt_id, request_id, payload_hash, run_id, task_id, unit_id, commit_id, results_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        effReceiptId,
        requestId,
        effPayloadHash,
        runId,
        taskId ?? 'adhoc',
        unitId,
        commitId ?? null,
        JSON.stringify(perTargetResults),
        now,
      );
    }
    for (const res of perTargetResults) {
      if (hasRegisteredTask && res.targetId) {
        const existingTgt = stateDb.prepare(`
          SELECT receipt_id FROM learning_targets
          WHERE task_id = ? AND target_id = ? AND (target_version IS NULL OR target_version = ?)
          LIMIT 1
        `).get(taskId, res.targetId, res.targetVersion ?? '');
        if (existingTgt?.receipt_id && existingTgt.receipt_id !== effReceiptId) {
          stateDb.exec('ROLLBACK');
          return {
            ok: false,
            code: 'TARGET_ALREADY_LINKED_TO_OTHER_RECEIPT',
            taskId,
            targetId: res.targetId,
            existingReceiptId: existingTgt.receipt_id,
          };
        }
        const upd = stateDb.prepare(`
          UPDATE learning_targets
          SET status = 'completed', outcome = ?, receipt_id = ?, updated_at = ?
          WHERE task_id = ? AND target_id = ? AND (target_version IS NULL OR target_version = ?)
            AND (receipt_id IS NULL OR receipt_id = ?)
        `).run(res.outcome, effReceiptId, now, taskId, res.targetId, res.targetVersion ?? '', effReceiptId);
        if (upd.changes !== 1) {
          stateDb.exec('ROLLBACK');
          return {
            ok: false,
            code: 'LEARNING_TARGET_LINK_MISMATCH',
            taskId,
            targetId: res.targetId,
            targetVersion: res.targetVersion ?? null,
          };
        }
      }
      if (!isPreSpace && res.targetId && res.targetVersion && (!res.space || res.space === 'corpus')) {
        const cpStatus = res.outcome === 'contributed'
          ? 'learned'
          : res.outcome === 'insufficient_evidence'
            ? 'insufficient_evidence'
            : 'no_change';
        stateDb.prepare(`
          UPDATE corpus_progress
          SET learn_status = ?, learn_outcome = ?, learned_hash = ?, learned_at = ?, updated_at = ?
          WHERE corpus_id = ? AND content_hash = ?
        `).run(cpStatus, res.outcome, res.targetVersion, now, now, res.targetId, res.targetVersion);
      }
    }
    const persistedDrafts = [];
    const resolvedDraftIds = [];
    if (stagedDraftPlans.length > 0 || draftResolutions.length > 0) {
      const effTtlHours = Math.max(1, Number(draftTtlHours ?? 720));
      const expiresAt = now + effTtlHours * 3_600_000;
      const insDraft = stateDb.prepare(`
        INSERT OR REPLACE INTO session_drafts (
          draft_id, platform, session_id, project_key, zone, target_id,
          title, summary, tags_json, payload_json, source_corpus_ids_json,
          status, promoted_entry_id, created_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)
      `);
      for (const d of stagedDraftPlans) {
        insDraft.run(
          d.draftId,
          d.platform ?? null,
          d.sessionId ?? null,
          d.projectKey ?? 'unassigned',
          d.zone ?? 'knowledge',
          d.targetId ?? null,
          d.title,
          d.summary,
          JSON.stringify(d.tags ?? []),
          JSON.stringify(d.payload ?? {}),
          JSON.stringify(d.sourceCorpusIds ?? []),
          now,
          expiresAt,
          now,
        );
        persistedDrafts.push({
          draftId: d.draftId,
          projectKey: d.projectKey,
          zone: d.zone,
          title: d.title,
          expiresAt,
          status: 'pending',
        });
      }
      const updDraft = stateDb.prepare(`
        UPDATE session_drafts
        SET status = ?, promoted_entry_id = COALESCE(?, promoted_entry_id), updated_at = ?
        WHERE draft_id = ? AND status = 'pending'
      `);
      for (const resGroup of draftResolutions) {
        for (const dId of resGroup.draftIds) {
          const info = updDraft.run(resGroup.status, resGroup.promotedEntryId ?? null, now, dId);
          if (info.changes > 0) resolvedDraftIds.push(dId);
        }
      }
    }
    stateDb.exec('COMMIT');
    return { ok: true, persistedDrafts, resolvedDraftIds };
  } catch (e) {
    try { stateDb.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

// v0.16 §6.4: Idempotency & payload-hash conflict guard via state.learning_receipts + tx_journal crash recovery (R8)
export function checkIdempotencyAndRecoverJournal(committer, {
  requestId,
  effReceiptId,
  effPayloadHash,
  runId,
  taskId,
  unitId,
  modelVersion,
  writeSpace,
  draftTtlHours,
  now,
}) {
  if (!committer.stateDb || !requestId) return null;
  try {
    const priorRcpt = committer.stateDb.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(requestId);
    if (priorRcpt) {
      if (priorRcpt.payload_hash !== effPayloadHash) {
        return {
          ok: false,
          code: 'REQUEST_PAYLOAD_CONFLICT',
          requestId,
          expectedFields: ['requestId'],
          message: `requestId "${requestId}" 已被不同内容摘要使用，拒绝重复提交。`,
        };
      }
      const savedResults = JSON.parse(priorRcpt.results_json || '[]');
      return {
        ok: true,
        idempotentReplay: true,
        requestId,
        receiptId: priorRcpt.receipt_id,
        payloadHash: priorRcpt.payload_hash,
        commitId: priorRcpt.commit_id ?? null,
        snapshotId: null,
        results: savedResults,
        committed: [],
        cascadedDowngrades: [],
        aliasResult: null,
        reviewCases: [],
        escalations: [],
        rejectedOps: [],
      };
    }
  } catch {}

  let txRow = null;
  try {
    txRow = committer.stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
  } catch {}
  if (!txRow) return null;

  let plan = {};
  let summary = {};
  try { plan = JSON.parse(txRow.plan_json || '{}') ?? {}; } catch {}
  try { summary = JSON.parse(txRow.summary_json || '{}') ?? {}; } catch {}
  const storedHash = plan?.payloadHash ?? summary?.payloadHash ?? null;
  if (storedHash && storedHash !== effPayloadHash) {
    return {
      ok: false,
      code: 'REQUEST_PAYLOAD_CONFLICT',
      requestId,
      expectedFields: ['requestId'],
      message: `requestId "${requestId}" 已被不同内容摘要使用，拒绝重复提交。`,
    };
  }
  if (txRow.phase !== 'COMMITTED') {
    try {
      recoverCommitFromJournal({
        root: committer.root,
        stateDb: committer.stateDb,
        requestId,
        expectedPayloadHash: effPayloadHash,
        host: committer.host,
        runtimeDir: committer.runtimeDir,
        now,
      });
      txRow = committer.stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
    } catch {}
  }
  if (txRow?.phase !== 'COMMITTED') return null;

  materializeIndex(committer.root, committer.stateDb, committer.indexDb, { includeCorpus: false, host: committer.host, runtimeDir: committer.runtimeDir, now });
  const rm = plan?.receiptMeta ?? summary?.receiptMeta ?? {};
  const recId = rm.receiptId ?? effReceiptId;
  const savedResults = Array.isArray(rm.results) ? rm.results : [];
  const persistRes = committer._persistReceiptAndTargets({
    requestId,
    effReceiptId: recId,
    effPayloadHash: storedHash ?? effPayloadHash,
    runId: rm.runId ?? runId,
    taskId: rm.taskId ?? taskId,
    unitId: rm.unitId ?? unitId,
    modelVersion,
    commitId: txRow.commit_id,
    perTargetResults: savedResults,
    writeSpace,
    stagedDraftPlans: Array.isArray(rm.stagedDraftPlans) ? rm.stagedDraftPlans : [],
    draftResolutions: Array.isArray(rm.draftResolutions) ? rm.draftResolutions : [],
    draftTtlHours: rm.draftTtlHours ?? draftTtlHours ?? 720,
    now,
  });
  if (!persistRes?.ok) {
    return persistRes ?? {
      ok: false,
      code: 'TX_JOURNAL_RECOVERY_PERSIST_FAILED',
      requestId,
      receiptId: recId,
    };
  }
  return {
    ok: true,
    idempotentReplay: true,
    recoveredFromJournal: true,
    requestId,
    receiptId: recId,
    payloadHash: storedHash ?? effPayloadHash,
    commitId: txRow.commit_id ?? null,
    snapshotId: txRow.target_snapshot_id ?? null,
    results: savedResults,
    committed: [],
    cascadedDowngrades: [],
    aliasResult: null,
    reviewCases: [],
    escalations: [],
    stagedDrafts: persistRes?.persistedDrafts ?? [],
    resolvedDraftIds: persistRes?.resolvedDraftIds ?? [],
    rejectedOps: [],
  };
}

// Path A (snapshot commit) & Path B (zero-snapshot SQLite atomic persistence) + review_cases verification + downstream recheck
export function commitAndPersistOutcome(committer, {
  requestId,
  taskId,
  runId,
  unitId,
  modelVersion,
  effReceiptId,
  effPayloadHash,
  txKind,
  writeSpace,
  expectedVersions,
  expectedAbsentIds,
  draftTtlHours,
  aliasBackfillMap,
  companionEvents,
  stagedDraftPlans,
  draftResolutions,
  finalNodes,
  reinforcedNodes,
  cascaded,
  snapshotOps,
  preparedReviewEvents,
  preparedEscalationEvents,
  perTargetResults,
  advisories,
  recheckTriggers,
  rejectedOps,
  now,
}) {
  // R8: Validate task/target/version/receipt links STRICTLY BEFORE alias_backfill or commitSnapshot!
  const preLinkCheck = committer._validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults });
  if (!preLinkCheck.ok) {
    return preLinkCheck;
  }

  // Execute sidecar alias_backfill without altering Markdown versions
  let aliasResult = null;
  if (Object.keys(aliasBackfillMap).length > 0) {
    aliasResult = batchUpsertAliases(committer.root, committer.stateDb, aliasBackfillMap, { now, host: committer.host, runtimeDir: committer.runtimeDir });
    if (snapshotOps.length === 0 && companionEvents.length === 0 && preparedReviewEvents.length === 0 && preparedEscalationEvents.length === 0) {
      refreshAliasIndex(committer.root, committer.stateDb, committer.indexDb, { now, host: committer.host, runtimeDir: committer.runtimeDir });
    }
  }

  let commitResult = null;
  const allCompanionEvents = [...companionEvents, ...preparedReviewEvents, ...preparedEscalationEvents];
  if (snapshotOps.length > 0 || allCompanionEvents.length > 0) {
    // Path A (§6.4 / R8): Re-validate task/target/version links INSIDE snapshot commit lock BEFORE writing anything!
    try {
      commitResult = commitSnapshot({
        root: committer.root,
        stateDb: committer.stateDb,
        requestId,
        taskId,
        txKind,
        operations: snapshotOps,
        companionEvents: allCompanionEvents,
        expectedVersions,
        expectedAbsentIds,
        payloadHash: effPayloadHash,
        receiptMeta: {
          receiptId: effReceiptId,
          runId,
          taskId,
          unitId,
          results: perTargetResults,
          stagedDraftPlans,
          draftResolutions,
          draftTtlHours: draftTtlHours ?? 720,
        },
        beforeCommitValidate: () => committer._validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults }),
        host: committer.host,
        runtimeDir: committer.runtimeDir,
        now,
      });
    } catch (err) {
      if (err?.validationResult && err.validationResult.ok === false) {
        return err.validationResult;
      }
      throw err;
    }
    materializeIndex(committer.root, committer.stateDb, committer.indexDb, { includeCorpus: false, host: committer.host, runtimeDir: committer.runtimeDir, now });
  }

  // Persist durable learning_receipts + learning_targets + corpus_progress + session_drafts in ONE atomic SQLite transaction!
  // Path B (§6.4 / T14): For pure no_change / insufficient_evidence / stage_draft, commit_id is NULL and ZERO snapshots/tx_journal rows are created.
  let persistedDrafts = [];
  let resolvedDraftIds = [];
  if (committer.stateDb && requestId) {
    const persistRes = committer._persistReceiptAndTargets({
      requestId,
      effReceiptId,
      effPayloadHash,
      runId,
      taskId,
      unitId,
      modelVersion,
      commitId: commitResult?.commitId ?? null,
      perTargetResults,
      writeSpace,
      stagedDraftPlans,
      draftResolutions,
      draftTtlHours: draftTtlHours ?? 720,
      now,
    });
    if (!persistRes.ok) {
      return persistRes;
    }
    persistedDrafts = persistRes.persistedDrafts ?? [];
    resolvedDraftIds = persistRes.resolvedDraftIds ?? [];
  }

  // Verify actually persisted review_cases in indexDb (never falsely report success if 0 rows persisted!)
  const createdReviews = [];
  if (preparedReviewEvents.length > 0 && committer.indexDb) {
    const selRev = committer.indexDb.prepare('SELECT review_id, id, flag_type, direction FROM review_cases WHERE review_id = ?');
    for (const revEv of preparedReviewEvents) {
      const persisted = selRev.get(revEv.reviewId);
      if (persisted) {
        createdReviews.push({
          reviewId: persisted.review_id,
          id: persisted.id,
          flagType: persisted.flag_type,
          direction: persisted.direction,
        });
      }
    }
  }
  const createdEscalations = [];
  if (preparedEscalationEvents.length > 0 && committer.indexDb) {
    const selEsc = committer.indexDb.prepare('SELECT review_id, id, escalation_kind, status, case_version FROM review_cases WHERE review_id = ?');
    for (const escEv of preparedEscalationEvents) {
      const persisted = selEsc.get(escEv.escalationId);
      if (persisted) {
        createdEscalations.push({
          escalationId: persisted.review_id,
          id: persisted.id,
          kind: persisted.escalation_kind,
          status: persisted.status,
          caseVersion: persisted.case_version,
        });
      }
    }
  }

  const recheckQueues = [];
  if (commitResult?.commitId && recheckTriggers.length > 0) {
    for (const rt of recheckTriggers) {
      const node = finalNodes.find((n) => n.id === rt.sourceId);
      recheckQueues.push(enqueueDownstreamRecheck(committer.stateDb, committer.indexDb, {
        originCommitId: commitResult.commitId,
        sourceId: rt.sourceId,
        prevVersion: rt.prevVersion,
        nextVersion: node?.version ?? null,
        affectedClaims: rt.affectedClaims,
        now,
      }));
    }
  }

  return {
    ok: true,
    requestId,
    receiptId: effReceiptId,
    payloadHash: effPayloadHash,
    snapshotId: commitResult?.snapshotId ?? null,
    commitId: commitResult?.commitId ?? null,
    results: perTargetResults,
    committed: [
      ...finalNodes.map((n) => ({
        id: n.id,
        version: n.version ?? null,
        action: n.action,
        publication: n.targetPublication,
        holdReasons: n.holdReasons,
      })),
      ...reinforcedNodes,
    ],
    cascadedDowngrades: cascaded,
    aliasResult: aliasResult ? { changedCount: aliasResult.changedCount ?? 0, aliasEpoch: aliasResult.aliasEpoch ?? null } : null,
    reviewCases: createdReviews,
    escalations: createdEscalations,
    stagedDrafts: persistedDrafts,
    resolvedDraftIds,
    advisories,
    recheckQueues,
    rejectedOps,
  };
}

// Rule 4 verification promotion check: requires cross-task independent (experiment|proof|primary-source) support distinct from original basis
export function canPromoteVerification(indexDb, entryId, claimId = '', claimVersion) {
  const basisKeys = new Set(
    indexDb
      .prepare('SELECT evidence_key FROM claim_evidence_links WHERE entry_id = ? AND (claim_id = ? OR claim_id = "")')
      .all(entryId, claimId)
      .map((r) => r.evidence_key),
  );
  const supportEvents = indexDb
    .prepare("SELECT * FROM observation_events WHERE id = ? AND claim_id = ? AND claim_version = ? AND is_leaf = 1 AND verdict = 'supports'")
    .all(entryId, claimId, claimVersion);

  const independentTasks = new Set();
  const independentKeys = new Set();
  for (const ev of supportEvents) {
    if (!INDEPENDENT_METHODS.has(ev.method)) continue;
    if (basisKeys.has(ev.evidence_key)) continue; // Same-source dedup!
    independentKeys.add(ev.evidence_key);
    if (ev.task_id) independentTasks.add(ev.task_id);
  }
  return {
    eligible: independentKeys.size >= 1 && independentTasks.size >= 1,
    independentEvidenceCount: independentKeys.size,
    independentTaskCount: independentTasks.size,
  };
}
