import crypto from 'node:crypto';
import { getDeviceId, sha256Canonical } from '../../core/constants.mjs';
import { parseFrontmatterDocument } from '../../domain/markdown.mjs';
import { commitSnapshot, readImmutableArchiveBlob, readManifest } from '../../domain/snapshot-committer.mjs';
import { computeEventId } from '../../domain/observations.mjs';
import { materializeIndex } from '../../domain/materializer.mjs';
import { parseJson } from './entry-loader.mjs';

// 4. memory_remember helpers (Spec §3.3.4 + 0.13.0 Direct-Write 5+1 Modes)
export function commitDirectVerified(ctx, { ops, requestIdPrefix, txKind = 'remember_direct' }) {
  const commit = commitSnapshot({
    root: ctx.root,
    stateDb: ctx.stateDb,
    requestId: `${requestIdPrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    txKind,
    operations: ops,
    host: ctx.host,
    runtimeDir: ctx.runtimeDir,
  });
  materializeIndex(ctx.root, ctx.stateDb, ctx.indexDb, { includeCorpus: false, host: ctx.host, runtimeDir: ctx.runtimeDir });
  return commit;
}

export function loadVerifiedRaw(ctx, id) {
  const manifest = readManifest(ctx.root, { host: ctx.host, runtimeDir: ctx.runtimeDir });
  const sha = manifest.committedHeads.verified?.[id];
  if (!sha) return null;
  const raw = readImmutableArchiveBlob(ctx.root, id, sha, { host: ctx.host, runtimeDir: ctx.runtimeDir });
  if (!raw) return null;
  return parseFrontmatterDocument(raw, { id });
}

export function queryPendingEscalationsForId(ctx, id) {
  if (!id || !ctx.indexDb) return [];
  try {
    const rows = ctx.indexDb.prepare(`
      SELECT review_id, case_version, escalation_kind, flag_type, evidence, status, target_ids_json, sources_json, created_at
      FROM review_cases
      WHERE status IN ('pending_final', 'awaiting_user')
        AND (id = ? OR target_ids_json LIKE ?)
      ORDER BY created_at DESC
      LIMIT 10
    `).all(id, `%"${id}"%`);
    return rows.map((r) => ({
      escalationId: r.review_id,
      caseVersion: r.case_version ?? 1,
      kind: r.escalation_kind ?? r.flag_type ?? 'escalation',
      status: r.status,
      summary: r.evidence ?? '',
      sources: parseJson(r.sources_json, []),
      createdAt: r.created_at ?? null,
    }));
  } catch {
    return [];
  }
}

export function recordMaintenanceAudit(ctx, {
  opId,
  requestId,
  directiveRef,
  actor = 'work_model_explicit',
  action,
  entryId,
  prevVersion = null,
  nextVersion = null,
  commitId = null,
  snapshotId = null,
  patchSummary = {},
  originalExpression = null,
  verificationStatus = 'pending_corpus_audit',
  sessionMeta = {},
  now = Date.now(),
}) {
  try {
    ctx.stateDb.prepare(`
      INSERT INTO maintenance_audits (
        op_id, request_id, directive_ref, actor, action, entry_id, prev_version, next_version,
        commit_id, snapshot_id, patch_summary_json, original_expression, verification_status,
        platform, host_instance, session_id, turn_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      opId, requestId, directiveRef, actor, action, entryId, prevVersion, nextVersion,
      commitId, snapshotId, JSON.stringify(patchSummary ?? {}), originalExpression, verificationStatus,
      sessionMeta.platform ?? null, sessionMeta.hostInstance ?? null,
      sessionMeta.sessionId ?? null, sessionMeta.turnId ?? null,
      now, now,
    );
  } catch {}
}

export function loadIntersectingPendingCaseEvents(ctx, entryId, { opId, action, nextVersion, now = Date.now() }) {
  if (!ctx.indexDb) return [];
  const deviceId = getDeviceId(ctx.host);
  try {
    const openCases = ctx.indexDb.prepare(`
      SELECT review_id, case_version FROM review_cases
      WHERE status IN ('pending_final', 'awaiting_user', 'open')
        AND (id = ? OR target_ids_json LIKE ?)
    `).all(entryId, `%"${entryId}"%`);
    return openCases.map((c) => {
      const feedbackId = `rev-recheck:${c.review_id}:${opId}`;
      const signature = sha256Canonical({ kind: 'review_resolution', reviewId: c.review_id, opId, action, status: 'needs_recheck' });
      const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: now });
      return {
        schema: 'ym-ledger-event-v1',
        kind: 'review_resolution',
        eventId,
        feedbackId,
        parentEventIds: [],
        feedbackRevision: 1,
        deviceId,
        reviewId: c.review_id,
        caseVersion: (c.case_version ?? 1) + 1,
        status: 'needs_recheck',
        resolution: 'user_direct_override',
        resolutionReason: `用户显式维护操作 ${opId} (${action}) 修改了目标 ${entryId}，原待决案需重新核对。`,
        resolvedVersion: nextVersion ?? null,
        adjudicatedBy: 'user',
        signature,
        observedAt: now,
      };
    });
  } catch {
    return [];
  }
}
