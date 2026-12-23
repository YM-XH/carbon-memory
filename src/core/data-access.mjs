import { sha256Canonical } from './constants.mjs';

const BUILTIN_SECRET_PATTERNS = Object.freeze([
  /Bearer\s+sk-[A-Za-z0-9_-]{8,}/i,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/i,
  /\bAKIA[0-9A-Z]{16}\b/,
]);

const PRIVACY_RANK = Object.freeze({
  framework: 1,
  dual: 2,
  private: 3,
});

export function normalizePrivacyLevel(raw, fallback = 'private') {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'framework' || val === 'dual' || val === 'private') return val;
  return fallback;
}

export function strictestPrivacy(levels = [], fallback = 'private') {
  let best = null;
  let bestRank = 0;
  for (const raw of levels) {
    if (!raw) continue;
    const norm = normalizePrivacyLevel(raw, fallback);
    const r = PRIVACY_RANK[norm] ?? 3;
    if (r > bestRank) {
      best = norm;
      bestRank = r;
    }
  }
  return best ?? fallback;
}

function compileUserSensitivePatterns(policy = null) {
  const list = Array.isArray(policy?.privacy?.sensitivePatterns)
    ? policy.privacy.sensitivePatterns
    : [];
  const compiled = [];
  for (const item of list) {
    if (item instanceof RegExp) {
      compiled.push({ label: item.source.slice(0, 48), re: item });
      continue;
    }
    if (typeof item === 'string' && item.trim()) {
      try {
        compiled.push({ label: `user_pattern:${item.trim().slice(0, 32)}`, re: new RegExp(item.trim(), 'iu') });
      } catch {
        // Ignore invalid regex patterns safely
      }
    }
  }
  return compiled;
}

// Local pre-classification privacy & sensitivity floor (runs strictly BEFORE any outbound model call).
// External classifiers may escalate sensitivity, NEVER lower this floor.
export function classifyLocalPrivacyFloor({
  text = '',
  privacy = null,
  sensitivity = null,
  tags = [],
  sourcePath = null,
  policy = null,
} = {}) {
  const defaultPrivacy = normalizePrivacyLevel(policy?.privacy?.defaultCorpusPrivacy, 'private');
  const explicitPrivacy = privacy ? normalizePrivacyLevel(privacy, defaultPrivacy) : null;
  let privacyLevel = explicitPrivacy ?? defaultPrivacy;
  const reasons = [];
  let isSensitive = sensitivity === 'sovereign' || sensitivity === 'sensitive';
  if (isSensitive) reasons.push('explicit_sensitive_flag');

  const tagList = Array.isArray(tags) ? tags.map((t) => String(t).toLowerCase()) : [];
  if (tagList.includes('sensitive') || tagList.includes('sovereign') || tagList.includes('secret')) {
    isSensitive = true;
    privacyLevel = strictestPrivacy([privacyLevel, 'private']);
    reasons.push('sensitive_tag');
  }
  if (tagList.includes('private')) {
    privacyLevel = strictestPrivacy([privacyLevel, 'private']);
    reasons.push('private_tag');
  }

  const haystack = String(text ?? '');
  for (const re of BUILTIN_SECRET_PATTERNS) {
    if (re.test(haystack)) {
      isSensitive = true;
      privacyLevel = 'private';
      reasons.push('secret_pattern');
      break;
    }
  }

  for (const { label, re } of compileUserSensitivePatterns(policy)) {
    if (re.test(haystack)) {
      isSensitive = true;
      privacyLevel = strictestPrivacy([privacyLevel, 'private']);
      reasons.push(label);
    }
  }

  if (typeof sourcePath === 'string' && /(?:^|\/)(?:\.env|secrets?|credentials?|private)(?:\/|\.|$)/i.test(sourcePath.replace(/\\/g, '/'))) {
    isSensitive = true;
    privacyLevel = 'private';
    reasons.push('sensitive_source_path');
  }

  return {
    privacyLevel,
    isSensitive,
    reasons: [...new Set(reasons)],
  };
}

export function normalizeProfileDataAccess(profile = null) {
  const da = profile?.dataAccess;
  if (!da || typeof da !== 'object') {
    // Profiles without an explicit dataAccess restriction default to full local-owner access for backwards compatibility.
    return {
      explicit: false,
      allowedPrivacy: ['framework', 'dual', 'private'],
      allowSensitive: true,
    };
  }
  const allowed = Array.isArray(da.allowedPrivacy) && da.allowedPrivacy.length > 0
    ? [...new Set(da.allowedPrivacy.map((p) => normalizePrivacyLevel(p, 'framework')))]
    : ['framework'];
  return {
    explicit: true,
    allowedPrivacy: allowed,
    allowSensitive: Boolean(da.allowSensitive),
  };
}

export function computeDataAccessHash(profile = null) {
  const norm = normalizeProfileDataAccess(profile);
  return sha256Canonical({
    id: profile?.id ?? 'unknown',
    allowedPrivacy: [...norm.allowedPrivacy].sort(),
    allowSensitive: norm.allowSensitive,
  }).slice(0, 16);
}

// Strict pre-send authorization gate across ALL recipients (classifier, prelearning, formal, final, fallback, packs).
// NEVER includes raw sensitive text or secrets in thrown error details!
export function assertProfileDataAccess(profile, materials = [], { recipient = 'external_profile', policy = null } = {}) {
  const norm = normalizeProfileDataAccess(profile);
  const items = Array.isArray(materials) ? materials : (materials ? [materials] : []);
  const restrictedCategories = new Set();
  const blockedIds = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const floor = item.privacyFloor ?? classifyLocalPrivacyFloor({
      text: item.text ?? '',
      privacy: item.privacy ?? item.privacyLevel ?? null,
      sensitivity: item.sensitivity ?? (item.isSensitive ? 'sensitive' : null),
      tags: item.tags ?? [],
      sourcePath: item.sourcePath ?? null,
      policy,
    });
    const priv = normalizePrivacyLevel(floor.privacyLevel ?? item.privacyLevel, 'private');
    const sens = Boolean(floor.isSensitive || item.isSensitive);
    let itemBlocked = false;
    if (!norm.allowedPrivacy.includes(priv)) {
      restrictedCategories.add(`privacy:${priv}`);
      itemBlocked = true;
    }
    if (sens && !norm.allowSensitive) {
      restrictedCategories.add('sensitive');
      itemBlocked = true;
    }
    if (itemBlocked && (item.id || item.corpusId)) {
      blockedIds.push(item.id ?? item.corpusId);
    }
  }

  if (restrictedCategories.size > 0) {
    const cats = [...restrictedCategories].sort();
    const err = new Error(`DATA_ACCESS_NOT_AUTHORIZED: recipient '${recipient}' (${profile?.id ?? 'unknown'}) lacks authorization for [${cats.join(', ')}].`);
    err.code = 'DATA_ACCESS_NOT_AUTHORIZED';
    err.recipient = recipient;
    err.profileId = profile?.id ?? null;
    err.restrictedCategories = cats;
    err.blockedIds = blockedIds;
    throw err;
  }

  return {
    ok: true,
    profileId: profile?.id ?? null,
    recipient,
    accessHash: computeDataAccessHash(profile),
  };
}

// Boolean helper for pre-filtering catalogs, outlines, timelines, peers, preknowledge & search items BEFORE prompt assembly (R1).
export function isEntryAuthorizedForProfile(profile, item = {}, { policy = null, recipient = 'learner' } = {}) {
  if (!profile) return true;
  const norm = normalizeProfileDataAccess(profile);
  const floor = item?.privacyFloor ?? classifyLocalPrivacyFloor({
    text: item?.text ?? `${item?.title ?? ''}\n${item?.purpose ?? ''}\n${item?.body ?? ''}`,
    privacy: item?.privacy ?? item?.privacyLevel ?? 'private',
    sensitivity: item?.sensitivity ?? (item?.isSensitive ? 'sensitive' : null),
    tags: item?.tags ?? [],
    sourcePath: item?.sourcePath ?? null,
    policy,
  });
  const priv = normalizePrivacyLevel(floor.privacyLevel ?? item?.privacyLevel, 'private');
  const sens = Boolean(floor.isSensitive || item?.isSensitive);
  if (!norm.allowedPrivacy.includes(priv)) return false;
  if (sens && !norm.allowSensitive) return false;
  void recipient;
  return true;
}
