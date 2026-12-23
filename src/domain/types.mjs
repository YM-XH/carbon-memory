export const FORMS = Object.freeze(['cognition', 'memory', 'skill']);
export const COGNITION_KINDS = Object.freeze(['core', 'domain', 'project']);
export const MEMORY_TYPES = Object.freeze(['knowledge', 'experience', 'decision', 'rule', 'idea']);
export const KNOWLEDGE_KINDS = Object.freeze(['theory', 'method', 'benchmark', 'engineering', 'fact', 'concept']);
export const RULE_KINDS = Object.freeze(['preference', 'principle', 'role', 'constraint']);
export const RULE_STRENGTHS = Object.freeze(['default', 'requirement']);
export const PRINCIPLE_SCOPES = Object.freeze(['personal', 'work']);
export const EXPERIENCE_OUTCOMES = Object.freeze(['success', 'failure', 'partial', 'unknown']);
export const VERIFICATION_STATES = Object.freeze(['verified', 'to_verify', 'not_applicable', 'unknown']);
export const PUBLICATIONS = Object.freeze(['published', 'candidate', 'archived']);
export const LIFECYCLES = Object.freeze(['active', 'superseded', 'archived']);
export const ZONES = Object.freeze(['self', 'project', 'knowledge', 'idea', 'craft']);
export const TRACKS = Object.freeze(['research', 'tool', 'general', 'other']);
export const SELF_KINDS = Object.freeze([
  'user_stated_fact',
  'stable_preference',
  'contextual_preference',
  'model_inferred',
  'user_long_term_mandate',
]);
export const CRAFT_KINDS = Object.freeze(['rule', 'method', 'skill']);
export const CLAIM_KINDS = Object.freeze(['objective_fact', 'user_intent']);
export const PROJECT_STATUSES = Object.freeze(['active', 'parked', 'planned', 'done']);
export const IDEA_STATUSES = Object.freeze(['incubating', 'promoted', 'falsified', 'parked']);
export const PRIVACY_LEVELS = Object.freeze(['private', 'framework', 'dual']);
export const EXACT_RELATION_TYPES = new Set(['supports', 'supported_by', 'contradicts', 'supersedes']);

const TRACK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

export function normalizeTrack(raw, customTracks = []) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (TRACKS.includes(trimmed)) return trimmed;
  if (Array.isArray(customTracks) && customTracks.map((t) => String(t).trim().toLowerCase()).includes(trimmed)) {
    return trimmed;
  }
  return TRACK_SLUG_RE.test(trimmed) ? trimmed : null;
}

// User protection is determined strictly by the normalized boolean flag, NEVER by zone, track, model identity, or tags[].
export function isUserProtectedEntry(entry = null) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.userMaintained === true || entry.user_maintained === 1 || entry.user_maintained === true) {
    return true;
  }
  return false;
}

export function inferDefaultZone({ form, cognitionKind, memType, id = '', memberships = [], timelineModule = null } = {}) {
  if (/^self[-_]/i.test(id) || (form === 'cognition' && cognitionKind === 'core')) return 'self';
  if (form === 'cognition' && cognitionKind === 'project') return 'project';
  if (form === 'cognition' && cognitionKind === 'domain') return 'knowledge';
  if (memType === 'idea') return 'idea';
  if (form === 'skill' || memType === 'rule') return 'craft';
  if (typeof timelineModule === 'string' && timelineModule.trim().length > 0) return 'project';
  if (/-timeline-\d{6,8}/i.test(String(id || ''))) return 'project';
  if (Array.isArray(memberships) && memberships.length > 0 && memType === 'experience') return 'project';
  if (
    Array.isArray(memberships) &&
    memberships.some((m) => {
      const mid = typeof m === 'string' ? m : m?.id;
      return typeof mid === 'string' && mid.trim() && !mid.startsWith('domain-');
    }) &&
    memType === 'decision'
  ) {
    return 'project';
  }
  return 'knowledge';
}

export const MAX_RELATIONS_PER_NODE = 32;
export const RELATION_TYPES = Object.freeze([
  'belongs_to',
  'depends_on',
  'supports',
  'supported_by',
  'contradicts',
  'extends',
  'applicable_to',
  'supersedes',
  'related_to',
]);

export const RELATION_SPECS = Object.freeze({
  belongs_to: { label: '属于概念', requiresReason: false, noHierarchyCycle: true, weight: 0.72 },
  depends_on: { label: '依赖前置', requiresReason: false, checkDepCycle: true, weight: 0.92 },
  supports: { label: '支持', requiresReason: true, canonicalType: 'supports', canonicalForward: true, weight: 0.88 },
  supported_by: { label: '由…支持', requiresReason: true, canonicalType: 'supports', canonicalForward: false, weight: 0.88 },
  contradicts: { label: '存在冲突/反例', requiresReason: true, symmetric: true, isConflict: true, weight: 0.85 },
  extends: { label: '补充扩展', requiresReason: false, weight: 0.78 },
  applicable_to: { label: '适用于', requiresReason: false, weight: 0.84 },
  supersedes: { label: '替代旧项', requiresReason: true, noHierarchyCycle: true, isHistorical: true, weight: 0.65 },
  related_to: { label: '普通关联', requiresReason: false, weight: 0.42 },
});

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validEntryId(id) {
  return typeof id === 'string' && SLUG_RE.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\');
}

export function validClaimId(claimId) {
  if (claimId === '' || claimId === null || claimId === undefined) return true;
  return typeof claimId === 'string' && claimId.length <= 96 && KEBAB_RE.test(claimId);
}

export function slugifyId(text, fallback = 'note') {
  const cleaned = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function requiresUserAuthorization(obj) {
  if (!obj) return false;
  if (obj.form === 'skill') return true;
  const memType = obj.memType ?? obj.type;
  if (obj.form === 'memory' && (memType === 'rule' || RULE_KINDS.includes(memType)) && obj.strength === 'requirement') {
    return true;
  }
  return false;
}

export function isVerificationApplicable(obj) {
  if (!obj) return false;
  if (obj.form !== 'memory') return false;
  const memType = obj.memType ?? obj.type;
  return ['knowledge', 'experience', 'decision'].includes(memType);
}

export function normalizeSingleTrackMeta(raw = {}, { id = '', legacyKindHint = null } = {}) {
  const m = raw && typeof raw === 'object' ? { ...raw } : {};
  let form = m.form;
  let memType = m.memType ?? m.type ?? null;
  let cognitionKind = m.cognitionKind ?? null;
  let ruleKind = m.ruleKind ?? null;

  if (!form || !FORMS.includes(form)) {
    const explicitMemoryType = MEMORY_TYPES.includes(memType) || RULE_KINDS.includes(memType);
    if (
      memType === 'skill' ||
      legacyKindHint === 'skill' ||
      (m.kind === 'skill' && !explicitMemoryType)
    ) {
      form = 'skill';
    } else if (
      cognitionKind ||
      memType === 'project' ||
      memType === 'base' ||
      id === 'core' ||
      id === 'base'
    ) {
      form = 'cognition';
    } else {
      form = 'memory';
    }
  }

  if (form === 'cognition') {
    if (!cognitionKind || !COGNITION_KINDS.includes(cognitionKind)) {
      cognitionKind = memType === 'base' || id === 'core' || id === 'base' ? 'core' : 'project';
    }
    memType = null;
    ruleKind = null;
  } else if (form === 'skill') {
    memType = null;
    cognitionKind = null;
    ruleKind = null;
  } else {
    // form === 'memory'
    cognitionKind = null;
    const rawType = memType ?? m.kind ?? legacyKindHint ?? 'knowledge';
    if (RULE_KINDS.includes(rawType)) {
      memType = 'rule';
      ruleKind = RULE_KINDS.includes(ruleKind) ? ruleKind : rawType;
    } else if (rawType === 'rule') {
      memType = 'rule';
      ruleKind = RULE_KINDS.includes(ruleKind) ? ruleKind : 'principle';
    } else if (MEMORY_TYPES.includes(rawType)) {
      memType = rawType;
      ruleKind = null;
    } else {
      memType = 'knowledge';
      ruleKind = null;
    }
  }

  const strength = memType === 'rule'
    ? (RULE_STRENGTHS.includes(m.strength) ? m.strength : 'default')
    : null;
  const principleScope = memType === 'rule' && ruleKind === 'principle' && PRINCIPLE_SCOPES.includes(m.principleScope)
    ? m.principleScope
    : null;
  const knowledgeKind = memType === 'knowledge' && KNOWLEDGE_KINDS.includes(m.knowledgeKind)
    ? m.knowledgeKind
    : null;
  const outcome = memType === 'experience' && EXPERIENCE_OUTCOMES.includes(m.outcome)
    ? m.outcome
    : null;
  const eventAt = typeof m.eventAt === 'string' && m.eventAt.trim()
    ? m.eventAt.trim()
    : null;

  const memberships = Array.isArray(m.memberships)
    ? m.memberships.map((x) => (typeof x === 'string' ? { space: 'main', id: x } : { space: x.space || 'main', id: x.id })).filter((x) => x.id)
    : [];
  const relations = Array.isArray(m.relations)
    ? m.relations
        .filter((r) => r && typeof r === 'object' && RELATION_TYPES.includes(r.type) && typeof r.target === 'string' && r.target.trim())
        .map((r) => ({
          type: r.type,
          target: r.target.trim(),
          ...(r.targetVersion ? { targetVersion: String(r.targetVersion) } : {}),
          ...(r.reason ? { reason: String(r.reason).trim() } : {}),
        }))
    : [];

  // Normalize legacy `related` array into `relations` if not already present
  if (Array.isArray(m.related)) {
    const existingTargets = new Set(relations.map((r) => `${r.type}:${r.target}`));
    for (const target of m.related) {
      if (typeof target === 'string' && target.trim() && !existingTargets.has(`related_to:${target.trim()}`)) {
        relations.push({ type: 'related_to', target: target.trim() });
        existingTargets.add(`related_to:${target.trim()}`);
      }
    }
  }

  const applicability = Array.isArray(m.applicability)
    ? m.applicability.map((s) => String(s).trim()).filter(Boolean)
    : principleScope
      ? [principleScope]
      : [];

  const basis = Array.isArray(m.basis)
    ? m.basis
        .filter((b) => b && typeof b === 'object' && b.id)
        .map((b) => ({
          space: b.space || 'main',
          id: String(b.id),
          ...(b.version ? { version: String(b.version) } : {}),
          ...(b.part ? { part: String(b.part) } : {}),
          ...(Number.isInteger(b.start) ? { start: b.start } : {}),
          ...(Number.isInteger(b.end) ? { end: b.end } : {}),
          ...(b.note ? { note: String(b.note) } : {}),
        }))
    : [];

  const provenance = m.provenance && typeof m.provenance === 'object' ? { ...m.provenance } : {};
  if (m.maintenance && typeof m.maintenance === 'object' && !provenance.legacyMaintenance) {
    provenance.legacyMaintenance = m.maintenance;
  }
  if (Array.isArray(m.authoritySources) && m.authoritySources.length > 0 && !provenance.authoritySources) {
    provenance.authoritySources = m.authoritySources;
  }
  const hoistedAuthorityQuote =
    (typeof m.authorityQuote === 'string' && m.authorityQuote.trim())
      ? m.authorityQuote.trim()
      : (Array.isArray(m.authoritySources) && typeof m.authoritySources[0]?.quote === 'string' && m.authoritySources[0].quote.trim())
        ? m.authoritySources[0].quote.trim()
        : (typeof provenance.authorityQuote === 'string' && provenance.authorityQuote.trim())
          ? provenance.authorityQuote.trim()
          : null;

  const zone = ZONES.includes(m.zone) ? m.zone : null;
  const track = normalizeTrack(m.track);
  const projectStatus = PROJECT_STATUSES.includes(m.projectStatus) ? m.projectStatus : null;
  const timelineModule = typeof m.timelineModule === 'string' && m.timelineModule.trim() ? m.timelineModule.trim().slice(0, 48) : null;
  const ideaStatus = IDEA_STATUSES.includes(m.ideaStatus) ? m.ideaStatus : (memType === 'idea' ? 'incubating' : null);
  const privacy = PRIVACY_LEVELS.includes(m.privacy) ? m.privacy : null;
  const currentStage = typeof m.currentStage === 'string' && m.currentStage.trim() ? m.currentStage.trim().slice(0, 400) : null;
  const nextStep = typeof m.nextStep === 'string' && m.nextStep.trim() ? m.nextStep.trim().slice(0, 400) : null;
  const userMaintained = m.userMaintained === true || m.user_maintained === true || m.user_maintained === 1;
  const selfKind = SELF_KINDS.includes(m.selfKind) ? m.selfKind : null;
  const craftKind = CRAFT_KINDS.includes(m.craftKind) ? m.craftKind : null;
  const openQuestions = Array.isArray(m.openQuestions)
    ? [...new Set(m.openQuestions.map((q) => String(q ?? '').trim()).filter(Boolean))]
    : [];
  const falsifiedReason = typeof m.falsifiedReason === 'string' && m.falsifiedReason.trim()
    ? m.falsifiedReason.trim().slice(0, 800)
    : null;

  return {
    form,
    memType,
    cognitionKind,
    knowledgeKind,
    ruleKind,
    strength,
    principleScope,
    zone,
    track,
    projectStatus,
    timelineModule,
    ideaStatus,
    privacy,
    currentStage,
    nextStep,
    userMaintained,
    selfKind,
    craftKind,
    openQuestions,
    falsifiedReason,
    title: typeof m.title === 'string' ? m.title.trim() : '',
    purpose: typeof m.purpose === 'string' ? m.purpose.trim() : typeof m.description === 'string' ? m.description.trim() : '',
    tags: Array.isArray(m.tags) ? [...new Set(m.tags.map((t) => String(t).trim()).filter(Boolean))] : [],
    aliases: Array.isArray(m.aliases) ? [...new Set(m.aliases.map((t) => String(t).trim()).filter(Boolean))] : [],
    applicability,
    parameters: m.parameters && typeof m.parameters === 'object' && !Array.isArray(m.parameters) ? m.parameters : {},
    projectIds: [],
    memberships,
    relations,
    basis,
    claims: Array.isArray(m.claims) ? m.claims : [],
    claimLineage: Array.isArray(m.claimLineage) ? m.claimLineage : null,
    provenance,
    baseVersion: typeof m.baseVersion === 'string' ? m.baseVersion : null,
    previousVersion: typeof m.previous === 'string' ? m.previous : typeof m.previousVersion === 'string' ? m.previousVersion : null,
    historical: Boolean(m.historical),
    currentId: typeof m.currentId === 'string' ? m.currentId : null,
    sessionInjection: Boolean(m.sessionInjection),
    eventAt,
    outcome,
    authorityQuote: hoistedAuthorityQuote,
    holdReasons: Array.isArray(m.holdReasons) ? m.holdReasons : null,
    verification: VERIFICATION_STATES.includes(m.verification) ? m.verification : null,
    contentNull: m.content === null,
    legacySearchAliases: Array.isArray(m.searchAliases) ? m.searchAliases.map((s) => String(s).trim()).filter(Boolean) : [],
    source: typeof m.source === 'string' ? m.source : null,
    skill: typeof m.skill === 'string' ? m.skill : null,
    model_id: typeof m.model_id === 'string' ? m.model_id : null,
  };
}
