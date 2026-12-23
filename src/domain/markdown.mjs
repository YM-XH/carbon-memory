import { normalizeLineEndings, sha256Text } from '../core/constants.mjs';
import { normalizeSingleTrackMeta } from './types.mjs';
import { normalizeClaims } from './claims.mjs';

export function extractTitleFromBody(body, fallbackId = '') {
  const match = /^#\s+(.+?)\s*$/m.exec(String(body ?? ''));
  return match ? match[1].trim() : fallbackId;
}

export function parseFrontmatterDocument(rawText, { id = '', legacyKindHint = null } = {}) {
  const normalized = normalizeLineEndings(rawText);
  const version = sha256Text(normalized);
  let rawMeta = {};
  let body = normalized;
  let hasFrontmatter = false;

  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (fmMatch) {
    hasFrontmatter = true;
    const block = fmMatch[1].trim();
    body = normalized.slice(fmMatch[0].length);
    if (block.startsWith('{')) {
      try {
        rawMeta = JSON.parse(block);
      } catch (err) {
        throw new Error(`Invalid JSON frontmatter in '${id}': ${err.message}`);
      }
    } else {
      // Minimal YAML key: value parser for SKILL.md or legacy YAML headers
      for (const line of block.split('\n')) {
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        } else if (val === 'true') {
          val = true;
        } else if (val === 'false') {
          val = false;
        } else if (val.startsWith('[') && val.endsWith(']')) {
          try {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed)) val = parsed;
          } catch {}
        }
        rawMeta[m[1]] = val;
      }
    }
  }

  const meta = normalizeSingleTrackMeta(rawMeta, { id, legacyKindHint });
  const effectiveBody = meta.contentNull && !body.trim() ? null : body;
  const title = (typeof rawMeta.title === 'string' && rawMeta.title.trim())
    ? rawMeta.title.trim()
    : extractTitleFromBody(effectiveBody ?? '', id);
  const claims = normalizeClaims(meta.claims, version);

  return {
    id,
    version,
    hasFrontmatter,
    rawMeta,
    meta,
    title,
    body: effectiveBody,
    claims,
    rawNormalized: normalized,
  };
}

export function buildCanonicalFrontmatter(meta, { claims = null } = {}) {
  const out = {};
  out.form = meta.form;
  if (meta.form === 'cognition') {
    out.cognitionKind = meta.cognitionKind;
    if (meta.contentNull) out.content = null;
  } else if (meta.form === 'memory') {
    out.type = meta.memType ?? meta.type ?? 'knowledge';
    if (out.type === 'knowledge' && meta.knowledgeKind) out.knowledgeKind = meta.knowledgeKind;
    if (out.type === 'rule') {
      out.ruleKind = meta.ruleKind ?? 'principle';
      out.strength = meta.strength ?? 'default';
      if (out.ruleKind === 'principle' && meta.principleScope) out.principleScope = meta.principleScope;
    }
    if (out.type === 'experience') {
      if (meta.outcome) out.outcome = meta.outcome;
    }
    if (out.type === 'idea' && meta.ideaStatus) {
      out.ideaStatus = meta.ideaStatus;
    }
  }
  if (meta.eventAt) out.eventAt = meta.eventAt;
  if (meta.zone) out.zone = meta.zone;
  if (meta.track) out.track = meta.track;
  if (meta.projectStatus) out.projectStatus = meta.projectStatus;
  if (meta.timelineModule) out.timelineModule = meta.timelineModule;
  if (meta.privacy) out.privacy = meta.privacy;
  if (meta.userMaintained === true) out.userMaintained = true;
  if (meta.selfKind) out.selfKind = meta.selfKind;
  if (meta.craftKind) out.craftKind = meta.craftKind;
  if (Array.isArray(meta.openQuestions) && meta.openQuestions.length) out.openQuestions = meta.openQuestions;
  if (meta.falsifiedReason) out.falsifiedReason = meta.falsifiedReason;
  if (meta.currentStage) out.currentStage = meta.currentStage;
  if (meta.nextStep) out.nextStep = meta.nextStep;
  if (meta.title) out.title = meta.title;
  if (meta.purpose) out.purpose = meta.purpose;
  if (meta.tags?.length) out.tags = meta.tags;
  if (meta.aliases?.length) out.aliases = meta.aliases;
  if (meta.applicability?.length) out.applicability = meta.applicability;
  if (meta.parameters && Object.keys(meta.parameters).length) out.parameters = meta.parameters;
  if (meta.projectIds?.length) out.projectIds = meta.projectIds;
  if (meta.memberships?.length) out.memberships = meta.memberships;
  if (meta.relations?.length) out.relations = meta.relations;
  if (meta.basis?.length) out.basis = meta.basis;
  const effectiveClaims = claims ?? meta.claims;
  if (Array.isArray(effectiveClaims) && effectiveClaims.length) {
    out.claims = effectiveClaims.map((c) => ({
      claimId: c.claimId,
      ...(c.claimVersion ? { claimVersion: c.claimVersion } : {}),
      ...(c.claimKind ? { claimKind: c.claimKind } : {}),
      statement: c.statement,
      ...(c.subject ? { subject: c.subject } : {}),
      ...(c.metric ? { metric: c.metric } : {}),
      ...(c.result !== undefined && c.result !== null && String(c.result).trim() !== '' ? { result: String(c.result).trim() } : {}),
      ...(c.unit ? { unit: c.unit } : {}),
      ...(c.validFrom ? { validFrom: c.validFrom } : {}),
      ...(c.validTo ? { validTo: c.validTo } : {}),
      ...(c.conditions && Object.keys(c.conditions).length ? { conditions: c.conditions } : {}),
      ...(c.parameters && Object.keys(c.parameters).length ? { parameters: c.parameters } : {}),
      ...(c.evidenceRefs?.length ? { evidenceRefs: c.evidenceRefs } : {}),
    }));
  }
  if (meta.claimLineage?.length) out.claimLineage = meta.claimLineage;
  if (meta.provenance && Object.keys(meta.provenance).length) out.provenance = meta.provenance;
  if (meta.baseVersion) out.baseVersion = meta.baseVersion;
  if (meta.previousVersion) out.previous = meta.previousVersion;
  if (meta.historical) out.historical = true;
  if (meta.currentId) out.currentId = meta.currentId;
  if (meta.sessionInjection) out.sessionInjection = true;
  if (meta.authorityQuote) out.authorityQuote = meta.authorityQuote;
  if (meta.holdReasons?.length) out.holdReasons = meta.holdReasons;
  if (meta.source) out.source = meta.source;
  if (meta.skill) out.skill = meta.skill;
  if (meta.model_id) out.model_id = meta.model_id;
  // NOTE: searchAliases is NEVER written into Markdown frontmatter in Carbon v1.0 (lives in memory/retrieval/aliases.json)
  return out;
}

export function renderCanonicalMarkdown(meta, body, { claims = null } = {}) {
  const fm = buildCanonicalFrontmatter(meta, { claims });
  const bodyStr = body === null ? '' : normalizeLineEndings(body).replace(/^\n+/, '');
  const content = `---\n${JSON.stringify(fm)}\n---\n${bodyStr}${bodyStr && !bodyStr.endsWith('\n') ? '\n' : ''}`;
  const version = sha256Text(content);
  return { content, version, frontmatter: fm };
}

// Strip legacy searchAliases from raw JSON frontmatter without altering body or unrelated fields
export function stripSearchAliasesFromRaw(rawText) {
  const normalized = normalizeLineEndings(rawText);
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) return { changed: false, extractedAliases: [], content: normalized };
  const block = fmMatch[1].trim();
  if (!block.startsWith('{')) return { changed: false, extractedAliases: [], content: normalized };
  const obj = JSON.parse(block);
  if (!Object.hasOwn(obj, 'searchAliases')) {
    return { changed: false, extractedAliases: [], content: normalized };
  }
  const extractedAliases = Array.isArray(obj.searchAliases)
    ? obj.searchAliases.map((s) => String(s).trim()).filter(Boolean)
    : [];
  delete obj.searchAliases;
  const rest = normalized.slice(fmMatch[0].length);
  const nextContent = `---\n${JSON.stringify(obj)}\n---\n${rest}`;
  return { changed: true, extractedAliases, content: nextContent };
}
