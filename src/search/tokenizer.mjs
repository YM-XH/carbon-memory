// Four-anchor structured extractor & tokenizer (v0.14 generic framework, zero personal hardcoding):
// 1. entities      (generic tech stacks + optional vault-local domain-lexicon.json)
// 2. models        (precision, hardware, platform codes + optional vault-local lexicon)
// 3. parameters    (atomic bound pairs like K=5000, matlab=R2025B, gpu=RTX5060TI, os=WINDOWS11, cuda=12.8)
// 4. measurements  (output quantities with units: 2.519s, 18.90s, 85.23%, 8GB)

const KNOWN_ENTITY_PATTERNS = [
  /\bMATLAB\b/gi,
  /\bPython\b/gi,
  /\bPyTorch\b/gi,
  /\bGitHub\b/gi,
  /\bSQLite\b/gi,
  /\bAntigravity\b/gi,
  /\bCodex\b/gi,
  /\bDeepSeek\b/gi,
  /\bGemini\b/gi,
];

const KNOWN_MODEL_PATTERNS = [
  /\bRTX\s*\d{3,4}(?:\s*Ti|\s*SUPER)?\b/gi,
  /\bA100\b|\bH100\b|\bH200\b|\bL40S\b/gi,
  /\bFP(?:16|32|64)\b/gi,
  /\bBF16\b/gi,
  /\bINT[48]\b/gi,
  /\bCUDA\b/gi,
  /\bcuSPARSE\b/gi,
  /\bMEX\b/g,
  /\bFTS5\b/gi,
];

const PLATFORM_MATLAB_RE = /\b(?:MATLAB\s*)?(R20\d{2}[ab])\b/gi;
const PLATFORM_GPU_RE = /\b(RTX\s*\d{3,4}(?:\s*Ti|\s*SUPER)?|A100|H100|H200|L40S)\b/gi;
const PLATFORM_OS_RE = /\b(Windows\s*1[01]|Ubuntu\s*\d{2}(?:\.\d{2})?)\b/gi;
const PLATFORM_CUDA_RE = /\bCUDA\s*(\d{1,2}(?:\.\d{1,2})?)\b/gi;

const MEASUREMENT_RE = /\b\d+(?:\.\d+)?\s*(?:ms|us|ns|sec|s|min|hr|h|GB|GiB|MB|MiB|KB|KiB|TB|%|x|倍|秒|毫秒|分钟|小时|美元|USD)\b/giu;

// Bindings like K=5000, d=624,961, N=1,000,990, K: 500, K为5000, K取20, K 是 5000, 换成K=5000呢, block_size=250, tau=0.1, gamma=1.5
// Use ASCII identifier boundary so Hanzi immediately before ASCII param (e.g. "换成K=5000呢") still extracts cleanly!
// Negative lookahead excludes output measurements with units (e.g. CUDA: 4.186s, 85.2%)
const PARAM_BIND_RE = /(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{0,20})\s*(?:=|:|：|为|取|设为|等于|是)\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kKmMgG])?(?:[eE][+-]?\d+)?(?![0-9A-Za-z%]|\.\d|,\d|秒|毫秒|分钟|小时|倍|美元)|FP(?:16|32|64)|BF16|true|false)/gu;

// Canonicalize thousands commas (1,000,990 -> 1000990) & numeric suffixes (200k -> 200000)
export function normalizeParamValue(raw) {
  const s = String(raw ?? '')
    .trim()
    .replace(/^(-?\d{1,3}(?:,\d{3})+)(?=(?:\.\d+)?(?:[kKmMgG])?(?:[eE][+-]?\d+)?$)/, (m) => m.replace(/,/g, ''));
  const suffixMatch = /^(-?\d+(?:\.\d+)?)([kKmMgG])$/.exec(s);
  if (suffixMatch) {
    const num = Number(suffixMatch[1]);
    const mult = { k: 1e3, m: 1e6, g: 1e9 }[suffixMatch[2].toLowerCase()];
    if (Number.isFinite(num) && mult) return String(Math.round(num * mult));
  }
  const asNum = Number(s);
  if (s !== '' && Number.isFinite(asNum) && !/^0\d/.test(s)) {
    return String(asNum);
  }
  return s.toUpperCase();
}

const PARAM_KEY_ALIASES = new Map([
  ['k', 'K'],
  ['d', 'd'],
  ['n', 'N'],
  ['r', 'r'],
  ['p', 'p'],
  ['m', 'm'],
  ['tau', 'tau'],
  ['gamma', 'gamma'],
  ['lambda', 'lambda'],
  ['alpha', 'alpha'],
  ['beta', 'beta'],
  ['precision', 'precision'],
  ['block_size', 'block_size'],
  ['sample_block', 'sample_block'],
  ['center_block', 'center_block'],
  ['matlab', 'matlab'],
  ['gpu', 'gpu'],
  ['os', 'os'],
  ['cuda', 'cuda'],
  ['version', 'version'],
]);

export function canonicalParamKey(rawKey) {
  const lower = String(rawKey ?? '').trim().toLowerCase();
  if (PARAM_KEY_ALIASES.has(lower)) return PARAM_KEY_ALIASES.get(lower);
  // Preserve single-letter case (K vs k, N vs n, d vs D) if not in alias table
  if (rawKey.length === 1) return rawKey;
  return lower;
}

const NON_PARAM_KEYS = new Set(['http', 'https', 'v', 'ver', 'line', 'l', 'step', 'phase', 'part', 'id', 'status', 'code', 'type', 'form', 'mode', 'state']);

function addParamValue(parameters, key, val) {
  if (Object.hasOwn(parameters, key)) {
    const existing = parameters[key];
    if (Array.isArray(existing)) {
      if (!existing.includes(val)) existing.push(val);
    } else if (existing !== val) {
      parameters[key] = [existing, val];
    }
  } else {
    parameters[key] = val;
  }
}

export function extractStructuredAnchors(text, extraParams = null, lexicon = null) {
  const str = String(text ?? '');
  const entities = new Set();
  const models = new Set();
  const measurements = new Set();
  const parameters = {};

  for (const re of KNOWN_ENTITY_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      entities.add(m[0].trim().replace(/\s+/g, ' '));
    }
  }
  if (Array.isArray(lexicon?.entities)) {
    const lowerStr = str.toLowerCase();
    for (const ent of lexicon.entities) {
      if (ent && lowerStr.includes(String(ent).toLowerCase())) entities.add(String(ent));
    }
  }
  for (const re of KNOWN_MODEL_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      models.add(m[0].trim().replace(/\s+/g, ' '));
    }
  }
  if (Array.isArray(lexicon?.models)) {
    const lowerStr = str.toLowerCase();
    for (const mod of lexicon.models) {
      if (mod && lowerStr.includes(String(mod).toLowerCase())) models.add(String(mod));
    }
  }

  // Platform & hardware condition anchor extraction
  PLATFORM_MATLAB_RE.lastIndex = 0;
  let pmab;
  while ((pmab = PLATFORM_MATLAB_RE.exec(str)) !== null) {
    addParamValue(parameters, 'matlab', pmab[1].toUpperCase());
  }
  PLATFORM_GPU_RE.lastIndex = 0;
  let pgpu;
  while ((pgpu = PLATFORM_GPU_RE.exec(str)) !== null) {
    addParamValue(parameters, 'gpu', pgpu[1].replace(/\s+/g, '').toUpperCase());
  }
  PLATFORM_OS_RE.lastIndex = 0;
  let pos;
  while ((pos = PLATFORM_OS_RE.exec(str)) !== null) {
    addParamValue(parameters, 'os', pos[1].replace(/\s+/g, '').toUpperCase());
  }
  PLATFORM_CUDA_RE.lastIndex = 0;
  let pcuda;
  while ((pcuda = PLATFORM_CUDA_RE.exec(str)) !== null) {
    addParamValue(parameters, 'cuda', `CUDA${pcuda[1]}`);
  }
  MEASUREMENT_RE.lastIndex = 0;
  let mm;
  while ((mm = MEASUREMENT_RE.exec(str)) !== null) {
    measurements.add(mm[0].trim());
  }

  PARAM_BIND_RE.lastIndex = 0;
  let pm;
  while ((pm = PARAM_BIND_RE.exec(str)) !== null) {
    const rawKey = pm[1];
    if (NON_PARAM_KEYS.has(rawKey.toLowerCase())) continue;
    const key = canonicalParamKey(rawKey);
    const val = normalizeParamValue(pm[2]);
    // Track all distinct values per parameter key if multiple occur, keeping first or array
    if (Object.hasOwn(parameters, key)) {
      const existing = parameters[key];
      if (Array.isArray(existing)) {
        if (!existing.includes(val)) existing.push(val);
      } else if (existing !== val) {
        parameters[key] = [existing, val];
      }
    } else {
      parameters[key] = val;
    }
  }

  // Merge explicit structured parameters (from frontmatter / claims / conditions)
  if (extraParams && typeof extraParams === 'object' && !Array.isArray(extraParams)) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (v === undefined || v === null || v === '') continue;
      const key = canonicalParamKey(k);
      if (Array.isArray(v)) {
        parameters[key] = v.map(normalizeParamValue);
      } else {
        parameters[key] = normalizeParamValue(v);
      }
    }
  }

  // Also detect standalone precision models as precision parameter if not already set
  for (const mod of models) {
    if (/^FP(?:16|32|64)$/i.test(mod) && !Object.hasOwn(parameters, 'precision')) {
      parameters.precision = mod.toUpperCase();
    }
  }

  return {
    entities: [...entities].sort(),
    models: [...models].sort(),
    parameters,
    measurements: [...measurements].sort(),
  };
}

// Convert structured parameters dict to atomic FTS5 bound tokens e.g. "k=5000 d=5000 precision=fp64"
export function formatParamTokens(parameters) {
  if (!parameters || typeof parameters !== 'object') return '';
  const tokens = [];
  for (const [k, v] of Object.entries(parameters)) {
    const keyLower = String(k).trim().toLowerCase();
    const vals = Array.isArray(v) ? v : [v];
    for (const val of vals) {
      if (val === undefined || val === null || val === '') continue;
      tokens.push(`${keyLower}=${String(val).trim().toLowerCase()}`);
    }
  }
  return [...new Set(tokens)].join(' ');
}

const HAN_STOP_BIGRAM_RE = /^[的了么吗还能被与和或都也就将从在把该怎]|[的了吗能被么]$/u;

// Tokenize text into FTS5-friendly space-separated tokens:
// - Keeps bound param tokens (k=5000) intact as single tokens (NOT splitting 'k' and '5000'!)
// - Generates ASCII/identifier tokens + Han bigrams (and unigrams for short 1-char terms)
export function tokenizeForFts(text, { stripBareNumbersFromParams = false } = {}) {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase();
  if (!norm.trim()) return '';
  const out = [];
  const seenLocal = new Set();
  const push = (t) => {
    if (!t || t.length > 80) return;
    out.push(t);
  };

  // Preserve explicit param bindings as atomic tokens first
  const anchors = extractStructuredAnchors(text);
  for (const pt of formatParamTokens(anchors.parameters).split(/\s+/).filter(Boolean)) {
    push(pt);
    seenLocal.add(pt);
  }

  // Strip param assignments if requested so bare numbers from d=5000 or N=1,000,990 don't pollute bare token hits
  // Preserve time/memory/rate units (e.g. "CUDA: 4.186s", "VRAM: 16GB") via negative lookahead
  const workStr = stripBareNumbersFromParams
    ? norm.replace(/(?:^|[^a-z0-9_])([a-z][a-z0-9_]{0,20})\s*(?:=|:|：|为|取|设为|等于|是)\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kmg])?(?:e[+-]?\d+)?)(?!\s*(?:ms|us|ns|s\b|sec|min|hz|mb|gb|tb|kb|ib|b\b|%|x\b|倍|秒|毫秒|分钟|小时))/g, (_m, k, v) => ` ${k}=${normalizeParamValue(v).toLowerCase()} `)
    : norm;

  // Latin / identifier / compound tokens (keeping _, -, ., /, :, @, =)
  const latinMatches = workStr.match(/[a-z0-9]+(?:[_\-./:@=][a-z0-9]+)*/g) ?? [];
  for (const tok of latinMatches) {
    push(tok);
    // For compound tokens with '-' or '_' (NOT '='!), also emit sub-parts for flexible recall
    if (!tok.includes('=') && /[-_/.]/.test(tok)) {
      for (const sub of tok.split(/[-_/.]+/)) {
        if (sub.length >= 2) push(sub);
      }
    }
  }

  // CJK contiguous runs -> bigrams (+ trigrams for 3-char domain words + single chars when run length === 1)
  const hanRuns = workStr.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of hanRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      const bg = chars[i] + chars[i + 1];
      if (!HAN_STOP_BIGRAM_RE.test(bg)) push(bg);
    }
    if (chars.length >= 3 && chars.length <= 6) {
      push(run);
    }
  }

  return out.join(' ');
}

export function extractQueryTerms(text) {
  return new Set(tokenizeForFts(text).split(/\s+/).filter(Boolean));
}

// Segment a Markdown body into codepoint-aligned overlapping passages
export function segmentBodyIntoPassages(body, { maxLen = 280, stride = 190 } = {}) {
  const text = String(body ?? '');
  const chars = Array.from(text);
  if (chars.length === 0) return [];
  const cuts = [0];
  let inFence = false;
  for (let i = 0; i < chars.length; i++) {
    if ((!i || chars[i - 1] === '\n') && (chars[i] === '`' || chars[i] === '~') &&
      chars[i + 1] === chars[i] && chars[i + 2] === chars[i]) {
      inFence = !inFence;
    }
    if (chars[i] !== '\n' || inFence) continue;
    if (chars[i + 1] === '#' || chars[i + 1] === '\n' || i - cuts.at(-1) >= maxLen) {
      cuts.push(i + 1);
    }
  }
  cuts.push(chars.length);

  const passages = [];
  for (let k = 1; k < cuts.length; k++) {
    const end = cuts[k];
    for (let start = cuts[k - 1]; start < end; start += stride) {
      const stop = Math.min(start + maxLen, end);
      const snippet = chars.slice(start, stop).join('');
      if (snippet.trim()) {
        passages.push({ startCp: start, endCp: stop, snippet });
      }
      if (stop === end) break;
    }
  }
  return passages;
}

// Escape arbitrary token for FTS5 MATCH query safely
export function ftsQuoteToken(tok) {
  return '"' + String(tok).replace(/"/g, '""') + '"';
}
