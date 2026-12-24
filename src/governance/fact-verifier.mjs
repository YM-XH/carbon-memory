// Tri-State Quantitative Fact Verifier (v0.14):
// Outputs: 'backed' | 'contradicted' | 'insufficient_evidence'
// Supports exact rational/decimal equivalence (9/25 === 0.36), common unit conversions (1000ms === 1s, 1024MB === 1GB),
// and structural/organizational count exemptions (第 2 节, 6 节点, ISO dates, semver) while keeping strict contradiction blocking.

import { canonicalParamKey, extractStructuredAnchors, normalizeParamValue } from '../search/tokenizer.mjs';

const FRACTION_RE = /(?<![A-Za-z0-9_.:/])(-?\d+)\/(\d+)(?![A-Za-z0-9_./])/g;
const SCI_RE = /(-?\d+(?:\.\d+)?)\s*(?:[eE]([+-]?\d+)|[×x]\s*10\^\{?([+-]?\d+)\}?)(?![A-Za-z0-9_])/g;
const POW10_RE = /(?<![A-Za-z0-9_.])10\^\{?([+-]?\d+)\}?(?![A-Za-z0-9_])/g;
const QUANTITY_RE = /(-?\d+(?:\.\d+)?)\s*(?:(ms|us|ns|sec|min|hr|GiB|MiB|KiB|GB|MB|KB|TB|USD|s|h|x)(?![A-Za-z0-9_])|(%|倍|秒|毫秒|分钟|小时|美元))?/giu;
const COMPARATIVE_RE = /([A-Za-z0-9_\u4e00-\u9fff-]{1,24})\s*(?:比|优于|快于|慢于|高于|低于|大于|小于|faster than|slower than|better than|worse than|higher than|lower than)\s*([A-Za-z0-9_\u4e00-\u9fff-]{1,24})/giu;
const NEG_MAG_PREFIX_RE = /(?:下降|降低|减少|降幅|收缩|回落|跌幅|亏损|恶化|变慢|变小|低于|小于|decreased?\s+by|dropped?\s+by|reduced?\s+by|down|minus|负)\s*$/iu;

const POSITIVE_DIR = /(?:优于|快于|高于|大于|faster than|better than|higher than)/i;
const NEGATIVE_DIR = /(?:慢于|低于|小于|劣于|slower than|worse than|lower than)/i;

const UNIT_NORM_MAP = new Map([
  ['毫秒', { family: 'time', scale: 0.001 }],
  ['ms', { family: 'time', scale: 0.001 }],
  ['us', { family: 'time', scale: 1e-6 }],
  ['ns', { family: 'time', scale: 1e-9 }],
  ['秒', { family: 'time', scale: 1 }],
  ['sec', { family: 'time', scale: 1 }],
  ['s', { family: 'time', scale: 1 }],
  ['分钟', { family: 'time', scale: 60 }],
  ['min', { family: 'time', scale: 60 }],
  ['小时', { family: 'time', scale: 3600 }],
  ['hr', { family: 'time', scale: 3600 }],
  ['h', { family: 'time', scale: 3600 }],
  ['kb', { family: 'bytes', scale: 1024 }],
  ['kib', { family: 'bytes', scale: 1024 }],
  ['mb', { family: 'bytes', scale: 1024 * 1024 }],
  ['mib', { family: 'bytes', scale: 1024 * 1024 }],
  ['gb', { family: 'bytes', scale: 1024 * 1024 * 1024 }],
  ['gib', { family: 'bytes', scale: 1024 * 1024 * 1024 }],
  ['tb', { family: 'bytes', scale: 1024 * 1024 * 1024 * 1024 }],
  ['倍', { family: 'ratio', scale: 1 }],
  ['x', { family: 'ratio', scale: 1 }],
  ['%', { family: 'pct', scale: 1 }],
  ['美元', { family: 'usd', scale: 1 }],
  ['usd', { family: 'usd', scale: 1 }],
]);

function normalizeThousandsCommas(text) {
  return String(text ?? '').replace(/(?<![0-9.])([1-9]\d{0,2}(?:,\d{3})+)(?=(?:\.\d+)?(?![0-9]))/g, (m) => m.replace(/,/g, ''));
}

function stripStructuralTokens(text) {
  return String(text ?? '')
    // ISO dates & YYYY-MM
    .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/g, ' ')
    // Semver versions like v0.14.0 or 0.14.0, and explicit v-prefixed 2-segment versions like v0.17 or v0.17-np2
    .replace(/\bv?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/g, ' ')
    .replace(/\bv\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/gi, ' ')
    // Paper figure / table / section / equation references (e.g. 图 4.5–4.10, 图 4.7/4.11, 表 3.2, §4.3.6, Fig. 4.11, Table 2.1, Section 3.4)
    .replace(/(?:图|表|式|节|章|附录|§)\s*\(?(\d+\.\d+(?:\.\d+)?)(?:\s*(?:[-–—~～/、,，]|和|与|至|到)\s*\d+\.\d+(?:\.\d+)?)*\)?/gu, ' ')
    .replace(/\b(?:Figs?\.?|Figures?|Tables?|Tabs?\.?|Sections?|Secs?\.?|Eqs?\.?|Equations?|Chapters?|Ch\.?)\s*\(?(\d+\.\d+(?:\.\d+)?)(?:\s*(?:[-–—~～/,]|and|to)\s*\d+\.\d+(?:\.\d+)?)*\)?/giu, ' ')
    // Markdown section headings / numbered refs / structural counts
    .replace(/第\s*\d+(?:\.\d+)*\s*(?:节|章|步|条|轮|项|页|批|层|阶段|部分|个|图|表)/g, ' ')
    .replace(/\b\d+\s*(?:节点|篇|条|个|项|组|轮|层|阶段|分支|通道|模式|模块|字段|列|表|页|行|处|种|套|类|张|次|步)\b/g, ' ');
}

function extractFractions(text) {
  const out = [];
  const str = String(text ?? '');
  FRACTION_RE.lastIndex = 0;
  let m;
  while ((m = FRACTION_RE.exec(str)) !== null) {
    const den = Number(m[2]);
    if (!Number.isFinite(den) || den === 0) continue;
    const num = Number(m[1]);
    if (!Number.isFinite(num)) continue;
    // Skip publication/calendar year pairs like 1973/2003
    if (num >= 1900 && num <= 2100 && den >= 1900 && den <= 2100) continue;
    out.push({ raw: m[0].trim(), num: num / den, unit: '', isFraction: true });
  }
  return out;
}

function extractNumbersWithUnits(text) {
  const cleaned = normalizeThousandsCommas(stripStructuralTokens(text));
  const out = [...extractFractions(cleaned)];
  // Replace fractions so numerator/denominator aren't double-parsed as unrelated decimals
  let rest = cleaned.replace(FRACTION_RE, ' ');
  // Extract scientific notation (`1.2e-5`, `3×10^{-4}`, `10^{-5}`) before plain quantity regex
  SCI_RE.lastIndex = 0;
  let sm;
  while ((sm = SCI_RE.exec(rest)) !== null) {
    const mantissa = Number(sm[1]);
    const exp = Number(sm[2] ?? sm[3]);
    if (!Number.isFinite(mantissa) || !Number.isFinite(exp) || Math.abs(exp) > 300) continue;
    const prefix = rest.slice(Math.max(0, sm.index - 12), sm.index);
    out.push({ raw: sm[0].trim(), num: mantissa * 10 ** exp, unit: '', isSci: true, negCtx: NEG_MAG_PREFIX_RE.test(prefix) });
  }
  rest = rest.replace(SCI_RE, ' ');
  POW10_RE.lastIndex = 0;
  let pm;
  while ((pm = POW10_RE.exec(rest)) !== null) {
    const exp = Number(pm[1]);
    if (!Number.isFinite(exp) || Math.abs(exp) > 300) continue;
    out.push({ raw: pm[0].trim(), num: 10 ** exp, unit: '', isSci: true, negCtx: false });
  }
  rest = rest.replace(POW10_RE, ' ');
  // Break numeric range hyphens (e.g. `37%-62%`, `1.2–3.4`, `10 - 20`) without eating unary minus after identifiers (`shadow_v2 -62.85%`)
  rest = rest.replace(/(?<![A-Za-z_])(\d+(?:\.\d+)?%?)(?:[-–—~～]|\s+[–—~～]\s*|\s+-\s+)(\d)/g, '$1 $2');
  QUANTITY_RE.lastIndex = 0;
  let m;
  while ((m = QUANTITY_RE.exec(rest)) !== null) {
    const num = Number(m[1]);
    if (!Number.isFinite(num)) continue;
    const unit = (m[2] || m[3] || '').toLowerCase();
    if (!unit && Math.abs(num) <= 10 && !m[1].includes('.')) continue;
    const prefix = rest.slice(Math.max(0, m.index - 12), m.index);
    out.push({ raw: m[0].trim(), num, unit, negCtx: NEG_MAG_PREFIX_RE.test(prefix) });
  }
  return out;
}

function numsClose(x, y) {
  const tol = Math.max(1e-6, Math.abs(y) * 1e-4, Math.abs(x) * 1e-4);
  if (Math.abs(x - y) <= tol) return true;
  if (Math.abs(x) < 1e-6 && Math.abs(y) < 1e-6) return true;
  return false;
}

function valuesEquivalentSigned(a, b) {
  if (numsClose(a.num, b.num)) return true;
  // Signed-magnitude equivalence ONLY when one is negative and the other has explicit downward/negative wording
  if ((a.num < 0 && b.num > 0 && b.negCtx) || (b.num < 0 && a.num > 0 && a.negCtx)) {
    return numsClose(Math.abs(a.num), Math.abs(b.num));
  }
  return false;
}

function measurementsEquivalent(a, b) {
  if (!a.unit && !b.unit) return valuesEquivalentSigned(a, b);
  if (a.unit === '%' && !b.unit) {
    return valuesEquivalentSigned(a, b) || valuesEquivalentSigned({ ...a, num: a.num / 100 }, b);
  }
  if (!a.unit && b.unit === '%') {
    return valuesEquivalentSigned(a, b) || valuesEquivalentSigned(a, { ...b, num: b.num / 100 });
  }
  if (!a.unit) return valuesEquivalentSigned(a, b);
  if (a.unit === b.unit) return valuesEquivalentSigned(a, b);
  const ua = UNIT_NORM_MAP.get(a.unit);
  const ub = UNIT_NORM_MAP.get(b.unit);
  if (ua && ub && ua.family === ub.family) {
    const va = a.num * ua.scale;
    const vb = b.num * ub.scale;
    return valuesEquivalentSigned({ ...a, num: va }, { ...b, num: vb });
  }
  return false;
}

function extractComparisons(text) {
  const out = [];
  const str = String(text ?? '');
  COMPARATIVE_RE.lastIndex = 0;
  let m;
  while ((m = COMPARATIVE_RE.exec(str)) !== null) {
    const phrase = m[0];
    const dir = POSITIVE_DIR.test(phrase) ? 'gt' : NEGATIVE_DIR.test(phrase) ? 'lt' : 'cmp';
    out.push({
      left: m[1].trim().toLowerCase(),
      right: m[2].trim().toLowerCase(),
      dir,
      phrase,
    });
  }
  return out;
}

function normalizeMathForFacts(text) {
  return String(text ?? '')
    .replace(/\\%/g, '%')
    .replace(/\\[!,;:]/g, '')
    .replace(/\\(?:quad|qquad)\b/g, ' ')
    .replace(/\\times\b/g, '×')
    .replace(/\\cdot\b/g, '·')
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1/$2')
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, ' ')
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|boldsymbol)\{([^{}]*)\}/g, '$1')
    .replace(/\\(alpha|beta|gamma|lambda|tau|mu|sigma|rho|delta|theta|phi|psi|eta|omega|ell)\b/gi, '$1')
    .replace(/\\varepsilon\b/gi, 'epsilon')
    .replace(/\\varphi\b/gi, 'phi')
    .replace(/\\geq?\b/g, '>=')
    .replace(/\\leq?\b/g, '<=')
    .replace(/\\infty\b/g, 'INF')
    .replace(/(\d+(?:\.\d+)?)\s*(?:×|x|\*)\s*10\^\{?([+-]?\d+)\}?/g, '$1e$2')
    .replace(/(?<![A-Za-z0-9_.])10\^\{?([+-]?\d+)\}?/g, '1e$1')
    .replace(/_\{([A-Za-z0-9,]+)\}/g, '_$1')
    .replace(/[\$`]/g, ' ');
}

const MATH_SINGLE_LOWER = new Set(['a', 'b', 'c', 'e', 'f', 'g', 'h', 'i', 'j', 'l', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z']);
const MATH_SINGLE_UPPER = new Set(['S', 'R', 'W', 'Z', 'X', 'H', 'E', 'L', 'Q']);
const MATH_GREEK_RE = /^(?:alpha|beta|gamma|lambda|tau|mu|sigma|rho|delta|epsilon|theta|phi|psi|eta|omega|ell)(?:_[a-z0-9]+)?$/i;
const MATH_SUB_VAR_RE = /^[a-z]_[a-z0-9]{1,3}$/i;
const SYMBOLIC_VAL_RE = /^(?:-1|0|1|2|>0|>=0|<0|<=0|INF|INFTY)$/i;

function isSymbolicMathParameter(key, val) {
  const k = String(key ?? '').trim();
  const v = String(val ?? '').trim();
  if (!SYMBOLIC_VAL_RE.test(v)) return false;
  if (MATH_SINGLE_LOWER.has(k) || MATH_SINGLE_UPPER.has(k)) return true;
  if (MATH_GREEK_RE.test(k) || MATH_SUB_VAR_RE.test(k)) return true;
  return false;
}

function isQualitativeOrRelationalVal(val) {
  const v = String(val ?? '').trim();
  if (!v) return false;
  if (/^(?:TRUE|FALSE)$/i.test(v)) return true;
  if (/^(?:>=|<=|>|<|=)\s*-?\d+(?:\.\d+)?$/.test(v)) return true;
  if (/^[A-Za-z][A-Za-z0-9_.,\-/\s]*$/.test(v)) return true;
  return false;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SUBJECT_SPAN_RE = /(?:(?:算法|方法|模型|方案)\s*|\b(?:algorithm|method|model)\s+)([A-Za-z0-9_-]{1,24})/giu;
const GENERIC_NON_SUBJECT_WORDS = new Set([
  's', 'selection', 'training', 'fitting', 'evaluation', 'comparison',
  'architecture', 'design', 'based', 'free', 'driven', 'level', 'type',
  'size', 'class', 'space', 'loss', 'error', 'is', 'are', 'was', 'were',
  'for', 'of', 'in', 'to', 'with', 'and', 'or', 'the', 'a', 'an', 'on',
  'at', 'by', 'from', 'that', 'this', 'as',
]);
const EXPLICIT_SUBJECT_PREFIX_RE = /^(?:算法|方法|模型|方案|algorithm|method|model)\s+/iu;
const OTHER_PARAM_ASSIGN_BEFORE_RE = /([A-Za-z][A-Za-z0-9_]{0,20})\s*(?:=|:|：|为|取|设为|等于|是)\s*$/;

function parseNumericParam(val) {
  const s = normalizeParamValue(val);
  if (s === '' || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return NaN;
  return Number(s);
}

function parseQuantityParam(val) {
  const s = normalizeParamValue(val).trim();
  const m = s.match(/^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([A-Za-z%倍秒毫秒分钟小时美元]+)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = m[2].toLowerCase();
  const info = UNIT_NORM_MAP.get(unit);
  if (!Number.isFinite(num) || !info) return null;
  return { raw: s, num, unit, family: info.family, base: num * info.scale };
}

function paramValuesEquivalent(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa === sb) return true;
  const na = parseNumericParam(sa);
  const nb = parseNumericParam(sb);
  if (Number.isFinite(na) && Number.isFinite(nb)) {
    return numsClose(na, nb);
  }
  const qa = parseQuantityParam(sa);
  const qb = parseQuantityParam(sb);
  if (qa && qb && qa.family === qb.family) {
    return numsClose(qa.base, qb.base);
  }
  return false;
}

function isValueBackedNearKeyInSource(normAllBacking, allBackingNums, leaf, pv) {
  const pvStr = String(pv ?? '').trim();
  const numVal = parseNumericParam(pvStr);
  if (!Number.isFinite(numVal)) return false;
  const tokenRe = new RegExp(`(?<![0-9.])${escapeRe(pvStr)}(?![0-9.])`, 'g');
  const inNums = allBackingNums.some((sn) => numsClose(sn.num, numVal));
  const hasExactToken = tokenRe.test(normAllBacking);
  if (!inNums && !hasExactToken) return false;

  const leafLower = String(leaf ?? '').toLowerCase();
  const keyRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(leafLower)}(?![A-Za-z0-9_])`, 'i');
  const lines = normAllBacking.split('\n');
  tokenRe.lastIndex = 0;
  let m;
  while ((m = tokenRe.exec(normAllBacking)) !== null) {
    const idx = m.index;
    const beforeImmediate = normAllBacking.slice(Math.max(0, idx - 32), idx);
    const otherAssign = OTHER_PARAM_ASSIGN_BEFORE_RE.exec(beforeImmediate);
    if (otherAssign && otherAssign[1].toLowerCase() !== leafLower) {
      continue;
    }
    const windowText = normAllBacking.slice(Math.max(0, idx - 160), Math.min(normAllBacking.length, idx + m[0].length + 160));
    if (keyRe.test(windowText)) return true;

    const lineIdx = normAllBacking.slice(0, idx).split('\n').length - 1;
    const curLine = lines[lineIdx] ?? '';
    if (curLine.includes('|')) {
      const startLine = Math.max(0, lineIdx - 25);
      for (let i = lineIdx - 1; i >= startLine; i--) {
        const ln = lines[i] ?? '';
        if (ln.includes('|') && keyRe.test(ln)) return true;
      }
    }
  }
  return false;
}

function normalizeSubj(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^(?:算法|方法|模型|方案|algorithm|method|model)\s*([A-Za-z0-9_-]{1,24})$/iu);
  if (m) s = m[1];
  return s.normalize('NFKC').toUpperCase();
}

function resolveSpanText(ref, sourceByRef) {
  if (!ref || !sourceByRef) return null;
  const lookup = (key) => {
    if (!key) return null;
    if (sourceByRef instanceof Map) return sourceByRef.get(key) ?? null;
    if (typeof sourceByRef === 'object' && Object.hasOwn(sourceByRef, key)) return sourceByRef[key];
    return null;
  };
  const fullText = lookup(ref.ref) ?? lookup(ref.id) ?? lookup(`${ref.space ?? 'corpus'}:${ref.id}`);
  if (typeof fullText !== 'string' || !fullText.length) return null;
  if (Number.isInteger(ref.start) && Number.isInteger(ref.end) && ref.start >= 0 && ref.end > ref.start) {
    return Array.from(fullText).slice(ref.start, ref.end).join('');
  }
  return fullText;
}

// Per-claim structured verification bound strictly to each claim's own evidenceRefs spans (v0.16 §6.3, T10).
// Prevents cross-row backing (e.g. Row 3 B=8% backing misquoted Row 1 A=8%) while keeping genuinely independent
// experiments (distinct spans/sources) coexisting cleanly!
export function verifyStructuredClaims({ claims = [], sourceByRef = null } = {}) {
  const list = Array.isArray(claims) ? claims.filter(Boolean) : [];
  if (list.length === 0 || !sourceByRef) {
    return { status: 'backed', contradictions: [], checkedClaims: 0 };
  }
  const contradictions = [];
  let checkedClaims = 0;

  for (const c of list) {
    const refs = Array.isArray(c.evidenceRefs) ? c.evidenceRefs : [];
    if (refs.length === 0) continue;
    const spanTexts = [];
    for (const r of refs) {
      const sp = resolveSpanText(r, sourceByRef);
      if (typeof sp === 'string' && sp.trim()) spanTexts.push(sp);
    }
    if (spanTexts.length === 0) continue;
    checkedClaims++;

    const joinedSpan = normalizeMathForFacts(spanTexts.join('\n'));
    const spanNums = extractNumbersWithUnits(joinedSpan);
    const spanAnchors = extractStructuredAnchors(joinedSpan);

    // 1. Result + unit bound strictly inside THIS claim's cited evidence span(s)
    if (c.result !== undefined && c.result !== null && String(c.result).trim() !== '') {
      const resText = `${c.result}${c.unit ? ' ' + c.unit : ''}`.trim();
      const propResNums = extractNumbersWithUnits(normalizeMathForFacts(resText));
      if (propResNums.length > 0 && spanNums.length > 0) {
        for (const pn of propResNums) {
          const hit = spanNums.some((sn) => measurementsEquivalent(pn, sn));
          if (!hit) {
            contradictions.push({
              kind: 'claim_result_mismatch_in_cited_span',
              claimId: c.claimId ?? '',
              proposed: resText,
              spanValues: spanNums.map((n) => n.raw),
              citedSpan: joinedSpan.slice(0, 200),
            });
          }
        }
      }
    }

    // 2. Subject check strictly inside THIS claim's cited evidence span(s)
    if (c.subject && String(c.subject).trim()) {
      const rawSubj = String(c.subject).trim();
      const wantedSubj = normalizeSubj(rawSubj);
      const hasExplicitPrefix = EXPLICIT_SUBJECT_PREFIX_RE.test(rawSubj);
      const hasBoundedSpan = refs.some((r) => Number.isInteger(r?.start) && Number.isInteger(r?.end) && r.end > r.start);
      if (wantedSubj && (hasExplicitPrefix || hasBoundedSpan) && !joinedSpan.toLowerCase().includes(wantedSubj.toLowerCase())) {
        const spanSubjects = new Set();
        SUBJECT_SPAN_RE.lastIndex = 0;
        let sm;
        while ((sm = SUBJECT_SPAN_RE.exec(joinedSpan)) !== null) {
          const cand = sm[1].normalize('NFKC');
          if (GENERIC_NON_SUBJECT_WORDS.has(cand.toLowerCase())) continue;
          spanSubjects.add(cand.toUpperCase());
        }
        if (spanSubjects.size > 0 && !spanSubjects.has(wantedSubj)) {
          contradictions.push({
            kind: 'claim_subject_mismatch_in_cited_span',
            claimId: c.claimId ?? '',
            proposed: wantedSubj,
            source: [...spanSubjects].join('|'),
            citedSpan: joinedSpan.slice(0, 200),
          });
        }
      }
    }

    // 3. Bound parameters check strictly inside THIS claim's cited evidence span(s)
    const propParams = c.parameters && typeof c.parameters === 'object' ? c.parameters : {};
    for (const [pk, rawPv] of Object.entries(propParams)) {
      const key = pk.toLowerCase();
      const spanRaw = spanAnchors.parameters[pk] ?? spanAnchors.parameters[key];
      if (spanRaw === undefined) continue;
      const pVals = Array.isArray(rawPv) ? rawPv.map((x) => String(x).toUpperCase()) : [String(rawPv).toUpperCase()];
      const sVals = new Set((Array.isArray(spanRaw) ? spanRaw : [spanRaw]).map((x) => String(x).toUpperCase()));
      for (const pv of pVals) {
        if (!sVals.has(pv)) {
          contradictions.push({
            kind: 'claim_parameter_mismatch_in_cited_span',
            claimId: c.claimId ?? '',
            key: pk,
            proposed: pv,
            source: [...sVals].join('|'),
            citedSpan: joinedSpan.slice(0, 200),
          });
        }
      }
    }
  }

  return {
    status: contradictions.length > 0 ? 'contradicted' : 'backed',
    contradictions,
    checkedClaims,
  };
}

const REVISION_CORRECTION_CUE_RE = /(?:写错|误写|误用|纠正|修正为|改为|改用|换用|替换|推翻|否决|不再使用|不再采用|废弃|统一改为|统一取|改取|修正成|corrected?\s+to|changed?\s+(?:from|to)|instead\s+of|no\s+longer|superseded|deprecated|overturned)/iu;
const CLAIM_DISTINCTIVE_NUM_RE = /(-?\d+(?:\.\d+)?)\s*(?:维|折|阶|核|线程|头|批|层|页)/gu;

function computeLineDiffTexts(oldText, newText) {
  const oldLines = String(oldText ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const newLines = String(newText ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const newCounts = new Map();
  for (const ln of newLines) newCounts.set(ln, (newCounts.get(ln) ?? 0) + 1);
  const oldCounts = new Map();
  for (const ln of oldLines) oldCounts.set(ln, (oldCounts.get(ln) ?? 0) + 1);

  const removed = [];
  for (const ln of oldLines) {
    const avail = newCounts.get(ln) ?? 0;
    if (avail > 0) newCounts.set(ln, avail - 1);
    else removed.push(ln);
  }
  const added = [];
  for (const ln of newLines) {
    const avail = oldCounts.get(ln) ?? 0;
    if (avail > 0) oldCounts.set(ln, avail - 1);
    else added.push(ln);
  }
  return { removedText: removed.join('\n'), addedText: added.join('\n') };
}

function isTrivialGenericValue(rawVal) {
  const norm = normalizeParamValue(rawVal);
  return norm === '0' || norm === '1' || norm === '2' || norm === 'TRUE' || norm === 'FALSE';
}

function isBoolOrRelationalParam(rawVal) {
  const v = String(rawVal ?? '').trim();
  if (!v) return true;
  if (/^(?:TRUE|FALSE)$/i.test(v)) return true;
  if (/^(?:>=|<=|>|<|=)\s*-?\d+(?:\.\d+)?$/.test(v)) return true;
  return false;
}

function valueAppearsInText(rawVal, text) {
  const norm = normalizeParamValue(rawVal);
  if (!norm || isBoolOrRelationalParam(norm)) return false;
  const src = String(text ?? '');
  if (!src.trim()) return false;
  const numVal = parseNumericParam(norm);
  if (Number.isFinite(numVal)) {
    const noComma = src.replace(/(\d),(?=\d{3}\b)/g, '$1');
    const esc = escapeRe(norm);
    const re = new RegExp(`(?<![0-9.])${esc}(?![0-9.])`);
    if (re.test(src) || re.test(noComma)) return true;
    const nums = extractNumbersWithUnits(src);
    return nums.some((sn) => numsClose(sn.num, numVal));
  }
  const noSpace = src.replace(/\s+/g, '');
  const esc = escapeRe(norm);
  const re = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'i');
  return re.test(src) || re.test(noSpace);
}

function extractClaimStatementNumbers(statement) {
  const norm = normalizeMathForFacts(statement);
  const out = [];
  const seen = new Set();
  for (const n of extractNumbersWithUnits(norm)) {
    const key = String(n.num);
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ raw: n.raw, num: n.num });
    }
  }
  CLAIM_DISTINCTIVE_NUM_RE.lastIndex = 0;
  let m;
  while ((m = CLAIM_DISTINCTIVE_NUM_RE.exec(norm)) !== null) {
    const num = Number(m[1]);
    if (!Number.isFinite(num)) continue;
    const key = String(num);
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ raw: m[0].trim(), num });
    }
  }
  return out;
}

function collectParamValueList(dict, canonicalKeyTarget) {
  const vals = [];
  if (!dict || typeof dict !== 'object' || Array.isArray(dict)) return vals;
  for (const [k, v] of Object.entries(dict)) {
    if (v === undefined || v === null || v === '') continue;
    if (canonicalParamKey(k) !== canonicalKeyTarget) continue;
    for (const item of (Array.isArray(v) ? v : [v])) {
      if (item === undefined || item === null || item === '') continue;
      vals.push(normalizeParamValue(item));
    }
  }
  return vals;
}

export function verifyRevisionStructuredConsistency({
  oldBody = '',
  newBody = '',
  oldParameters = {},
  proposedParameters = {},
  parametersExplicitlyProvided = false,
  oldClaims = [],
  proposedClaims = [],
  claimsExplicitlyProvided = false,
} = {}) {
  const normOldBody = normalizeMathForFacts(oldBody);
  const normNewBody = normalizeMathForFacts(newBody);
  const { removedText, addedText } = computeLineDiffTexts(normOldBody, normNewBody);
  const hasCorrectionCue = removedText.length > 0 && REVISION_CORRECTION_CUE_RE.test(addedText);
  const newBodyAnchors = extractStructuredAnchors(normNewBody);
  const activeClaims = (Array.isArray(proposedClaims) ? proposedClaims : []).filter(
    (c) => c && typeof c === 'object' && !String(c.validTo ?? c.valid_to ?? '').trim(),
  );
  const conflicts = [];

  const claimValuesByKey = new Map();
  for (const claim of activeClaims) {
    const cp = claim.parameters && typeof claim.parameters === 'object' && !Array.isArray(claim.parameters)
      ? claim.parameters
      : {};
    for (const [rk, rv] of Object.entries(cp)) {
      if (rv === undefined || rv === null || rv === '') continue;
      const ck = canonicalParamKey(rk);
      if (!claimValuesByKey.has(ck)) claimValuesByKey.set(ck, []);
      for (const item of (Array.isArray(rv) ? rv : [rv])) {
        if (item === undefined || item === null || item === '') continue;
        claimValuesByKey.get(ck).push(normalizeParamValue(item));
      }
    }
  }

  // Check 1: Top-level proposedParameters
  const topParams = proposedParameters && typeof proposedParameters === 'object' && !Array.isArray(proposedParameters)
    ? proposedParameters
    : {};
  for (const [rawKey, rawVal] of Object.entries(topParams)) {
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    const ck = canonicalParamKey(rawKey);
    const pVals = (Array.isArray(rawVal) ? rawVal : [rawVal])
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map((v) => normalizeParamValue(v));
    for (const pv of pVals) {
      if (!pv || isSymbolicMathParameter(rawKey, pv) || isBoolOrRelationalParam(pv)) continue;
      const bodyRaw = newBodyAnchors.parameters[ck];
      const bodyVals = bodyRaw === undefined ? [] : (Array.isArray(bodyRaw) ? bodyRaw : [bodyRaw]);
      if (bodyVals.length > 0 && !bodyVals.some((bv) => paramValuesEquivalent(pv, bv)) && !valueAppearsInText(pv, normNewBody)) {
        conflicts.push({
          kind: 'body_parameter_mismatch',
          scope: 'entry_parameters',
          key: rawKey,
          structuredValue: pv,
          bodyValue: bodyVals.join('|'),
        });
        continue;
      }
      if (removedText.length > 0 && valueAppearsInText(pv, removedText) && !valueAppearsInText(pv, normNewBody)) {
        conflicts.push({
          kind: 'stale_parameter_removed_from_body',
          scope: 'entry_parameters',
          key: rawKey,
          structuredValue: pv,
        });
        continue;
      }
      if (!parametersExplicitlyProvided && hasCorrectionCue && !isTrivialGenericValue(pv) && valueAppearsInText(pv, removedText)) {
        conflicts.push({
          kind: 'stale_parameter_under_correction',
          scope: 'entry_parameters',
          key: rawKey,
          structuredValue: pv,
        });
        continue;
      }
      if (!parametersExplicitlyProvided && claimsExplicitlyProvided && activeClaims.length > 0) {
        const cVals = claimValuesByKey.get(ck) ?? [];
        if (cVals.length > 0 && !cVals.some((cv) => paramValuesEquivalent(pv, cv))) {
          conflicts.push({
            kind: 'entry_parameters_out_of_sync_with_claims',
            scope: 'entry_parameters',
            key: rawKey,
            structuredValue: pv,
            claimValue: [...new Set(cVals)].join('|'),
          });
        }
      }
    }
  }

  // Check 2: Active proposedClaims (without validTo)
  for (const claim of activeClaims) {
    const claimId = claim.claimId ?? claim.claim_id ?? '';
    const cParams = claim.parameters && typeof claim.parameters === 'object' && !Array.isArray(claim.parameters)
      ? claim.parameters
      : {};
    for (const [rawKey, rawVal] of Object.entries(cParams)) {
      if (rawVal === undefined || rawVal === null || rawVal === '') continue;
      const ck = canonicalParamKey(rawKey);
      const cVals = (Array.isArray(rawVal) ? rawVal : [rawVal])
        .filter((v) => v !== undefined && v !== null && v !== '')
        .map((v) => normalizeParamValue(v));
      for (const cv of cVals) {
        if (!cv || isSymbolicMathParameter(rawKey, cv) || isBoolOrRelationalParam(cv)) continue;
        const bodyRaw = newBodyAnchors.parameters[ck];
        const bodyVals = bodyRaw === undefined ? [] : (Array.isArray(bodyRaw) ? bodyRaw : [bodyRaw]);
        if (bodyVals.length > 0 && !bodyVals.some((bv) => paramValuesEquivalent(cv, bv)) && !valueAppearsInText(cv, normNewBody)) {
          conflicts.push({
            kind: 'body_parameter_mismatch',
            scope: 'claim_parameters',
            claimId,
            key: rawKey,
            structuredValue: cv,
            bodyValue: bodyVals.join('|'),
          });
          continue;
        }
        if (removedText.length > 0 && valueAppearsInText(cv, removedText) && !valueAppearsInText(cv, normNewBody)) {
          conflicts.push({
            kind: 'stale_parameter_removed_from_body',
            scope: 'claim_parameters',
            claimId,
            key: rawKey,
            structuredValue: cv,
          });
          continue;
        }
        if (!claimsExplicitlyProvided && hasCorrectionCue && !isTrivialGenericValue(cv) && valueAppearsInText(cv, removedText)) {
          conflicts.push({
            kind: 'stale_parameter_under_correction',
            scope: 'claim_parameters',
            claimId,
            key: rawKey,
            structuredValue: cv,
          });
          continue;
        }
        if (!claimsExplicitlyProvided && parametersExplicitlyProvided) {
          const explicitEntryVals = collectParamValueList(topParams, ck);
          if (explicitEntryVals.length > 0 && !explicitEntryVals.some((ev) => paramValuesEquivalent(cv, ev))) {
            conflicts.push({
              kind: 'claim_parameters_out_of_sync_with_entry_parameters',
              scope: 'claim_parameters',
              claimId,
              key: rawKey,
              structuredValue: cv,
              entryValue: [...new Set(explicitEntryVals)].join('|'),
            });
          }
        }
      }
    }

    if (claim.result !== undefined && claim.result !== null && String(claim.result).trim() !== '') {
      const resVal = String(claim.result).trim();
      if (!isBoolOrRelationalParam(resVal) && removedText.length > 0) {
        if (valueAppearsInText(resVal, removedText) && !valueAppearsInText(resVal, normNewBody)) {
          conflicts.push({
            kind: 'stale_claim_result_removed_from_body',
            scope: 'claim_result',
            claimId,
            structuredValue: resVal,
          });
        } else if (!claimsExplicitlyProvided && hasCorrectionCue && !isTrivialGenericValue(resVal) && valueAppearsInText(resVal, removedText)) {
          conflicts.push({
            kind: 'stale_claim_result_under_correction',
            scope: 'claim_result',
            claimId,
            structuredValue: resVal,
          });
        }
      }
    }

    if (!claimsExplicitlyProvided && removedText.length > 0 && claim.statement) {
      const stmtNums = extractClaimStatementNumbers(claim.statement);
      for (const sn of stmtNums) {
        const valToken = String(sn.num);
        if (valueAppearsInText(valToken, removedText) && !valueAppearsInText(valToken, normNewBody)) {
          conflicts.push({
            kind: 'stale_claim_statement_removed_from_body',
            scope: 'claim_statement',
            claimId,
            structuredValue: sn.raw,
          });
        } else if (hasCorrectionCue && !isTrivialGenericValue(valToken) && valueAppearsInText(valToken, removedText)) {
          conflicts.push({
            kind: 'stale_claim_statement_under_correction',
            scope: 'claim_statement',
            claimId,
            structuredValue: sn.raw,
          });
        }
      }
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}

export function verifyQuantitativeFacts({ proposedContent, proposedParameters = {}, proposedClaims = [], sourceByRef = null, sourceTexts = [], preservedSourceTexts = [], preservedParameters = {}, updatedParamKeys = null }) {
  const structuredRes = (Array.isArray(proposedClaims) && proposedClaims.length > 0 && sourceByRef)
    ? verifyStructuredClaims({ claims: proposedClaims, sourceByRef })
    : { status: 'backed', contradictions: [], checkedClaims: 0 };

  const joinedSources = sourceTexts.join('\n');
  const joinedAllBacking = [...sourceTexts, ...preservedSourceTexts].join('\n');
  const normSources = normalizeMathForFacts(joinedSources);
  const normAllBacking = normalizeMathForFacts(joinedAllBacking);
  const normProposed = normalizeMathForFacts(proposedContent);
  const srcAnchors = extractStructuredAnchors(normSources);
  const allBackingAnchors = extractStructuredAnchors(normAllBacking, preservedParameters);
  const propAnchors = extractStructuredAnchors(normProposed, proposedParameters);
  const srcNums = extractNumbersWithUnits(normSources);
  const allBackingNums = extractNumbersWithUnits(normAllBacking);
  const propNums = extractNumbersWithUnits(normProposed);

  const contradictions = [...structuredRes.contradictions];
  const missingEvidence = [];

  // 1. Check bound parameter contradictions against new sources, allow preserved prior version to back retained params
  for (const [k, rawVal] of Object.entries(propAnchors.parameters)) {
    const pVals = Array.isArray(rawVal) ? rawVal : [rawVal];
    const sRaw = srcAnchors.parameters[k];
    const leaf = k.includes('.') ? k.split('.').pop() : k;
    let bRaw = allBackingAnchors.parameters[k];
    if (bRaw === undefined && leaf !== k && Object.hasOwn(allBackingAnchors.parameters, leaf)) {
      bRaw = allBackingAnchors.parameters[leaf];
    }
    if (bRaw === undefined) {
      if (pVals.every((pv) => isSymbolicMathParameter(k, pv))) {
        continue;
      }
      if (pVals.every((pv) => isQualitativeOrRelationalVal(pv))) {
        continue;
      }
      const normBackingLower = normAllBacking.toLowerCase();
      const leafLower = leaf.toLowerCase();
      const allNumericBacked = pVals.every((pv) => {
        const numVal = Number(pv);
        if (!Number.isFinite(numVal)) return false;
        const inNums = allBackingNums.some((sn) => Math.abs(sn.num - numVal) < 1e-6);
        const keyPresent = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(leafLower)}(?![A-Za-z0-9_])`, 'i').test(normBackingLower);
        const valPresent = new RegExp(`(?<![0-9.])${escapeRe(String(pv))}(?![0-9.])`).test(normBackingLower);
        if (inNums || (keyPresent && valPresent)) return true;
        if (updatedParamKeys && updatedParamKeys.has(canonicalParamKey(k))) {
          const srcValRe = new RegExp(`(?<![0-9.])${escapeRe(String(pv))}(?![0-9.])`);
          if (srcValRe.test(normSources.toLowerCase())) {
            const boundKeysWithVal = Object.entries(srcAnchors.parameters)
              .filter(([, sv]) => (Array.isArray(sv) ? sv : [sv]).some((x) => paramValuesEquivalent(x, pv)))
              .map(([sk]) => canonicalParamKey(sk));
            if (boundKeysWithVal.length === 0 || boundKeysWithVal.includes(canonicalParamKey(k))) {
              return true;
            }
          }
        }
        return false;
      });
      if (allNumericBacked) {
        continue;
      }
      missingEvidence.push({ kind: 'unbacked_parameter', key: k, value: pVals.join('|') });
      continue;
    }
    const bVals = new Set(Array.isArray(bRaw) ? bRaw : [bRaw]);
    const sVals = sRaw !== undefined ? new Set(Array.isArray(sRaw) ? sRaw : [sRaw]) : null;
    for (const pv of pVals) {
      if (isSymbolicMathParameter(k, pv)) continue;
      if (isQualitativeOrRelationalVal(pv)) continue;
      if ([...bVals].some((bv) => paramValuesEquivalent(pv, bv))) continue;
      if (isValueBackedNearKeyInSource(normAllBacking, allBackingNums, leaf, pv)) continue;
      const qpv = parseQuantityParam(pv);
      if (qpv && [...bVals].some((bv) => Number.isFinite(parseNumericParam(bv)) && numsClose(parseNumericParam(bv), qpv.num))) {
        const hasExactQty = allBackingNums.some((sn) => measurementsEquivalent({ num: qpv.num, unit: qpv.unit }, sn));
        if (hasExactQty) continue;
      }
      contradictions.push({
        kind: 'parameter_value_contradiction',
        key: k,
        proposed: pv,
        source: [...(sVals ?? bVals)].join('|'),
      });
    }
  }

  // 2. Check quantitative measurement numbers, fractions, sci-notation & unit-converted equivalences
  for (const pn of propNums) {
    if (!pn.unit && !pn.isFraction && !pn.isSci && !String(pn.raw).includes('.')) continue;
    const exactHit = allBackingNums.some((sn) => measurementsEquivalent(pn, sn));
    if (!exactHit) {
      const sameNumDiffUnit = srcNums.find((sn) => {
        if (!sn.unit || !pn.unit || sn.unit === pn.unit) return false;
        const ua = UNIT_NORM_MAP.get(pn.unit);
        const ub = UNIT_NORM_MAP.get(sn.unit);
        if (ua && ub && ua.family === ub.family && measurementsEquivalent(pn, sn)) return false;
        return Math.abs(sn.num - pn.num) < 1e-6;
      });
      if (sameNumDiffUnit) {
        contradictions.push({
          kind: 'unit_mismatch',
          proposed: pn.raw,
          source: sameNumDiffUnit.raw,
        });
      } else {
        missingEvidence.push({ kind: 'unbacked_measurement', value: pn.raw });
      }
    }
  }

  // 3. Check explicit comparative direction reversals
  const srcComps = extractComparisons(joinedSources);
  const allBackingComps = extractComparisons(joinedAllBacking);
  const propComps = extractComparisons(proposedContent);
  for (const pc of propComps) {
    for (const sc of srcComps) {
      const samePairSameOrder = pc.left === sc.left && pc.right === sc.right;
      const samePairReversed = pc.left === sc.right && pc.right === sc.left;
      if (samePairSameOrder && pc.dir !== 'cmp' && sc.dir !== 'cmp' && pc.dir !== sc.dir) {
        contradictions.push({ kind: 'direction_reversed', proposed: pc.phrase, source: sc.phrase });
      } else if (samePairReversed && pc.dir !== 'cmp' && sc.dir !== 'cmp' && pc.dir === sc.dir) {
        contradictions.push({ kind: 'direction_reversed', proposed: pc.phrase, source: sc.phrase });
      }
    }
    if (pc.dir !== 'cmp' && allBackingComps.length === 0) {
      missingEvidence.push({ kind: 'unverified_comparison_direction', phrase: pc.phrase });
    }
  }

  if (contradictions.length > 0) {
    return { status: 'contradicted', contradictions, missingEvidence };
  }
  if (missingEvidence.length > 0) {
    return { status: 'insufficient_evidence', contradictions: [], missingEvidence };
  }
  return { status: 'backed', contradictions: [], missingEvidence: [] };
}
