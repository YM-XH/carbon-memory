import { normalizeSingleTrackMeta } from '../../domain/types.mjs';
import {
  computeMonotonicEntryPrivacy,
  enforceKnowledgeZoneAndMemberships,
  extractNewlyAddedRefs,
  loadActiveDomainIdSet,
  loadActiveProjectIdSet,
  normalizeMembershipList,
} from '../../governance/write-invariants.mjs';
import { validateFinalLearningContentSafety } from './constants.mjs';

export {
  extractNewlyAddedRefs,
  loadActiveDomainIdSet,
  loadActiveProjectIdSet,
  normalizeMembershipList,
};

// Unified Entry Finalize Gate for ALL Final Learning write paths
// (merge_into, create, revise/patch_revise/patch_meta, adjudication).
// Delegates core invariants to `src/governance/write-invariants.mjs`.
export function finalizeFinalLearningEntry({
  entryId,
  metaInput,
  body = '',
  claims = [],
  indexDb = null,
  policy = null,
  pendingDocs = null,
  existingPrivacy = null,
  sourcePrivacies = [],
  prevRefs = [],
  newMainRefs = null,
  requestedPrivacy = null,
  isUserRuling = false,
  enforceKnowledgeGuards = true,
  rawOpMemberships = undefined,
  validateExplicitDomains = false,
  hadActiveDomains = false,
  activeProjectSet = null,
  activeDomainSet = null,
} = {}) {
  if (rawOpMemberships !== undefined && !Array.isArray(rawOpMemberships)) {
    return { ok: false, code: 'INVALID_MEMBERSHIPS', entryId, message: 'memberships 必须为数组。' };
  }
  const safety = validateFinalLearningContentSafety(body, claims, entryId);
  if (!safety.ok) return safety;

  const normalizedMetaInput = metaInput?.memberships !== undefined
    ? { ...metaInput, memberships: normalizeMembershipList(metaInput.memberships) }
    : { ...metaInput };
  const meta = normalizeSingleTrackMeta(normalizedMetaInput, { id: entryId });

  const nextRefs = [
    ...(Array.isArray(meta.basis) ? meta.basis : []),
    ...(Array.isArray(claims) ? claims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
  ];
  const effectiveNewMainRefs = newMainRefs ?? extractNewlyAddedRefs(prevRefs, nextRefs);

  meta.privacy = computeMonotonicEntryPrivacy({
    title: meta.title,
    body,
    claims,
    tags: meta.tags,
    indexDb,
    policy,
    pendingDocs,
    existingPrivacy,
    sourcePrivacies,
    newMainRefs: effectiveNewMainRefs,
    requestedPrivacy,
    allowExplicitDowngrade: Boolean(isUserRuling),
  });

  const zoneRes = enforceKnowledgeZoneAndMemberships({
    entryId,
    meta,
    indexDb,
    activeProjectSet,
    activeDomainSet,
    enforceKnowledgeGuards,
    validateExplicitDomains: validateExplicitDomains || rawOpMemberships !== undefined,
    enforceNonEmptyKnowledgeDomains: rawOpMemberships !== undefined,
    hadActiveDomains,
    errorPrefix: `${entryId} `,
  });
  if (!zoneRes.ok) return zoneRes;

  return { ok: true, meta: zoneRes.meta };
}
