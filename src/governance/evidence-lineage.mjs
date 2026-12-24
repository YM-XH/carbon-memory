import crypto from 'node:crypto';
import { sha256Canonical } from '../core/constants.mjs';
import { readCorpusRecordAt } from '../corpus/session-window.mjs';

const EXPLICIT_MAINT_DIRECTIVE_RE = /(?:记住|帮我记|记下来|写入|修改|更新|改为|改成|停用|撤销|删除|解除保护|保护|以后(?:都|一律|不要|别)|remember|save|update|deactivate|revoke|release\s+protection|stop\s+using)/iu;
const INTERROGATIVE_END_RE = /[?？]\s*$/;
const HEDGING_RE = /(?:是否|要不要|能不能|可以吗|行吗|对吗|是不是|好像|大概|也许|可能|试试看|先试试)/u;

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function makeCorpusRootKey(ref) {
  const id = ref?.id ?? '';
  const version = ref?.version ?? '';
  const part = ref?.part ?? '';
  const hasRange = Number.isInteger(ref?.start) && Number.isInteger(ref?.end);
  const expId = ref?.experimentId ? `:exp=${ref.experimentId}` : '';
  if (part || hasRange || expId) {
    return `corpus:${id}:${version}:${part}:${hasRange ? `${ref.start}-${ref.end}` : ''}${expId}`;
  }
  return `corpus:${id}:${version}`;
}

// Recursively expand basis / evidenceRefs down to leaf rootEvidenceKeys with cycle protection (v0.16 §8.3, T12).
export function expandRootEvidenceKeys(indexDb, basisList = [], { maxDepth = 16 } = {}) {
  const list = Array.isArray(basisList) ? basisList : [];
  const rootKeys = new Set();
  const missingLineageGaps = [];
  const visitedCycles = [];

  const walk = (item, trail, depth) => {
    if (!item || typeof item !== 'object') return;
    if (depth > maxDepth) {
      missingLineageGaps.push({ reason: 'max_depth_exceeded', id: item.id ?? null, space: item.space ?? null });
      return;
    }
    const space = item.space || 'main';
    const id = item.id;
    const version = item.version || '';
    if (!id) {
      if (item.experimentId) {
        rootKeys.add(`exp:${item.experimentId}`);
      }
      return;
    }

    if (space === 'corpus') {
      rootKeys.add(makeCorpusRootKey(item));
      return;
    }
    if (space === 'external' || space === 'experiment' || space === 'feedback') {
      rootKeys.add(`${space}:${id}:${version}${item.experimentId ? `:exp=${item.experimentId}` : ''}`);
      return;
    }

    const nodeKey = `${space}:${id}:${version || 'latest'}`;
    if (trail.has(nodeKey)) {
      visitedCycles.push(nodeKey);
      return;
    }

    if (!indexDb) {
      missingLineageGaps.push({ reason: 'index_unavailable', id, space, version });
      return;
    }

    const row = version
      ? indexDb.prepare('SELECT basis_json FROM entries WHERE space = ? AND id = ? AND version = ? LIMIT 1').get(space, id, version)
      : indexDb.prepare("SELECT basis_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(space, id);

    if (!row) {
      missingLineageGaps.push({ reason: 'missing_entry', space, id, version });
      return;
    }
    const children = parseJson(row.basis_json, []);
    if (!Array.isArray(children) || children.length === 0) {
      missingLineageGaps.push({ reason: 'no_root_basis', space, id, version });
      return;
    }

    const nextTrail = new Set(trail);
    nextTrail.add(nodeKey);
    for (const ch of children) {
      walk(ch, nextTrail, depth + 1);
    }
  };

  for (const b of list) {
    walk(b, new Set(), 0);
  }

  return {
    rootEvidenceKeys: [...rootKeys].sort(),
    missingLineageGaps,
    visitedCycles: [...new Set(visitedCycles)],
  };
}

// Classify whether a turn is a derived echo of previously delivered memory (v0.16 §8.3, T12, T18).
// Strictly checks ONLY deliveries occurring BEFORE turnStartedAt / turnOrder (never back-dates post-utterance search!).
export function classifyDerivedEcho({
  deliveredEvents = [],
  turnStartedAt = null,
  turnOrder = null,
  newRootEvidenceKeys = [],
  priorRootEvidenceKeys = [],
  sessionStatus = 'linked',
} = {}) {
  const events = Array.isArray(deliveredEvents) ? deliveredEvents : [];
  const priorDeliveries = events.filter((ev) => {
    if (!ev || typeof ev !== 'object') return false;
    if (Number.isInteger(turnOrder) && Number.isInteger(ev.turnOrder)) {
      return ev.turnOrder < turnOrder;
    }
    if (Number.isFinite(turnStartedAt) && Number.isFinite(ev.deliveredAt)) {
      return ev.deliveredAt < turnStartedAt;
    }
    return false;
  });

  const echoedFromIds = [...new Set(
    priorDeliveries.flatMap((ev) => (Array.isArray(ev.entryIds) ? ev.entryIds : (ev.entryId ? [ev.entryId] : []))).filter(Boolean),
  )];
  const deliveredRootKeys = priorDeliveries.flatMap((ev) => (Array.isArray(ev.rootEvidenceKeys) ? ev.rootEvidenceKeys : [])).filter(Boolean);
  const priorKeySet = new Set([...priorRootEvidenceKeys, ...deliveredRootKeys].filter(Boolean));
  const uniqueNew = [...new Set((newRootEvidenceKeys ?? []).filter(Boolean))];
  const independentNewKeys = uniqueNew.filter((k) => !priorKeySet.has(k));

  if (sessionStatus === 'session_unknown' && independentNewKeys.length === 0) {
    return {
      isDerivedEcho: false,
      lineageConfidence: 'unknown',
      independentNewKeys: [],
      independentEvidenceDelta: 0,
      echoedFromIds,
      priorDeliveryCount: priorDeliveries.length,
    };
  }

  if (echoedFromIds.length > 0 && independentNewKeys.length === 0) {
    return {
      isDerivedEcho: true,
      lineageConfidence: 'verified',
      independentNewKeys: [],
      independentEvidenceDelta: 0,
      echoedFromIds,
      priorDeliveryCount: priorDeliveries.length,
    };
  }

  return {
    isDerivedEcho: false,
    lineageConfidence: sessionStatus === 'linked' ? 'verified' : 'unknown',
    independentNewKeys,
    independentEvidenceDelta: independentNewKeys.length,
    echoedFromIds,
    priorDeliveryCount: priorDeliveries.length,
  };
}

// ===== Short-lived Session Tokens & Persistent Delivery Log (stored in state.runtime_kv, survives MCP restarts) =====

const SESSION_TOKEN_PREFIX = 'session_token:';
const SESSION_DELIVERY_PREFIX = 'session_delivery:';

export function issueSessionToken(stateDb, { platform, hostInstance = 'default', sessionId, ttlMs = 3600_000, now = Date.now() }) {
  if (!stateDb || stateDb._isReadOnly || !platform || !sessionId) return null;
  const token = `yst-${crypto.randomBytes(16).toString('hex')}`;
  const payload = {
    platform: String(platform),
    hostInstance: String(hostInstance || 'default'),
    sessionId: String(sessionId),
    issuedAt: now,
    expiresAt: now + Math.max(1000, Number(ttlMs) || 3600_000),
  };
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(`${SESSION_TOKEN_PREFIX}${token}`, JSON.stringify(payload), now);
  return { token, ...payload };
}

export function verifySessionToken(stateDb, token, { platform = null, hostInstance = null, now = Date.now() } = {}) {
  if (!stateDb || !token || typeof token !== 'string') {
    return { ok: false, expired: false, reason: 'missing_token' };
  }
  const row = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(`${SESSION_TOKEN_PREFIX}${token}`);
  if (!row) return { ok: false, expired: false, reason: 'unknown_token' };
  const data = parseJson(row.value_json, null);
  if (!data) return { ok: false, expired: false, reason: 'corrupt_token' };
  if (platform && data.platform !== String(platform)) {
    return { ok: false, expired: false, reason: 'platform_mismatch' };
  }
  if (hostInstance && data.hostInstance !== String(hostInstance)) {
    return { ok: false, expired: false, reason: 'host_instance_mismatch' };
  }
  if (now > data.expiresAt) {
    return { ok: false, expired: true, reason: 'token_expired', sessionId: data.sessionId, platform: data.platform };
  }
  return { ok: true, expired: false, sessionId: data.sessionId, platform: data.platform, hostInstance: data.hostInstance, expiresAt: data.expiresAt };
}

export function recordSessionDelivery(stateDb, {
  platform = 'unknown',
  hostInstance = 'default',
  sessionId,
  turnId = null,
  turnOrder = null,
  entries = [],
  deliveredAt = Date.now(),
} = {}) {
  if (!stateDb || stateDb._isReadOnly || !sessionId || !Array.isArray(entries) || entries.length === 0) return false;
  const key = `${SESSION_DELIVERY_PREFIX}${platform}:${sessionId}`;
  const existingRow = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(key);
  const existing = parseJson(existingRow?.value_json, []);
  const cleanEntries = entries.map((e) => ({
    id: e.id ?? e.entryId ?? null,
    version: e.version ?? null,
    rootEvidenceKeys: Array.isArray(e.rootEvidenceKeys) ? e.rootEvidenceKeys : [],
  })).filter((e) => e.id);
  if (cleanEntries.length === 0) return false;
  const next = [
    ...(Array.isArray(existing) ? existing.slice(-199) : []),
    {
      platform,
      hostInstance,
      sessionId,
      turnId,
      turnOrder: Number.isInteger(turnOrder) ? turnOrder : null,
      deliveredAt,
      entryIds: cleanEntries.map((e) => e.id),
      versions: Object.fromEntries(cleanEntries.map((e) => [e.id, e.version])),
      rootEvidenceKeys: [...new Set(cleanEntries.flatMap((e) => e.rootEvidenceKeys))],
    },
  ];
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(key, JSON.stringify(next), deliveredAt);
  return true;
}

export function listPriorSessionDeliveries(stateDb, { platform = 'unknown', sessionId, beforeTimestamp = null, beforeTurnOrder = null } = {}) {
  if (!stateDb || !sessionId) return [];
  const key = `${SESSION_DELIVERY_PREFIX}${platform}:${sessionId}`;
  const row = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(key);
  const list = parseJson(row?.value_json, []);
  if (!Array.isArray(list)) return [];
  return list.filter((ev) => {
    if (Number.isInteger(beforeTurnOrder) && Number.isInteger(ev.turnOrder)) {
      return ev.turnOrder < beforeTurnOrder;
    }
    if (Number.isFinite(beforeTimestamp) && Number.isFinite(ev.deliveredAt)) {
      return ev.deliveredAt < beforeTimestamp;
    }
    return true;
  });
}

// ===== Post-hoc Maintenance Audit Correlation (v0.16 §8.3, T01, T18) =====

export function correlateMaintenanceAuditsWithCorpus(stateDb, indexDb, root, { opId = null, now = Date.now() } = {}) {
  if (!stateDb || !indexDb) {
    return { processed: 0, verified: 0, flagged: 0, missingCorpus: 0, sessionUnknown: 0, details: [] };
  }
  const audits = opId
    ? stateDb.prepare('SELECT * FROM maintenance_audits WHERE op_id = ?').all(opId)
    : stateDb.prepare("SELECT * FROM maintenance_audits WHERE verification_status IN ('pending_corpus_audit', 'missing_corpus', 'session_unknown')").all();

  if (audits.length === 0) {
    return { processed: 0, verified: 0, flagged: 0, missingCorpus: 0, sessionUnknown: 0, details: [] };
  }

  const corpusRows = indexDb.prepare('SELECT * FROM corpus_records ORDER BY completed_at DESC LIMIT 1000').all();
  const loadedCorpus = [];
  for (const r of corpusRows) {
    const rec = readCorpusRecordAt(root, r);
    if (!rec) continue;
    const joined = (rec.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
    loadedCorpus.push({ row: r, record: rec, joined });
  }

  let verified = 0;
  let flagged = 0;
  let missingCorpus = 0;
  let sessionUnknown = 0;
  const details = [];

  for (const audit of audits) {
    const tokens = [audit.op_id, audit.directive_ref, audit.request_id].filter((t) => typeof t === 'string' && t.length >= 6);
    const hits = loadedCorpus.filter((c) => tokens.some((tok) => c.joined.includes(tok)));
    const distinctSessions = new Set(hits.map((h) => `${h.row.platform}\0${h.row.session_id}`));

    let nextStatus;
    let matchedRow = null;
    let hasExplicit = false;

    if (hits.length === 1 || (hits.length > 1 && distinctSessions.size === 1)) {
      matchedRow = hits[0].row;
      const userTexts = (hits[0].record.messages ?? [])
        .filter((m) => m.role === 'user' && m.kind === 'text')
        .map((m) => String(m.content ?? '').trim())
        .filter(Boolean);
      const userJoined = userTexts.join('\n').trim();
      hasExplicit = Boolean(
        userJoined &&
        EXPLICIT_MAINT_DIRECTIVE_RE.test(userJoined) &&
        !INTERROGATIVE_END_RE.test(userJoined) &&
        !HEDGING_RE.test(userJoined),
      );
      nextStatus = hasExplicit ? 'verified' : 'flagged';
      if (nextStatus === 'verified') verified++;
      else flagged++;
    } else if (hits.length === 0) {
      if (audit.session_id && !String(audit.session_id).startsWith('work-')) {
        nextStatus = 'missing_corpus';
        missingCorpus++;
      } else {
        nextStatus = 'session_unknown';
        sessionUnknown++;
      }
    } else {
      // >1 distinct sessions matched -> ambiguous, NEVER guess from workspaceRoot!
      nextStatus = 'session_unknown';
      sessionUnknown++;
    }

    stateDb.prepare(`
      UPDATE maintenance_audits
      SET platform = COALESCE(?, platform),
          session_id = COALESCE(?, session_id),
          corpus_id = COALESCE(?, corpus_id),
          verification_status = ?,
          audit_detail = ?,
          updated_at = ?
      WHERE op_id = ?
    `).run(
      matchedRow?.platform ?? null,
      matchedRow?.session_id ?? null,
      matchedRow?.corpus_id ?? null,
      nextStatus,
      nextStatus === 'verified'
        ? 'matched_explicit_directive'
        : (nextStatus === 'flagged' ? 'no_explicit_directive_in_matched_turn' : nextStatus),
      now,
      audit.op_id,
    );

    details.push({
      opId: audit.op_id,
      entryId: audit.entry_id,
      verificationStatus: nextStatus,
      platform: matchedRow?.platform ?? audit.platform ?? null,
      sessionId: matchedRow?.session_id ?? audit.session_id ?? null,
      corpusId: matchedRow?.corpus_id ?? audit.corpus_id ?? null,
      hasExplicitDirective: hasExplicit,
    });
  }

  return {
    processed: audits.length,
    verified,
    flagged,
    missingCorpus,
    sessionUnknown,
    details,
  };
}

// ===== Distillation Input Fingerprint (v0.16 §9.3, T12) =====
// Covers sorted entry versions, claims & root evidence refs, review_cases (id + version + status + evidence + updatedAt, NOT just count!),
// entry_relations, and policyEpoch so new evidence ALWAYS invalidates fingerprint even if case count stays constant.

export const DISTILLATION_SCHEMA_VERSION = 'v2-scheme-c';

export function entryMatchesFinalScope(entryRow, { domain = null, project = null, scope = null, subtask = null } = {}) {
  if (!entryRow) return false;
  if (project) {
    if (entryRow.id === project) return true;
    const mems = parseJson(entryRow.memberships_json, []);
    return Array.isArray(mems) && mems.some((m) => String(m?.id ?? m ?? '') === project);
  }
  if (domain) {
    if (entryRow.id === domain || entryRow.knowledge_kind === domain) return true;
    const mems = parseJson(entryRow.memberships_json, []);
    if (Array.isArray(mems) && mems.some((m) => String(m?.id ?? m ?? '') === domain)) return true;
    const tags = parseJson(entryRow.tags_json, []);
    if (Array.isArray(tags) && tags.some((t) => String(t ?? '') === domain)) return true;
    return false;
  }
  if (!scope || scope === 'global') return true;
  if (subtask === 'cross_period_synthesis') {
    if (entryRow.id === scope) return true;
    const mems = parseJson(entryRow.memberships_json, []);
    return Array.isArray(mems) && mems.some((m) => String(m?.id ?? m ?? '') === scope);
  }
  if (entryRow.id === scope || entryRow.knowledge_kind === scope) return true;
  const mems = parseJson(entryRow.memberships_json, []);
  if (Array.isArray(mems) && mems.some((m) => String(m?.id ?? m ?? '') === scope)) return true;
  const tags = parseJson(entryRow.tags_json, []);
  if (Array.isArray(tags) && tags.some((t) => String(t ?? '') === scope)) return true;
  return false;
}

export function computeDistillationFingerprint(indexDb, { scope = 'global', subtask = 'domain_distillation', policyEpoch = DISTILLATION_SCHEMA_VERSION } = {}) {
  if (!indexDb) return sha256Canonical({ scope, subtask, policyEpoch, empty: true });
  const isScoped = Boolean(scope && scope !== 'global');
  let entries;
  let scopedIdSet = null;
  if (!isScoped) {
    entries = indexDb.prepare(`
      SELECT id, version, lifecycle, publication, zone
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active'
      ORDER BY id ASC, version ASC
    `).all();
  } else {
    const allEntries = indexDb.prepare(`
      SELECT id, version, lifecycle, publication, zone, knowledge_kind, memberships_json, tags_json
      FROM entries
      WHERE space = 'main' AND lifecycle = 'active'
      ORDER BY id ASC, version ASC
    `).all();
    entries = allEntries.filter((e) => entryMatchesFinalScope(e, { scope, subtask }));
    scopedIdSet = new Set(entries.map((e) => e.id));
  }
  let claims = indexDb.prepare(`
    SELECT entry_id, claim_id, claim_version, evidence_refs_json
    FROM entry_claims
    WHERE space = 'main'
    ORDER BY entry_id ASC, claim_id ASC, claim_version ASC
  `).all();
  if (scopedIdSet) {
    claims = claims.filter((c) => scopedIdSet.has(c.entry_id));
  }
  let relations = [];
  try {
    relations = indexDb.prepare("SELECT from_id, rel_type, to_id, to_version FROM graph_edges WHERE space = 'main' ORDER BY from_id ASC, rel_type ASC, to_id ASC").all();
    if (scopedIdSet) {
      relations = relations.filter((r) => scopedIdSet.has(r.from_id) || scopedIdSet.has(r.to_id));
    }
  } catch {}
  let cases = [];
  try {
    cases = indexDb.prepare(`
      SELECT review_id, id, status, flag_type, evidence, created_at, resolved_at, case_version
      FROM review_cases
      WHERE status IN ('open', 'pending_final', 'awaiting_user')
      ORDER BY review_id ASC
    `).all();
  } catch {
    try {
      cases = indexDb.prepare(`
        SELECT review_id, id, status, flag_type, evidence, created_at, resolved_at
        FROM review_cases
        WHERE status = 'open'
        ORDER BY review_id ASC
      `).all();
    } catch {}
  }
  if (scopedIdSet) {
    cases = cases.filter((c) => scopedIdSet.has(c.id));
  }

  return sha256Canonical({
    scope,
    subtask,
    policyEpoch,
    entries: entries.map((e) => [e.id, e.version, e.publication, e.zone ?? '']),
    claims: claims.map((c) => [c.entry_id, c.claim_id, c.claim_version, c.evidence_refs_json ?? '[]']),
    relations: relations.map((r) => [r.from_id, r.rel_type, r.to_id, r.to_version ?? '']),
    cases: cases.map((c) => [c.review_id, c.case_version ?? 1, c.status, c.flag_type ?? '', c.evidence ?? '', c.resolved_at ?? c.created_at ?? 0]),
  });
}

export function checkDistillationInputChanged(stateDb, indexDb, { scope = 'global', subtask = 'domain_distillation', policyEpoch = DISTILLATION_SCHEMA_VERSION } = {}) {
  const currentFingerprint = computeDistillationFingerprint(indexDb, { scope, subtask, policyEpoch });
  const kvKey = `distill_fp:${scope}:${subtask}`;
  const row = stateDb?.prepare?.('SELECT value_json FROM runtime_kv WHERE key = ?')?.get(kvKey);
  const prev = parseJson(row?.value_json, null);
  return {
    changed: !prev || prev.fingerprint !== currentFingerprint,
    currentFingerprint,
    previousFingerprint: prev?.fingerprint ?? null,
    savedAt: prev?.savedAt ?? null,
    savedEntryVersions: prev?.entryVersions && typeof prev.entryVersions === 'object' ? prev.entryVersions : null,
    kvKey,
  };
}

export function saveDistillationFingerprint(stateDb, { scope = 'global', subtask = 'domain_distillation', fingerprint, processedRange = null, entryVersions = null, now = Date.now() } = {}) {
  if (!stateDb || stateDb._isReadOnly || !fingerprint) return false;
  const kvKey = `distill_fp:${scope}:${subtask}`;
  const payload = {
    scope,
    subtask,
    fingerprint,
    processedRange,
    ...(entryVersions && typeof entryVersions === 'object' ? { entryVersions } : {}),
    savedAt: now,
  };
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(kvKey, JSON.stringify(payload), now);
  return true;
}
