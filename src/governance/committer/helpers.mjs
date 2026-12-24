import { slugifyId, validClaimId } from '../../domain/types.mjs';

export const FINAL_OR_STAGE2_TX_KINDS = new Set([
  'final_learning',
  'sovereign_synthesis',
  'timeline_consolidation',
  'knowledge_distillation',
]);

export const STAGE2_TX_KINDS = new Set([
  'sovereign_synthesis',
  'timeline_consolidation',
  'knowledge_distillation',
]);

// Sanitize LLM-supplied claims (e.g. uppercase/dotted claimId like "orthogonal-to-W" or "density-0.005" -> kebab-case,
// deduplicate IDs within the entry, and resolve short refs in evidenceRefs).
export function sanitizeCommitClaims(rawClaims, deliveredRefs) {
  if (!Array.isArray(rawClaims) || rawClaims.length === 0) return [];
  const usedClaimIds = new Set();
  return rawClaims
    .filter((c) => c && typeof c === 'object' && String(c.statement ?? '').trim())
    .map((c, cIdx) => {
      const rawCid = String(c.claimId ?? '').trim();
      let cid = rawCid && validClaimId(rawCid) ? rawCid : slugifyId(rawCid || c.statement, `claim-${cIdx + 1}`);
      if (usedClaimIds.has(cid)) {
        let n = 2;
        while (usedClaimIds.has(`${cid}-${n}`)) n++;
        cid = `${cid}-${n}`;
      }
      usedClaimIds.add(cid);
      const evRefs = Array.isArray(c.evidenceRefs)
        ? c.evidenceRefs
            .map((er) => {
              if (typeof er === 'string') {
                const b = deliveredRefs?.get(er);
                return b ? { space: b.space, id: b.id, version: b.version } : null;
              }
              if (er && typeof er === 'object' && er.ref && !er.id) {
                const b = deliveredRefs?.get(er.ref);
                return b ? { ...er, space: er.space || b.space, id: b.id, version: er.version || b.version } : er;
              }
              return er;
            })
            .filter(Boolean)
        : [];
      return { ...c, claimId: cid, evidenceRefs: evRefs };
    });
}

// Split protection granularity for active cognition:project cards:
// allow autonomous refresh of ONLY the dynamic surface (currentStage / openQuestions / nextStep)
// while strictly preserving protected identity, status, body, claims, relations, and provenance.
export function isProjectDynamicSurfaceOnlyRevise(op, existingRow) {
  if (!op || op.action !== 'revise' || !existingRow) return false;
  if (existingRow.form !== 'cognition' || existingRow.cognition_kind !== 'project') return false;
  if ((existingRow.project_status || 'active') !== 'active') return false;
  const touchesDynamic = op.currentStage !== undefined || op.openQuestions !== undefined || op.nextStep !== undefined;
  if (!touchesDynamic) return false;
  if (op.content !== undefined && op.content !== null && normalizeBodyForDiff(op.content) !== normalizeBodyForDiff(existingRow.body ?? '')) return false;
  if (op.title !== undefined && String(op.title).trim() !== String(existingRow.title ?? '').trim()) return false;
  if (op.purpose !== undefined && String(op.purpose).trim() !== String(existingRow.purpose ?? '').trim()) return false;
  if (op.projectStatus !== undefined && op.projectStatus !== existingRow.project_status) return false;
  if (op.track !== undefined && op.track !== existingRow.track) return false;
  if (op.privacy !== undefined && op.privacy !== existingRow.privacy) return false;
  if (op.form !== undefined && op.form !== 'cognition') return false;
  if (op.cognitionKind !== undefined && op.cognitionKind !== 'project') return false;
  if (op.zone !== undefined && op.zone !== (existingRow.zone || 'project')) return false;
  if (
    op.claims !== undefined ||
    op.relations !== undefined ||
    op.memberships !== undefined ||
    op.applicability !== undefined ||
    op.parameters !== undefined ||
    op.userMaintained !== undefined
  ) {
    return false;
  }
  if (
    op.breaksPremise ||
    op.reversesConclusion ||
    op.majorModification ||
    op.changesCoreDirection ||
    (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)
  ) {
    return false;
  }
  return true;
}

export function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function normalizeLatexDelimiters(md) {
  const input = String(md ?? '');
  if (!input.includes('\\(') && !input.includes('\\[')) return input;
  // Split out fenced code blocks first so code examples remain untouched
  const fenceParts = input.split(/(```[\s\S]*?```)/g);
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      // Split out inline code spans
      const codeParts = part.split(/(`[^`\n]*`)/g);
      return codeParts
        .map((seg, sIdx) => {
          if (sIdx % 2 === 1) return seg;
          return seg
            .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner) => `$$${inner}$$`)
            .replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner) => `$${inner.trim()}$`);
        })
        .join('');
    })
    .join('');
}

export function normalizeBodyForDiff(text) {
  return String(text ?? '')
    .replace(/^#\s+.*$/m, '') // Strip title line so title-only edits have zero body diff!
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function isoWeekKey(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(dateStr.trim())) return null;
  const d = new Date(`${dateStr.trim().slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function classifyHoldBucket(holdReasons = []) {
  const list = Array.isArray(holdReasons) ? holdReasons : [];
  if (list.some((r) => String(r).startsWith('SOVEREIGN_'))) return 'sovereign_gate';
  if (list.some((r) => String(r).startsWith('AUTH_REQUIRED') || String(r).startsWith('NEW_PROJECT_') || String(r).startsWith('NEW_DOMAIN_'))) return 'auth_approval';
  if (list.some((r) => String(r).startsWith('FACT_') || String(r).includes('CONFLICT') || String(r).includes('EVIDENCE'))) return 'fact_review';
  return 'general_draft';
}
