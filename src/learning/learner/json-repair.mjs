import { EXPERIENCE_OUTCOMES } from '../../domain/types.mjs';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// String-literal-aware repair for LaTeX backslashes & trailing commas in LLM tool-call JSON arguments.
// Runs ONLY after strict JSON.parse fails; rethrows original error if still invalid.
function sanitizeMalformedToolJson(raw) {
  const s = String(raw ?? '');
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === ',') {
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r')) j++;
        if (s[j] === '}' || s[j] === ']') continue; // Strip trailing comma outside strings
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = s[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += '\\' + next;
        i++;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Escape invalid backslash (e.g. \alpha, \mathbf, \_, \%, \left, invalid \u)
      out += '\\\\';
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseToolArgumentsJson(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs;
  const text = String(rawArgs ?? '') || '{}';
  try {
    return JSON.parse(text);
  } catch (origErr) {
    if (!(origErr instanceof SyntaxError)) throw origErr;
    const repaired = sanitizeMalformedToolJson(text);
    try {
      return JSON.parse(repaired);
    } catch {
      throw origErr;
    }
  }
}

export function normalizeSubmissionBeforeValidation(submission, { lockedTargets = [], mode = 'formal_learning' } = {}) {
  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) return submission;
  const targetByRef = new Map((lockedTargets ?? []).map((t) => [t.ref, t]));
  const allDates = (lockedTargets ?? [])
    .map((t) => (typeof t?.occurredAt === 'string' && ISO_DATE_RE.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
    .filter(Boolean)
    .sort();
  const fallbackAnyDate = allDates.at(-1) ?? null;

  const out = { ...submission };
  if (mode === 'prelearning' && out.review_flags === undefined && out.escalations === undefined) {
    out.review_flags = [];
    out.escalations = [];
  }
  if (Array.isArray(out.operations)) {
    out.operations = out.operations.map((op) => {
      if (!op || typeof op !== 'object') return op;
      if (op.action === 'create' && op.type === 'experience') {
        const nextOp = { ...op };
        if (!nextOp.eventAt || !String(nextOp.eventAt).trim()) {
          const citedDates = (Array.isArray(nextOp.sourceIds) ? nextOp.sourceIds : [])
            .map((sr) => targetByRef.get(sr)?.occurredAt)
            .filter((d) => typeof d === 'string' && ISO_DATE_RE.test(d.trim()))
            .map((d) => d.trim())
            .sort();
          const chosen = citedDates.at(-1) ?? fallbackAnyDate;
          if (chosen) nextOp.eventAt = chosen;
        }
        if (!nextOp.outcome || !EXPERIENCE_OUTCOMES.includes(nextOp.outcome)) {
          nextOp.outcome = 'unknown';
        }
        return nextOp;
      }
      return op;
    });
  }
  return out;
}
