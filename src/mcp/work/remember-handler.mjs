import crypto from 'node:crypto';
import { getDeviceId, sha256Canonical } from '../../core/constants.mjs';
import { renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { commitSnapshot } from '../../domain/snapshot-committer.mjs';
import { appendLedgerEvent, computeEventId } from '../../domain/observations.mjs';
import { materializeIndex } from '../../domain/materializer.mjs';
import { slugifyId, validEntryId } from '../../domain/types.mjs';
import { parseJson } from './entry-loader.mjs';

export function handleRemember(ctx, args = {}) {
  // v0.16 Hard cutover (Spec §4.2): reject legacy `recordKind` calls explicitly with zero silent fallback!
  if (args.recordKind !== undefined && args.recordKind !== null) {
    const err = new Error(
      `LEGACY_RECORD_KIND_REMOVED: v0.16.0 已废除 recordKind="${args.recordKind}"（含 work_progress / candidate_memory）。仅在用户明确要求维护时使用 memory_remember(action: "create" | "update" | "deactivate" | "release_protection")。`,
    );
    err.code = 'LEGACY_RECORD_KIND_REMOVED';
    throw err;
  }

  const action = typeof args.action === 'string' ? args.action.trim() : '';
  if (!['create', 'update', 'deactivate', 'release_protection'].includes(action)) {
    const err = new Error('memory_remember 需要明确指定 action（create | update | deactivate | release_protection）。');
    err.code = 'INVALID_REMEMBER_ACTION';
    throw err;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const todayIso = nowIso.slice(0, 10);
  const requestId = (typeof args.requestId === 'string' && args.requestId.trim())
    ? args.requestId.trim()
    : `maint-req-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;

  // Idempotency check via maintenance_audits.request_id
  if (args.requestId) {
    try {
      const priorAudit = ctx.stateDb.prepare('SELECT * FROM maintenance_audits WHERE request_id = ?').get(requestId);
      if (priorAudit) {
        return {
          recorded: true,
          idempotentReplay: true,
          action: priorAudit.action,
          opId: priorAudit.op_id,
          directiveRef: priorAudit.directive_ref,
          id: priorAudit.entry_id,
          version: priorAudit.next_version,
          snapshotId: priorAudit.snapshot_id,
          verificationStatus: priorAudit.verification_status,
          diffSummary: parseJson(priorAudit.patch_summary_json, {}),
        };
      }
    } catch {}
  }

  const sessionMeta = {
    platform: args._platform ?? null,
    hostInstance: args._hostInstance ?? null,
    sessionId: (typeof args._sessionId === 'string' && !args._sessionId.startsWith('work-')) ? args._sessionId : null,
    turnId: args._turnId ?? null,
  };
  const opId = `maint-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
  const directiveRef = `dir-${opId}`;
  const origExpr = String(args.userQuote || args.userDirective || args.reason || args.title || '').trim().slice(0, 600);
  const normMemberships = Array.isArray(args.memberships)
    ? args.memberships.map((m) => (typeof m === 'string' ? { space: 'main', id: m } : { space: m.space || 'main', id: m.id })).filter((m) => m.id)
    : null;

  // Action: deactivate (scoped revocation/deactivation, preserves full history & user_maintained record)
  if (action === 'deactivate') {
    const targetId = String(args.id ?? '').trim();
    if (!targetId || !validEntryId(targetId)) {
      throw new Error('memory_remember(action="deactivate") 需要合法的条目 id。');
    }
    const existingDoc = ctx._loadVerifiedRaw(targetId);
    if (!existingDoc) {
      throw new Error(`找不到已发布条目：${targetId}`);
    }
    if (args.expectedVersion && existingDoc.version !== args.expectedVersion) {
      const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
      err.code = 'VERSION_CONFLICT';
      throw err;
    }
    const deviceId = getDeviceId(ctx.host);
    const cleanClaimId = String(args.claimId ?? '').trim();
    const reasonText = String(args.reason || args.userDirective || args.userQuote || '用户明确要求停用记忆').trim().slice(0, 1000);
    const scopeObj = args.scope && typeof args.scope === 'object' ? args.scope : {};
    const bodyPayload = {
      verdict: 'revoked',
      method: 'primary-source',
      evidence: reasonText,
      scope: scopeObj,
      parameters: {},
      source: null,
      ...(origExpr ? { userQuote: origExpr } : {}),
    };
    const signature = sha256Canonical(bodyPayload);
    const feedbackId = sha256Canonical(['deactivate', targetId, existingDoc.version, cleanClaimId, scopeObj, opId]);
    const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: nowMs });
    const matchedClaim = cleanClaimId && Array.isArray(existingDoc.claims)
      ? existingDoc.claims.find((c) => c.claimId === cleanClaimId)
      : null;
    const targetClaimVersion = matchedClaim?.claimVersion ?? existingDoc.version;
    const ev = {
      schema: 'ym-ledger-event-v1',
      kind: 'feedback',
      eventId,
      legacyFeedbackJobId: null,
      feedbackId,
      parentEventIds: [],
      feedbackRevision: 1,
      boundCommitId: null,
      deviceId,
      evidenceKey: JSON.stringify(['directive', directiveRef]),
      id: targetId,
      version: existingDoc.version,
      claimId: cleanClaimId,
      claimVersion: targetClaimVersion,
      taskId: args.task || directiveRef,
      shortRef: null,
      ...bodyPayload,
      authority: 'user_explicit',
      rootEvidenceKeys: [],
      isDerivedEcho: false,
      signature,
      observedAt: nowMs,
    };
    appendLedgerEvent(ctx.root, ev, { host: ctx.host, runtimeDir: ctx.runtimeDir });
    try {
      ctx.stateDb.exec('BEGIN IMMEDIATE');
      const vis = ctx.stateDb.prepare('SELECT feedback_epoch FROM visibility_state WHERE singleton_id = 1').get();
      const nextEp = (vis?.feedback_epoch ?? 0) + 1;
      ctx.stateDb.prepare('UPDATE visibility_state SET feedback_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(nextEp, nowMs);
      ctx.stateDb.prepare('INSERT INTO recent_feedback_buffer(feedback_epoch, event_id, event_json, created_at) VALUES (?, ?, ?, ?)').run(nextEp, eventId, JSON.stringify(ev), nowMs);
      ctx.stateDb.exec('COMMIT');
    } catch (e) {
      try { ctx.stateDb.exec('ROLLBACK'); } catch {}
      throw e;
    }
    ctx._recordMaintenanceAudit({
      opId, requestId, directiveRef, actor: 'work_model_explicit', action: 'deactivate',
      entryId: targetId, prevVersion: existingDoc.version, nextVersion: existingDoc.version,
      patchSummary: { deactivated: true, claimId: cleanClaimId || null, scope: scopeObj, reason: reasonText },
      originalExpression: origExpr || reasonText,
      verificationStatus: 'pending_corpus_audit',
      sessionMeta,
      now: nowMs,
    });
    materializeIndex(ctx.root, ctx.stateDb, ctx.indexDb, { includeCorpus: false, host: ctx.host, runtimeDir: ctx.runtimeDir });
    return {
      recorded: true,
      action: 'deactivate',
      opId,
      directiveRef,
      id: targetId,
      version: existingDoc.version,
      eventId,
      claimId: cleanClaimId || null,
      scope: scopeObj,
      verificationStatus: 'pending_corpus_audit',
      authority: 'user_explicit',
    };
  }

  // Action: release_protection (explicitly clear userMaintained without deleting history or reviving revoked content)
  if (action === 'release_protection') {
    const targetId = String(args.id ?? '').trim();
    if (!targetId || !validEntryId(targetId)) {
      throw new Error('memory_remember(action="release_protection") 需要合法的条目 id。');
    }
    const existingDoc = ctx._loadVerifiedRaw(targetId);
    if (!existingDoc) {
      throw new Error(`找不到已发布条目：${targetId}`);
    }
    if (args.expectedVersion && existingDoc.version !== args.expectedVersion) {
      const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
      err.code = 'VERSION_CONFLICT';
      throw err;
    }
    const prevUm = existingDoc.meta.provenance?.userMaintained ?? {};
    const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
    const nextMeta = {
      ...existingDoc.meta,
      userMaintained: false,
      previousVersion: existingDoc.version,
      baseVersion: existingDoc.version,
      provenance: {
        ...(existingDoc.meta.provenance ?? {}),
        userMaintained: {
          markedBy: prevUm.markedBy ?? 'work_model_explicit',
          markedAt: prevUm.markedAt ?? nowIso,
          directiveRef: prevUm.directiveRef ?? directiveRef,
          originalExpression: prevUm.originalExpression || origExpr || targetId,
          history: [
            ...prevHist,
            {
              at: nowIso,
              actor: 'user',
              action: 'released',
              reason: String(args.reason || args.userDirective || '用户明确解除保护').slice(0, 400),
              prevVersion: existingDoc.version,
              opId,
            },
          ],
        },
      },
    };
    const rendered = renderCanonicalMarkdown(nextMeta, existingDoc.body ?? '', { claims: existingDoc.claims });
    const commit = commitSnapshot({
      root: ctx.root,
      stateDb: ctx.stateDb,
      requestId,
      txKind: 'remember_direct',
      operations: [{ kind: 'verified', id: targetId, content: rendered.content }],
      host: ctx.host,
      runtimeDir: ctx.runtimeDir,
    });
    ctx._recordMaintenanceAudit({
      opId, requestId, directiveRef, actor: 'work_model_explicit', action: 'release_protection',
      entryId: targetId, prevVersion: existingDoc.version, nextVersion: rendered.version,
      commitId: commit.commitId ?? null, snapshotId: commit.snapshotId ?? null,
      patchSummary: { userMaintained: { from: Boolean(existingDoc.meta.userMaintained), to: false } },
      originalExpression: nextMeta.provenance.userMaintained.originalExpression,
      verificationStatus: 'pending_corpus_audit',
      sessionMeta,
      now: nowMs,
    });
    materializeIndex(ctx.root, ctx.stateDb, ctx.indexDb, { includeCorpus: false, host: ctx.host, runtimeDir: ctx.runtimeDir });
    return {
      recorded: true,
      action: 'release_protection',
      opId,
      directiveRef,
      id: targetId,
      userMaintained: false,
      prevVersion: existingDoc.version,
      version: rendered.version,
      snapshotId: commit.snapshotId,
      verificationStatus: 'pending_corpus_audit',
    };
  }

  // Actions: create | update (immediate write to main + userMaintained=true + immutable snapshot + audit)
  const isCreate = action === 'create';
  let targetId = args.id && validEntryId(args.id) ? args.id : null;
  if (action === 'update' && !targetId) {
    throw new Error('memory_remember(action="update") 需要合法的条目 id。');
  }
  const existingDoc = targetId ? ctx._loadVerifiedRaw(targetId) : null;
  if (action === 'update' && !existingDoc) {
    throw new Error(`找不到要修订的已发布条目：${targetId}`);
  }
  if (isCreate && existingDoc) {
    const err = new Error(`ENTRY_ALREADY_EXISTS: 条目 "${targetId}" 已存在；如需修订请改用 action="update" 并绑定 expectedVersion。`);
    err.code = 'ENTRY_ALREADY_EXISTS';
    throw err;
  }
  if (existingDoc && args.expectedVersion && existingDoc.version !== args.expectedVersion) {
    const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
    err.code = 'VERSION_CONFLICT';
    throw err;
  }
  if (isCreate && (typeof args.text !== 'string' || !args.text.trim())) {
    throw new Error('memory_remember(action="create") 需要非空 text。');
  }

  const title = (typeof args.title === 'string' && args.title.trim())
    ? args.title.trim()
    : existingDoc?.title
      || String(args.text ?? '').trim().split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 80)
      || 'memory-entry';
  if (!targetId) {
    targetId = `mem-${slugifyId(title, 'note').slice(0, 32)}-${crypto.randomBytes(3).toString('hex')}`;
  }

  const baseMeta = existingDoc?.meta ?? {};
  const form = args.form ?? baseMeta.form ?? (args.cognitionKind ? 'cognition' : 'memory');
  const rawType = args.type ?? baseMeta.memType ?? 'knowledge';
  const isRuleType = ['rule', 'preference', 'principle', 'role', 'constraint'].includes(rawType);
  const memType = form === 'memory' ? (isRuleType ? 'rule' : rawType) : null;
  const ruleKind = memType === 'rule'
    ? (args.ruleKind ?? (rawType === 'rule' ? (baseMeta.ruleKind ?? 'principle') : rawType))
    : null;
  const cognitionKind = form === 'cognition' ? (args.cognitionKind ?? baseMeta.cognitionKind ?? 'project') : null;
  const prevUm = baseMeta.provenance?.userMaintained ?? {};
  const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
  const preservedOriginalExpr = prevUm.originalExpression || origExpr || title;
  const keepUserMaintained = (action === 'update' && args.preserveProtection === true)
    ? Boolean(baseMeta.userMaintained)
    : true;
  const nextProvenance = {
    ...(baseMeta.provenance ?? {}),
    origin: 'work_model_explicit',
    recordedAt: nowIso,
    ...(keepUserMaintained ? {
      userMaintained: {
        markedBy: prevUm.markedBy ?? 'work_model_explicit',
        markedAt: prevUm.markedAt ?? nowIso,
        directiveRef: prevUm.directiveRef ?? directiveRef,
        originalExpression: preservedOriginalExpr,
        history: [
          ...prevHist,
          {
            at: nowIso,
            actor: 'user',
            action: isCreate ? 'marked' : 'updated',
            reason: String(args.reason || args.userDirective || (isCreate ? '用户明确要求创建记忆' : '用户明确要求修订记忆')).slice(0, 400),
            prevVersion: existingDoc?.version ?? null,
            opId,
          },
        ],
      },
    } : {}),
  };
  if (!keepUserMaintained) {
    delete nextProvenance.userMaintained;
  }

  if (args.historical === true && form === 'cognition') {
    const err = new Error('HISTORICAL_COGNITION_FORBIDDEN: 禁止将 core/domain/project 认知卡标记为 historical: true。');
    err.code = 'HISTORICAL_COGNITION_FORBIDDEN';
    throw err;
  }

  const nextMeta = {
    ...baseMeta,
    form,
    memType,
    cognitionKind,
    ruleKind,
    strength: memType === 'rule' ? (args.strength ?? baseMeta.strength ?? 'default') : null,
    principleScope: memType === 'rule' && ruleKind === 'principle' ? (args.principleScope ?? baseMeta.principleScope ?? null) : null,
    knowledgeKind: memType === 'knowledge' ? (args.knowledgeKind ?? baseMeta.knowledgeKind ?? 'fact') : null,
    selfKind: args.selfKind !== undefined ? args.selfKind : (baseMeta.selfKind ?? null),
    craftKind: args.craftKind !== undefined ? args.craftKind : (baseMeta.craftKind ?? null),
    zone: args.zone ?? baseMeta.zone ?? (cognitionKind === 'project' ? 'project' : memType === 'idea' ? 'idea' : isRuleType ? 'craft' : 'knowledge'),
    track: args.track !== undefined ? args.track : (baseMeta.track ?? null),
    projectStatus: args.projectStatus !== undefined ? args.projectStatus : (baseMeta.projectStatus ?? null),
    timelineModule: args.timelineModule !== undefined ? args.timelineModule : (baseMeta.timelineModule ?? null),
    ideaStatus: args.ideaStatus !== undefined ? args.ideaStatus : (baseMeta.ideaStatus ?? null),
    falsifiedReason: args.falsifiedReason !== undefined ? args.falsifiedReason : (baseMeta.falsifiedReason ?? null),
    openQuestions: Array.isArray(args.openQuestions) ? args.openQuestions : (baseMeta.openQuestions ?? []),
    privacy: args.privacy ?? baseMeta.privacy ?? 'private',
    eventAt: args.eventAt ?? baseMeta.eventAt ?? todayIso,
    historical: args.historical !== undefined ? Boolean(args.historical) : Boolean(baseMeta.historical),
    outcome: args.outcome !== undefined ? args.outcome : (baseMeta.outcome ?? null),
    currentStage: args.currentStage !== undefined ? args.currentStage : (baseMeta.currentStage ?? null),
    nextStep: args.nextStep !== undefined ? args.nextStep : (baseMeta.nextStep ?? null),
    title,
    purpose: args.purpose !== undefined ? args.purpose : (baseMeta.purpose ?? ''),
    tags: Array.isArray(args.tags) ? args.tags : (baseMeta.tags ?? []),
    aliases: Array.isArray(args.aliases) ? args.aliases : (baseMeta.aliases ?? []),
    applicability: Array.isArray(args.applicability) ? args.applicability : (baseMeta.applicability ?? []),
    parameters: args.parameters !== undefined ? args.parameters : (baseMeta.parameters ?? {}),
    memberships: normMemberships !== null ? normMemberships : (baseMeta.memberships ?? []),
    relations: Array.isArray(args.relations) ? args.relations : (baseMeta.relations ?? []),
    userMaintained: keepUserMaintained,
    previousVersion: existingDoc?.version ?? null,
    baseVersion: existingDoc?.version ?? null,
    provenance: nextProvenance,
  };

  let nextBody;
  if (typeof args.text === 'string' && args.text.trim()) {
    nextBody = args.append && existingDoc?.body
      ? `${existingDoc.body.trimEnd()}\n\n${args.text.trim()}`
      : args.text.trim();
    if (!nextBody.startsWith('# ')) nextBody = `# ${title}\n\n${nextBody}`;
  } else {
    nextBody = existingDoc?.body ?? `# ${title}`;
  }
  const nextClaims = Array.isArray(args.claims) ? args.claims : (existingDoc?.claims ?? []);
  const rendered = renderCanonicalMarkdown(nextMeta, nextBody, { claims: nextClaims });
  const companionEvents = ctx._loadIntersectingPendingCaseEvents(targetId, { opId, action, nextVersion: rendered.version, now: nowMs });
  const commit = commitSnapshot({
    root: ctx.root,
    stateDb: ctx.stateDb,
    requestId,
    txKind: 'remember_direct',
    operations: [{ kind: 'verified', id: targetId, content: rendered.content }, { kind: 'delete_candidate', id: targetId }],
    host: ctx.host,
    runtimeDir: ctx.runtimeDir,
  });
  for (const ev of companionEvents) {
    appendLedgerEvent(ctx.root, ev, { host: ctx.host, runtimeDir: ctx.runtimeDir });
  }
  const diffSummary = {
    action,
    changedFields: Object.keys(args).filter((k) => !['action', 'requestId', 'expectedVersion', 'userDirective', 'userQuote', 'task'].includes(k) && !k.startsWith('_')),
    bodyChanged: nextBody !== (existingDoc?.body ?? null),
    prevVersion: existingDoc?.version ?? null,
    nextVersion: rendered.version,
    recheckedCaseIds: companionEvents.map((e) => e.reviewId),
  };
  ctx._recordMaintenanceAudit({
    opId, requestId, directiveRef, actor: 'work_model_explicit', action,
    entryId: targetId, prevVersion: existingDoc?.version ?? null, nextVersion: rendered.version,
    commitId: commit.commitId ?? null, snapshotId: commit.snapshotId ?? null,
    patchSummary: diffSummary,
    originalExpression: preservedOriginalExpr,
    verificationStatus: 'pending_corpus_audit',
    sessionMeta,
    now: nowMs,
  });
  materializeIndex(ctx.root, ctx.stateDb, ctx.indexDb, { includeCorpus: false, host: ctx.host, runtimeDir: ctx.runtimeDir });

  return {
    recorded: true,
    action,
    opId,
    directiveRef,
    publication: 'published',
    zone: nextMeta.zone,
    id: targetId,
    prevVersion: existingDoc?.version ?? null,
    version: rendered.version,
    userMaintained: keepUserMaintained,
    snapshotId: commit.snapshotId,
    verificationStatus: 'pending_corpus_audit',
    diffSummary,
    rollbackHint: `如需撤回，可按操作号 ${opId} 回退。`,
  };
}
