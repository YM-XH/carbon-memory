export const FINAL_LEARNING_SUBTASKS = Object.freeze([
  'adjudication',
  'cross_period_synthesis',
  'domain_distillation',
  'relearn_audit',
  'vault_atlas_synthesis',
]);

export const REQUIRED_SIX_ELEMENTS = Object.freeze([
  'originalIntent',
  'newEvidence',
  'conflictReason',
  'confirmedFacts',
  'decisionNeeded',
  'recommendation',
]);

export const VALID_ADJUDICATION_OUTCOMES = new Set([
  'uphold_original',
  'narrow_conditions',
  'correct_objective',
  'escalate_to_user',
]);

// Single source of truth for Final Learning validation errors that the auto-repair loop may feed back to the strong model.
export const REPAIRABLE_FINAL_ERRORS = Object.freeze(new Set([
  'INVALID_FINAL_LEARNING_JSON',
  'INVALID_PACK_SUBMISSION',
  'INVALID_RANGE_SUBMISSION',
  'CONTRADICTORY_RANGE_SUBMISSION',
  'RANGE_APPLIED_WITHOUT_OPERATIONS',
  'INVALID_LATEX_OR_CONTROL_CHAR',
  'PATCH_REVISE_FAILED',
  'REVISION_STRUCTURED_INCONSISTENCY',
  'SHRINKAGE_GUARD_TRIGGERED',
  'HEADING_LOSS_GUARD_TRIGGERED',
  'EVENT_AT_REWIND_BLOCKED',
  'SILENT_CLAIMS_WIPE_BLOCKED',
  'ORPHANED_BASIS_ON_DISCARD',
  'COGNITION_DISCARD_FORBIDDEN',
  'RELATION_TARGET_NOT_FOUND',
  'INVALID_RELATION_PAYLOAD',
  'EMPTY_RELATION_OP',
  'CANNOT_MERGE_PROTECTED_SOURCE',
  'CREATE_MISSING_BASIS',
  'FACT_CONTRADICTION',
  'FACT_INSUFFICIENT_EVIDENCE',
  'MISSING_SIX_ELEMENTS',
  'MISSING_OP_TARGET_ID',
  'OP_TARGET_OUT_OF_SCOPE',
  'UNREFERENCED_OPERATIONS',
  'INVALID_ADJUDICATION_OUTCOME',
  'APPLIED_OPS_MISMATCH',
  'STALE_FLAG_DISMISS_UNREAD',
  'HISTORICAL_COGNITION_FORBIDDEN',
  'CROSS_DOMAIN_MERGE_MEMBERSHIPS_REQUIRED',
  'INVALID_MEMBERSHIPS',
  'PROJECT_ID_IN_KNOWLEDGE_MEMBERSHIPS',
  'TIMELINE_OR_DECISION_FORBIDDEN_IN_KNOWLEDGE',
]));

export const PREMISE_REL_TYPES = new Set(['depends_on', 'supported_by', 'extends']);

export const FINAL_PACK_PREFIX = 'final_pack:';

export const RAW_CONTROL_CHAR_RE = /[\u0008\u000c]/;
const FENCED_CODE_BLOCK_RE = /(```|~~~)[\s\S]*?\1/g;

export function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function stableJson(val) {
  return JSON.stringify(val ?? null);
}

export function parseTagsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeEvidenceRef(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    const colonIdx = s.indexOf(':');
    if (colonIdx > 0) {
      const prefix = s.slice(0, colonIdx).toLowerCase();
      const rest = s.slice(colonIdx + 1).trim();
      if (['corpus', 'main', 'feedback', 'observation'].includes(prefix) && rest) {
        return { space: prefix === 'observation' ? 'feedback' : prefix, id: rest, version: null, raw: s };
      }
    }
    return { space: null, id: s, version: null, raw: s };
  }
  if (typeof raw === 'object') {
    const id = String(raw.id ?? raw.corpusId ?? raw.entryId ?? raw.eventId ?? '').trim();
    if (!id) return null;
    const rawSpace = raw.space ? String(raw.space).trim().toLowerCase() : null;
    const space = rawSpace === 'observation' ? 'feedback' : rawSpace;
    const version = raw.version != null && String(raw.version).trim() ? String(raw.version).trim() : null;
    return { space, id, version, raw };
  }
  return null;
}

export function validateSixElements(six) {
  if (!six || typeof six !== 'object' || Array.isArray(six)) {
    return { ok: false, missing: [...REQUIRED_SIX_ELEMENTS] };
  }
  const missing = REQUIRED_SIX_ELEMENTS.filter((k) => typeof six[k] !== 'string' || !six[k].trim());
  return { ok: missing.length === 0, missing };
}

export function validateFinalLearningContentSafety(content, claims = [], entryId = '') {
  const bodyStr = typeof content === 'string' ? content : '';
  if (RAW_CONTROL_CHAR_RE.test(bodyStr)) {
    return {
      ok: false,
      code: 'INVALID_LATEX_OR_CONTROL_CHAR',
      entryId,
      message: '正文包含未转义控制字符（如 \\u0008 / \\u000c），请检查 JSON 内 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等）。',
    };
  }
  const stripped = bodyStr.replace(FENCED_CODE_BLOCK_RE, '');
  const ddMatches = stripped.match(/\$\$/g);
  if (ddMatches && ddMatches.length % 2 !== 0) {
    return {
      ok: false,
      code: 'INVALID_LATEX_OR_CONTROL_CHAR',
      entryId,
      message: `正文包含未闭合的 $$ 块级公式（共 ${ddMatches.length} 个 $$），请确保成对闭合。`,
    };
  }
  for (const c of Array.isArray(claims) ? claims : []) {
    const stmt = typeof c?.statement === 'string' ? c.statement : '';
    if (RAW_CONTROL_CHAR_RE.test(stmt)) {
      return {
        ok: false,
        code: 'INVALID_LATEX_OR_CONTROL_CHAR',
        entryId,
        message: `claim (${c?.claimId ?? ''}) 包含未转义控制字符，请检查 JSON 内 LaTeX 双转义。`,
      };
    }
  }
  return { ok: true };
}
