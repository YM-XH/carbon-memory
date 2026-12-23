import { sha256Canonical } from '../core/constants.mjs';
import { CLAIM_KINDS, validClaimId } from './types.mjs';

const VALID_EVIDENCE_RELATIONS = new Set(['supports', 'refutes', 'boundary']);

export function normalizeEvidenceRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const space = String(ref.space || 'corpus');
  const id = String(ref.id || '');
  if (!id) return null;
  const out = { space, id };
  if (ref.version) out.version = String(ref.version);
  if (ref.part) out.part = String(ref.part);
  const hasStart = ref.start !== undefined && ref.start !== null;
  const hasEnd = ref.end !== undefined && ref.end !== null;
  if (hasStart) {
    if (!Number.isInteger(ref.start) || ref.start < 0) {
      throw new Error(`Invalid evidenceRef.start for '${id}': must be a non-negative integer.`);
    }
    out.start = ref.start;
  }
  if (hasEnd) {
    if (!Number.isInteger(ref.end) || ref.end < 0) {
      throw new Error(`Invalid evidenceRef.end for '${id}': must be a non-negative integer.`);
    }
    if (hasStart && ref.end < ref.start) {
      throw new Error(`Invalid evidenceRef range [${ref.start}, ${ref.end}) for '${id}': end < start.`);
    }
    out.end = ref.end;
  }
  if (ref.relation !== undefined && ref.relation !== null && String(ref.relation).trim() !== '') {
    const rel = String(ref.relation).trim();
    if (!VALID_EVIDENCE_RELATIONS.has(rel)) {
      throw new Error(`Invalid evidenceRef.relation '${rel}' for '${id}'.`);
    }
    out.relation = rel;
  }
  if (ref.note) out.note = String(ref.note);
  return out;
}

export function normalizePlainDict(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

// Per Spec v0.16 §6.3:
// Base payload ALWAYS includes { statement, conditions, parameters, evidenceRefs }.
// Optional v0.16 fields (claimKind, subject, metric, result, unit, validFrom, validTo)
// are OMITTED when null/empty so unmodified v0.15 claims keep byte-identical claimVersion!
export function computeClaimVersion(claim, docVersion) {
  if (!claim || !claim.claimId) return docVersion;
  const payload = {
    statement: String(claim.statement ?? '').trim(),
    conditions: normalizePlainDict(claim.conditions),
    parameters: normalizePlainDict(claim.parameters),
    evidenceRefs: (Array.isArray(claim.evidenceRefs) ? claim.evidenceRefs : [])
      .map(normalizeEvidenceRef)
      .filter(Boolean)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
  const claimKind = typeof claim.claimKind === 'string' && claim.claimKind.trim() ? claim.claimKind.trim() : null;
  if (claimKind) payload.claimKind = claimKind;
  const subject = typeof claim.subject === 'string' && claim.subject.trim() ? claim.subject.trim() : null;
  if (subject) payload.subject = subject;
  const metric = typeof claim.metric === 'string' && claim.metric.trim() ? claim.metric.trim() : null;
  if (metric) payload.metric = metric;
  const result = claim.result !== undefined && claim.result !== null && String(claim.result).trim() !== ''
    ? String(claim.result).trim()
    : null;
  if (result !== null) payload.result = result;
  const unit = typeof claim.unit === 'string' && claim.unit.trim() ? claim.unit.trim() : null;
  if (unit) payload.unit = unit;
  const validFrom = typeof claim.validFrom === 'string' && claim.validFrom.trim() ? claim.validFrom.trim() : null;
  if (validFrom) payload.validFrom = validFrom;
  const validTo = typeof claim.validTo === 'string' && claim.validTo.trim() ? claim.validTo.trim() : null;
  if (validTo) payload.validTo = validTo;
  return sha256Canonical(payload);
}

export function normalizeClaims(rawClaims, docVersion) {
  if (!Array.isArray(rawClaims) || rawClaims.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawClaims) {
    if (!raw || typeof raw !== 'object') continue;
    const claimId = String(raw.claimId ?? '').trim();
    if (!claimId || !validClaimId(claimId)) {
      throw new Error(`Invalid claimId: '${claimId}' (must be kebab-case).`);
    }
    if (seen.has(claimId)) {
      throw new Error(`Duplicate claimId '${claimId}' within entry.`);
    }
    seen.add(claimId);
    const statement = String(raw.statement ?? '').trim();
    if (!statement) {
      throw new Error(`Claim '${claimId}' missing non-empty statement.`);
    }
    const conditions = normalizePlainDict(raw.conditions);
    const parameters = normalizePlainDict(raw.parameters);
    const evidenceRefs = (Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [])
      .map(normalizeEvidenceRef)
      .filter(Boolean);
    const normalized = { claimId, statement, conditions, parameters, evidenceRefs };
    const rawKind = raw.claimKind ?? raw.claim_kind ?? null;
    if (rawKind !== null && rawKind !== undefined && String(rawKind).trim() !== '') {
      const ck = String(rawKind).trim();
      if (!CLAIM_KINDS.includes(ck)) {
        throw new Error(`Claim '${claimId}' has invalid claimKind '${ck}'.`);
      }
      normalized.claimKind = ck;
    }
    const optStr = (val) => (typeof val === 'string' && val.trim() ? val.trim() : null);
    const subject = optStr(raw.subject);
    if (subject) normalized.subject = subject;
    const metric = optStr(raw.metric);
    if (metric) normalized.metric = metric;
    if (raw.result !== undefined && raw.result !== null && String(raw.result).trim() !== '') {
      normalized.result = String(raw.result).trim();
    }
    const unit = optStr(raw.unit);
    if (unit) normalized.unit = unit;
    const validFrom = optStr(raw.validFrom ?? raw.valid_from);
    if (validFrom) normalized.validFrom = validFrom;
    const validTo = optStr(raw.validTo ?? raw.valid_to);
    if (validTo) normalized.validTo = validTo;
    normalized.claimVersion = computeClaimVersion(normalized, docVersion);
    out.push(normalized);
  }
  return out;
}

export function normalizeClaimLineage(rawLineage) {
  if (!Array.isArray(rawLineage) || rawLineage.length === 0) return [];
  const aliasOp = { split: 'split', merge: 'merge', merged: 'merge', retire: 'retire', retired: 'retire' };
  return rawLineage
    .map((item) => {
      if (!item || typeof item !== 'object' || typeof item.fromClaimId !== 'string') return null;
      const op = aliasOp[item.op ?? item.relation];
      if (!op) return null;
      return {
        op,
        fromClaimId: item.fromClaimId.trim(),
        toClaimIds: Array.isArray(item.toClaimIds) ? item.toClaimIds.map((s) => String(s).trim()).filter(Boolean) : [],
        addresses: Array.isArray(item.addresses) ? item.addresses : [],
      };
    })
    .filter(Boolean);
}

// Evaluate V1 -> V2 claim continuation and counterexample conservation (Spec §1.2.3 & §4.3.7)
export function evaluateClaimContinuation({
  prevClaims = [],
  nextClaims = [],
  prevVerifications = new Map(), // Map<`${claimId}:${claimVersion}`, { state, method, evidence, event_id }>
  activeNegativeEvents = [], // Active unresolved leaf negative events for this entryId
  addresses = [], // [{ ref, eventId?, feedbackId?, claimId?, reason }]
  claimLineage = [],
}) {
  const prevById = new Map(prevClaims.map((c) => [c.claimId, c]));
  const nextById = new Map(nextClaims.map((c) => [c.claimId, c]));
  const lineageList = normalizeClaimLineage(claimLineage);

  const addressedKeys = new Set();
  for (const a of addresses ?? []) {
    if (a?.eventId) addressedKeys.add(`ev:${a.eventId}`);
    if (a?.feedbackId) addressedKeys.add(`fb:${a.feedbackId}`);
    if (a?.claimId) addressedKeys.add(`cl:${a.claimId}`);
  }

  const isEventAddressed = (ev) =>
    addressedKeys.has(`ev:${ev.event_id}`) ||
    addressedKeys.has(`fb:${ev.feedback_id}`);

  const claimResults = [];
  const conservationViolations = [];

  for (const nextClaim of nextClaims) {
    const prev = prevById.get(nextClaim.claimId);
    const unchanged = Boolean(prev && prev.claimVersion === nextClaim.claimVersion);
    const prevVer = prevVerifications.get(`${nextClaim.claimId}:${nextClaim.claimVersion}`);
    const inheritedVerification = unchanged && prevVer ? prevVer : null;

    // All unresolved active negative events matching this claim_id persist onto V2!
    const persistentNegatives = activeNegativeEvents.filter(
      (ev) => (ev.claim_id === nextClaim.claimId || ev.claim_id === '') && !isEventAddressed(ev),
    );

    claimResults.push({
      claimId: nextClaim.claimId,
      claimVersion: nextClaim.claimVersion,
      unchanged,
      verificationState: inheritedVerification ? inheritedVerification.state : 'to_verify',
      inheritedVerification,
      persistentNegatives,
    });
  }

  // Check if any previous claim with unresolved active negative events disappeared without claimLineage
  for (const prevClaim of prevClaims) {
    if (nextById.has(prevClaim.claimId)) continue;
    const unresolvedOnRemoved = activeNegativeEvents.filter(
      (ev) => ev.claim_id === prevClaim.claimId && !isEventAddressed(ev),
    );
    if (unresolvedOnRemoved.length === 0) continue;

    const lineage = lineageList.find((l) => l.fromClaimId === prevClaim.claimId);
    if (!lineage) {
      conservationViolations.push({
        code: 'CLAIM_LINEAGE_COUNTEREXAMPLE_UNACCOUNTED',
        fromClaimId: prevClaim.claimId,
        unresolvedEventIds: unresolvedOnRemoved.map((e) => e.event_id),
        message: `Removed/changed claim '${prevClaim.claimId}' has unresolved active counterexamples without claimLineage.`,
      });
      continue;
    }
    const lineageAddressed = new Set((lineage.addresses ?? []).flatMap((a) => [a.eventId, a.feedbackId].filter(Boolean)));
    const stillUnaccounted = unresolvedOnRemoved.filter(
      (ev) => !lineageAddressed.has(ev.event_id) && !lineageAddressed.has(ev.feedback_id),
    );
    if (stillUnaccounted.length > 0 && lineage.op === 'retire') {
      conservationViolations.push({
        code: 'CLAIM_RETIRE_UNADDRESSED_COUNTEREXAMPLE',
        fromClaimId: prevClaim.claimId,
        unresolvedEventIds: stillUnaccounted.map((e) => e.event_id),
        message: `Retiring claim '${prevClaim.claimId}' requires addressing all active counterexamples.`,
      });
    }
  }

  return {
    claimResults,
    conservationViolations,
    ok: conservationViolations.length === 0,
  };
}

// Aggregate entry-level verification from claim-level verification states
export function aggregateEntryVerification(claimStates, fallbackState = 'to_verify') {
  if (!claimStates || claimStates.length === 0) return fallbackState;
  if (claimStates.every((s) => s === 'verified')) return 'verified';
  if (claimStates.every((s) => s === 'not_applicable')) return 'not_applicable';
  if (claimStates.some((s) => s === 'to_verify')) return 'to_verify';
  return fallbackState;
}
