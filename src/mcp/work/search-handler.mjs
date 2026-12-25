import crypto from 'node:crypto';
import { estimateTokens } from '../../core/constants.mjs';
import { loadPolicy } from '../../core/policy.mjs';
import { collectCognitionDescendants, searchMemory } from '../../search/engine.mjs';
import { detectQueryTargetDomains, fuseTwoDimensional } from '../../search/rrf-merge.mjs';

// 2. memory_search (Spec §3.3.2)
export function handleSearch(ctx, args = {}) {
  const taskId = args.task || `work-${crypto.randomUUID()}`;
  if (ctx.session) ctx.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
  const maxTokens = args.maxTokens ? Math.max(100, Math.min(32000, Number(args.maxTokens))) : null;

  // Preload active project IDs once per search call instead of querying inside formatItem loop
  const projectIdsSet = new Set(
    ctx.indexDb
      .prepare("SELECT id FROM entries WHERE space = 'main' AND lifecycle = 'active' AND cognition_kind = 'project'")
      .all()
      .map((r) => r.id),
  );

  const applySearchTokenBudget = (list) => {
    if (!maxTokens || !Array.isArray(list) || list.length === 0) return { items: list, truncated: false };
    const kept = [];
    let used = 0;
    let truncated = false;
    for (const item of list) {
      const cost = estimateTokens(JSON.stringify(item));
      if (kept.length === 0) {
        if (cost > maxTokens && typeof item.snippet === 'string' && item.snippet.length > 60) {
          kept.push({ ...item, snippet: item.snippet.slice(0, 60) + '...' });
          truncated = true;
        } else {
          kept.push(item);
        }
        used += estimateTokens(JSON.stringify(kept[0]));
        continue;
      }
      if (used + cost > maxTokens) {
        truncated = true;
        break;
      }
      kept.push(item);
      used += cost;
    }
    return { items: kept, truncated };
  };

  const formatItem = (it) => {
    const ref = ctx._bindRefSafe(taskId, { space: it.space, id: it.id, version: it.version, deliveredLevel: 'located' });
    const projectMembership = (it.memberships ?? []).find((m) => projectIdsSet.has(m.id ?? m));
    return {
      ...(ref ? { ref } : {}),
      space: it.space,
      id: it.id,
      version: it.version,
      form: it.form,
      type: it.cognitionKind ?? it.memType ?? it.form,
      zone: it.zone ?? null,
      knowledgeKind: it.knowledgeKind ?? null,
      track: it.track ?? null,
      projectStatus: it.projectStatus ?? null,
      eventAt: it.eventAt ?? null,
      timelineModule: it.timelineModule ?? null,
      ideaStatus: it.ideaStatus ?? null,
      historical: Boolean(it.historical),
      privacy: it.privacy ?? 'private',
      currentStage: it.currentStage ?? null,
      nextStep: it.nextStep ?? null,
      title: it.title,
      match: it.match,
      snippet: it.snippet,
      range: it.range,
      state: {
        publication: it.publication,
        verification: it.verification,
        lifecycle: it.lifecycle,
        useState: it.useState,
        restrictions: it.restrictions,
        claimRestrictions: it.claimRestrictions,
      },
      conditionMatch: it.conditionMatch,
      conflictingConditions: it.conflictingConditions,
      canApply: it.canApply,
      missingLiterals: it.missingLiterals,
      userMaintained: Boolean(it.userMaintained ?? it.user_maintained),
      ...(it.claimMatches?.length ? { claimMatches: it.claimMatches } : {}),
      ...(it.parallelConditions?.length ? { parallelConditions: it.parallelConditions } : {}),
      ...(it.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: it.missingDistinguishingKeys } : {}),
      ...(Array.isArray(it.pendingEscalations) ? { pendingEscalations: it.pendingEscalations } : {}),
      recalledVia: it.recalledVia,
      ...(projectMembership ? { data: { project: projectMembership.id ?? projectMembership } } : {}),
    };
  };

  // Grouped work queries mode: { queries: [...], merge?: [...] }
  const prioritizePublished = args._searchProfile !== 'learning';
  if (Array.isArray(args.queries) && args.queries.length > 0) {
    const byKey = {};
    const rawByKey = {};
    const policy = loadPolicy(ctx.root, { host: ctx.host, runtimeDir: ctx.runtimeDir });
    for (const qSpec of args.queries.slice(0, 6)) {
      const res = searchMemory({
        root: ctx.root,
        stateDb: ctx.stateDb,
        indexDb: ctx.indexDb,
        query: qSpec.query,
        source: 'memory',
        filter: qSpec.filter ?? args.filter ?? {},
        conditions: args.conditions ?? {},
        prioritizePublished,
        limit: qSpec.limit ?? limit,
        host: ctx.host,
        runtimeDir: ctx.runtimeDir,
      });
      rawByKey[qSpec.key] = { spec: qSpec, res };
      const formatted = res.items.map(formatItem);
      const budgeted = applySearchTokenBudget(formatted);
      byKey[qSpec.key] = {
        lookupId: res.lookupId,
        recallTier: res.recallTier,
        items: budgeted.items,
        ...(budgeted.truncated ? { truncated: true } : {}),
      };
    }
    const merged = [];
    for (const mSpec of (args.merge ?? []).slice(0, 3)) {
      const [origKey, shortKey] = mSpec.keys;
      const orig = rawByKey[origKey];
      const short = rawByKey[shortKey];
      if (!orig || !short) continue;
      const mergeFilter = orig.spec.filter ?? args.filter ?? {};
      const mergeDomains = detectQueryTargetDomains(orig.spec.query, args.conditions ?? {}, mergeFilter);
      const mergeDesc = mergeDomains.size > 0 ? collectCognitionDescendants(ctx.indexDb, [...mergeDomains]) : null;
      // Normalize fused channel scores onto comparable scale before two-dimensional merge
      const origNorm = orig.res.items.map((it) => ({ ...it, score: it.finalScore ?? it.score }));
      const shortNorm = short.res.items.map((it) => ({ ...it, score: it.finalScore ?? it.score }));
      const fused = fuseTwoDimensional({
        originalRows: origNorm,
        shortRows: shortNorm,
        query: orig.spec.query,
        conditions: args.conditions ?? {},
        filter: mergeFilter,
        descendantIds: mergeDesc,
        searchConfig: policy.search,
        prioritizePublished,
        limit: mSpec.limit ?? limit,
      });
      const formattedMerged = fused.items.map(formatItem);
      const budgetedMerged = applySearchTokenBudget(formattedMerged);
      merged.push({
        keys: [origKey, shortKey],
        recallTier: fused.recallTier,
        items: budgetedMerged.items,
        ...(budgetedMerged.truncated ? { truncated: true } : {}),
      });
    }
    return { task: taskId, results: byKey, merged };
  }

  if (!args.query || !String(args.query).trim()) {
    throw new Error('memory_search requires query or queries.');
  }

  const res = searchMemory({
    root: ctx.root,
    stateDb: ctx.stateDb,
    indexDb: ctx.indexDb,
    query: args.query,
    source: args.source ?? 'memory',
    filter: args.filter ?? {},
    corpusFilters: args.corpusFilters ?? {},
    conditions: args.conditions ?? {},
    prioritizePublished,
    limit,
    host: ctx.host,
    runtimeDir: ctx.runtimeDir,
  });

  const formattedItems = res.items.map(formatItem);
  const budgetedItems = applySearchTokenBudget(formattedItems);
  const formattedHistorical = (res.historicalItems ?? []).map(formatItem);
  const shownKeys = new Set(budgetedItems.items.map((x) => `${x.id}:${x.version}`));
  const extraCandidates = prioritizePublished
    ? (res.candidateItems ?? [])
        .filter((c) => !shownKeys.has(`${c.id}:${c.version}`))
        .slice(0, 3)
        .map((c) => {
          const ref = ctx._bindRefSafe(taskId, { space: c.space, id: c.id, version: c.version, deliveredLevel: 'located' });
          return { ...(ref ? { ref } : {}), id: c.id, version: c.version, title: c.title, publication: c.publication, canApply: false };
        })
    : [];
  const formattedCorpus = (res.corpusItems ?? []).map((c) => {
    const ref = ctx._bindRefSafe(taskId, { space: 'corpus', id: c.id, version: c.version, deliveredLevel: 'located' });
    return { ...(ref ? { ref } : {}), ...c };
  });
  const budgetedCorpus = applySearchTokenBudget(formattedCorpus);
  const anyTruncated = budgetedItems.truncated || budgetedCorpus.truncated;

  const formattedColdFallback = (res.coldFallbackItems ?? []).map((c) => {
    const ref = ctx._bindRefSafe(taskId, { space: 'corpus', id: c.id, version: c.version, deliveredLevel: 'located' });
    return { ...(ref ? { ref } : {}), ...c };
  });

  return {
    task: taskId,
    lookupId: res.lookupId,
    snapshotId: res.snapshotId,
    feedbackEpoch: res.feedbackEpoch,
    recallTier: res.recallTier,
    items: budgetedItems.items,
    ...(formattedHistorical.length ? { historicalItems: formattedHistorical } : {}),
    layers: res.layers ?? { formalIds: [], ideaIds: [], historicalIds: [] },
    ...(extraCandidates.length ? { candidates: extraCandidates } : {}),
    ...(budgetedCorpus.items.length ? { corpusItems: budgetedCorpus.items } : {}),
    ...(formattedColdFallback.length ? { coldFallbackItems: formattedColdFallback, coldFallbackHint: res.coldFallbackHint } : {}),
    ...(anyTruncated ? { truncated: true } : {}),
  };
}
