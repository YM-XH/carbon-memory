// First-Party User Authorization Gate (Spec §4.3.5):
// Covers: decision, rule (ALL 4 ruleKinds: preference | principle | role | constraint), skill, cognition:core, supersedes!

import { requiresUserAuthorization, RULE_KINDS } from '../domain/types.mjs';

const INTERROGATIVE_RE = /[?？]|(?:吗|呢|么)\s*$|^(?:要不要|是否|能不能|可不可以|可以吗|行不行|是不是|should i|can we|could we|would you)\b/iu;
const HEDGING_RE = /(?:也许|可能|大概|似乎|试着|暂且|临时|这次先|先试试|maybe|perhaps|might|tentatively|for now|just this once)/iu;
const MANDATORY_IMPERATIVE_RE = /(?:必须|不得|严禁|一律|务必|禁止|绝不|绝对不|shall|must|never|always|forbid|strictly|require)/iu;
const EXPLICIT_AUTH_VERB_RE = /(?:授权|创建|新建|更新|修订|启用|替代|取代|改用|采用|决定|拍板|authorize|approve|create|update|revise|supersede|replace|decide)/iu;

// Extract the full enclosing sentence/clause around a verbatim quote so truncated substrings
// (e.g. quoting "必须用 GPU" from "这次必须用 GPU 吗？") cannot bypass interrogative/hedging guards (R1).
function extractEnclosingSentence(fullText, quote) {
  const text = String(fullText ?? '');
  const idx = text.indexOf(quote);
  if (idx < 0) return quote;
  const endIdx = idx + quote.length;
  const boundaryRe = /[。！!？?\n;；]/;
  let start = idx;
  while (start > 0 && !boundaryRe.test(text[start - 1])) start--;
  let end = endIdx;
  while (end < text.length) {
    const ch = text[end];
    end++;
    if (boundaryRe.test(ch)) break;
  }
  return text.slice(start, end).trim();
}

export function verifyUserAuthorization({
  object, // { form, memType, cognitionKind, ruleKind, strength, title }
  operation, // { action, authorityQuote, authorityRef, sourceIds, relations, title, content }
  deliveredUserMessages = [], // [{ ref, text, turnKind }]
  existing = null,
}) {
  const hasSupersedes = Array.isArray(operation?.relations) && operation.relations.some((r) => r.type === 'supersedes');
  const needsAuth = requiresUserAuthorization(object) || hasSupersedes;
  if (!needsAuth) {
    return { ok: true, required: false };
  }

  const quote = typeof operation?.authorityQuote === 'string' ? operation.authorityQuote.trim() : '';
  const authRef = operation?.authorityRef;
  if (!quote || !authRef) {
    return { ok: false, required: true, reason: 'MISSING_AUTHORITY_QUOTE_OR_REF' };
  }
  if (Array.isArray(operation.sourceIds) && operation.sourceIds.length > 0 && !operation.sourceIds.includes(authRef)) {
    return { ok: false, required: true, reason: 'AUTHORITY_REF_NOT_IN_SOURCES' };
  }

  // Must exist verbatim in an actually read user plain-text message!
  const matchedMsg = deliveredUserMessages.find(
    (m) => m.ref === authRef && typeof m.text === 'string' && m.text.includes(quote),
  );
  if (!matchedMsg) {
    return { ok: false, required: true, reason: 'AUTHORITY_QUOTE_NOT_VERBATIM_IN_USER_TEXT' };
  }

  // Entry Constraint A guard: generic user_abort without explicit directive cannot authorize rules!
  if (matchedMsg.turnKind === 'user_abort' && !MANDATORY_IMPERATIVE_RE.test(quote) && !EXPLICIT_AUTH_VERB_RE.test(quote)) {
    return { ok: false, required: true, reason: 'USER_ABORT_NOT_AUTHORIZATION' };
  }

  // Non-interrogative & no hedging/tentative words — check BOTH quote and full enclosing sentence (R1 fix)!
  const enclosingSentence = extractEnclosingSentence(matchedMsg.text, quote);
  if (INTERROGATIVE_RE.test(quote) || INTERROGATIVE_RE.test(enclosingSentence)) {
    return { ok: false, required: true, reason: 'AUTHORITY_QUOTE_IS_INTERROGATIVE' };
  }
  if (HEDGING_RE.test(quote) || HEDGING_RE.test(enclosingSentence)) {
    return { ok: false, required: true, reason: 'AUTHORITY_QUOTE_CONTAINS_HEDGING' };
  }

  // Rule strength === 'requirement' MUST contain mandatory imperative
  const isRule = object.form === 'memory' && (object.memType === 'rule' || RULE_KINDS.includes(object.ruleKind));
  if (isRule && object.strength === 'requirement' && !MANDATORY_IMPERATIVE_RE.test(quote)) {
    return { ok: false, required: true, reason: 'REQUIREMENT_MISSING_MANDATORY_IMPERATIVE' };
  }

  // skill / cognition:core / supersedes MUST contain explicit authorization verb AND target subject!
  const isHighPrivilege = object.form === 'skill' || (object.form === 'cognition' && object.cognitionKind === 'core') || hasSupersedes;
  if (isHighPrivilege) {
    if (!EXPLICIT_AUTH_VERB_RE.test(quote)) {
      return { ok: false, required: true, reason: 'HIGH_PRIVILEGE_MISSING_AUTH_VERB' };
    }
    const targetSubject = (existing?.title ?? operation?.title ?? existing?.id ?? operation?.id ?? '').normalize('NFKC').toLowerCase();
    const quoteLower = quote.normalize('NFKC').toLowerCase();
    const subjectTokens = targetSubject.split(/[\s:：—\-_/]+/).filter((t) => t.length >= 2);
    const namesTarget =
      (targetSubject.length > 0 && quoteLower.includes(targetSubject)) ||
      (existing?.id && quoteLower.includes(existing.id.toLowerCase())) ||
      (operation?.id && quoteLower.includes(operation.id.toLowerCase())) ||
      subjectTokens.some((tok) => quoteLower.includes(tok));
    if (!namesTarget) {
      return { ok: false, required: true, reason: 'HIGH_PRIVILEGE_MISSING_TARGET_SUBJECT' };
    }
  }

  return { ok: true, required: true, quote, authRef };
}
