import { canonicalParamKey, extractStructuredAnchors, normalizeParamValue } from './tokenizer.mjs';

const NON_EXPERIMENT_CONDITION_KEYS = new Set(['project', 'projectId', 'projectKey', 'space', 'domain', 'task', 'subject']);
const SUBJECT_QUERY_RE = /(?:算法|方法|模型|方案|algorithm|method|model)\s*([A-Za-z0-9_-]{1,24})/iu;
const SUBJECT_KV_RE = /(?:^|[^A-Za-z0-9_])subject\s*(?:=|:|：|为|是)\s*([A-Za-z0-9_\u4e00-\u9fff-]{1,24})/iu;

function normalizeSubjectToken(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const m = s.match(SUBJECT_QUERY_RE);
  if (m) s = m[1];
  return s.normalize('NFKC').toUpperCase();
}

export function extractRequestedParameters(query, conditions = {}) {
  const anchors = extractStructuredAnchors(query);
  const reqParams = { ...anchors.parameters };
  let subject = null;

  if (conditions && typeof conditions === 'object') {
    if (conditions.subject !== undefined && conditions.subject !== null && String(conditions.subject).trim()) {
      subject = normalizeSubjectToken(conditions.subject);
    }
    for (const [k, v] of Object.entries(conditions)) {
      if (v === undefined || v === null || v === '') continue;
      if (NON_EXPERIMENT_CONDITION_KEYS.has(k)) continue;
      const ck = canonicalParamKey(k);
      reqParams[ck] = Array.isArray(v)
        ? v.map((x) => normalizeParamValue(x))
        : normalizeParamValue(v);
    }
  }

  if (!subject && typeof query === 'string' && query.trim()) {
    const kv = query.match(SUBJECT_KV_RE);
    const alg = query.match(SUBJECT_QUERY_RE);
    if (kv) subject = normalizeSubjectToken(kv[1]);
    else if (alg) subject = normalizeSubjectToken(alg[1]);
  }

  return {
    parameters: reqParams,
    subject,
    entities: anchors.entities,
    models: anchors.models,
    measurements: anchors.measurements,
  };
}

function asValueList(val) {
  if (val === undefined || val === null) return [];
  return (Array.isArray(val) ? val : [val]).map((x) => normalizeParamValue(x));
}

function formatParamLiteral(key, val) {
  return `${key}=${val}`;
}

function buildParamMap(dicts = []) {
  const map = new Map();
  for (const dict of dicts) {
    if (!dict || typeof dict !== 'object') continue;
    for (const [k, v] of Object.entries(dict)) {
      if (v === undefined || v === null || v === '') continue;
      if (NON_EXPERIMENT_CONDITION_KEYS.has(k)) continue;
      const ck = canonicalParamKey(k);
      if (!map.has(ck)) map.set(ck, new Set());
      for (const val of asValueList(v)) map.get(ck).add(val);
    }
  }
  return map;
}

function extractLooseHints(query, reqParams) {
  const hints = [];
  const LOOSE_PARAM_HINT_RE = /(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{0,16})\s*(?:=|:|：|≈|~|->|=>|约|大约|为|取|设为|等于|是|改为|换成|增至|升至)\s*([^\s,，。；;？?！!()（）]{1,24})/gu;
  const IGNORED_HINT_KEYS = new Set(['http', 'https', 'v', 'ver', 'id', 'mode', 'status', 'code', 'type', 'form', 'state', 'crs', 'csr', 'cpu', 'subject']);
  if (typeof query === 'string' && query.trim()) {
    let hm;
    while ((hm = LOOSE_PARAM_HINT_RE.exec(query)) !== null) {
      const rawK = hm[1];
      const rawV = hm[2];
      if (IGNORED_HINT_KEYS.has(rawK.toLowerCase())) continue;
      if (/^\d+(?:\.\d+)?(?:ms|us|ns|s|sec|min|gb|mb|kb|%|x|倍|秒|毫秒)$/i.test(rawV)) continue;
      const ck = canonicalParamKey(rawK);
      if (!Object.hasOwn(reqParams, ck)) {
        hints.push(`${ck}=${rawV}`);
      }
    }
  }
  return hints;
}

function extractClaimSubject(claim) {
  if (claim?.subject && String(claim.subject).trim()) return normalizeSubjectToken(claim.subject);
  if (claim?.conditions?.subject && String(claim.conditions.subject).trim()) return normalizeSubjectToken(claim.conditions.subject);
  if (typeof claim?.statement === 'string') {
    const m = claim.statement.match(SUBJECT_QUERY_RE);
    if (m) return normalizeSubjectToken(m[1]);
  }
  return null;
}

function evaluateSingleClaimParams(claim, req, entryDefaultsMap, looseHints, nonPrecisionModels) {
  // Build THIS claim's own parameter map strictly WITHOUT mixing sibling claims!
  const claimMap = buildParamMap([claim?.conditions, claim?.parameters]);
  // Inherit entry-level defaults ONLY for keys not declared by this claim itself
  for (const [k, vals] of entryDefaultsMap.entries()) {
    if (!claimMap.has(k)) claimMap.set(k, new Set(vals));
  }

  const reqEntries = Object.entries(req.parameters);
  const conflictingConditions = [];
  const missingLiterals = [];
  let matchedParamCount = 0;
  let unknownParamCount = 0;
  let hasSubjectCheck = false;

  if (req.subject) {
    hasSubjectCheck = true;
    const claimSubj = extractClaimSubject(claim);
    if (!claimSubj) {
      unknownParamCount++;
      missingLiterals.push(`subject=${req.subject}`);
    } else if (claimSubj === req.subject) {
      matchedParamCount++;
    } else {
      conflictingConditions.push({ key: 'subject', requested: req.subject, actual: claimSubj });
      missingLiterals.push(`subject=${req.subject}`);
    }
  }

  for (const [key, rawReqVal] of reqEntries) {
    const reqVals = asValueList(rawReqVal);
    const actualSet = claimMap.get(key);
    for (const rv of reqVals) {
      if (!actualSet || actualSet.size === 0) {
        unknownParamCount++;
        missingLiterals.push(formatParamLiteral(key, rv));
      } else if (actualSet.has(rv)) {
        matchedParamCount++;
      } else {
        const actualList = [...actualSet].sort();
        conflictingConditions.push({
          key,
          requested: rv,
          actual: actualList.length === 1 ? actualList[0] : actualList.join('|'),
        });
        missingLiterals.push(formatParamLiteral(key, rv));
      }
    }
  }

  for (const h of looseHints) {
    if (!missingLiterals.includes(h)) missingLiterals.push(h);
    unknownParamCount++;
  }

  if (nonPrecisionModels.length > 0) {
    const claimText = `${claim?.statement ?? ''} ${JSON.stringify(claim?.conditions ?? {})} ${JSON.stringify(claim?.parameters ?? {})}`
      .normalize('NFKC')
      .toLowerCase();
    for (const mod of nonPrecisionModels) {
      if (!claimText.includes(mod.toLowerCase()) && !missingLiterals.includes(mod)) {
        missingLiterals.push(mod);
      }
    }
  }

  let conditionMatch = 'none';
  if (reqEntries.length > 0 || hasSubjectCheck) {
    if (conflictingConditions.length > 0) {
      conditionMatch = 'conflict';
    } else if (unknownParamCount > 0 || missingLiterals.length > 0) {
      conditionMatch = 'unknown';
    } else if (matchedParamCount > 0) {
      conditionMatch = 'exact';
    }
  } else if (missingLiterals.length > 0) {
    conditionMatch = 'unknown';
  }

  return {
    claimId: claim?.claimId ?? '',
    subject: extractClaimSubject(claim),
    parameters: claim?.parameters ?? {},
    conditions: claim?.conditions ?? {},
    metric: claim?.metric ?? null,
    result: claim?.result ?? null,
    unit: claim?.unit ?? null,
    conditionMatch,
    matchedParamCount,
    unknownParamCount,
    conflictingConditions,
    missingLiterals: [...new Set(missingLiterals)].slice(0, 12),
    paramBlocksApply: conditionMatch === 'conflict',
    hasAnyConstraintData: claimMap.size > 0 || Boolean(extractClaimSubject(claim)),
  };
}

function findMissingDistinguishingKeys(matchingClaims, req) {
  const keyValues = new Map();
  for (const cm of matchingClaims) {
    const map = buildParamMap([cm.conditions, cm.parameters]);
    for (const [k, vals] of map.entries()) {
      if (Object.hasOwn(req.parameters, k)) continue;
      if (!keyValues.has(k)) keyValues.set(k, new Set());
      for (const v of vals) keyValues.get(k).add(v);
    }
  }
  const diffKeys = [];
  for (const [k, vals] of keyValues.entries()) {
    if (vals.size >= 2) diffKeys.push(k);
  }
  return diffKeys.sort();
}

// Compare requested parameters against candidate parameters (v0.16 §6.3 / R6 / T10).
// When candidateClaims is non-empty, ALWAYS evaluate EACH claim independently first,
// then aggregate to entry level — preventing cross-claim stitching (e.g. d=100 from K1 + K=20 from K2)!
export function matchParameters({
  query,
  conditions = {},
  candidateParameters = {},
  candidateClaims = [],
  displayedText = '',
  extractFromText = true,
  precomputedReq = null,
}) {
  const req = precomputedReq ?? extractRequestedParameters(query, conditions);
  const reqEntries = Object.entries(req.parameters);
  const looseHints = extractLooseHints(query, req.parameters);
  const nonPrecisionModels = (req.models ?? []).filter((mod) => !/^FP(?:16|32|64)$/i.test(mod));
  const hasRequestConstraints = reqEntries.length > 0 || Boolean(req.subject) || looseHints.length > 0;

  const claimsList = Array.isArray(candidateClaims) ? candidateClaims.filter(Boolean) : [];
  const hasStructuredClaims = claimsList.length > 0 && claimsList.some(
    (c) => (c.parameters && Object.keys(c.parameters).length > 0) ||
           (c.conditions && Object.keys(c.conditions).length > 0) ||
           Boolean(c.subject),
  );

  // Path 1: Per-claim independent evaluation (R6 / T10)
  if (hasStructuredClaims) {
    const entryDefaultsMap = buildParamMap([candidateParameters]);
    const claimMatches = claimsList.map((c) =>
      evaluateSingleClaimParams(c, req, entryDefaultsMap, looseHints, nonPrecisionModels),
    );
    const exactClaims = claimMatches.filter((cm) => cm.conditionMatch === 'exact');
    const conflictClaims = claimMatches.filter((cm) => cm.conditionMatch === 'conflict');
    const unknownClaims = claimMatches.filter((cm) => cm.conditionMatch === 'unknown');
    const constrainedClaims = claimMatches.filter((cm) => cm.hasAnyConstraintData);

    const parallelCandidates = exactClaims.length > 0
      ? exactClaims
      : (!hasRequestConstraints && constrainedClaims.length >= 2 ? constrainedClaims : []);
    const missingDistinguishingKeys = parallelCandidates.length >= 2
      ? findMissingDistinguishingKeys(parallelCandidates, req)
      : [];
    const parallelConditions = parallelCandidates.length >= 2
      ? parallelCandidates.map((cm) => ({
          claimId: cm.claimId,
          subject: cm.subject,
          parameters: cm.parameters,
          conditions: cm.conditions,
          metric: cm.metric,
          result: cm.result,
          unit: cm.unit,
          conditionMatch: cm.conditionMatch,
        }))
      : [];

    if (exactClaims.length > 0) {
      // If multiple claims satisfy the query with differing distinguishing conditions (e.g., query only says subject=A),
      // surface parallelConditions and mark unknown if caller omitted a key distinguishing parameter!
      const isAmbiguousParallel = missingDistinguishingKeys.length > 0 && exactClaims.length >= 2;
      return {
        conditionMatch: isAmbiguousParallel ? 'unknown' : 'exact',
        conflictingConditions: [],
        missingLiterals: isAmbiguousParallel ? missingDistinguishingKeys : [],
        paramBlocksApply: false,
        requested: req,
        claimMatches,
        parallelConditions,
        missingDistinguishingKeys,
      };
    }

    if (hasRequestConstraints) {
      if (constrainedClaims.length > 0 && constrainedClaims.every((cm) => cm.conditionMatch === 'conflict')) {
        const mergedConflicts = [];
        const seenConf = new Set();
        for (const cm of conflictClaims) {
          for (const cc of cm.conflictingConditions) {
            const sig = `${cc.key}\0${cc.requested}\0${cc.actual}`;
            if (!seenConf.has(sig)) {
              seenConf.add(sig);
              mergedConflicts.push(cc);
            }
          }
        }
        const mergedMissing = [...new Set(conflictClaims.flatMap((cm) => cm.missingLiterals))].slice(0, 12);
        return {
          conditionMatch: 'conflict',
          conflictingConditions: mergedConflicts,
          missingLiterals: mergedMissing,
          paramBlocksApply: true,
          requested: req,
          claimMatches,
          parallelConditions,
          missingDistinguishingKeys,
        };
      }
      if (unknownClaims.length > 0 || conflictClaims.length > 0) {
        const mergedMissing = [...new Set([...unknownClaims, ...conflictClaims].flatMap((cm) => cm.missingLiterals))].slice(0, 12);
        const mergedConflicts = conflictClaims.flatMap((cm) => cm.conflictingConditions).slice(0, 12);
        return {
          conditionMatch: 'unknown',
          conflictingConditions: mergedConflicts,
          missingLiterals: mergedMissing,
          paramBlocksApply: false,
          requested: req,
          claimMatches,
          parallelConditions,
          missingDistinguishingKeys,
        };
      }
    }

    return {
      conditionMatch: 'none',
      conflictingConditions: [],
      missingLiterals: [],
      paramBlocksApply: false,
      requested: req,
      claimMatches,
      parallelConditions,
      missingDistinguishingKeys,
    };
  }

  // Path 2: Legacy entry-level matching when no structured per-claim parameters exist
  const docParamValues = buildParamMap([candidateParameters]);
  for (const c of claimsList) {
    const cm = buildParamMap([c.parameters]);
    for (const [ck, vals] of cm.entries()) {
      if (!docParamValues.has(ck)) docParamValues.set(ck, new Set());
      for (const val of vals) docParamValues.get(ck).add(val);
    }
  }
  if (extractFromText && displayedText) {
    const tm = buildParamMap([extractStructuredAnchors(displayedText).parameters]);
    for (const [ck, vals] of tm.entries()) {
      if (!docParamValues.has(ck)) docParamValues.set(ck, new Set());
      for (const val of vals) docParamValues.get(ck).add(val);
    }
  }

  const conflictingConditions = [];
  const missingLiterals = [];
  let matchedParamCount = 0;
  let unknownParamCount = 0;

  for (const [key, rawReqVal] of reqEntries) {
    const reqVals = asValueList(rawReqVal);
    const actualSet = docParamValues.get(key);
    for (const rv of reqVals) {
      if (!actualSet || actualSet.size === 0) {
        unknownParamCount++;
        missingLiterals.push(formatParamLiteral(key, rv));
      } else if (actualSet.has(rv)) {
        matchedParamCount++;
      } else {
        const actualList = [...actualSet].sort();
        conflictingConditions.push({
          key,
          requested: rv,
          actual: actualList.length === 1 ? actualList[0] : actualList.join('|'),
        });
        missingLiterals.push(formatParamLiteral(key, rv));
      }
    }
  }

  for (const h of looseHints) {
    if (!missingLiterals.includes(h)) missingLiterals.push(h);
    unknownParamCount++;
  }

  if (nonPrecisionModels.length > 0) {
    const docLower = String(displayedText ?? '').normalize('NFKC').toLowerCase();
    for (const mod of nonPrecisionModels) {
      const ml = mod.toLowerCase();
      if (!docLower.includes(ml)) {
        if (!missingLiterals.includes(mod)) missingLiterals.push(mod);
      }
    }
  }

  let conditionMatch = 'none';
  if (reqEntries.length > 0) {
    if (conflictingConditions.length > 0) {
      conditionMatch = 'conflict';
    } else if (unknownParamCount > 0 || missingLiterals.length > 0) {
      conditionMatch = 'unknown';
    } else if (matchedParamCount > 0) {
      conditionMatch = 'exact';
    }
  } else if (missingLiterals.length > 0) {
    conditionMatch = 'unknown';
  }

  return {
    conditionMatch,
    conflictingConditions,
    missingLiterals: [...new Set(missingLiterals)].slice(0, 12),
    paramBlocksApply: conditionMatch === 'conflict',
    requested: req,
    claimMatches: [],
    parallelConditions: [],
    missingDistinguishingKeys: [],
  };
}
