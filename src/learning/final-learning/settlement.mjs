import path from 'node:path';
import { resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor } from '../../core/data-access.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../core/fs-atomic.mjs';
import { materializeIndex, refreshAliasIndex } from '../../domain/materializer.mjs';
import { batchUpsertAliases } from '../../domain/retrieval-aliases.mjs';
import { commitSnapshot } from '../../domain/snapshot-committer.mjs';
import { enqueueDownstreamRecheck } from '../../governance/downstream-recheck.mjs';
import {
  computeDistillationFingerprint,
  DISTILLATION_SCHEMA_VERSION,
  entryMatchesFinalScope,
  saveDistillationFingerprint,
} from '../../governance/evidence-lineage.mjs';
import { collectActiveEntryVersionsMap, saveFinalLearningBaseline } from '../final-radar.mjs';
import { adjudicateCases, groupCasesBySharedTargets, markCaseNeedsRematerialize } from './adjudication.mjs';
import { FINAL_PACK_PREFIX, parseJson, RAW_CONTROL_CHAR_RE } from './constants.mjs';
import { collectFinalLearningCaseMaterials } from './evidence-materials.mjs';
import { loadEntryAndClaims } from './premises.mjs';
import { planRangeBatch } from './range-batch-planner.mjs';

export function settleFinalLearningPack({
  root,
  stateDb,
  indexDb,
  packId,
  requestId = null,
  submission,
  recipientProfile = null,
  policy = null,
  deliveredEvidenceKeys = null,
  allowPartial = false,
  isUserRuling = false,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const mRow = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(`${FINAL_PACK_PREFIX}${packId}`);
  const manifest = parseJson(mRow?.value_json, null);
  if (!manifest) return { ok: false, code: 'PACK_NOT_FOUND', packId };

  const parsed = typeof submission === 'string' ? JSON.parse(submission) : submission;
  const reqId = requestId || `pack-settle:${packId}`;
  const settleRecipient = typeof recipientProfile === 'object' && recipientProfile !== null
    ? recipientProfile
    : (policy?.models?.finalLearning?.dataAccess
        ? { id: manifest.recipientProfileId ?? policy.models.finalLearning.profile ?? 'finalLearning', dataAccess: policy.models.finalLearning.dataAccess }
        : null);

  // F10: Range-task settlement (domain_distillation / cross_period_synthesis / relearn_audit)
  if (manifest.subtask && manifest.subtask !== 'adjudication') {
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'range pack submission must be a JSON object.' };
    }
    if (parsed.operations !== undefined && !Array.isArray(parsed.operations)) {
      return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'operations must be an array.' };
    }
    const payloadHash = sha256Canonical({ subtask: manifest.subtask, submission: parsed });
    const priorRcpt = stateDb?.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(reqId);
    if (priorRcpt) {
      if (priorRcpt.payload_hash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      return { ok: true, idempotentReplay: true, settled: true, packId, receiptId: priorRcpt.receipt_id, commitId: priorRcpt.commit_id, subtask: manifest.subtask };
    }
    const ops = Array.isArray(parsed.operations) ? parsed.operations : [];
    const escalations = Array.isArray(parsed.escalations) ? parsed.escalations : [];
    const outcome = String(parsed.outcome ?? ((ops.length > 0 || escalations.length > 0) ? 'applied' : 'no_change'));
    if (!['applied', 'no_change', 'insufficient_evidence'].includes(outcome)) {
      return { ok: false, code: 'INVALID_RANGE_OUTCOME', outcome };
    }
    if ((outcome === 'no_change' || outcome === 'insufficient_evidence') && (ops.length > 0 || escalations.length > 0)) {
      return {
        ok: false,
        code: 'CONTRADICTORY_RANGE_SUBMISSION',
        message: `Range submission outcome "${outcome}" cannot include non-empty operations (${ops.length}) or escalations (${escalations.length}).`,
        outcome,
        operationCount: ops.length,
      };
    }
    if (outcome === 'applied' && ops.length === 0 && escalations.length === 0) {
      return {
        ok: false,
        code: 'RANGE_APPLIED_WITHOUT_OPERATIONS',
        message: 'Range submission outcome "applied" requires at least one operation or escalation.',
        outcome,
      };
    }
    if (typeof parsed.summary === 'string' && RAW_CONTROL_CHAR_RE.test(parsed.summary)) {
      return {
        ok: false,
        code: 'INVALID_LATEX_OR_CONTROL_CHAR',
        message: 'summary 包含未转义控制字符（如 \\u0008 / \\u000c），请检查 JSON 内 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等）。',
      };
    }

    const plan = planRangeBatch({
      root,
      stateDb,
      indexDb,
      manifest,
      ops,
      escalations,
      summary: parsed.summary,
      reqId,
      deliveredEvidenceKeys,
      settleRecipient,
      policy,
      allowPartial,
      isUserRuling,
      host,
      runtimeDir,
      now,
      nowIso: new Date(now).toISOString(),
    });
    if (!plan.ok) return plan;

    const { blockedOps, aliasUpdates, companionEvents, snapshotOps, expectedVersions, expectedAbsentIds, recheckTriggers } = plan;

    let commitResult = null;
    if (snapshotOps.length > 0 || companionEvents.length > 0) {
      try {
        commitResult = commitSnapshot({
          root, stateDb, requestId: reqId, taskId: manifest.taskId ?? `pack:${packId}`, txKind: manifest.subtask,
          operations: snapshotOps, companionEvents, expectedVersions, expectedAbsentIds, payloadHash, host, runtimeDir, now,
        });
      } catch (err) {
        if (err?.code === 'SNAPSHOT_CONFLICT' || err?.code === 'VERSION_CONFLICT' || err?.code === 'EXPECTED_ABSENT_CONFLICT') {
          return { ok: false, code: err.code, message: err.message, conflictingIds: err.conflictingIds ?? [] };
        }
        throw err;
      }
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
      if (Object.keys(aliasUpdates).length > 0) {
        try {
          batchUpsertAliases(root, stateDb, aliasUpdates, { now, host, runtimeDir });
          refreshAliasIndex(root, stateDb, indexDb, { host, runtimeDir, now });
        } catch {}
      }
    }
    const isPartial = Boolean(allowPartial && blockedOps.length > 0);
    const finalOutcome = isPartial ? 'partial' : outcome;
    const finalStatus = isPartial ? 'partial' : 'settled';
    const committedIds = snapshotOps.map((o) => o.id);
    const receiptId = `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
    stateDb.prepare(`
      INSERT OR IGNORE INTO learning_receipts (receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receiptId, reqId, payloadHash, manifest.runId ?? null, manifest.taskId ?? `pack:${packId}`, commitResult?.commitId ?? null, JSON.stringify({ subtask: manifest.subtask, outcome: finalOutcome, summary: parsed.summary ?? '', committed: committedIds, escalationsCreated: companionEvents.length, ...(blockedOps.length ? { blockedOps } : {}) }), now);

    for (const rt of recheckTriggers) {
      try { enqueueDownstreamRecheck(stateDb, indexDb, { originCommitId: commitResult?.commitId ?? reqId, ...rt, now }); } catch {}
    }
    // P0-5: NEVER advance scope fingerprint when pack was truncated!
    if (!isPartial && manifest.subtask === 'vault_atlas_synthesis') {
      try {
        saveFinalLearningBaseline(stateDb, { entryVersions: collectActiveEntryVersionsMap(indexDb), now });
      } catch {}
    } else if (!isPartial && !manifest.truncated && (manifest.subtask === 'domain_distillation' || manifest.subtask === 'cross_period_synthesis') && (manifest.inputFingerprint || committedIds.length > 0)) {
      try {
        const fpScope = manifest.scope?.domain || manifest.scope?.project || 'global';
        const fpEpoch = DISTILLATION_SCHEMA_VERSION;
        const nextFp = committedIds.length > 0
          ? computeDistillationFingerprint(indexDb, { scope: fpScope, subtask: manifest.subtask, policyEpoch: fpEpoch })
          : manifest.inputFingerprint;
        const scopedVers = {};
        if (fpScope !== 'global') {
          const allAct = indexDb.prepare("SELECT id, version, knowledge_kind, memberships_json, tags_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'").all();
          for (const e of allAct) {
            if (entryMatchesFinalScope(e, { scope: fpScope, subtask: manifest.subtask })) {
              scopedVers[e.id] = String(e.version ?? '');
            }
          }
        }
        saveDistillationFingerprint(stateDb, {
          scope: fpScope,
          subtask: manifest.subtask,
          fingerprint: nextFp,
          ...(Object.keys(scopedVers).length > 0 ? { entryVersions: scopedVers } : {}),
          now,
        });
      } catch {}
    }
    if (!isPartial && manifest.subtask === 'relearn_audit') {
      const auditedRunId = manifest.runId || manifest.scope?.runId || null;
      if (auditedRunId) {
        try {
          stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
            .run(`relearn_audited:${auditedRunId}`, JSON.stringify({ runId: auditedRunId, packId, outcome: finalOutcome, receiptId, auditedAt: now }), now);
        } catch {}
      }
    }
    const updatedManifest = { ...manifest, status: finalStatus, settledAt: isPartial ? null : now, receiptId, commitId: commitResult?.commitId ?? null, outcome: finalOutcome, ...(blockedOps.length ? { blockedOps } : {}) };
    stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(updatedManifest), now);
    const layout = resolveLayout(root, { host, runtimeDir });
    const packPath = path.join(layout.runtimeDir, 'plans', `final-pack-${packId}.json`);
    const existingPack = readJsonSafe(packPath, null);
    if (existingPack) {
      writeJsonAtomic(packPath, { ...existingPack, status: finalStatus, ...(isPartial ? {} : { settledAt: new Date(now).toISOString() }), receiptId, commitId: commitResult?.commitId ?? null, outcome: finalOutcome, ...(blockedOps.length ? { blockedOps } : {}) });
    }
    return {
      ok: true,
      settled: !isPartial,
      ...(isPartial ? { partial: true, blockedOps } : {}),
      packId,
      subtask: manifest.subtask,
      outcome: finalOutcome,
      receiptId,
      commitId: commitResult?.commitId ?? null,
      committed: committedIds,
    };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.adjudications)) {
    return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'submission must contain adjudications[] and operations[].' };
  }
  const operations = Array.isArray(parsed.operations) ? parsed.operations : [];

  // Re-verify dataAccess before settling when recipientProfile (or policy dataAccess) is provided
  if (settleRecipient) {
    const mats = [];
    for (const c of manifest.cases) {
      const cr = indexDb?.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(c.escalationId);
      if (cr) {
        mats.push(...collectFinalLearningCaseMaterials(cr, { indexDb, stateDb, root, policy, host, runtimeDir }));
      } else {
        for (const tid of c.targetIds) {
          const { row, claims } = loadEntryAndClaims(indexDb, tid);
          mats.push({
            id: tid,
            privacyFloor: classifyLocalPrivacyFloor({
              text: row ? `${row.title}\n${row.body ?? ''}\n${JSON.stringify(claims ?? [])}` : '',
              privacy: row?.privacy ?? 'private',
              policy,
            }),
          });
        }
      }
    }
    if (mats.length > 0) {
      assertProfileDataAccess(settleRecipient, mats, { recipient: 'final_learning_pack', policy });
    }
  }

  // Bind manifest's frozen caseVersion, existingVersions & allowedTargetIds (prevents spoofing & out-of-scope edits!)
  const manifestCaseMap = new Map(manifest.cases.map((c) => [c.escalationId, c]));
  const seenEscIds = new Set();
  const boundAdjudications = [];
  for (const adj of parsed.adjudications) {
    const escId = adj?.escalationId;
    const mc = manifestCaseMap.get(escId);
    if (!mc) {
      return { ok: false, code: 'CASE_NOT_IN_PACK_MANIFEST', escalationId: escId, packId };
    }
    if (seenEscIds.has(escId)) {
      return { ok: false, code: 'DUPLICATE_CASE_ADJUDICATION', escalationId: escId, packId };
    }
    seenEscIds.add(escId);
    boundAdjudications.push({
      ...adj,
      caseVersion: mc.caseVersion,
      existingVersions: mc.existingVersions,
      allowedTargetIds: mc.targetIds,
    });
  }

  // F04: Every case in the pack manifest MUST receive exactly one adjudication (unless allowPartial=true)!
  const missingCaseIds = manifest.cases.map((c) => c.escalationId).filter((id) => !seenEscIds.has(id));
  if (missingCaseIds.length > 0 && !allowPartial) {
    return {
      ok: false,
      code: 'INCOMPLETE_PACK_ADJUDICATIONS',
      packId,
      missingCaseIds,
      expectedCaseCount: manifest.cases.length,
      receivedCaseCount: seenEscIds.size,
    };
  }

  // F03: ALWAYS pass server-tracked deliveredEvidenceKeys (union with any live tool-loop reads) — manual & auto share one gate!
  const mergedDeliveredKeys = new Set([
    ...(Array.isArray(manifest.deliveredEvidenceKeys) ? manifest.deliveredEvidenceKeys : []),
    ...(deliveredEvidenceKeys instanceof Set || Array.isArray(deliveredEvidenceKeys) ? deliveredEvidenceKeys : []),
  ]);

  let res;
  const staleGroups = [];
  if (boundAdjudications.length > 1) {
    // F05: Group multi-case packs by shared targetIds so a stale independent group NEVER blocks unrelated valid cases!
    const adjById = new Map(boundAdjudications.map((a) => [a.escalationId, a]));
    const opsById = new Map(operations.map((o, i) => [String(o?.opId || `op-${i}`), o]));
    const caseGroups = groupCasesBySharedTargets(boundAdjudications.map((a) => ({ escalationId: a.escalationId, targetIds: a.allowedTargetIds ?? [] })));
    const settledAdjs = [];
    const committedIds = [];
    const recheckQueues = [];
    let lastReceiptId = null;
    let lastCommitId = null;
    let replayHit = false;
    for (let gIdx = 0; gIdx < caseGroups.length; gIdx++) {
      const gCases = caseGroups[gIdx];
      const gAdjs = gCases.map((c) => adjById.get(c.escalationId));
      const gOpIds = new Set(gAdjs.flatMap((a) => (Array.isArray(a.appliedOpIds) ? a.appliedOpIds.map(String) : [])));
      const gOps = [...gOpIds].map((id) => opsById.get(id)).filter(Boolean);
      const gReqId = caseGroups.length === 1 ? reqId : `${reqId}:g${gIdx}`;
      const gRes = adjudicateCases({
        root, stateDb, indexDb, requestId: gReqId, runId: manifest.runId ?? null, taskId: manifest.taskId ?? `pack:${packId}`,
        adjudications: gAdjs, operations: gOps, actor: 'final_learning_pack', isUserRuling,
        recipientProfile: settleRecipient, policy, deliveredEvidenceKeys: mergedDeliveredKeys, host, runtimeDir, now,
      });
      if (gRes.ok) {
        settledAdjs.push(...(gRes.adjudications ?? []));
        committedIds.push(...(gRes.committed ?? []));
        recheckQueues.push(...(gRes.recheckQueues ?? []));
        lastReceiptId = gRes.receiptId ?? lastReceiptId;
        lastCommitId = gRes.commitId ?? lastCommitId;
        if (gRes.idempotentReplay) replayHit = true;
      } else if (gRes.code === 'STALE_TARGET_VERSION') {
        for (const a of gAdjs) {
          const cr = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(a.escalationId);
          if (cr) {
            try { markCaseNeedsRematerialize({ root, stateDb, indexDb, caseRow: cr, staleDetails: [{ entryId: gRes.entryId, expectedVersion: gRes.expectedVersion, actualVersion: gRes.actualVersion }], host, runtimeDir, now }); } catch {}
          }
          staleGroups.push({ escalationId: a.escalationId, code: gRes.code, entryId: gRes.entryId });
        }
      } else {
        // Security/scope/red-line/evidence errors MUST immediately fail the call (only STALE_TARGET_VERSION is isolated across groups!)
        return gRes;
      }
    }
    if (settledAdjs.length === 0) {
      return { ok: false, code: 'STALE_TARGET_VERSION', staleCases: staleGroups, packId };
    }
    res = {
      ok: true,
      idempotentReplay: replayHit,
      requestId: reqId,
      receiptId: lastReceiptId,
      commitId: lastCommitId,
      adjudications: settledAdjs,
      committed: committedIds,
      recheckQueues,
    };
  } else {
    res = adjudicateCases({
      root,
      stateDb,
      indexDb,
      requestId: reqId,
      runId: manifest.runId ?? null,
      taskId: manifest.taskId ?? `pack:${packId}`,
      adjudications: boundAdjudications,
      operations,
      actor: 'final_learning_pack',
      isUserRuling,
      recipientProfile: settleRecipient,
      policy,
      deliveredEvidenceKeys: mergedDeliveredKeys,
      host,
      runtimeDir,
      now,
    });
  }

  if (!res.ok) return res;

  const isPartial = missingCaseIds.length > 0 || staleGroups.length > 0;
  const nextPackStatus = isPartial ? 'partial' : 'settled';

  // R5 + F04 + F05: Finalize server manifest & on-disk pack JSON accurately ('settled' vs 'partial')
  if (manifest.status !== nextPackStatus || !manifest.receiptId) {
    const updatedManifest = {
      ...manifest,
      status: nextPackStatus,
      settledAt: manifest.settledAt ?? now,
      receiptId: res.receiptId ?? manifest.receiptId ?? null,
      commitId: res.commitId ?? manifest.commitId ?? null,
      ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
      ...(staleGroups.length > 0 ? { staleCases: [...(manifest.staleCases ?? []), ...staleGroups] } : {}),
    };
    stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(updatedManifest), now);
  }
  const layout = resolveLayout(root, { host, runtimeDir });
  const packPath = path.join(layout.runtimeDir, 'plans', `final-pack-${packId}.json`);
  const existingPack = readJsonSafe(packPath, null);
  if (existingPack && existingPack.status !== nextPackStatus) {
    writeJsonAtomic(packPath, {
      ...existingPack,
      status: nextPackStatus,
      settledAt: existingPack.settledAt ?? new Date(now).toISOString(),
      receiptId: res.receiptId ?? existingPack.receiptId ?? null,
      commitId: res.commitId ?? existingPack.commitId ?? null,
      ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
      ...(staleGroups.length > 0 ? { staleCases: [...(existingPack.staleCases ?? []), ...staleGroups] } : {}),
    });
  }

  return {
    ...res,
    settled: !isPartial,
    partial: isPartial,
    status: nextPackStatus,
    ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
    ...(staleGroups.length > 0 ? { staleCases: staleGroups } : {}),
    packId,
  };
}
