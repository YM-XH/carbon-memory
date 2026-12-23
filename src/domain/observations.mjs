import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, getDeviceId, resolveLayout, sha256Canonical } from '../core/constants.mjs';
import { appendJsonlSynced, statSafe } from '../core/fs-atomic.mjs';
import { RULE_KINDS } from './types.mjs';

export const NEGATIVE_VERDICTS = new Set(['refutes', 'rolled_back', 'revoked']);
export const FEEDBACK_VERDICTS = new Set(['adopted', 'supports', 'refutes', 'rolled_back', 'inconclusive', 'withdrawn', 'revoked']);
export const FEEDBACK_METHODS = new Set(['experiment', 'proof', 'primary-source', 'work-result']);
export const INDEPENDENT_METHODS = new Set(['experiment', 'proof', 'primary-source']);

function cleanStr(value, maxLen = 240, field = 'field') {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen || value.includes('\0')) {
    throw new Error(`Invalid or empty ${field} (max ${maxLen} chars).`);
  }
  return value.trim();
}

export function normalizeConditionsDict(input) {
  if (input == null) return {};
  if (typeof input === 'string') return { description: cleanStr(input, 256, 'condition') };
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 16) {
    throw new Error('conditions/scope must be a flat object with at most 16 keys.');
  }
  const out = {};
  for (const k of Object.keys(input).sort()) {
    if (!/^[\p{L}\p{N}_-]{1,48}$/u.test(k) || ['__proto__', 'constructor', 'prototype'].includes(k)) {
      throw new Error(`Invalid condition key: '${k}'`);
    }
    const v = input[k];
    if (v === undefined || v === null) continue;
    const strVal = typeof v === 'boolean' || Number.isFinite(v) ? String(v) : String(v);
    out[k] = cleanStr(strVal, 256, `condition.${k}`);
  }
  return out;
}

// Per Spec §4.3.4: Cross-channel same-source deduplication
export function computeEvidenceKey({ space = 'feedback', id, version, source = null }) {
  if (source && source.record && source.revision) {
    return JSON.stringify(['corpus', String(source.record), String(source.revision)]);
  }
  return JSON.stringify([String(space), String(id), String(version ?? '')]);
}

// Per Spec §1.4.2: Global unique causal eventId
export function computeEventId({ deviceId, feedbackId, parentEventIds = [], signature, observedAt }) {
  const sortedParents = [...new Set(parentEventIds)].sort();
  return sha256Canonical([String(deviceId), String(feedbackId), sortedParents, String(signature), Number(observedAt)]);
}

export function readAllLedgerEvents(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.ledgerDir)?.isDirectory()) return [];
  const files = fs
    .readdirSync(layout.ledgerDir)
    .filter((f) => /^events\..+\.jsonl$/.test(f))
    .sort();
  const seen = new Map();
  for (const file of files) {
    const raw = fs.readFileSync(path.join(layout.ledgerDir, file), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && ev.eventId && !seen.has(ev.eventId)) {
          seen.set(ev.eventId, ev);
        }
      } catch {
        // Ignore truncated trailing line
      }
    }
  }
  return [...seen.values()].sort((a, b) => (a.observedAt - b.observedAt) || a.eventId.localeCompare(b.eventId));
}

// Compute DAG leaves: an event is a leaf iff no other event lists it in parentEventIds
export function computeCausalLeaves(events) {
  const parentSet = new Set();
  for (const ev of events) {
    for (const p of ev.parentEventIds ?? []) parentSet.add(p);
  }
  return events.map((ev) => ({ ...ev, isLeaf: !parentSet.has(ev.eventId) }));
}

export function appendLedgerEvent(root, event, opts = {}) {
  const layout = resolveLayout(root, opts);
  appendJsonlSynced(layout.deviceLedgerFile, event);
  return event;
}

// Work-side immediate feedback / adoption recording (Spec §1.4.2, §1.4.3, §3.3.5)
export function recordWorkFeedback({
  root,
  stateDb,
  indexDb = null,
  targetRow, // { id, version, form, memType, ruleKind, ref, claims? }
  input,
  host,
  runtimeDir,
  now = Date.now(),
}) {
  const deviceId = getDeviceId(host);
  const {
    task,
    verdict,
    claimId = '',
    adoptedFor = null,
    scope: rawScope,
    parameters: rawParams,
    method: rawMethod = 'work-result',
    evidence: rawEvidence,
    userQuote: rawUserQuote,
    source: rawSource,
    corrects = null,
    authority: _ignoredClientAuthority = null,
  } = input ?? {};
  // Server-assigned authority only (Spec v0.16 §4.3): NEVER trust client-supplied authority!
  const effectiveAuthority = input?._serverAuthority && ['user_explicit', 'adjudicated', 'model_observed', 'legacy_unknown'].includes(input._serverAuthority)
    ? input._serverAuthority
    : 'user_explicit';

  if (!FEEDBACK_VERDICTS.has(verdict)) {
    throw new Error(`Invalid verdict '${verdict}'.`);
  }
  const cleanTask = cleanStr(task, 160, 'task');
  const cleanClaimId = String(claimId ?? '').trim();
  const matchedClaim = cleanClaimId && Array.isArray(targetRow.claims)
    ? targetRow.claims.find((c) => c.claimId === cleanClaimId)
    : null;
  const claimVersion = matchedClaim?.claimVersion ?? targetRow.claimVersion ?? targetRow.version;

  // Locate prior leaf event if corrects is provided
  const allLedger = readAllLedgerEvents(root, { host, runtimeDir });
  const feedbackEvents = allLedger.filter((e) => e.kind === 'feedback');
  const prior = corrects
    ? feedbackEvents
        .filter((e) =>
          (corrects.eventId && e.eventId === corrects.eventId) ||
          (corrects.feedbackId && e.feedbackId === corrects.feedbackId && (corrects.revision == null || e.feedbackRevision === corrects.revision)),
        )
        .sort((a, b) => b.feedbackRevision - a.feedbackRevision)[0] ?? null
    : null;

  if (corrects && (!prior || prior.id !== targetRow.id)) {
    throw new Error('corrects must reference an existing feedback event for the same target entry.');
  }

  const scope = normalizeConditionsDict(rawScope ?? prior?.scope ?? {});
  const parameters = normalizeConditionsDict(rawParams ?? prior?.parameters ?? {});
  const source = rawSource?.record
    ? { record: cleanStr(rawSource.record, 256, 'source.record'), revision: cleanStr(String(rawSource.revision ?? ''), 128, 'source.revision') }
    : prior?.source ?? null;
  const cleanAdoptedFor = adoptedFor != null ? cleanStr(adoptedFor, 500, 'adoptedFor') : null;

  // Handle pure adoption ('adopted') -> outcome_state = 'unobserved'
  if (verdict === 'adopted') {
    if (!cleanAdoptedFor || corrects) {
      throw new Error('verdict="adopted" requires non-empty adoptedFor and forbids corrects.');
    }
    const useKey = sha256Canonical([targetRow.id, targetRow.version, cleanClaimId, claimVersion, cleanTask, cleanAdoptedFor, scope]);
    const signature = sha256Canonical({ kind: 'use', useKey, adoptedFor: cleanAdoptedFor, scope });
    const eventId = computeEventId({ deviceId, feedbackId: useKey, parentEventIds: [], signature, observedAt: now });
    const useEvent = {
      schema: 'ym-ledger-event-v1',
      kind: 'use',
      eventId,
      useKey,
      feedbackId: useKey,
      parentEventIds: [],
      feedbackRevision: 1,
      boundCommitId: null,
      deviceId,
      id: targetRow.id,
      version: targetRow.version,
      claimId: cleanClaimId,
      claimVersion,
      taskId: cleanTask,
      shortRef: targetRow.ref ?? null,
      adoptedFor: cleanAdoptedFor,
      scope,
      outcomeState: 'unobserved',
      signature,
      observedAt: now,
    };
    appendLedgerEvent(root, useEvent, { host, runtimeDir });
    if (stateDb) {
      stateDb.prepare(`
        INSERT INTO memory_value_telemetry (entry_id, claim_id, claim_version, adopted_unobserved_count, last_used_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(entry_id, claim_id, claim_version) DO UPDATE SET
          adopted_unobserved_count = adopted_unobserved_count + 1,
          last_used_at = excluded.last_used_at
      `).run(targetRow.id, cleanClaimId, claimVersion, now);
    }
    if (indexDb) {
      indexDb.prepare(`
        INSERT OR IGNORE INTO observation_uses (
          use_key, event_id, device_id, id, version, claim_id, claim_version,
          task_id, short_ref, adopted_for, scope_json, outcome_state, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unobserved', ?)
      `).run(
        useKey, eventId, deviceId, targetRow.id, targetRow.version, cleanClaimId, claimVersion,
        cleanTask, targetRow.ref ?? null, cleanAdoptedFor, JSON.stringify(scope), now,
      );
    }
    return {
      recorded: true,
      queued: 0,
      eventId,
      id: targetRow.id,
      version: targetRow.version,
      claimId: cleanClaimId,
      claimVersion,
      adoptedFor: cleanAdoptedFor,
      outcomeState: 'unobserved',
      invalidatedRefs: [],
      requiresLearning: false,
    };
  }

  // Validation for non-adopted verdicts
  if (verdict === 'withdrawn' && !prior) {
    throw new Error('verdict="withdrawn" requires corrects referencing an existing feedback.');
  }
  const evidence = cleanStr(rawEvidence, 3000, 'evidence');
  if (!FEEDBACK_METHODS.has(rawMethod)) {
    throw new Error(`Invalid feedback method '${rawMethod}'.`);
  }
  const isRuleOrDecision =
    targetRow.memType === 'rule' ||
    targetRow.memType === 'decision' ||
    RULE_KINDS.includes(targetRow.ruleKind) ||
    RULE_KINDS.includes(targetRow.memType);

  if (verdict === 'revoked') {
    const q = typeof rawUserQuote === 'string' ? rawUserQuote.trim() : '';
    if (!isRuleOrDecision || !q || rawMethod !== 'primary-source' || !evidence.includes(q)) {
      throw new Error('verdict="revoked" requires rule/decision target, method="primary-source", and verbatim userQuote inside evidence.');
    }
  }
  if (prior?.verdict === 'revoked') {
    const q = typeof rawUserQuote === 'string' ? rawUserQuote.trim() : '';
    if (!q || rawMethod !== 'primary-source' || !evidence.includes(q)) {
      throw new Error('Modifying a revoked rule requires new first-party userQuote and method="primary-source".');
    }
  }

  const body = {
    verdict,
    method: rawMethod,
    evidence,
    scope,
    parameters,
    source,
    ...(rawUserQuote ? { userQuote: cleanStr(rawUserQuote, 1500, 'userQuote') } : {}),
  };
  const signature = sha256Canonical(body);
  const feedbackId = prior?.feedbackId ?? sha256Canonical([targetRow.id, targetRow.version, cleanClaimId, source ?? [cleanTask, body]]);
  const sameChain = feedbackEvents.filter((e) => e.feedbackId === feedbackId);
  const latestInChain = sameChain.sort((a, b) => b.feedbackRevision - a.feedbackRevision)[0] ?? null;

  if (source) {
    const conflictSource = feedbackEvents.find(
      (e) =>
        e.id === targetRow.id &&
        e.version === targetRow.version &&
        e.claimId === cleanClaimId &&
        e.source?.record === source.record &&
        e.source?.revision === source.revision &&
        e.feedbackId !== feedbackId,
    );
    if (conflictSource) {
      throw new Error('This corpus source (record, revision) is already bound to another feedback on this version.');
    }
  }

  const parentEventIds = latestInChain ? [latestInChain.eventId] : [];
  const feedbackRevision = (latestInChain?.feedbackRevision ?? 0) + 1;
  const eventId = computeEventId({ deviceId, feedbackId, parentEventIds, signature, observedAt: now });
  const evidenceKey = computeEvidenceKey({
    space: 'feedback',
    id: eventId,
    version: String(feedbackRevision),
    source,
  });

  const fbEvent = {
    schema: 'ym-ledger-event-v1',
    kind: 'feedback',
    eventId,
    legacyFeedbackJobId: null,
    feedbackId,
    parentEventIds,
    feedbackRevision,
    boundCommitId: null, // Immediate work feedback takes effect right away
    deviceId,
    evidenceKey,
    id: targetRow.id,
    version: targetRow.version,
    claimId: cleanClaimId,
    claimVersion,
    taskId: cleanTask,
    shortRef: targetRow.ref ?? null,
    ...body,
    adoptedFor: cleanAdoptedFor,
    authority: effectiveAuthority,
    rootEvidenceKeys: Array.isArray(input?._rootEvidenceKeys) ? input._rootEvidenceKeys : [],
    isDerivedEcho: Boolean(input?._isDerivedEcho),
    signature,
    observedAt: now,
  };

  // 1. Append to portable device ledger first
  appendLedgerEvent(root, fbEvent, { host, runtimeDir });

  // 2. Atomically bump feedback_epoch + buffer into state.sqlite.recent_feedback_buffer + queue feedback_jobs
  let newFeedbackEpoch = 0;
  if (stateDb) {
    stateDb.exec('BEGIN IMMEDIATE');
    try {
      const vis = stateDb.prepare('SELECT feedback_epoch FROM visibility_state WHERE singleton_id = 1').get();
      newFeedbackEpoch = (vis?.feedback_epoch ?? 0) + 1;
      stateDb.prepare('UPDATE visibility_state SET feedback_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(
        newFeedbackEpoch,
        now,
      );
      stateDb.prepare(`
        INSERT INTO recent_feedback_buffer(feedback_epoch, event_id, event_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(newFeedbackEpoch, eventId, JSON.stringify(fbEvent), now);

      // Supersede prior jobs in the same feedbackId chain
      if (latestInChain) {
        stateDb.prepare(`
          UPDATE feedback_jobs SET status = 'superseded', outcome = 'superseded', updated_at = ?
          WHERE feedback_id = ? AND status IN ('pending', 'retry_wait')
        `).run(now, feedbackId);
      }

      if (verdict !== 'withdrawn') {
        stateDb.prepare(`
          INSERT OR REPLACE INTO feedback_jobs (
            event_id, legacy_feedback_job_id, feedback_id, feedback_revision,
            target_id, target_version, claim_id, claim_version,
            status, outcome, attempts, next_retry_at, last_error, last_task_id, last_request_id, created_at, updated_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, NULL, NULL, ?, NULL, ?, ?)
        `).run(eventId, feedbackId, feedbackRevision, targetRow.id, targetRow.version, cleanClaimId, claimVersion, cleanTask, now, now);
      }

      // Telemetry update
      if (verdict === 'supports') {
        stateDb.prepare(`
          INSERT INTO memory_value_telemetry (entry_id, claim_id, claim_version, adopted_supported_count, last_used_at)
          VALUES (?, ?, ?, 1, ?)
          ON CONFLICT(entry_id, claim_id, claim_version) DO UPDATE SET
            adopted_supported_count = adopted_supported_count + 1,
            last_used_at = excluded.last_used_at
        `).run(targetRow.id, cleanClaimId, claimVersion, now);
      } else if (NEGATIVE_VERDICTS.has(verdict)) {
        stateDb.prepare(`
          INSERT INTO memory_value_telemetry (entry_id, claim_id, claim_version, adopted_refuted_count, last_used_at)
          VALUES (?, ?, ?, 1, ?)
          ON CONFLICT(entry_id, claim_id, claim_version) DO UPDATE SET
            adopted_refuted_count = adopted_refuted_count + 1,
            last_used_at = excluded.last_used_at
        `).run(targetRow.id, cleanClaimId, claimVersion, now);
      }

      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  // Update matching adoption use outcome_state if indexDb is writable
  if (indexDb && ['supports', 'refutes', 'rolled_back'].includes(verdict)) {
    const outcomeMap = { supports: 'supported', refutes: 'refuted', rolled_back: 'rolled_back' };
    try {
      indexDb.prepare(`
        UPDATE observation_uses SET outcome_state = ?
        WHERE id = ? AND claim_id = ? AND task_id = ? AND outcome_state = 'unobserved'
      `).run(outcomeMap[verdict], targetRow.id, cleanClaimId, cleanTask);
    } catch {
      // Read-only indexDb will pick this up during materialization
    }
  }

  const isNegative = NEGATIVE_VERDICTS.has(verdict);
  return {
    recorded: true,
    queued: verdict !== 'withdrawn' ? 1 : 0,
    eventId,
    feedbackId,
    feedbackRevision,
    feedbackEpoch: newFeedbackEpoch,
    id: targetRow.id,
    version: targetRow.version,
    claimId: cleanClaimId,
    claimVersion,
    verdict,
    scope,
    parameters,
    invalidatedRefs: isNegative && targetRow.ref ? [targetRow.ref] : [],
    affectedClaimId: cleanClaimId || null,
    requiresLearning: verdict !== 'withdrawn',
  };
}

export function scopeRelevance(scope = {}, requested = {}) {
  const entries = Object.entries(scope ?? {});
  if (entries.length === 0) return 'matching';
  let unknown = false;
  for (const [k, v] of entries) {
    if (!Object.hasOwn(requested, k)) {
      unknown = true;
    } else if (String(requested[k]).toLowerCase() !== String(v).toLowerCase()) {
      return 'outside';
    }
  }
  return unknown ? 'unknown' : 'matching';
}

// Compute entry-level and claim-level restrictions & useState (Spec §1.2.3, §1.4.3, §3.3.2)
export function evaluateRestrictions(entry, {
  claims = [],
  leafEvents = [], // active leaf observation_events (including unmaterialized delta from recent_feedback_buffer!)
  allEventsByFeedbackId = new Map(),
  requestedConditions = {},
  requestedParameters = {},
  committedSnapshotCommitIds = null, // Set of ancestor commitIds if checking bound_commit_id
  resolveDependency = null, // (id) => { entry, claims }
  seen = new Set(),
} = {}) {
  const mergedContext = { ...requestedConditions, ...requestedParameters };
  const addressed = Array.isArray(entry.provenance?.addresses) ? entry.provenance.addresses : [];
  const isRuleLike =
    entry.memType === 'rule' ||
    entry.memType === 'decision' ||
    RULE_KINDS.includes(entry.ruleKind);

  const restrictions = [];
  const claimRestrictions = {};

  const isEventVisible = (ev) => {
    if (!ev.bound_commit_id && !ev.boundCommitId) return true;
    if (!committedSnapshotCommitIds) return true;
    return committedSnapshotCommitIds.has(ev.bound_commit_id ?? ev.boundCommitId);
  };

  const isAddressed = (ev) => {
    if (ev.is_resolved === 1 || ev.isResolved === true) return true;
    return addressed.some((a) =>
      (a.eventId && a.eventId === (ev.event_id ?? ev.eventId)) ||
      (a.feedbackId && a.feedbackId === (ev.feedback_id ?? ev.feedbackId) &&
        (a.revision == null || a.revision === (ev.feedback_revision ?? ev.feedbackRevision))),
    );
  };

  const pushWarning = (targetClaimId, ev, code, scopeObj) => {
    const match = scopeRelevance(scopeObj, mergedContext);
    if (match === 'outside') return;
    const isRevoked = ev?.verdict === 'revoked';
    const inactive = isRevoked || (isRuleLike && code !== 'stale_dependency' && match === 'matching');
    const state = inactive ? 'inactive' : match === 'unknown' ? 'needs_conditions' : 'blocked';
    const message = inactive
      ? '规则或决策已停用，请勿执行。'
      : code === 'stale_dependency'
        ? '依据已变化或被撤回，重新核实后才能采用。'
        : match === 'unknown'
          ? '存在特定条件下的反例且当前条件未知，不能默认采用。'
          : code === 'rolled_back'
            ? '当前条件曾回滚，停止沿用原判断。'
            : '当前条件存在未解决反例，停止沿用原判断。';
    const warning = {
      code,
      state,
      scope: scopeObj,
      message,
      eventId: ev?.event_id ?? ev?.eventId ?? null,
      feedbackId: ev?.feedback_id ?? ev?.feedbackId ?? null,
      revision: ev?.feedback_revision ?? ev?.feedbackRevision ?? null,
      claimId: targetClaimId || '',
    };
    if (targetClaimId) {
      claimRestrictions[targetClaimId] = claimRestrictions[targetClaimId] ?? [];
      claimRestrictions[targetClaimId].push(warning);
    } else {
      restrictions.push(warning);
    }
  };

  // 1. Check active unresolved negative events — bound by (id, claim_id) across document revisions!
  // v0.16 Authority gate (§4.3):
  // - `model_observed` NEVER restricts useState/canApply
  // - `legacy_unknown` applies ONLY to its original entry.version (cannot expand to newer revisions!)
  // - `user_explicit` and `adjudicated` apply across revisions for matching (id, claim_id, scope)
  for (const ev of leafEvents) {
    if (ev.id !== entry.id) continue;
    if (!isEventVisible(ev)) continue;
    if (!NEGATIVE_VERDICTS.has(ev.verdict)) continue;
    if (isAddressed(ev)) continue;
    const evAuthority = ev.authority ?? 'legacy_unknown';
    if (evAuthority === 'model_observed') continue;
    if (evAuthority === 'legacy_unknown' && ev.version && entry.version && ev.version !== entry.version) continue;
    const evScope = typeof ev.scope_json === 'string' ? JSON.parse(ev.scope_json || '{}') : (ev.scope ?? {});
    const evParams = typeof ev.parameters_json === 'string' ? JSON.parse(ev.parameters_json || '{}') : (ev.parameters ?? {});
    const combinedScope = { ...evScope, ...evParams };
    const evClaimId = ev.claim_id ?? ev.claimId ?? '';
    pushWarning(evClaimId, ev, ev.verdict, combinedScope);
  }

  // 2. Check if any addressed feedback was subsequently withdrawn or changed -> stale_dependency (never revive old global claim!)
  const allEventsByEventId = new Map();
  for (const ev of leafEvents) {
    const eid = ev.event_id ?? ev.eventId;
    if (eid) allEventsByEventId.set(eid, ev);
  }
  for (const ev of allEventsByFeedbackId.values()) {
    const eid = ev?.event_id ?? ev?.eventId;
    if (eid && !allEventsByEventId.has(eid)) allEventsByEventId.set(eid, ev);
  }
  for (const a of addressed) {
    const latest = (a.feedbackId ? allEventsByFeedbackId.get(a.feedbackId) : null)
      ?? (a.eventId ? allEventsByEventId.get(a.eventId) : null);
    if (!latest || (a.revision != null && (latest.feedback_revision ?? latest.feedbackRevision) !== a.revision) || latest.verdict === 'withdrawn') {
      pushWarning(a.claimId ?? '', latest, 'stale_dependency', a.scope ?? {});
    }
  }

  // 3. Cognition basis staleness check
  if (resolveDependency && entry.form === 'cognition' && !seen.has(entry.id)) {
    seen.add(entry.id);
    for (const b of entry.basis ?? []) {
      if (b.space !== 'main' || !b.version || (b.id === entry.id && b.version !== entry.version)) continue;
      const dep = resolveDependency(b.id);
      if (!dep || dep.version !== b.version) {
        pushWarning('', null, 'stale_dependency', {});
        if (restrictions.length > 0) {
          restrictions.at(-1).dependency = { id: b.id, reason: !dep ? 'unavailable' : 'version_changed' };
        }
        break;
      }
    }
    seen.delete(entry.id);
  }

  // Determine overall useState
  const allWarnings = [...restrictions, ...Object.values(claimRestrictions).flat()];
  const rankState = (wList) => {
    if (wList.some((w) => w.state === 'inactive')) return 'inactive';
    if (wList.some((w) => w.state === 'blocked')) return 'blocked';
    if (wList.some((w) => w.state === 'needs_conditions')) return 'needs_conditions';
    return 'effective';
  };

  // For multi-claim entries: if ONLY specific claims are restricted while other claims are clean,
  // entry-level useState stays 'effective' unless ALL claims or entry-level itself is restricted!
  const entryDirectState = rankState(restrictions);
  let useState = entryDirectState;
  if (entryDirectState === 'effective' && claims.length > 0 && Object.keys(claimRestrictions).length > 0) {
    const allClaimsRestricted = claims.every((c) => (claimRestrictions[c.claimId]?.length ?? 0) > 0);
    if (allClaimsRestricted) {
      useState = rankState(allWarnings);
    }
  } else if (entryDirectState === 'effective' && claims.length === 0 && allWarnings.length > 0) {
    useState = rankState(allWarnings);
  }

  return {
    useState,
    canApply: useState === 'effective',
    restrictions,
    claimRestrictions,
  };
}
