import { readJsonSafe } from '../core/fs-atomic.mjs';
import { resolveLayout } from '../core/constants.mjs';

// Two-Dimensional Orthogonal Fusion (v0.14 Pure 5+1, zero personal hardcoding):
// Dim 1: recallTier ('strong' | 'weak' | 'zero') -> RRF weights from config/policy.json
// Dim 2: conditionAlignment + Dynamic Cross-Domain Entity Isolation

const registryCache = new Map();

export function buildDynamicDomainRegistry(indexDb, root = null, { host, runtimeDir, snapshotId = '', aliasEpoch = '' } = {}) {
  const cacheKey = `${root ?? ''}:${snapshotId}:${aliasEpoch}`;
  if (root && snapshotId && registryCache.has(cacheKey)) {
    return registryCache.get(cacheKey);
  }
  const hints = [];
  // 1. Optional vault-local private domain lexicon (excluded from public framework releases!)
  let vaultLexicon = null;
  if (root) {
    const layout = resolveLayout(root, { host, runtimeDir });
    vaultLexicon = readJsonSafe(layout.domainLexiconFile, null);
    if (Array.isArray(vaultLexicon?.domainHints)) {
      for (const h of vaultLexicon.domainHints) {
        if (!h || !Array.isArray(h.domains) || h.domains.length === 0) continue;
        if (typeof h.pattern === 'string' && h.pattern.trim()) {
          try {
            hints.push({
              regex: new RegExp(h.pattern, h.flags || 'i'),
              domains: h.domains.map((d) => String(d).toLowerCase()),
            });
          } catch {}
        }
      }
    }
  }
  // 2. Dynamic active project & domain cognitions from SQLite
  if (indexDb) {
    try {
      const rows = indexDb.prepare(`
        SELECT id, title, tags_json, aliases_json, memberships_json
        FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind IN ('project', 'domain')
      `).all();
      for (const r of rows) {
        const idLower = String(r.id).toLowerCase();
        const domains = new Set([idLower]);
        try {
          for (const m of JSON.parse(r.memberships_json || '[]')) {
            const mid = String(m?.id ?? m).toLowerCase();
            if (mid && mid !== 'core') domains.add(mid);
          }
        } catch {}
        const terms = new Set([idLower]);
        if (r.title) {
          // Use meaningful segment before punctuation if concise
          const head = String(r.title).split(/[：:—–|（(]/)[0].trim().toLowerCase();
          if (head.length >= 2) terms.add(head);
        }
        try {
          for (const t of JSON.parse(r.tags_json || '[]')) {
            const tl = String(t).trim().toLowerCase();
            if (tl.length >= 3) terms.add(tl);
          }
        } catch {}
        try {
          for (const a of JSON.parse(r.aliases_json || '[]')) {
            const al = String(a).trim().toLowerCase();
            if (al.length >= 3) terms.add(al);
          }
        } catch {}
        hints.push({ terms: [...terms], domains: [...domains] });
      }
    } catch {}
  }
  const result = { hints, lexicon: vaultLexicon };
  if (root && snapshotId) {
    if (registryCache.size > 16) registryCache.clear();
    registryCache.set(cacheKey, result);
  }
  return result;
}

export function detectQueryTargetDomains(query, conditions = {}, filter = {}, registry = null) {
  const targets = new Set();
  if (conditions?.project) targets.add(String(conditions.project).toLowerCase());
  if (conditions?.projectId) targets.add(String(conditions.projectId).toLowerCase());
  if (filter?.within) {
    const withinList = Array.isArray(filter.within) ? filter.within : [filter.within];
    for (const w of withinList) targets.add(String(w).toLowerCase());
  }
  const q = String(query ?? '');
  const qLower = q.toLowerCase();
  const hints = Array.isArray(registry?.hints) ? registry.hints : [];
  for (const h of hints) {
    if (h.regex) {
      if (h.regex.test(q)) {
        for (const d of h.domains) targets.add(d.toLowerCase());
      }
    } else if (Array.isArray(h.terms)) {
      if (h.terms.some((term) => term && qLower.includes(term))) {
        for (const d of h.domains) targets.add(d.toLowerCase());
      }
    }
  }
  return targets;
}

export function classifyDomainAlignment(entry, targetDomains, descendantIds = null) {
  if (!targetDomains || targetDomains.size === 0) return 'neutral';
  const entryIdLower = String(entry.id ?? '').toLowerCase();
  const memberships = (Array.isArray(entry.memberships) ? entry.memberships : JSON.parse(entry.memberships_json || '[]'))
    .map((m) => String(m.id ?? m).toLowerCase());
  const projectIds = (Array.isArray(entry.projectIds) ? entry.projectIds : JSON.parse(entry.project_ids_json || '[]'))
    .map((p) => String(p).toLowerCase());
  const tags = (Array.isArray(entry.tags) ? entry.tags : JSON.parse(entry.tags_json || '[]'))
    .map((t) => String(t).toLowerCase());

  if (targetDomains.has(entryIdLower)) return 'in_domain';
  if (descendantIds && descendantIds.has(entryIdLower)) return 'in_domain';
  for (const m of [...memberships, ...projectIds]) {
    if (targetDomains.has(m)) return 'in_domain';
  }

  // Check if entry explicitly belongs to a DIFFERENT project/domain
  const explicitOwners = new Set([...memberships, ...projectIds]);
  if (entry.form === 'cognition' && (entry.cognitionKind === 'project' || entry.cognitionKind === 'domain')) {
    explicitOwners.add(entryIdLower);
  }
  // Check generic MATLAB / foreign domain markers when querying another specific project
  const isForeignDomain =
    (explicitOwners.size > 0 && ![...explicitOwners].some((o) => targetDomains.has(o))) ||
    (tags.includes('matlab') && !targetDomains.has('matlab') && !tags.some((t) => [...targetDomains].some((d) => d.includes(t) || t.includes(d))));

  if (isForeignDomain) {
    // Allow generic shared research/engineering rules only if they have no foreign project ownership
    if (explicitOwners.size > 0) return 'cross_domain';
    if (entry.memType === 'rule') return 'neutral';
    return 'cross_domain';
  }
  return 'neutral';
}

export function determineRecallTier(originalRows) {
  if (!originalRows || originalRows.length === 0) return 'zero';
  const hasStrong = originalRows.some((r) => r.match !== 'weak');
  return hasStrong ? 'strong' : 'weak';
}

export function fuseTwoDimensional({
  originalRows = [],
  shortRows = [],
  aliasRows = [],
  conceptRows = [],
  query = '',
  conditions = {},
  filter = {},
  descendantIds = null,
  domainRegistry = null,
  searchConfig = {},
  prioritizePublished = true,
  limit = 10,
}) {
  const rrfK = Number(searchConfig.rrfK) || 60;
  const recallTier = determineRecallTier(originalRows);
  const weightsTable = searchConfig.recallWeights ?? {
    strong: { original: 1.0, short: 0.75, alias: 0.55, concept: 0.45 },
    weak: { original: 0.30, short: 1.0, alias: 0.90, concept: 0.85 },
    zero: { original: 0.0, short: 1.0, alias: 0.95, concept: 0.90 },
  };
  const w = weightsTable[recallTier] ?? weightsTable.strong;
  const exactBoost = Number(searchConfig.paramExactBoost) || 1.35;
  const conflictPenalty = Number(searchConfig.paramConflictPenalty) || 0.72;
  const topCutoff = Number(searchConfig.crossDomainTopCutoff) || 3;

  const targetDomains = detectQueryTargetDomains(query, conditions, filter, domainRegistry);
  const combined = new Map();

  const addChannel = (rows, channelName, weight) => {
    if (!rows || rows.length === 0) return;
    const maxRaw = Math.max(1e-6, ...rows.map((r) => Number(r.score) || 0));
    rows.forEach((row, idx) => {
      const k = `${row.space ?? 'main'}:${row.id}:${row.version}`;
      const rrfPart = weight > 0 ? weight / (rrfK + idx + 1) : 0;
      const normLex = weight > 0 ? (weight * ((Number(row.score) || 0) / maxRaw)) / (rrfK * 0.5) : 0;
      const channelScore = 0.45 * rrfPart + 0.55 * normLex;
      if (!combined.has(k)) {
        combined.set(k, {
          ...row,
          rrfScore: 0,
          ranks: {},
          recalledVia: new Set(row.recalledVia ?? []),
        });
      }
      const cur = combined.get(k);
      cur.rrfScore += channelScore;
      cur.ranks[channelName] = idx + 1;
      cur.recalledVia.add(channelName);
      // Conflict ALWAYS dominates; otherwise prefer exact over unknown/none
      if (row.conditionMatch === 'conflict') {
        cur.conditionMatch = 'conflict';
        cur.conflictingConditions = row.conflictingConditions;
        cur.missingLiterals = row.missingLiterals;
        cur.canApply = false;
      } else if (row.conditionMatch === 'exact' && cur.conditionMatch !== 'conflict' && cur.conditionMatch !== 'exact') {
        cur.conditionMatch = row.conditionMatch;
        cur.conflictingConditions = row.conflictingConditions;
        cur.missingLiterals = row.missingLiterals;
      }
    });
  };

  addChannel(originalRows, 'original', w.original);
  addChannel(shortRows, 'short', w.short);
  addChannel(aliasRows, 'alias', w.alias);
  addChannel(conceptRows, 'concept', w.concept);

  const hasExactParamMatch = (it) =>
    it.conditionMatch === 'exact' ||
    (it.conditionMatch !== 'conflict' &&
      Array.isArray(it.claimMatches) &&
      it.claimMatches.some((cm) => cm.conditionMatch === 'exact'));

  const qText = String(query ?? '');
  const isHistoricalQuery = Boolean(
    filter?.includeHistorical === true ||
    filter?.includeHistory === true ||
    /(?:历史|时间线|时间轴|演进|早期|为什么放弃|为何放弃|回滚|作废|曾用|旧方案|旧版)/u.test(qText),
  );

  // Dimension 2: conditionAlignment & cross-domain isolation
  const scored = [];
  for (const item of combined.values()) {
    const domainAlign = classifyDomainAlignment(item, targetDomains, descendantIds);
    let score = item.rrfScore;

    if (domainAlign === 'in_domain') score *= 1.18;
    else if (domainAlign === 'cross_domain') score *= 0.25;

    if (item.conditionMatch === 'exact') score *= exactBoost;
    else if (hasExactParamMatch(item)) score *= Math.max(1.0, exactBoost * 0.96);
    else if (item.conditionMatch === 'conflict') score *= Math.max(0.92, conflictPenalty);

    if (item.exactIdMatch) score += 0.5;
    if (item.publication === 'published') score *= 1.05;
    if (item.historical) score *= (isHistoricalQuery ? 0.92 : 0.55);

    // 5+1 gentle zone-intent alignment + unverified idea damping on factual queries
    const asksTheoryOrBoundary = /(?:强在|不如|优于|劣于|区别|差异|对比|条件边界|边界|反例|定理|收敛|原理|等价|证明|为什么|机理)/u.test(qText);
    const asksProjectTimeline = /(?:进度|时间线|里程碑|阶段|下一步|做过什么|推进|阻塞|日志|跑出来)/u.test(qText);
    const asksIdea = /(?:灵感|脑暴|idea|猜想|火花|点子|孵化)/iu.test(qText)
      || (Array.isArray(filter?.zones) && filter.zones.includes('idea'))
      || (Array.isArray(filter?.types) && filter.types.includes('idea'));
    if (asksTheoryOrBoundary && item.zone === 'knowledge' && item.form === 'memory') {
      score *= 1.08;
    } else if (asksProjectTimeline && item.zone === 'project') {
      score *= 1.08;
    }
    if (!asksIdea && item.memType === 'idea') {
      score *= 0.78;
    }

    const matchLabel =
      item.conditionMatch === 'conflict'
        ? 'related'
        : item.exactIdMatch || item.conditionMatch === 'exact'
          ? 'exact'
          : item.match ?? (recallTier === 'strong' ? 'strong' : 'related');

    const finalCanApply =
      !item.historical &&
      item.publication !== 'candidate' &&
      Boolean(item.canApply) &&
      item.conditionMatch !== 'conflict' &&
      item.useState === 'effective';

    scored.push({
      ...item,
      match: matchLabel,
      canApply: finalCanApply,
      domainAlignment: domainAlign,
      recallTier,
      recalledVia: [...item.recalledVia],
      finalScore: score,
    });
  }

  // Sort within groups:
  // In default work search (when caller didn't explicitly filter for candidates), published entries ALWAYS precede unreviewed candidates!
  const explicitPubFilter = Array.isArray(filter?.publication) && filter.publication.length > 0;
  const splitCandidates = Boolean(prioritizePublished && !explicitPubFilter);

  const primary = [];
  const candidatePrimary = [];
  const crossDomain = [];
  for (const s of scored) {
    if (s.domainAlignment === 'cross_domain' && targetDomains.size > 0) {
      crossDomain.push(s);
    } else if (splitCandidates && s.publication === 'candidate') {
      candidatePrimary.push(s);
    } else {
      primary.push(s);
    }
  }

  const cmp = (a, b) =>
    Number(hasExactParamMatch(b)) - Number(hasExactParamMatch(a)) ||
    b.finalScore - a.finalScore ||
    a.id.localeCompare(b.id);

  const currentPrimary = primary.filter((s) => !s.historical || s.exactIdMatch).sort(cmp);
  const historicalPrimary = primary.filter((s) => Boolean(s.historical) && !s.exactIdMatch).sort(cmp);
  candidatePrimary.sort(cmp);
  crossDomain.sort(cmp);

  const shouldFoldHistorical = !isHistoricalQuery && historicalPrimary.length > 0;

  // Strict Cross-Domain Entity Isolation (Spec §3.2.2) + Historical Folding (v1.0 hygiene M1):
  // Cross-domain entries are NEVER allowed into Top-3 when targetDomains is non-empty!
  // On non-historical queries, retired historical entries always fold into historicalItems (never re-activated).
  const inScopeOrdered = shouldFoldHistorical
    ? [...currentPrimary, ...candidatePrimary]
    : [...currentPrimary, ...historicalPrimary, ...candidatePrimary];
  const foldedHistorical = shouldFoldHistorical ? historicalPrimary.slice(0, Math.min(5, limit)) : [];
  let ordered;
  if (targetDomains.size > 0 && crossDomain.length > 0) {
    if (inScopeOrdered.length >= topCutoff) {
      ordered = [...inScopeOrdered, ...crossDomain];
    } else {
      // Even if fewer than 3 primary hits exist, NEVER promote cross-domain entries into Top-3!
      ordered = [...inScopeOrdered];
    }
  } else {
    ordered = [...inScopeOrdered, ...crossDomain];
  }

  const slicedItems = ordered.slice(0, limit);
  const effectiveRecallTier = (shouldFoldHistorical && currentPrimary.length === 0 && candidatePrimary.length === 0)
    ? (foldedHistorical.length > 0 ? 'weak' : 'zero')
    : recallTier;
  const layers = {
    formalIds: slicedItems.filter((it) => it.memType !== 'idea' && !it.historical).map((it) => it.id),
    ideaIds: slicedItems.filter((it) => it.memType === 'idea').map((it) => it.id),
    historicalIds: shouldFoldHistorical
      ? foldedHistorical.map((it) => it.id)
      : slicedItems.filter((it) => Boolean(it.historical)).map((it) => it.id),
  };

  return {
    recallTier: effectiveRecallTier,
    targetDomains: [...targetDomains],
    items: slicedItems,
    historicalItems: foldedHistorical,
    layers,
    candidateItems: candidatePrimary.slice(0, Math.min(5, limit)),
    totalCandidates: ordered.length,
  };
}
