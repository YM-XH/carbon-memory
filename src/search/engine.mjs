import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadPolicy } from '../core/policy.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { collectSnapshotAncestors, readManifest } from '../domain/snapshot-committer.mjs';
import { evaluateRestrictions } from '../domain/observations.mjs';
import { runReadBracket } from '../domain/materializer.mjs';
import { extractStructuredAnchors, formatParamTokens, ftsQuoteToken, tokenizeForFts } from './tokenizer.mjs';
import { ConceptBridge } from './concept-bridge.mjs';
import { extractRequestedParameters, matchParameters } from './param-matcher.mjs';
import { buildDynamicDomainRegistry, detectQueryTargetDomains, fuseTwoDimensional } from './rrf-merge.mjs';

function parseJsonCol(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

// Compute descendant IDs of a set of cognition root IDs in indexDb
export function collectCognitionDescendants(indexDb, rootIds) {
  const roots = new Set((rootIds ?? []).map((s) => String(s).toLowerCase()));
  if (roots.size === 0) return new Set();
  const rows = indexDb.prepare("SELECT id, form, memberships_json FROM entries WHERE space = 'main' AND lifecycle = 'active'").all();
  const seen = new Set(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      const idL = r.id.toLowerCase();
      if (seen.has(idL)) continue;
      const mems = parseJsonCol(r.memberships_json, []);
      if (mems.some((m) => seen.has(String(m.id ?? m).toLowerCase()))) {
        seen.add(idL);
        if (r.form === 'cognition') changed = true;
      }
    }
  }
  return seen;
}

function hydrateEntryRow(row) {
  return {
    space: row.space ?? 'main',
    id: row.id,
    version: row.version,
    publication: row.publication,
    form: row.form,
    memType: row.mem_type ?? row.memType ?? null,
    cognitionKind: row.cognition_kind ?? row.cognitionKind ?? null,
    knowledgeKind: row.knowledge_kind ?? row.knowledgeKind ?? null,
    ruleKind: row.rule_kind ?? row.ruleKind ?? null,
    strength: row.strength ?? null,
    principleScope: row.principle_scope ?? row.principleScope ?? null,
    verification: row.verification ?? 'to_verify',
    lifecycle: row.lifecycle ?? 'active',
    title: row.title ?? row.id,
    purpose: row.purpose ?? '',
    body: row.body ?? null,
    tags: parseJsonCol(row.tags_json, row.tags ?? []),
    aliases: parseJsonCol(row.aliases_json, row.aliases ?? []),
    applicability: parseJsonCol(row.applicability_json, row.applicability ?? []),
    parameters: parseJsonCol(row.parameters_json, row.parameters ?? {}),
    projectIds: parseJsonCol(row.project_ids_json, row.projectIds ?? []),
    memberships: parseJsonCol(row.memberships_json, row.memberships ?? []),
    basis: parseJsonCol(row.basis_json, row.basis ?? []),
    claimLineage: parseJsonCol(row.claim_lineage_json, null),
    provenance: parseJsonCol(row.provenance_json, row.provenance ?? {}),
    historical: Boolean(row.historical),
    currentId: row.current_id ?? null,
    sessionInjection: Boolean(row.session_injection),
    eventAt: row.event_at ?? null,
    outcome: row.outcome ?? null,
    authorityQuote: row.authority_quote ?? null,
    zone: row.zone ?? null,
    track: row.track ?? null,
    projectStatus: row.project_status ?? null,
    timelineModule: row.timeline_module ?? null,
    ideaStatus: row.idea_status ?? null,
    privacy: row.privacy ?? 'private',
    currentStage: row.current_stage ?? null,
    nextStep: row.next_step ?? null,
    userMaintained: Boolean(row.user_maintained ?? row.userMaintained),
    selfKind: row.self_kind ?? row.selfKind ?? null,
    craftKind: row.craft_kind ?? row.craftKind ?? null,
    openQuestions: parseJsonCol(row.open_questions_json, row.openQuestions ?? []),
    falsifiedReason: row.falsified_reason ?? row.falsifiedReason ?? null,
    relPath: row.rel_path ?? '',
  };
}

function matchesFilter(entry, filter = {}, descendantSet = null) {
  if (!filter || typeof filter !== 'object') return true;
  if (filter.spaces?.length && !filter.spaces.includes(entry.space)) return false;
  if (filter.forms?.length && !filter.forms.includes(entry.form)) return false;
  if (filter.types?.length) {
    const effectiveType = entry.form === 'cognition' ? entry.cognitionKind : entry.form === 'skill' ? 'skill' : entry.memType;
    if (!filter.types.includes(effectiveType) && !filter.types.includes(entry.ruleKind)) return false;
  }
  if (filter.publication?.length) {
    if (!filter.publication.includes(entry.publication)) return false;
  } else if (!filter.includeHistory && entry.publication === 'archived') {
    return false;
  }
  if (filter.verification?.length && !filter.verification.includes(entry.verification)) return false;
  if (filter.knowledgeKinds?.length && !filter.knowledgeKinds.includes(entry.knowledgeKind)) return false;
  if (filter.zones?.length && !filter.zones.includes(entry.zone)) return false;
  if (filter.tracks?.length && !filter.tracks.includes(entry.track)) return false;
  if (filter.projectStatuses?.length && !filter.projectStatuses.includes(entry.projectStatus)) return false;
  if (descendantSet && descendantSet.size > 0 && !descendantSet.has(entry.id.toLowerCase())) {
    const mems = entry.memberships ?? [];
    if (!mems.some((m) => descendantSet.has(String(m.id ?? m).toLowerCase()))) return false;
  }
  return true;
}

// Merge indexDb observation_events with unmaterialized recent_feedback_buffer events
export function loadEffectiveObservations(indexDb, overlay) {
  const dbRows = indexDb.prepare('SELECT * FROM observation_events').all();
  const byEventId = new Map(dbRows.map((r) => [r.event_id, r]));
  const supersededIds = new Set();

  for (const ev of overlay?.unmaterializedFeedbackEvents ?? []) {
    for (const p of ev.parentEventIds ?? []) supersededIds.add(p);
    byEventId.set(ev.eventId, {
      event_id: ev.eventId,
      feedback_id: ev.feedbackId,
      parent_event_ids_json: JSON.stringify(ev.parentEventIds ?? []),
      feedback_revision: ev.feedbackRevision ?? 1,
      bound_commit_id: ev.boundCommitId ?? null,
      is_leaf: 1,
      is_resolved: 0,
      id: ev.id,
      version: ev.version,
      claim_id: ev.claimId ?? '',
      claim_version: ev.claimVersion ?? ev.version,
      verdict: ev.verdict,
      method: ev.method ?? 'work-result',
      scope_json: JSON.stringify(ev.scope ?? {}),
      parameters_json: JSON.stringify(ev.parameters ?? {}),
      evidence: ev.evidence ?? '',
      authority: ev.authority ?? 'legacy_unknown',
      observed_at: ev.observedAt ?? 0,
    });
  }

  const leafEvents = [];
  const latestByFeedbackId = new Map();
  for (const row of byEventId.values()) {
    const isLeaf = row.is_leaf === 1 && !supersededIds.has(row.event_id);
    if (isLeaf) leafEvents.push(row);
    const prev = latestByFeedbackId.get(row.feedback_id);
    if (!prev || row.feedback_revision > prev.feedback_revision) {
      latestByFeedbackId.set(row.feedback_id, row);
    }
  }
  return { leafEvents, latestByFeedbackId };
}

function buildFtsMatchQuery(tokens, { requireAll = false } = {}) {
  const uniq = [...new Set(tokens.filter((t) => t && t.length >= 1))].slice(0, 24);
  if (uniq.length === 0) return null;
  const op = requireAll ? ' AND ' : ' OR ';
  return uniq.map(ftsQuoteToken).join(op);
}

function extractCorpusSnippet(root, row, queryTokens) {
  if (!row?.part_rel_path || !row.byte_length) return '';
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return '';
  let fd;
  try {
    fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    const rec = JSON.parse(buf.toString('utf8').trim());
    const messages = Array.isArray(rec?.messages) ? rec.messages : [];
    const usable = messages
      .map((m) => String(m?.content ?? '').trim())
      .filter((t) => t && !t.startsWith('The following is the Codex agent history') && !t.startsWith('>>> RETAINED USER INSTRUCTIONS'));
    const pool = usable.length > 0 ? usable : messages.map((m) => String(m?.content ?? '').trim()).filter(Boolean);
    if (pool.length === 0) return '';
    const terms = (queryTokens ?? []).filter((t) => t.length >= 2).slice(0, 12);
    let bestText = pool[0];
    let bestPos = -1;
    let bestHits = -1;
    for (const msg of pool) {
      const lower = msg.toLowerCase();
      let hits = 0;
      let firstPos = -1;
      for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx >= 0) {
          hits++;
          if (firstPos < 0 || idx < firstPos) firstPos = idx;
        }
      }
      if (hits > bestHits) {
        bestHits = hits;
        bestText = msg;
        bestPos = firstPos;
      }
    }
    const start = bestPos > 40 ? Math.max(0, bestPos - 40) : 0;
    const raw = bestText.slice(start, start + 240).replace(/\s+/g, ' ').trim();
    return (start > 0 ? '...' : '') + raw + (start + 240 < bestText.length ? '...' : '');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Execute a single lexical + parameter FTS5 pass over passages_fts (+ Read-Bracket overlay entries)
function runPassageRecallPass({
  indexDb,
  overlay,
  queryText,
  paramMatchQuery = null,
  precomputedReq = null,
  channel = 'original',
  filter = {},
  conditions = {},
  descendantSet = null,
  policy,
  leafEvents,
  latestByFeedbackId,
  ancestorCommitIds,
  sharedCaches = null,
  maxCandidates = 40,
}) {
  const effectiveParamQuery = paramMatchQuery ?? queryText;
  const reqObj = precomputedReq ?? extractRequestedParameters(effectiveParamQuery, conditions);
  const anchors = extractStructuredAnchors(queryText);
  const paramTokens = formatParamTokens(anchors.parameters).split(/\s+/).filter(Boolean);
  const textTokens = tokenizeForFts(queryText, { stripBareNumbersFromParams: true }).split(/\s+/).filter(Boolean);
  // Keep bound param tokens intact AND filter out pure loose numbers that belong to bound params
  const boundNumbers = new Set(Object.values(anchors.parameters).flatMap((v) => (Array.isArray(v) ? v : [v])).map((x) => String(x).toLowerCase()));
  const cleanedTextTokens = textTokens.filter((t) => !(boundNumbers.has(t) && /^\d+(?:\.\d+)?$/.test(t)));
  const allQueryTokens = [...new Set([...paramTokens, ...cleanedTextTokens])];

  const fw = policy.search?.fieldWeights ?? { title: 6, alias: 4.5, concept: 3.2, param: 5.5, tag: 4, purpose: 2.6, body: 1 };
  const bm25Expr = `bm25(passages_fts, ${fw.title}, ${fw.alias}, ${fw.concept}, ${fw.param}, ${fw.tag}, ${fw.purpose}, ${fw.body})`;

  const entryCache = sharedCaches?.entryCache ?? new Map();
  const claimsCache = sharedCaches?.claimsCache ?? new Map();
  const evalCache = sharedCaches?.evalCache ?? new Map();
  const selEntry = sharedCaches?.selEntry ?? indexDb.prepare('SELECT * FROM entries WHERE space = ? AND id = ? AND version = ?');
  const selClaims = sharedCaches?.selClaims ?? indexDb.prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?');

  const getEntryCached = (space, id, version) => {
    const k = `${space}:${id}:${version}`;
    if (entryCache.has(k)) return entryCache.get(k);
    const row = selEntry.get(space, id, version);
    const hydrated = row ? hydrateEntryRow(row) : null;
    entryCache.set(k, hydrated);
    return hydrated;
  };
  const getClaimsCached = (space, id, version) => {
    const k = `${space}:${id}:${version}`;
    if (claimsCache.has(k)) return claimsCache.get(k);
    const rows = selClaims.all(space, id, version).map((c) => ({
      claimId: c.claim_id,
      claimVersion: c.claim_version,
      claimKind: c.claim_kind ?? null,
      subject: c.subject ?? null,
      metric: c.metric ?? null,
      result: c.result ?? null,
      unit: c.unit ?? null,
      validFrom: c.valid_from ?? null,
      validTo: c.valid_to ?? null,
      statement: c.statement,
      conditions: parseJsonCol(c.conditions_json, {}),
      parameters: parseJsonCol(c.parameters_json, {}),
      evidenceRefs: parseJsonCol(c.evidence_refs_json, []),
    }));
    claimsCache.set(k, rows);
    return rows;
  };

  const candidateByKey = new Map();

  // 1. Direct exact ID or title match
  const qNorm = String(queryText ?? '').trim().toLowerCase();
  if (qNorm.length >= 2) {
    const exactRows = indexDb
      .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND (LOWER(id) = ? OR LOWER(title) = ?)")
      .all(qNorm, qNorm);
    for (const r of exactRows) {
      const ovKey = `${r.publication}:${r.id}`;
      if (overlay?.overriddenEntries?.has(ovKey)) {
        const ov = overlay.overriddenEntries.get(ovKey);
        if (!ov || ov.version !== r.version) continue;
      }
      const entry = hydrateEntryRow(r);
      const k = `${entry.space}:${entry.id}:${entry.version}`;
      entryCache.set(k, entry);
      if (!matchesFilter(entry, filter, descendantSet)) continue;
      candidateByKey.set(k, {
        entry,
        score: 100,
        exactIdMatch: true,
        isOverlay: false,
        match: 'exact',
        snippet: (entry.body ?? entry.purpose ?? entry.title).slice(0, 240),
        range: { start: 0, end: Math.min(240, (entry.body ?? '').length) },
        passageParams: entry.parameters,
      });
    }
    if (overlay?.overriddenEntries?.size) {
      for (const ov of overlay.overriddenEntries.values()) {
        if (!ov) continue;
        if (String(ov.id ?? '').toLowerCase() !== qNorm && String(ov.title ?? '').toLowerCase() !== qNorm) continue;
        if (!matchesFilter(ov, filter, descendantSet)) continue;
        const k = `${ov.space ?? 'main'}:${ov.id}:${ov.version}`;
        entryCache.set(k, ov);
        candidateByKey.set(k, {
          entry: ov,
          score: 100,
          exactIdMatch: true,
          isOverlay: true,
          match: 'exact',
          snippet: (ov.body ?? ov.purpose ?? ov.title).slice(0, 240),
          range: { start: 0, end: Math.min(240, (ov.body ?? '').length) },
          passageParams: ov.parameters,
        });
      }
    }
  }

  // 2. FTS5 search over passages_fts (generous passage pool grouped by entry so long docs never crowd out leaf entries!)
  const ftsMatch = buildFtsMatchQuery(allQueryTokens, { requireAll: false });
  if (ftsMatch) {
    try {
      const rows = indexDb.prepare(`
        SELECT p.space, p.entry_id, p.version, p.claim_id, p.publication, p.start_cp, p.end_cp,
               p.snippet, p.parameters_json, p.title_tokens, p.alias_tokens, p.concept_tokens,
               p.param_tokens, p.tag_tokens, p.purpose_tokens, p.body_tokens,
               ${bm25Expr} AS bm25_score
        FROM passages_fts
        JOIN passages p ON p.passage_id = passages_fts.rowid
        WHERE passages_fts MATCH ?
        ORDER BY bm25_score ASC
        LIMIT ?
      `).all(ftsMatch, Math.max(240, maxCandidates * 6));

      // Group best passages per entry first, then compute IDF-weighted field coverage across candidates!
      const rawByEntry = new Map();
      const qTokSet = new Set(allQueryTokens);
      for (const p of rows) {
        const ovKey = `${p.publication}:${p.entry_id}`;
        if (overlay?.overriddenEntries?.has(ovKey)) continue;
        const k = `${p.space}:${p.entry_id}:${p.version}`;
        if (!rawByEntry.has(k)) {
          const entry = getEntryCached(p.space, p.entry_id, p.version);
          if (!entry) continue;
          if (!matchesFilter(entry, filter, descendantSet)) continue;
          rawByEntry.set(k, {
            entry,
            titleSet: new Set(String(p.title_tokens || '').split(/\s+/).filter(Boolean)),
            aliasSet: new Set(String(p.alias_tokens || '').split(/\s+/).filter(Boolean)),
            conceptSet: new Set(String(p.concept_tokens || '').split(/\s+/).filter(Boolean)),
            paramSet: new Set(String(p.param_tokens || '').split(/\s+/).filter(Boolean)),
            tagSet: new Set(String(p.tag_tokens || '').split(/\s+/).filter(Boolean)),
            purposeSet: new Set(String(p.purpose_tokens || '').split(/\s+/).filter(Boolean)),
            allBodyTokens: new Set(),
            bestPassage: p,
            bestPassageHits: -1,
            bestBm25: Math.max(0.01, -Number(p.bm25_score || 0)),
          });
        }
        const agg = rawByEntry.get(k);
        const bodyToks = String(p.body_tokens || '').split(/\s+/);
        let pHits = 0;
        const seenInP = new Set();
        for (const t of bodyToks) {
          if (!t) continue;
          agg.allBodyTokens.add(t);
          if (qTokSet.has(t) && !seenInP.has(t)) {
            seenInP.add(t);
            pHits++;
          }
        }
        const bm = Math.max(0.01, -Number(p.bm25_score || 0));
        if (pHits > agg.bestPassageHits || (pHits === agg.bestPassageHits && bm > agg.bestBm25)) {
          agg.bestPassageHits = pHits;
          agg.bestPassage = p;
          agg.bestBm25 = bm;
        }
      }

      // Compute IDF across the recalled candidate pool so rare technical anchors dominate generic hub names!
      const candList = [...rawByEntry.values()];
      const docCount = Math.max(1, candList.length);
      const df = new Map();
      for (const qt of allQueryTokens) {
        let count = 0;
        for (const agg of candList) {
          if (
            agg.titleSet.has(qt) || agg.aliasSet.has(qt) || agg.paramSet.has(qt) ||
            agg.tagSet.has(qt) || agg.purposeSet.has(qt) || agg.allBodyTokens.has(qt) || agg.conceptSet.has(qt)
          ) {
            count++;
          }
        }
        df.set(qt, count);
      }
      const idfOf = (t) => 1 + Math.log((docCount + 2) / (1 + (df.get(t) ?? 0)));
      const totalQueryIdf = allQueryTokens.reduce((s, t) => s + idfOf(t), 0) || 1;
      const asciiCompounds = String(queryText ?? '').toLowerCase().match(/[a-z0-9]+(?:[-_.][a-z0-9]+)+/g) ?? [];

      for (const [k, agg] of rawByEntry) {
        const { entry, bestPassage: p } = agg;
        let fieldScore = 0;
        let matchedIdf = 0;
        let hitCount = 0;
        let titleHits = 0;
        let aliasHits = 0;

        for (const qt of allQueryTokens) {
          const w = idfOf(qt);
          const inTitle = agg.titleSet.has(qt);
          const inAlias = agg.aliasSet.has(qt);
          const inParam = agg.paramSet.has(qt);
          const inTag = agg.tagSet.has(qt);
          const inPurpose = agg.purposeSet.has(qt);
          const inBody = agg.allBodyTokens.has(qt);
          const inConcept = agg.conceptSet.has(qt);
          if (inTitle || inAlias || inParam || inTag || inPurpose || inBody || inConcept) {
            hitCount++;
            matchedIdf += w;
            if (inTitle) { fieldScore += w * 5.5; titleHits++; }
            else if (inAlias) { fieldScore += w * 5.0; aliasHits++; }
            else if (inParam) fieldScore += w * 4.5;
            else if (inTag) fieldScore += w * 3.8;
            else if (inPurpose) fieldScore += w * 2.5;
            else if (inBody) fieldScore += w * 1.4;
            else if (inConcept) fieldScore += w * 0.9;
          }
        }

        const coverage = matchedIdf / totalQueryIdf;
        let combinedScore = (fieldScore + Math.min(agg.bestBm25, 25) * 0.25) * (0.45 + coverage);

        // Literal compound / phrase boost (e.g. 'sparse-gpu-kernel', 'dataset-v1')
        const titleIdLower = `${entry.title} ${entry.id}`.toLowerCase();
        for (const cmp of asciiCompounds) {
          if (titleIdLower.includes(cmp)) combinedScore *= 1.35;
        }
        // Prefer specific memory/skill entries slightly over broad cognition hub directories when query is specific (>= 4 tokens)
        if (allQueryTokens.length >= 4 && entry.form === 'cognition' && titleHits < allQueryTokens.length * 0.4) {
          combinedScore *= 0.78;
        }
        if (titleHits >= 2 || aliasHits >= 2) combinedScore *= 1.12;

        const prev = candidateByKey.get(k);
        if (!prev || combinedScore > prev.score) {
          const isWeak = !prev?.exactIdMatch && hitCount <= 1 && coverage < 0.35;
          candidateByKey.set(k, {
            entry,
            score: combinedScore,
            exactIdMatch: prev?.exactIdMatch ?? false,
            isOverlay: false,
            match: isWeak ? 'weak' : 'strong',
            snippet: p.snippet,
            range: { start: p.start_cp, end: p.end_cp },
            passageParams: parseJsonCol(p.parameters_json, {}),
            matchedClaimId: p.claim_id || '',
          });
        }
      }
    } catch {
      // Safe fallback if FTS syntax encounters exotic characters
    }
  }

  // 3. Evaluate any live Read-Bracket overlay entries (multi-hop V1 -> V2 -> V3 lag!)
  if (overlay?.overriddenEntries?.size > 0) {
    for (const [, ovEntry] of overlay.overriddenEntries) {
      if (!ovEntry) continue;
      const entry = hydrateEntryRow(ovEntry);
      if (!matchesFilter(entry, filter, descendantSet)) continue;
      const hay = tokenizeForFts(`${entry.title} ${entry.id} ${entry.purpose} ${(entry.tags ?? []).join(' ')} ${entry.body ?? ''}`);
      const haySet = new Set(hay.split(/\s+/));
      const hitCount = allQueryTokens.filter((t) => haySet.has(t)).length;
      if (hitCount > 0 || entry.id.toLowerCase() === qNorm) {
        const k = `${entry.space}:${entry.id}:${entry.version}`;
        candidateByKey.set(k, {
          entry,
          score: 10 + hitCount * 2,
          exactIdMatch: entry.id.toLowerCase() === qNorm,
          isOverlay: true,
          match: hitCount >= 2 ? 'strong' : 'weak',
          snippet: (entry.body ?? entry.purpose ?? entry.title).slice(0, 240),
          range: { start: 0, end: Math.min(240, (entry.body ?? '').length) },
          passageParams: entry.parameters,
          matchedClaimId: '',
        });
      }
    }
  }

  // 4. Sort lexical candidates first, then hydrate claims + evaluate parameter match + live restrictions (cached across passes!)
  const sortedCands = [...candidateByKey.values()].sort(
    (a, b) => Number(b.exactIdMatch) - Number(a.exactIdMatch) || b.score - a.score || a.entry.id.localeCompare(b.entry.id),
  );
  const topCands = sortedCands.slice(0, maxCandidates);
  const results = [];
  for (const cand of topCands) {
    const { entry } = cand;
    const k = `${entry.space}:${entry.id}:${entry.version}`;
    let cachedEval = evalCache.get(k);
    if (!cachedEval) {
      const claimRows = getClaimsCached(entry.space, entry.id, entry.version);
      const paramEval = matchParameters({
        query: effectiveParamQuery,
        conditions,
        candidateParameters: { ...entry.parameters, ...(cand.passageParams ?? {}) },
        candidateClaims: claimRows,
        displayedText: `${entry.title}\n${cand.snippet}\n${entry.body ?? ''}`,
        extractFromText: Boolean(cand.isOverlay),
        precomputedReq: reqObj,
      });

      const restr = evaluateRestrictions(entry, {
        claims: claimRows,
        leafEvents,
        allEventsByFeedbackId: latestByFeedbackId,
        requestedConditions: conditions,
        requestedParameters: paramEval.requested.parameters,
        committedSnapshotCommitIds: ancestorCommitIds,
      });
      cachedEval = { claimRows, paramEval, restr };
      evalCache.set(k, cachedEval);
    }

    const { claimRows, paramEval, restr } = cachedEval;
    results.push({
      ...entry,
      claims: claimRows,
      score: cand.score,
      exactIdMatch: cand.exactIdMatch,
      match: paramEval.conditionMatch === 'conflict' ? 'related' : cand.match,
      snippet: cand.snippet,
      range: cand.range,
      conditionMatch: paramEval.conditionMatch,
      conflictingConditions: paramEval.conflictingConditions,
      missingLiterals: paramEval.missingLiterals,
      ...(paramEval.claimMatches?.length ? { claimMatches: paramEval.claimMatches } : {}),
      ...(paramEval.parallelConditions?.length ? { parallelConditions: paramEval.parallelConditions } : {}),
      ...(paramEval.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: paramEval.missingDistinguishingKeys } : {}),
      useState: restr.useState,
      canApply: entry.publication !== 'candidate' && restr.canApply && !paramEval.paramBlocksApply,
      restrictions: restr.restrictions,
      claimRestrictions: restr.claimRestrictions,
      recalledVia: [channel],
    });
  }

  return results;
}

// Extract a stripped "short" query removing strict numeric parameter values & new model literals so same-project neighbors surface!
export function deriveShortQuery(query) {
  let s = String(query ?? '')
    .replace(/(?:^|[^A-Za-z0-9_])[A-Za-z][A-Za-z0-9_]{0,16}\s*(?:=|:|：|为|取|设为|等于|是)\s*-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[kKmMgG]?(?:[eE][+-]?\d+)?/gu, ' ')
    .replace(/[？?！!。，,、；;“”"'（）()]/g, ' ')
    .replace(/换成|改成|如果是|怎么办|为啥|为什么|呢|吗|啊|了|的/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

export function searchMemory({
  root,
  stateDb,
  indexDb,
  query,
  shortQuery = null,
  source = 'memory',
  filter = {},
  corpusFilters = {},
  conditions = {},
  prioritizePublished = true,
  limit = 10,
  host,
  runtimeDir,
  testHookAfterExecute = null,
}) {
  const policy = loadPolicy(root, { host, runtimeDir });
  const bridge = new ConceptBridge(root, { host, runtimeDir });
  const lookupId = `lk-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  const bracket = runReadBracket(
    stateDb,
    indexDb,
    root,
    ({ visibility, overlay }) => {
      const manifest = readManifest(root, { host, runtimeDir });
      const { commitIds: ancestorCommitIds } = collectSnapshotAncestors(root, visibility.snapshot_id, { host, runtimeDir });
      const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(indexDb, overlay);

      const filterDesc = filter?.within
        ? collectCognitionDescendants(indexDb, Array.isArray(filter.within) ? filter.within : [filter.within])
        : null;
      const domainRegistry = buildDynamicDomainRegistry(indexDb, root, {
        host,
        runtimeDir,
        snapshotId: visibility.snapshot_id,
        aliasEpoch: visibility.alias_epoch,
      });
      const targetDomains = detectQueryTargetDomains(query, conditions, filter, domainRegistry);
      const domainDesc = targetDomains.size > 0 ? collectCognitionDescendants(indexDb, [...targetDomains]) : null;

      let memoryResult = { items: [], historicalItems: [], layers: { formalIds: [], ideaIds: [], historicalIds: [] }, recallTier: 'zero', targetDomains: [...targetDomains], totalCandidates: 0 };
      if (source === 'memory' || source === 'all') {
        const precomputedReq = extractRequestedParameters(query, conditions);
        const sharedCaches = {
          entryCache: new Map(),
          claimsCache: new Map(),
          evalCache: new Map(),
          selEntry: indexDb.prepare('SELECT * FROM entries WHERE space = ? AND id = ? AND version = ?'),
          selClaims: indexDb.prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?'),
        };

        const origRows = runPassageRecallPass({
          indexDb, overlay, queryText: query, paramMatchQuery: query, precomputedReq, channel: 'original',
          filter, conditions, descendantSet: filterDesc, policy, leafEvents, latestByFeedbackId, ancestorCommitIds,
          sharedCaches,
        });

        const derivedShort = shortQuery ?? deriveShortQuery(query);
        const origTokSig = [...new Set(tokenizeForFts(query, { stripBareNumbersFromParams: true }).split(/\s+/).filter(Boolean))].sort().join(' ');
        const shortTokSig = derivedShort
          ? [...new Set(tokenizeForFts(derivedShort, { stripBareNumbersFromParams: true }).split(/\s+/).filter(Boolean))].sort().join(' ')
          : '';
        const shortDiffers = Boolean(derivedShort && derivedShort !== query && shortTokSig && shortTokSig !== origTokSig);
        const shortRows = shortDiffers
          ? runPassageRecallPass({
              indexDb, overlay, queryText: derivedShort, paramMatchQuery: query, precomputedReq, channel: 'short',
              filter, conditions, descendantSet: filterDesc, policy, leafEvents, latestByFeedbackId, ancestorCommitIds,
              sharedCaches,
            })
          : [];

        // ONLY fall back to same-project neighbor scan when original lexical recall is empty (or weak on a pure parameter-shift query like "换成 K=5000 呢？")!
        // Never pollute strong lexical queries with constant-score alphabetical project hubs!
        let neighborRows = [];
        const reqKeys = Object.keys(precomputedReq.parameters);
        const needsProjectNeighborFallback =
          domainDesc && domainDesc.size > 0 && shortRows.length === 0 &&
          (origRows.length === 0 || (reqKeys.length > 0 && !origRows.some((r) => r.match !== 'weak')));
        if (needsProjectNeighborFallback) {
          const allDomainEntries = indexDb
            .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'")
            .all()
            .filter((r) => {
              const ovKey = `published:${r.id}`;
              if (!overlay?.overriddenEntries?.has(ovKey)) return true;
              const ov = overlay.overriddenEntries.get(ovKey);
              return Boolean(ov && ov.version === r.version);
            })
            .map(hydrateEntryRow)
            .concat(
              [...(overlay?.overriddenEntries?.entries() ?? [])]
                .filter(([k, ov]) => k.startsWith('published:') && ov)
                .map(([, ov]) => ov),
            )
            .filter((e) => domainDesc.has(e.id.toLowerCase()) || (e.memberships ?? []).some((m) => domainDesc.has(String(m.id ?? m).toLowerCase())))
            .filter((e) => matchesFilter(e, filter, filterDesc));

          for (const entry of allDomainEntries) {
            const k = `${entry.space}:${entry.id}:${entry.version}`;
            let cachedEval = sharedCaches.evalCache.get(k);
            if (!cachedEval) {
              const claimRows = sharedCaches.selClaims.all(entry.space, entry.id, entry.version).map((c) => ({
                claimId: c.claim_id, claimVersion: c.claim_version, statement: c.statement,
                conditions: parseJsonCol(c.conditions_json, {}), parameters: parseJsonCol(c.parameters_json, {}),
                evidenceRefs: parseJsonCol(c.evidence_refs_json, []),
              }));
              const paramEval = matchParameters({
                query, conditions, candidateParameters: entry.parameters, candidateClaims: claimRows,
                displayedText: `${entry.title}\n${entry.body ?? ''}`,
                extractFromText: false,
                precomputedReq,
              });
              const restr = evaluateRestrictions(entry, {
                claims: claimRows, leafEvents, allEventsByFeedbackId: latestByFeedbackId,
                requestedConditions: conditions, requestedParameters: paramEval.requested.parameters,
                committedSnapshotCommitIds: ancestorCommitIds,
              });
              cachedEval = { claimRows, paramEval, restr };
              sharedCaches.evalCache.set(k, cachedEval);
            }
            const { claimRows, paramEval, restr } = cachedEval;
            const hasRelevantKey = reqKeys.length === 0 ||
              paramEval.conditionMatch === 'exact' ||
              paramEval.conditionMatch === 'conflict' ||
              entry.form === 'cognition';
            if (!hasRelevantKey) continue;

            neighborRows.push({
              ...entry,
              claims: claimRows,
              score: paramEval.conditionMatch === 'exact' ? 8 : paramEval.conditionMatch === 'conflict' ? 5 : 2,
              exactIdMatch: false,
              match: 'related',
              snippet: (entry.body ?? entry.purpose ?? entry.title).slice(0, 240),
              range: { start: 0, end: Math.min(240, (entry.body ?? '').length) },
              conditionMatch: paramEval.conditionMatch,
              conflictingConditions: paramEval.conflictingConditions,
              missingLiterals: paramEval.missingLiterals,
              ...(paramEval.claimMatches?.length ? { claimMatches: paramEval.claimMatches } : {}),
              ...(paramEval.parallelConditions?.length ? { parallelConditions: paramEval.parallelConditions } : {}),
              ...(paramEval.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: paramEval.missingDistinguishingKeys } : {}),
              useState: restr.useState,
              canApply: restr.canApply && !paramEval.paramBlocksApply,
              restrictions: restr.restrictions,
              claimRestrictions: restr.claimRestrictions,
              recalledVia: ['project_neighbor'],
            });
          }
          neighborRows.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
        }

        // Concept & sidecar colloquial alias expansion
        const expansion = bridge.expandQuery(query);
        let conceptRows = [];
        if (expansion.expandedTerms.length > 0) {
          const conceptQ = expansion.expandedTerms.slice(0, 12).join(' ');
          conceptRows = runPassageRecallPass({
            indexDb, overlay, queryText: conceptQ, paramMatchQuery: query, precomputedReq, channel: 'concept',
            filter, conditions, descendantSet: filterDesc, policy, leafEvents, latestByFeedbackId, ancestorCommitIds,
            sharedCaches,
          });
        }
        let aliasRows = [];
        if (expansion.directAliasEntryIds.length > 0) {
          const selById = indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1");
          for (const eid of expansion.directAliasEntryIds) {
            let entry = null;
            if (overlay?.overriddenEntries?.has(`published:${eid}`)) {
              entry = overlay.overriddenEntries.get(`published:${eid}`);
            } else {
              const row = selById.get(eid);
              if (row) {
                const ovKey = `${row.publication}:${row.id}`;
                if (overlay?.overriddenEntries?.has(ovKey)) {
                  entry = overlay.overriddenEntries.get(ovKey);
                } else {
                  entry = hydrateEntryRow(row);
                }
              }
            }
            if (!entry) continue;
            if (!matchesFilter(entry, filter, filterDesc)) continue;
            const k = `${entry.space}:${entry.id}:${entry.version}`;
            let cachedEval = sharedCaches.evalCache.get(k);
            if (!cachedEval) {
              const claimRows = sharedCaches.selClaims.all(entry.space, entry.id, entry.version).map((c) => ({
                claimId: c.claim_id, claimVersion: c.claim_version, statement: c.statement,
                conditions: parseJsonCol(c.conditions_json, {}), parameters: parseJsonCol(c.parameters_json, {}),
                evidenceRefs: parseJsonCol(c.evidence_refs_json, []),
              }));
              const paramEval = matchParameters({
                query, conditions, candidateParameters: entry.parameters, candidateClaims: claimRows,
                displayedText: `${entry.title}\n${entry.body ?? ''}`,
                extractFromText: false,
                precomputedReq,
              });
              const restr = evaluateRestrictions(entry, {
                claims: claimRows, leafEvents, allEventsByFeedbackId: latestByFeedbackId,
                requestedConditions: conditions, requestedParameters: paramEval.requested.parameters,
                committedSnapshotCommitIds: ancestorCommitIds,
              });
              cachedEval = { claimRows, paramEval, restr };
              sharedCaches.evalCache.set(k, cachedEval);
            }
            const { claimRows, paramEval, restr } = cachedEval;
            aliasRows.push({
              ...entry,
              claims: claimRows,
              score: 12,
              exactIdMatch: false,
              match: paramEval.conditionMatch === 'conflict' ? 'related' : 'strong',
              snippet: (entry.body ?? entry.purpose ?? entry.title).slice(0, 240),
              range: { start: 0, end: Math.min(240, (entry.body ?? '').length) },
              conditionMatch: paramEval.conditionMatch,
              conflictingConditions: paramEval.conflictingConditions,
              missingLiterals: paramEval.missingLiterals,
              ...(paramEval.claimMatches?.length ? { claimMatches: paramEval.claimMatches } : {}),
              ...(paramEval.parallelConditions?.length ? { parallelConditions: paramEval.parallelConditions } : {}),
              ...(paramEval.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: paramEval.missingDistinguishingKeys } : {}),
              useState: restr.useState,
              canApply: restr.canApply && !paramEval.paramBlocksApply,
              restrictions: restr.restrictions,
              claimRestrictions: restr.claimRestrictions,
              recalledVia: ['alias'],
            });
          }
        }

        const effectiveShort = shortRows.length > 0 ? shortRows : neighborRows;
        memoryResult = fuseTwoDimensional({
          originalRows: origRows,
          shortRows: effectiveShort,
          aliasRows,
          conceptRows,
          query,
          conditions,
          filter,
          descendantIds: domainDesc,
          domainRegistry,
          searchConfig: policy.search,
          prioritizePublished,
          limit,
        });
      }

      // Corpus search when source === 'corpus' | 'all', OR bounded automatic cold fallback probe on zero/weak memory recall
      let corpusItems = [];
      let coldFallbackItems = [];
      let coldFallbackHint = null;
      const runCorpusProbe = (maxRows) => {
        const cTokens = tokenizeForFts(query).split(/\s+/).filter(Boolean);
        const ftsQ = buildFtsMatchQuery(cTokens, { requireAll: false });
        if (!ftsQ) return [];
        try {
          const whereClauses = ['corpus_fts MATCH ?'];
          const params = [ftsQ];
          if (corpusFilters?.projectKeys?.length) {
            whereClauses.push(`c.project_key IN (${corpusFilters.projectKeys.map(() => '?').join(',')})`);
            params.push(...corpusFilters.projectKeys);
          }
          if (corpusFilters?.after) {
            whereClauses.push('c.completed_at >= ?');
            params.push(Date.parse(corpusFilters.after));
          }
          if (corpusFilters?.before) {
            whereClauses.push('c.completed_at <= ?');
            params.push(Date.parse(corpusFilters.before));
          }
          params.push(maxRows);
          return indexDb.prepare(`
            SELECT c.*, bm25(corpus_fts, 2.0, 1.0) AS score
            FROM corpus_fts
            JOIN corpus_records c ON c.record_id = corpus_fts.rowid
            WHERE ${whereClauses.join(' AND ')}
            ORDER BY score ASC
            LIMIT ?
          `).all(...params).map((c) => ({
            space: 'corpus',
            id: c.corpus_id,
            version: c.content_hash,
            platform: c.platform,
            sessionId: c.session_id,
            turnId: c.turn_id,
            projectKey: c.project_key,
            projectConfidence: c.project_confidence,
            projectName: c.project_name,
            turnKind: c.turn_kind,
            completedAt: new Date(c.completed_at).toISOString(),
            partRelPath: c.part_rel_path,
            snippet: extractCorpusSnippet(root, c, cTokens),
          }));
        } catch {
          return [];
        }
      };

      if (source === 'corpus' || source === 'all') {
        corpusItems = runCorpusProbe(limit);
      } else if (source === 'memory' && (memoryResult.recallTier === 'zero' || memoryResult.recallTier === 'weak' || memoryResult.items.length === 0)) {
        coldFallbackItems = runCorpusProbe(3);
        if (coldFallbackItems.length > 0) {
          coldFallbackHint = `主记忆库命中较弱（${memoryResult.recallTier}），已在冷层语料 corpus_fts 自动探测到 ${coldFallbackItems.length} 条相关原文，可改用 source="corpus" 深查。`;
        }
      }

      const effectiveRecallTier = source === 'corpus'
        ? (corpusItems.length > 0 ? 'strong' : 'zero')
        : source === 'all' && memoryResult.recallTier === 'zero' && corpusItems.length > 0
          ? 'weak'
          : memoryResult.recallTier;

      // Batch-attach pending escalations (pending_final / awaiting_user) without blocking valid entries (Spec v0.16 §4.3)
      const enrichPendingEscalations = (list) => {
        const itemsList = Array.isArray(list) ? list : [];
        const ids = [...new Set(itemsList.map((it) => it?.id).filter(Boolean))];
        if (ids.length === 0) return itemsList;
        const byId = new Map();
        try {
          const rows = indexDb.prepare(`
            SELECT review_id, id, case_version, escalation_kind, flag_type, evidence, status, target_ids_json, sources_json, created_at
            FROM review_cases
            WHERE status IN ('pending_final', 'awaiting_user')
          `).all();
          for (const r of rows) {
            const targets = new Set(parseJsonCol(r.target_ids_json, []));
            if (r.id) targets.add(r.id);
            const esc = {
              escalationId: r.review_id,
              caseVersion: r.case_version ?? 1,
              kind: r.escalation_kind ?? r.flag_type ?? 'escalation',
              status: r.status,
              summary: r.evidence ?? '',
              sources: parseJsonCol(r.sources_json, []),
              createdAt: r.created_at ?? null,
            };
            for (const tid of targets) {
              if (!byId.has(tid)) byId.set(tid, []);
              byId.get(tid).push(esc);
            }
          }
        } catch {}
        return itemsList.map((it) => {
          const pending = byId.get(it.id) ?? [];
          return {
            ...it,
            userMaintained: Boolean(it.userMaintained ?? it.user_maintained),
            ...(pending.length > 0 ? { pendingEscalations: pending } : {}),
          };
        });
      };
      const enrichedItems = enrichPendingEscalations(memoryResult.items);
      const enrichedHistoricalItems = enrichPendingEscalations(memoryResult.historicalItems);

      return {
        lookupId,
        snapshotId: visibility.snapshot_id,
        feedbackEpoch: visibility.feedback_epoch,
        recallTier: effectiveRecallTier,
        items: enrichedItems,
        ...(enrichedHistoricalItems.length > 0 ? { historicalItems: enrichedHistoricalItems } : {}),
        layers: memoryResult.layers ?? { formalIds: [], ideaIds: [], historicalIds: [] },
        candidateItems: memoryResult.candidateItems ?? [],
        corpusItems,
        ...(coldFallbackItems.length > 0 ? { coldFallbackItems, coldFallbackHint } : {}),
      };
    },
    {
      host,
      runtimeDir,
      testHookAfterExecute,
      onVolatile: (resp) => {
        const degradeItem = (it) => ({
          ...it,
          useState: it.useState === 'effective' ? 'needs_conditions' : it.useState,
          canApply: false,
          restrictions: [
            ...(it.restrictions ?? []),
            { code: 'concurrent_mutation', state: 'needs_conditions', message: '检测到并发状态变更，保守暂停直接采用，请重新核对。' },
          ],
        });
        return {
          ...resp,
          volatile: true,
          items: resp.items.map(degradeItem),
          ...(Array.isArray(resp.historicalItems) ? { historicalItems: resp.historicalItems.map(degradeItem) } : {}),
        };
      },
    },
  );

  return {
    ...bracket.response,
    retried: bracket.retried,
    volatile: bracket.volatile,
  };
}
