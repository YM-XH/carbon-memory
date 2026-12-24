import crypto from 'node:crypto';
import { estimateTokens, sha256Canonical } from '../core/constants.mjs';
import { isEntryAuthorizedForProfile } from '../core/data-access.mjs';
import { topicOverlap, topicTerms } from '../corpus/projects.mjs';
import { TaskSessionManager } from '../contracts/task-session.mjs';
import { GovernanceCommitter } from '../governance/committer.mjs';

function parseTagsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowAuthorizedForAccess(row, accessOpts = null) {
  if (!accessOpts?.profile || !row) return true;
  return isEntryAuthorizedForProfile(
    accessOpts.profile,
    {
      text: `${row.title ?? ''}\n${row.purpose ?? ''}\n${row.body ?? ''}`,
      privacy: row.privacy ?? 'private',
      tags: parseTagsJson(row.tags_json ?? row.tags),
    },
    { policy: accessOpts.policy ?? null, recipient: accessOpts.recipient ?? 'learner' },
  );
}

function parseIsoDateMs(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) return NaN;
  return Date.parse(`${dateStr.trim()}T00:00:00Z`);
}

// Build temporal context anchor from locked corpus targets + active project timelines (v0.15 G2)
export function buildTemporalContext(indexDbOrTargets, maybeTargets = null, opts = {}) {
  let indexDb = null;
  let boundTargets = [];
  let now = Date.now();
  let todayOpt = null;
  if (Array.isArray(indexDbOrTargets)) {
    boundTargets = indexDbOrTargets;
    now = typeof maybeTargets === 'number' ? maybeTargets : Date.now();
  } else {
    indexDb = indexDbOrTargets || null;
    boundTargets = Array.isArray(maybeTargets) ? maybeTargets : [];
    now = typeof opts?.now === 'number' ? opts.now : Date.now();
    todayOpt = typeof opts?.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.today) ? opts.today : null;
  }
  const today = todayOpt || new Date(now).toISOString().slice(0, 10);
  const validDates = boundTargets
    .map((t) => (typeof t?.occurredAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
    .filter(Boolean)
    .sort();
  const min = validDates.length > 0 ? validDates[0] : null;
  const max = validDates.length > 0 ? validDates[validDates.length - 1] : null;
  const unique = validDates.length > 0 ? [...new Set(validDates)] : [];
  const diffDays = max ? (parseIsoDateMs(today) - parseIsoDateMs(max)) / 86400000 : NaN;

  const projectTemporalAnchors = {};
  if (indexDb && boundTargets.length > 0) {
    const pKeys = new Set(
      boundTargets
        .flatMap((t) => [t?.targetProjectId, t?.projectKey])
        .filter((k) => k && k !== 'unassigned'),
    );
    if (pKeys.size > 0) {
      let cardMap = new Map();
      let timelineMaxMap = new Map();
      try {
        const pArr = [...pKeys];
        const ph = pArr.map(() => '?').join(', ');
        const cards = indexDb.prepare(`
          SELECT id, event_at, title, purpose, privacy, tags_json FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
            AND form = 'cognition' AND cognition_kind = 'project' AND id IN (${ph})
        `).all(...pArr);
        for (const c of cards) {
          if (!rowAuthorizedForAccess(c, opts)) continue;
          const d = typeof c.event_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(c.event_at) ? c.event_at.slice(0, 10) : null;
          cardMap.set(c.id, d);
        }
        const memRows = indexDb.prepare(`
          SELECT event_at, title, privacy, tags_json, memberships_json FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
            AND form = 'memory' AND event_at IS NOT NULL AND event_at != ''
        `).all();
        for (const r of memRows) {
          if (!rowAuthorizedForAccess(r, opts)) continue;
          const d = typeof r.event_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.event_at) ? r.event_at.slice(0, 10) : null;
          if (!d) continue;
          let mems = [];
          try { mems = JSON.parse(r.memberships_json || '[]'); } catch {}
          for (const m of mems) {
            const pid = String(m?.id ?? m ?? '');
            if (!pKeys.has(pid)) continue;
            const prev = timelineMaxMap.get(pid);
            if (!prev || d > prev) timelineMaxMap.set(pid, d);
          }
        }
      } catch {}
      const corpusLatestMs = max ? parseIsoDateMs(max) : NaN;
      for (const pid of pKeys) {
        const cardEventAt = cardMap.get(pid) ?? null;
        const latestTimelineEventAt = timelineMaxMap.get(pid) ?? null;
        const latestKnownEventAt = [cardEventAt, latestTimelineEventAt].filter(Boolean).sort().at(-1) ?? null;
        const latestKnownMs = latestKnownEventAt ? parseIsoDateMs(latestKnownEventAt) : NaN;
        const lagDays = Number.isFinite(latestKnownMs) && Number.isFinite(corpusLatestMs)
          ? Math.round((latestKnownMs - corpusLatestMs) / 86400000)
          : null;
        const relation = lagDays === null
          ? 'unknown'
          : lagDays > 7
            ? 'historical_backfill'
            : lagDays < -7
              ? 'advancing'
              : 'contemporaneous';
        projectTemporalAnchors[pid] = {
          cardEventAt,
          latestTimelineEventAt,
          latestKnownEventAt,
          lagDays,
          relation,
        };
      }
    }
  }

  return {
    today,
    anchorDate: max,
    corpusDateRange: max ? { earliest: min, latest: max } : null,
    targetDateRange: max ? { min, max, dates: unique } : null,
    isHistoricalBackfill: Number.isFinite(diffDays) && diffDays > 7,
    projectTemporalAnchors,
  };
}

// Build dual-window chronological timeline outline (single SQL, NO N+1, ALWAYS returns Array!)
export function buildProjectTimelineOutline(
  indexDb,
  projectId,
  { anchorDate = null, frontierLimit = 12, historicalLimit = 24, windowDays = 21, limit = 36, profile = null, policy = null, recipient = 'learner' } = {},
) {
  if (!indexDb || !projectId) return [];
  const rows = indexDb.prepare(`
    SELECT id, version, title, event_at, timeline_module, historical, zone, mem_type, privacy, tags_json, memberships_json, updated_at
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      AND form = 'memory'
    ORDER BY COALESCE(event_at, '') DESC, updated_at DESC, id ASC
    LIMIT 400
  `).all();

  const accessOpts = profile ? { profile, policy, recipient } : null;
  const projectRows = [];
  for (const r of rows) {
    if (!rowAuthorizedForAccess(r, accessOpts)) continue;
    let mems = [];
    try { mems = JSON.parse(r.memberships_json || '[]'); } catch {}
    if (mems.some((m) => (m?.id ?? m) === projectId)) {
      projectRows.push(r);
    }
  }
  if (projectRows.length === 0) return [];

  const toItem = (r, win) => ({
    id: r.id,
    eventAt: r.event_at ?? null,
    timelineModule: r.timeline_module ?? null,
    title: r.title,
    historical: Boolean(r.historical),
    zone: r.zone ?? 'project',
    window: win,
  });

  const seen = new Set();
  const out = [];
  const fCap = Math.min(frontierLimit, limit);
  for (const r of projectRows) {
    if (out.length >= fCap) break;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(toItem(r, 'frontier'));
  }

  const anchorMs = parseIsoDateMs(anchorDate);
  if (Number.isFinite(anchorMs)) {
    const maxDelta = windowDays * 86400000;
    const nearby = projectRows
      .filter((r) => !seen.has(r.id))
      .map((r) => {
        const ms = parseIsoDateMs(r.event_at);
        return { r, delta: Number.isFinite(ms) ? Math.abs(ms - anchorMs) : Infinity };
      })
      .filter((x) => x.delta <= maxDelta)
      .sort((a, b) => a.delta - b.delta || String(b.r.event_at || '').localeCompare(String(a.r.event_at || '')));

    let histCount = 0;
    for (const { r } of nearby) {
      if (histCount >= historicalLimit || out.length >= limit) break;
      seen.add(r.id);
      out.push(toItem(r, 'historical'));
      histCount += 1;
    }
  }

  return out;
}

// Compact month x timeline_module summary kept separate from projectTimelines Array
export function buildProjectTimelineSummary(indexDb, projectId, { profile = null, policy = null, recipient = 'learner' } = {}) {
  if (!indexDb || !projectId) {
    return { totalNodes: 0, earliestEventAt: null, latestEventAt: null, monthModuleSummary: {} };
  }
  const rows = indexDb.prepare(`
    SELECT event_at, timeline_module, title, privacy, tags_json, memberships_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      AND form = 'memory'
    ORDER BY COALESCE(event_at, '') ASC
    LIMIT 600
  `).all();
  const accessOpts = profile ? { profile, policy, recipient } : null;
  let totalNodes = 0;
  let earliestEventAt = null;
  let latestEventAt = null;
  const monthModuleSummary = {};
  for (const r of rows) {
    if (!rowAuthorizedForAccess(r, accessOpts)) continue;
    let mems = [];
    try { mems = JSON.parse(r.memberships_json || '[]'); } catch {}
    if (!mems.some((m) => (m?.id ?? m) === projectId)) continue;
    totalNodes += 1;
    const ev = typeof r.event_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.event_at) ? r.event_at.slice(0, 10) : null;
    if (ev) {
      if (!earliestEventAt || ev < earliestEventAt) earliestEventAt = ev;
      if (!latestEventAt || ev > latestEventAt) latestEventAt = ev;
    }
    const ym = ev ? ev.slice(0, 7) : 'undated';
    const mod = r.timeline_module || '未分模块';
    if (!monthModuleSummary[ym]) monthModuleSummary[ym] = {};
    monthModuleSummary[ym][mod] = (monthModuleSummary[ym][mod] ?? 0) + 1;
  }
  return { totalNodes, earliestEventAt, latestEventAt, monthModuleSummary };
}

// Strict assertion-level eventAt binding (v0.16 §8.2, T09).
// Binds eventAt strictly to the assertion's direct sources; NEVER takes max date of auxiliary citations!
export function resolveAssertionEventAt({ explicitEventAt = null, directSources = [], auxiliarySources = [] } = {}) {
  const validDate = (val) => (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim()) ? val.trim().slice(0, 10) : null);
  const directDates = (Array.isArray(directSources) ? directSources : [])
    .map((s) => validDate(typeof s === 'string' ? s : s?.occurredAt ?? s?.eventAt))
    .filter(Boolean)
    .sort();
  if (directDates.length > 0) {
    return directDates[directDates.length - 1];
  }
  const explicit = validDate(explicitEventAt);
  if (explicit) return explicit;
  // Never fall back to auxiliarySources dates to prevent refreshing old plans to today!
  void auxiliarySources;
  return null;
}

// Recover missing project attribution via same-session corpus siblings or referencing entries (H01).
export function recoverMissingProjectAttribution(indexDb, stateDb, target = {}) {
  const curId = target?.targetProjectId || target?.projectKey || null;
  if (curId && curId !== 'unassigned') {
    return { projectId: curId, recovered: false, recoveredFrom: null };
  }
  const corpusId = target?.space === 'corpus' ? target?.id : (target?.corpusId ?? null);
  if (!corpusId || !indexDb) {
    return { projectId: null, recovered: false, recoveredFrom: null };
  }
  // 1. Check same (platform, session_id) sibling corpus records with valid project attribution
  try {
    const selfRec = indexDb.prepare('SELECT platform, session_id FROM corpus_records WHERE corpus_id = ? LIMIT 1').get(corpusId);
    if (selfRec?.platform && selfRec?.session_id) {
      const siblingIds = indexDb.prepare(
        'SELECT corpus_id, project_key FROM corpus_records WHERE platform = ? AND session_id = ? AND corpus_id != ? LIMIT 30',
      ).all(selfRec.platform, selfRec.session_id, corpusId);
      const found = new Set();
      for (const s of siblingIds) {
        if (s.project_key && s.project_key !== 'unassigned') found.add(s.project_key);
        if (stateDb) {
          const pRow = stateDb.prepare('SELECT target_project_id, project_key FROM corpus_progress WHERE corpus_id = ?').get(s.corpus_id);
          if (pRow?.target_project_id && pRow.target_project_id !== 'unassigned') found.add(pRow.target_project_id);
          else if (pRow?.project_key && pRow.project_key !== 'unassigned') found.add(pRow.project_key);
        }
      }
      if (found.size === 1) {
        return { projectId: [...found][0], recovered: true, recoveredFrom: 'session_sibling' };
      }
    }
  } catch {}
  // 2. Check active published entries whose basis_json cites this corpusId
  try {
    const citingEntries = indexDb.prepare(
      "SELECT memberships_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND basis_json LIKE ? LIMIT 10",
    ).all(`%"id":"${corpusId}"%`);
    const projSet = new Set();
    for (const ce of citingEntries) {
      try {
        for (const m of JSON.parse(ce.memberships_json || '[]')) {
          const mid = String(m?.id ?? m ?? '');
          if (mid && !mid.startsWith('domain-') && mid !== 'unassigned') projSet.add(mid);
        }
      } catch {}
    }
    if (projSet.size === 1) {
      return { projectId: [...projSet][0], recovered: true, recoveredFrom: 'citing_entry_membership' };
    }
  } catch {}
  return { projectId: null, recovered: false, recoveredFrom: null };
}

// Historical Three Perspectives: Then / Since / Now (v0.16 M6 §8.1, T09).
// Zero 7-day lag threshold! Always collects subsequent decisions, supersedes/contradicts edges,
// revocations & counterexamples (even 1 day later or the 17th turning point with budget=16).
export function buildHistoricalThreePerspectives(
  indexDb,
  { targetCorpus = null, eventAt = null, projectId = null, entryIds = [], budget = 16, profile = null, policy = null, recipient = 'learner' } = {},
) {
  const safeBudget = Math.max(1, Number(budget) || 16);
  const accessOpts = profile ? { profile, policy, recipient } : null;
  const normDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v.trim()) ? v.trim().slice(0, 10) : null);
  const anchorDate = normDate(eventAt ?? targetCorpus?.occurredAt ?? null);
  const seedIds = new Set((Array.isArray(entryIds) ? entryIds : []).filter(Boolean));
  if (projectId) seedIds.add(projectId);

  const empty = {
    activated: false,
    anchorDate,
    then: { eventAt: anchorDate, targetCorpusId: targetCorpus?.id ?? targetCorpus?.corpusId ?? null, concurrentEntries: [] },
    since: { events: [], totalCandidates: 0, truncatedIntervals: [], continuationRefs: [] },
    now: { projectCard: null, effectiveEntries: [], activeRestrictions: [], pendingEscalations: [], openQuestions: [] },
  };
  if (!indexDb) return empty;

  // Load active & archived entries relevant to projectId / entryIds
  const allEntries = indexDb.prepare(`
    SELECT id, version, publication, lifecycle, form, cognition_kind, mem_type, zone, title, purpose,
           event_at, outcome, project_status, current_stage, next_step, memberships_json,
           open_questions_json, falsified_reason, historical, privacy, tags_json, updated_at
    FROM entries
    WHERE space = 'main' AND lifecycle IN ('active', 'archived')
    ORDER BY COALESCE(event_at, '') ASC, updated_at ASC, id ASC
  `).all().filter((r) => rowAuthorizedForAccess(r, accessOpts));

  const belongsToScope = (row) => {
    if (seedIds.has(row.id)) return true;
    if (!projectId) return false;
    try {
      const mems = JSON.parse(row.memberships_json || '[]');
      return mems.some((m) => String(m?.id ?? m ?? '') === projectId);
    } catch {
      return false;
    }
  };

  const scopedEntries = allEntries.filter(belongsToScope);
  const scopedIds = new Set(scopedEntries.map((r) => r.id));

  // Load supersedes / contradicts relations from graph_edges touching scoped entries
  let relRows = [];
  try {
    relRows = indexDb.prepare("SELECT from_id AS source_id, to_id AS target_id, rel_type AS type, reason FROM graph_edges WHERE space = 'main' AND rel_type IN ('supersedes', 'contradicts', 'refutes')").all();
  } catch {}
  const relByTargetOrSource = new Map();
  for (const rel of relRows) {
    if (!scopedIds.has(rel.source_id) && !scopedIds.has(rel.target_id)) continue;
    for (const id of [rel.source_id, rel.target_id]) {
      if (!relByTargetOrSource.has(id)) relByTargetOrSource.set(id, []);
      relByTargetOrSource.get(id).push(rel);
    }
  }

  // Load observation revocations & refutations touching scoped entries
  let obsRows = [];
  try {
    obsRows = indexDb.prepare("SELECT event_id, id, version, claim_id, verdict, evidence, observed_at, is_leaf FROM observation_events WHERE is_leaf = 1 AND verdict IN ('revoked', 'refutes', 'outdated')").all();
  } catch {}
  const scopedObs = obsRows.filter((o) => {
    if (!scopedIds.has(o.id)) return false;
    if (!accessOpts?.profile) return true;
    return isEntryAuthorizedForProfile(accessOpts.profile, { text: String(o.evidence ?? ''), privacy: 'framework' }, accessOpts);
  });
  const obsByEntryId = new Map();
  for (const o of scopedObs) {
    if (!obsByEntryId.has(o.id)) obsByEntryId.set(o.id, []);
    obsByEntryId.get(o.id).push(o);
  }

  // Load pending escalations / open reviews touching scoped entries
  let pendingEscalations = [];
  try {
    const revRows = indexDb.prepare("SELECT review_id, id, flag_type, status, evidence, claim_id, created_at FROM review_cases WHERE status IN ('open', 'pending_final', 'awaiting_user')").all();
    pendingEscalations = revRows
      .filter((r) => scopedIds.has(r.id))
      .filter((r) => !accessOpts?.profile || isEntryAuthorizedForProfile(accessOpts.profile, { text: String(r.evidence ?? ''), privacy: 'framework' }, accessOpts))
      .map((r) => ({
      reviewId: r.review_id,
      entryId: r.id,
      flagType: r.flag_type,
      status: r.status,
      evidence: r.evidence,
      claimId: r.claim_id || '',
    }));
  } catch {}

  const projectCardRow = projectId
    ? scopedEntries.find((r) => r.id === projectId && r.publication === 'published' && r.lifecycle === 'active') ?? null
    : null;

  const concurrentById = new Map();
  const sinceCandidates = [];

  for (const r of scopedEntries) {
    if (projectCardRow && r.id === projectCardRow.id && r.publication === 'published') continue;
    const evDate = normDate(r.event_at);
    const rels = relByTargetOrSource.get(r.id) ?? [];
    const obs = obsByEntryId.get(r.id) ?? [];
    const isRevoked = obs.some((o) => o.verdict === 'revoked');
    const isRefuted = obs.some((o) => o.verdict === 'refutes' || o.verdict === 'outdated');
    const hasSupersedeOrContra = rels.length > 0;
    const isDecisionOrFailure = r.mem_type === 'decision' || r.outcome === 'failure' || Boolean(r.falsified_reason);

    const isLater = !anchorDate || !evDate || evDate > anchorDate;
    const isSameDay = Boolean(anchorDate && evDate && evDate === anchorDate);

    if (isSameDay) {
      const prev = concurrentById.get(r.id);
      const isPub = r.publication === 'published';
      const prevIsPub = prev?.publication === 'published';
      if (!prev || (isPub && !prevIsPub) || (isPub === prevIsPub && (r.updated_at ?? 0) > (prev.updatedAt ?? 0))) {
        concurrentById.set(r.id, {
          id: r.id,
          version: r.version,
          title: r.title,
          eventAt: evDate,
          memType: r.mem_type,
          outcome: r.outcome,
          publication: r.publication,
          updatedAt: r.updated_at ?? 0,
        });
      }
    }

    if (isLater || isRevoked || isRefuted || hasSupersedeOrContra) {
      let tier = 3; // regular chronological node
      let priorityReason = 'chronological';
      if (isRevoked) {
        tier = 1;
        priorityReason = 'revocation';
      } else if (hasSupersedeOrContra) {
        tier = 1;
        priorityReason = rels[0].type;
      } else if (isDecisionOrFailure) {
        tier = 1;
        priorityReason = r.outcome === 'failure' ? 'failure_turning_point' : 'decision_change';
      } else if (isRefuted) {
        tier = 2;
        priorityReason = 'counterexample';
      }
      sinceCandidates.push({
        id: r.id,
        version: r.version,
        title: r.title,
        eventAt: evDate,
        memType: r.mem_type,
        outcome: r.outcome,
        lifecycle: r.lifecycle,
        tier,
        priorityReason,
        updatedAt: r.updated_at ?? 0,
        revoked: isRevoked,
        refuted: isRefuted,
        relations: rels.map((rl) => ({ type: rl.type, sourceId: rl.source_id, targetId: rl.target_id, reason: rl.reason })),
      });
    }
  }

  // Also include standalone revocation events dated >= anchorDate (even if entry eventAt <= anchorDate!)
  const existingSinceIds = new Set(sinceCandidates.map((c) => c.id));
  for (const o of scopedObs) {
    const obsDate = o.observed_at ? new Date(o.observed_at).toISOString().slice(0, 10) : null;
    if (existingSinceIds.has(o.id)) continue;
    if (!anchorDate || !obsDate || obsDate >= anchorDate) {
      sinceCandidates.push({
        id: o.id,
        version: o.version,
        title: `${o.verdict}: ${o.evidence || o.id}`,
        eventAt: obsDate,
        memType: 'observation',
        outcome: o.verdict,
        lifecycle: 'active',
        tier: o.verdict === 'revoked' ? 1 : 2,
        priorityReason: o.verdict,
        updatedAt: o.observed_at ?? 0,
        revoked: o.verdict === 'revoked',
        refuted: o.verdict === 'refutes',
        relations: [],
      });
    }
  }

  // Deduplicate by id (keep highest priority / lowest tier)
  const deduped = new Map();
  for (const c of sinceCandidates) {
    const prev = deduped.get(c.id);
    if (!prev || c.tier < prev.tier || (c.tier === prev.tier && String(c.eventAt || '') > String(prev.eventAt || ''))) {
      deduped.set(c.id, c);
    }
  }
  const allCandidates = [...deduped.values()];

  // Mark latest effective decision as Tier 1 so it is ALWAYS kept
  const latestDecision = [...allCandidates]
    .filter((c) => c.memType === 'decision' && c.lifecycle === 'active' && !c.revoked)
    .sort((a, b) => String(b.eventAt || '').localeCompare(String(a.eventAt || '')) || b.updatedAt - a.updatedAt)[0];
  if (latestDecision) {
    latestDecision.tier = 0;
    latestDecision.priorityReason = 'latest_effective_decision';
  }

  // Prioritize Tier 0 -> 1 -> 2 -> 3, breaking ties newest-first for critical changes BEFORE filling budget
  const ranked = [...allCandidates].sort((a, b) =>
    a.tier - b.tier ||
    String(b.eventAt || '').localeCompare(String(a.eventAt || '')) ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id),
  );
  const selected = ranked.slice(0, safeBudget);
  const omitted = ranked.slice(safeBudget);

  // Display selected in chronological order
  selected.sort((a, b) => String(a.eventAt || '').localeCompare(String(b.eventAt || '')) || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));

  const truncatedIntervals = [];
  if (omitted.length > 0) {
    const dates = omitted.map((o) => o.eventAt).filter(Boolean).sort();
    truncatedIntervals.push({
      fromDate: dates[0] ?? null,
      toDate: dates[dates.length - 1] ?? null,
      omittedCount: omitted.length,
    });
  }
  const continuationRefs = omitted.map((o) => ({
    space: 'main',
    id: o.id,
    version: o.version,
    eventAt: o.eventAt,
    priorityReason: o.priorityReason,
  }));

  const effectiveEntries = scopedEntries
    .filter((r) => r.publication === 'published' && r.lifecycle === 'active' && !r.historical)
    .filter((r) => !(obsByEntryId.get(r.id) ?? []).some((o) => o.verdict === 'revoked'))
    .map((r) => ({ id: r.id, version: r.version, title: r.title, eventAt: normDate(r.event_at), memType: r.mem_type }));

  const concurrentEntries = [...concurrentById.values()].map(({ publication: _pub, updatedAt: _u, ...rest }) => rest);

  // Deduplicate openQuestions by canonical active entry (published preferred over candidate) + question text
  const canonicalActiveById = new Map();
  for (const r of scopedEntries) {
    if (r.lifecycle !== 'active') continue;
    const prev = canonicalActiveById.get(r.id);
    if (!prev || (r.publication === 'published' && prev.publication !== 'published') || (r.publication === prev.publication && (r.updated_at ?? 0) > (prev.updated_at ?? 0))) {
      canonicalActiveById.set(r.id, r);
    }
  }
  const openQuestions = [];
  const seenOpenQuestions = new Set();
  for (const r of canonicalActiveById.values()) {
    try {
      const oq = JSON.parse(r.open_questions_json || '[]');
      for (const q of oq) {
        const key = `${r.id}\0${q}`;
        if (q && !seenOpenQuestions.has(key)) {
          seenOpenQuestions.add(key);
          openQuestions.push({ entryId: r.id, question: q });
        }
      }
    } catch {}
  }

  const activated = Boolean(
    !anchorDate ||
    allCandidates.length > 0 ||
    scopedObs.length > 0 ||
    pendingEscalations.length > 0,
  );

  return {
    activated,
    anchorDate,
    then: {
      eventAt: anchorDate,
      targetCorpusId: targetCorpus?.id ?? targetCorpus?.corpusId ?? null,
      concurrentEntries,
    },
    since: {
      events: selected,
      totalCandidates: allCandidates.length,
      truncatedIntervals,
      continuationRefs,
    },
    now: {
      projectCard: projectCardRow ? {
        id: projectCardRow.id,
        version: projectCardRow.version,
        title: projectCardRow.title,
        eventAt: normDate(projectCardRow.event_at),
        projectStatus: projectCardRow.project_status,
        currentStage: projectCardRow.current_stage,
        nextStep: projectCardRow.next_step,
        openQuestions: parseTagsJson(projectCardRow.open_questions_json),
      } : null,
      effectiveEntries,
      activeRestrictions: scopedObs.map((o) => ({
        eventId: o.event_id,
        entryId: o.id,
        claimId: o.claim_id || '',
        verdict: o.verdict,
        evidence: o.evidence,
      })),
      pendingEscalations,
      openQuestions,
    },
  };
}

// Select active prelearning sandbox fragments (`pre:*`) scoped strictly by runId BEFORE pagination/limit (v0.16 R2 / T03).
// Never takes a global LIMIT 400 across all runs before matching!
export function selectPreknowledgePacks(indexDb, corpusIds = [], { runId = null, sourceVersions = null, projectId = null, limit = 40, offset = 0, profile = null, policy = null, recipient = 'learner' } = {}) {
  if (!indexDb || !Array.isArray(corpusIds) || corpusIds.length === 0) return [];
  const wanted = new Set(corpusIds.filter(Boolean));
  if (wanted.size === 0) return [];
  const accessOpts = profile ? { profile, policy, recipient } : null;

  const targetSpace = runId ? (String(runId).startsWith('pre:') ? String(runId) : `pre:${runId}`) : null;
  const rows = targetSpace
    ? indexDb.prepare(`
        SELECT space, id, version, zone, title, event_at, privacy, tags_json, basis_json, memberships_json
        FROM entries
        WHERE space = ? AND publication = 'preknowledge' AND lifecycle = 'active'
        ORDER BY COALESCE(event_at, '') DESC, updated_at DESC
      `).all(targetSpace)
    : indexDb.prepare(`
        SELECT space, id, version, zone, title, event_at, privacy, tags_json, basis_json, memberships_json
        FROM entries
        WHERE space LIKE 'pre:%' AND publication = 'preknowledge' AND lifecycle = 'active'
        ORDER BY COALESCE(event_at, '') DESC, updated_at DESC
      `).all();

  const matched = [];
  const horizonSummaries = [];
  for (const r of rows) {
    if (!rowAuthorizedForAccess(r, accessOpts)) continue;
    let basis = [];
    let memberships = [];
    try { basis = JSON.parse(r.basis_json || '[]'); } catch {}
    try { memberships = JSON.parse(r.memberships_json || '[]'); } catch {}
    const hits = basis.filter((b) => {
      if (b?.space !== 'corpus' || !wanted.has(b?.id)) return false;
      if (sourceVersions && Object.hasOwn(sourceVersions, b.id)) {
        if (!b.version || b.version !== sourceVersions[b.id]) return false;
      }
      return true;
    });
    const entryObj = {
      space: r.space,
      id: r.id,
      version: r.version,
      zone: r.zone ?? 'knowledge',
      title: r.title,
      eventAt: r.event_at ?? null,
      privacy: r.privacy ?? 'private',
      tags: parseTagsJson(r.tags_json),
      basisCount: basis.length,
      basis,
    };
    if (hits.length > 0) {
      matched.push(entryObj);
    } else if (projectId && memberships.some((m) => (m?.id ?? m) === projectId)) {
      horizonSummaries.push({
        space: r.space,
        id: r.id,
        title: r.title,
        eventAt: r.event_at ?? null,
        basisCount: basis.length,
        isHorizonSummary: true,
      });
    }
  }

  const page = matched.slice(Math.max(0, offset), Math.max(0, offset) + limit);
  Object.defineProperty(page, 'matchedFragments', { value: page, enumerable: false });
  Object.defineProperty(page, 'horizonSummaries', { value: horizonSummaries.slice(0, limit), enumerable: false });
  Object.defineProperty(page, 'totalMatched', { value: matched.length, enumerable: false });
  return page;
}

// Build compact domain-grouped Knowledge Base outline so Stage-1 Learner evolves/revises existing topics instead of fragmenting
export function buildDomainKnowledgeOutline(indexDb, { limit = 160, profile = null, policy = null, recipient = 'learner' } = {}) {
  if (!indexDb) return {};
  const rows = indexDb.prepare(`
    SELECT id, knowledge_kind, title, event_at, privacy, tags_json, memberships_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      AND form = 'memory' AND zone = 'knowledge'
    ORDER BY updated_at DESC, id ASC
    LIMIT ?
  `).all(limit);
  const accessOpts = profile ? { profile, policy, recipient } : null;
  const byDomain = {};
  for (const r of rows) {
    if (!rowAuthorizedForAccess(r, accessOpts)) continue;
    let mems = [];
    try { mems = JSON.parse(r.memberships_json || '[]'); } catch {}
    const domainIds = mems
      .map((m) => String(m?.id ?? m ?? ''))
      .filter((id) => id.startsWith('domain-'));
    const bucket = domainIds[0] || 'domain-unassigned';
    if (!byDomain[bucket]) byDomain[bucket] = [];
    byDomain[bucket].push({
      id: r.id,
      k: r.knowledge_kind ?? null,
      t: r.title,
      d: r.event_at ?? null,
    });
  }
  return byDomain;
}

// Select peer comparison entries with guaranteed per-target slots for exact old versions & active counterexamples
export function selectPeersWithCounterexampleSlots(indexDb, targets, { limit = 10, budgetTokens = 1200, profile = null, policy = null, recipient = 'learner' } = {}) {
  const selected = new Map();
  let usedTokens = 0;
  const incompleteTargets = [];
  const accessOpts = profile ? { profile, policy, recipient } : null;

  const tryAdd = (row, reason) => {
    if (!rowAuthorizedForAccess(row, accessOpts)) return false;
    // G6: Deduplicate by `${space}:${id}` (prefer published, flag hasPendingCandidate instead of emitting duplicate peer!)
    const key = `${row.space}:${row.id}`;
    if (selected.has(key)) {
      const existing = selected.get(key);
      if (row.publication === 'candidate' && existing.publication === 'published') {
        existing.hasPendingCandidate = true;
      } else if (row.publication === 'published' && existing.publication === 'candidate') {
        selected.set(key, {
          ...existing,
          version: row.version,
          publication: 'published',
          title: row.title,
          purpose: row.purpose,
          eventAt: row.event_at ?? null,
          privacy: row.privacy ?? 'private',
          tags: parseTagsJson(row.tags_json),
          reason,
          hasPendingCandidate: true,
        });
      }
      return true;
    }
    const est = estimateTokens(`${row.title} ${row.purpose} ${(row.body ?? '').slice(0, 260)}`);
    if (selected.size >= limit || usedTokens + est > budgetTokens) {
      return false;
    }
    usedTokens += est;
    selected.set(key, {
      space: row.space,
      id: row.id,
      version: row.version,
      publication: row.publication,
      title: row.title,
      purpose: row.purpose,
      eventAt: row.event_at ?? null,
      privacy: row.privacy ?? 'private',
      tags: parseTagsJson(row.tags_json),
      reason,
    });
    return true;
  };

  // Pass 1: Guaranteed slots for EVERY target's exact old version + active counterexample/review items
  for (const t of targets) {
    let targetCovered = true;
    if (t.targetEntryId) {
      const exactRow = indexDb
        .prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
        .get(t.targetEntryId);
      if (exactRow && !tryAdd(exactRow, 'exact_target_version')) {
        targetCovered = false;
      }
      const negs = indexDb
        .prepare("SELECT * FROM observation_events WHERE id = ? AND is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')")
        .all(t.targetEntryId);
      const reviews = indexDb
        .prepare("SELECT * FROM review_cases WHERE id = ? AND status = 'open'")
        .all(t.targetEntryId);
      if ((negs.length > 0 || reviews.length > 0) && exactRow) {
        const entry = selected.get(`${exactRow.space}:${exactRow.id}`);
        if (entry) {
          entry.activeCounterexamples = negs.map((n) => ({ eventId: n.event_id, verdict: n.verdict, claimId: n.claim_id, evidence: n.evidence }));
          entry.openReviews = reviews.map((r) => ({ reviewId: r.review_id, flagType: r.flag_type, evidence: r.evidence }));
        }
      }
    }
    if (!targetCovered) {
      incompleteTargets.push(t.id ?? t.ref);
    }
  }

  // Pass 2: Fill remaining budget with related controversial/active project entries
  const controversial = indexDb.prepare(`
    SELECT DISTINCT e.* FROM entries e
    JOIN observation_events o ON o.id = e.id AND o.is_leaf = 1 AND o.is_resolved = 0 AND o.verdict IN ('refutes', 'rolled_back', 'revoked')
    WHERE e.space = 'main' AND e.lifecycle = 'active' AND e.publication = 'published'
    LIMIT 10
  `).all();
  for (const r of controversial) {
    tryAdd(r, 'active_counterexample_peer');
  }

  // Pass 3: Fill remaining budget with active entries belonging to targets' canonical targetProjectId / projectKey(s),
  // reserving up to 4 slots for linked/recent zone='knowledge' peers so Learner can revise instead of fragmenting
  const projectKeys = new Set(
    targets
      .flatMap((t) => [t.targetProjectId, t.projectKey])
      .filter((k) => k && k !== 'unassigned'),
  );
  const overflowProjectPeers = [];
  if (projectKeys.size > 0 && selected.size < limit) {
    const projectCap = Math.max(4, limit - 4);
    const activeRows = indexDb.prepare(`
      SELECT * FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND form = 'memory'
      ORDER BY publication = 'published' DESC, updated_at DESC
      LIMIT 120
    `).all();
    for (const r of activeRows) {
      let memberships = [];
      let projectIds = [];
      try { memberships = JSON.parse(r.memberships_json || '[]'); } catch {}
      try { projectIds = JSON.parse(r.project_ids_json || '[]'); } catch {}
      const matchesProject =
        projectKeys.has(r.id) ||
        projectIds.some((pid) => projectKeys.has(pid)) ||
        memberships.some((m) => projectKeys.has(m.id ?? m));
      if (matchesProject) {
        if (selected.size < projectCap) {
          tryAdd(r, 'same_project_peer');
        } else {
          overflowProjectPeers.push(r);
        }
      }
    }
  }

  if (projectKeys.size > 0 && selected.size < limit) {
    const pArr = [...projectKeys];
    const placeholders = pArr.map(() => '?').join(', ');
    const linkedKnowledge = indexDb.prepare(`
      SELECT DISTINCT e.* FROM entries e
      JOIN graph_edges g ON g.space = e.space AND g.from_id = e.id AND g.from_version = e.version
      WHERE e.space = 'main' AND e.lifecycle = 'active' AND e.form = 'memory' AND e.zone = 'knowledge'
        AND g.rel_type IN ('applicable_to', 'related_to', 'extends')
        AND g.to_id IN (${placeholders})
      ORDER BY e.publication = 'published' DESC, e.updated_at DESC
      LIMIT 12
    `).all(...pArr);
    for (const r of linkedKnowledge) {
      if (selected.size >= limit) break;
      tryAdd(r, 'same_project_knowledge_peer');
    }
  }

  if (selected.size < limit) {
    const recentKnowledge = indexDb.prepare(`
      SELECT * FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND form = 'memory' AND zone = 'knowledge'
      ORDER BY updated_at DESC, id ASC
      LIMIT 6
    `).all();
    let addedRecent = 0;
    for (const r of recentKnowledge) {
      if (selected.size >= limit || addedRecent >= 3) break;
      const before = selected.size;
      tryAdd(r, 'recent_knowledge_peer');
      if (selected.size > before) addedRecent += 1;
    }
  }

  for (const r of overflowProjectPeers) {
    if (selected.size >= limit) break;
    tryAdd(r, 'same_project_peer');
  }

  return {
    peers: [...selected.values()],
    usedTokens,
    comparisonIncomplete: incompleteTargets.length > 0,
    incompleteTargets,
  };
}

// Reassemble multi-frame `result_part` envelopes across all 6 modes (including consolidation)
export class ResultPartAssembler {
  constructor() {
    this.frames = new Map(); // partGroupId -> { totalParts, parts: Map<index, string> }
  }

  pushFrame({ partGroupId, partIndex, totalParts, chunk }) {
    if (!this.frames.has(partGroupId)) {
      this.frames.set(partGroupId, { totalParts, parts: new Map() });
    }
    const g = this.frames.get(partGroupId);
    g.parts.set(partIndex, chunk);
    if (g.parts.size < g.totalParts) {
      return { complete: false, received: g.parts.size, total: g.totalParts };
    }
    let assembled = '';
    for (let i = 0; i < g.totalParts; i++) {
      if (!g.parts.has(i)) return { complete: false, received: g.parts.size, total: g.totalParts };
      assembled += g.parts.get(i);
    }
    this.frames.delete(partGroupId);
    return { complete: true, payload: JSON.parse(assembled) };
  }
}

export class LearningUnitRunner {
  constructor({ root, stateDb, indexDb, host, runtimeDir } = {}) {
    this.root = root;
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.host = host;
    this.runtimeDir = runtimeDir;
    this.sessionMgr = new TaskSessionManager(stateDb);
    this.committer = new GovernanceCommitter({ root, stateDb, indexDb, host, runtimeDir });
  }

  createUnit({
    convId,
    segId,
    taskId,
    runId = null,
    mode = 'formal_learning',
    writeSpace = 'main',
    includeMemoryContext = true,
    lockedTargets = [], // [{ space, id, version, text, userMessages?, targetEntryId?, sessionWindow? }]
    refPrefix = null,
    reuseUnsettled = true,
    profile = null,
    policy = null,
    now = Date.now(),
  }) {
    let effectiveRunId = runId ?? null;
    if (!effectiveRunId && taskId && this.stateDb) {
      try {
        effectiveRunId = this.stateDb.prepare('SELECT run_id FROM learning_tasks WHERE task_id = ?').get(taskId)?.run_id ?? null;
      } catch {}
    }
    const unitKey = sha256Canonical({
      taskId: taskId ?? '',
      mode,
      writeSpace,
      includeMemoryContext: Boolean(includeMemoryContext),
      targets: lockedTargets
        .map((t) => [t.space ?? 'corpus', t.id, t.version ?? ''])
        .sort((a, b) => a[1].localeCompare(b[1]) || a[2].localeCompare(b[2])),
    });

    // Deterministic crash/timeout recovery (P0 #4): reuse existing unsettled unit for same (taskId, targets, mode)
    let reusedRow = null;
    if (reuseUnsettled && taskId) {
      const candidates = this.stateDb
        .prepare('SELECT * FROM learning_units WHERE task_id = ? AND settled = 0 ORDER BY updated_at DESC')
        .all(taskId);
      for (const cand of candidates) {
        try {
          const st = JSON.parse(cand.state_json || '{}');
          if (st.unitKey === unitKey) {
            reusedRow = { row: cand, state: st };
            break;
          }
        } catch {}
      }
    }

    const unitId = reusedRow ? reusedRow.row.unit_id : `unit-${sha256Canonical([unitKey]).slice(0, 14)}`;
    const unitTaskId = reusedRow
      ? reusedRow.state.unitTaskId
      : (includeMemoryContext ? `${taskId}:${unitId}` : `targetOnly:${taskId}:${unitId}`);
    let effectiveRefPrefix = typeof refPrefix === 'string' ? refPrefix.trim() : '';
    if (reusedRow && typeof reusedRow.state.refPrefix === 'string') {
      effectiveRefPrefix = reusedRow.state.refPrefix;
    } else if (refPrefix === null && includeMemoryContext && convId && segId) {
      const prevRow = this.stateDb
        .prepare('SELECT COUNT(*) AS c FROM learning_units WHERE conv_id = ? AND seg_id = ? AND settled = 1')
        .get(convId, segId);
      const prevCount = Number(prevRow?.c ?? 0);
      if (prevCount > 0) {
        effectiveRefPrefix = `U${prevCount + 1}_`;
      }
    }
    this.sessionMgr.ensureTask(unitTaskId, {
      mode: includeMemoryContext ? 'learn' : 'targetOnly',
      refPrefix: effectiveRefPrefix,
    });

    const allowedCorpusIds = includeMemoryContext ? null : new Set(lockedTargets.map((t) => t.id));
    const boundTargets = lockedTargets.map((t) => {
      const hasInlineText = typeof t.text === 'string' && t.text.length > 0;
      const totalCp = Number.isInteger(t.totalCp)
        ? t.totalCp
        : hasInlineText
          ? Array.from(t.text).length
          : null;
      const ref = this.sessionMgr.bindRef(unitTaskId, {
        space: t.space ?? 'corpus',
        id: t.id,
        version: t.version,
        deliveredLevel: 'located',
        bodyTotal: totalCp,
      });
      const substantiveZones = new Set(['self', 'project', 'knowledge', 'idea', 'craft']);
      let targetZone = typeof t.targetZone === 'string' && t.targetZone.trim() ? t.targetZone.trim() : null;
      let classifiedZones = Array.isArray(t.classifiedZones)
        ? t.classifiedZones.map((z) => String(z ?? '').trim()).filter((z) => substantiveZones.has(z))
        : [];
      let domainHints = Array.isArray(t.domainHints)
        ? t.domainHints.map((d) => String(d ?? '').trim()).filter(Boolean)
        : [];
      let targetProjectIds = Array.isArray(t.targetProjectIds)
        ? t.targetProjectIds.map((p) => String(p ?? '').trim()).filter((p) => p && p !== 'unassigned')
        : [];
      if (
        (t.space ?? 'corpus') === 'corpus' &&
        t.id &&
        this.stateDb &&
        ((classifiedZones.length === 0 && !targetZone) || domainHints.length === 0 || targetProjectIds.length === 0)
      ) {
        try {
          const pRow = this.stateDb
            .prepare('SELECT target_zone, zones_json, domain_hints_json, target_project_ids_json FROM corpus_progress WHERE corpus_id = ?')
            .get(t.id);
          if (pRow) {
            if (!targetZone && typeof pRow.target_zone === 'string' && pRow.target_zone.trim()) {
              targetZone = pRow.target_zone.trim();
            }
            if (classifiedZones.length === 0) {
              let parsedZones = [];
              try { parsedZones = JSON.parse(pRow.zones_json || '[]'); } catch {}
              if (Array.isArray(parsedZones) && parsedZones.length > 0) {
                classifiedZones = parsedZones
                  .map((z) => String(z ?? '').trim())
                  .filter((z) => substantiveZones.has(z));
              }
            }
            if (domainHints.length === 0) {
              let parsedHints = [];
              try { parsedHints = JSON.parse(pRow.domain_hints_json || '[]'); } catch {}
              if (Array.isArray(parsedHints)) {
                domainHints = parsedHints.map((d) => String(d ?? '').trim()).filter(Boolean);
              }
            }
            if (targetProjectIds.length === 0) {
              let parsedProjIds = [];
              try { parsedProjIds = JSON.parse(pRow.target_project_ids_json || '[]'); } catch {}
              if (Array.isArray(parsedProjIds)) {
                targetProjectIds = parsedProjIds
                  .map((p) => String(p ?? '').trim())
                  .filter((p) => p && p !== 'unassigned');
              }
            }
          }
        } catch {}
      }
      if (classifiedZones.length === 0 && targetZone && substantiveZones.has(targetZone)) {
        classifiedZones = [targetZone];
      }
      classifiedZones = [...new Set(classifiedZones)];
      domainHints = [...new Set(domainHints)];
      targetProjectIds = [...new Set(targetProjectIds)];
      return {
        ref,
        space: t.space ?? 'corpus',
        id: t.id,
        version: t.version,
        totalCp,
        projectKey: t.projectKey ?? null,
        targetProjectId: t.targetProjectId ?? null,
        targetProjectIds,
        targetEntryId: t.targetEntryId ?? null,
        targetZone,
        classifiedZones,
        domainHints,
        occurredAt: t.occurredAt ?? null,
        privacy: t.privacy ?? null,
        sensitivity: t.sensitivity ?? null,
        tags: Array.isArray(t.tags) ? t.tags : [],
        sessionWindow: t.sessionWindow ?? null,
        text: t.text ?? '',
        userMessages: t.userMessages ?? [],
      };
    });

    // targetOnly (includeMemoryContext === false): ZERO @core, ZERO peer previews, isolated refMap!
    const accessOpts = profile ? { profile, policy, recipient: mode } : {};
    const peerSelection = includeMemoryContext
      ? selectPeersWithCounterexampleSlots(this.indexDb, boundTargets, accessOpts)
      : { peers: [], usedTokens: 0, comparisonIncomplete: false, incompleteTargets: [] };

    const temporalContext = buildTemporalContext(this.indexDb, boundTargets, { now, ...accessOpts });
    const projectTimelines = {};
    const projectTimelineSummary = {};
    const historicalPerspectives = {};
    if (includeMemoryContext && this.indexDb) {
      const pKeys = new Set();
      let hasUnmappedCorpus = false;
      for (const t of boundTargets) {
        const direct = [
          t.targetProjectId,
          ...(Array.isArray(t.targetProjectIds) ? t.targetProjectIds : []),
          t.projectKey,
        ].filter((k) => k && k !== 'unassigned');
        if (direct.length > 0) {
          for (const d of direct) pKeys.add(d);
        } else if (t.space === 'corpus') {
          const recov = recoverMissingProjectAttribution(this.indexDb, this.stateDb, t);
          if (recov.projectId) {
            pKeys.add(recov.projectId);
          } else {
            hasUnmappedCorpus = true;
          }
        }
      }
      const earliestOccurredAt = boundTargets
        .map((t) => (typeof t.occurredAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
        .filter(Boolean)
        .sort()[0] ?? null;
      const isPrelearning = mode === 'prelearning';
      for (const pk of pKeys) {
        const outline = buildProjectTimelineOutline(this.indexDb, pk, {
          anchorDate: temporalContext.anchorDate,
          frontierLimit: isPrelearning ? 6 : 12,
          historicalLimit: isPrelearning ? 6 : 24,
          windowDays: 21,
          limit: isPrelearning ? 12 : 36,
          ...accessOpts,
        });
        if (outline.length > 0) projectTimelines[pk] = outline;
        const summary = buildProjectTimelineSummary(this.indexDb, pk, accessOpts);
        if (summary.totalNodes > 0) projectTimelineSummary[pk] = summary;
        if (!isPrelearning && earliestOccurredAt) {
          try {
            const p3 = buildHistoricalThreePerspectives(this.indexDb, {
              eventAt: earliestOccurredAt,
              projectId: pk,
              budget: 16,
              now,
              ...accessOpts,
            });
            if (p3?.activated) historicalPerspectives[pk] = p3;
          } catch {}
        }
      }
      if (hasUnmappedCorpus && pKeys.size === 0) {
        historicalPerspectives.unassigned = {
          activated: true,
          unmappedAttribution: true,
          guidance: '项目归属未确认：请先结合原会话、来源与关联记忆检索核实；允许保留有适用条件的局部事实，无法确认归属时严禁修改不相关项目的当前项目决定。',
        };
      }
    }

    const domainKnowledgeOutline = (includeMemoryContext && this.indexDb)
      ? buildDomainKnowledgeOutline(this.indexDb, { limit: 160, ...accessOpts })
      : {};

    // Strict runId + sourceVersions preknowledge isolation (Audit #8):
    // Ordinary incremental runs (effectiveRunId == null) NEVER pull stale fragments from old pre:* sandboxes!
    const corpusBound = boundTargets.filter((t) => t.space === 'corpus');
    const sourceVersions = Object.fromEntries(
      corpusBound.filter((t) => t.id && t.version).map((t) => [t.id, t.version]),
    );
    const preknowledgePacks = (includeMemoryContext && this.indexDb && mode === 'formal_learning' && effectiveRunId && corpusBound.length > 0)
      ? selectPreknowledgePacks(
          this.indexDb,
          corpusBound.map((t) => t.id),
          { runId: effectiveRunId, sourceVersions, ...accessOpts },
        )
      : [];

    // Expire stale session_drafts & recall relevant cross-session pending drafts (exact + topicOverlap Top-3)
    let pendingSessionDrafts = [];
    if (this.stateDb) {
      try {
        this.stateDb
          .prepare("UPDATE session_drafts SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?")
          .run(now, now);
      } catch {}
    }
    if (this.stateDb && includeMemoryContext && mode === 'formal_learning') {
      try {
        const allPending = this.stateDb
          .prepare("SELECT * FROM session_drafts WHERE status = 'pending' AND expires_at > ? ORDER BY updated_at DESC LIMIT 100")
          .all(now);
        if (allPending.length > 0) {
          const targetSessionKeys = new Set();
          const targetProjectKeys = new Set();
          for (const t of boundTargets) {
            if (t.targetProjectId && t.targetProjectId !== 'unassigned') targetProjectKeys.add(t.targetProjectId);
            if (t.projectKey && t.projectKey !== 'unassigned') targetProjectKeys.add(t.projectKey);
            if (t.space === 'corpus' && t.id && this.indexDb) {
              try {
                const cRec = this.indexDb.prepare('SELECT platform, session_id FROM corpus_records WHERE corpus_id = ? LIMIT 1').get(t.id);
                if (cRec?.platform && cRec?.session_id) targetSessionKeys.add(`${cRec.platform}::${cRec.session_id}`);
              } catch {}
            }
          }
          const exactMatches = [];
          const residual = [];
          for (const d of allPending) {
            const dSessKey = d.platform && d.session_id ? `${d.platform}::${d.session_id}` : null;
            const sameSess = Boolean(dSessKey && targetSessionKeys.has(dSessKey));
            const sameProj = Boolean(d.project_key && d.project_key !== 'unassigned' && targetProjectKeys.has(d.project_key));
            if (sameSess || sameProj) {
              exactMatches.push({ row: d, matchReason: sameSess ? 'same_session' : 'same_project' });
            } else {
              residual.push(d);
            }
          }
          const chosen = exactMatches.slice(0, 6);
          if (residual.length > 0) {
            const incomingText = boundTargets.map((t) => `${t.text ?? ''}`).join('\n');
            const incomingTerms = topicTerms(incomingText);
            if (incomingTerms.size > 0) {
              const scored = [];
              for (const d of residual) {
                const dTags = parseTagsJson(d.tags_json);
                const dTerms = topicTerms(`${d.title ?? ''} ${d.summary ?? ''} ${dTags.join(' ')}`);
                const ov = topicOverlap(incomingTerms, dTerms);
                const draftCoverage = ov.shared / Math.max(1, dTerms.size);
                if (ov.shared >= 2 && (draftCoverage >= 0.35 || ov.overlap >= 0.25)) {
                  scored.push({ row: d, score: ov.overlap + ov.shared * 0.05, matchReason: 'cross_session_topic' });
                }
              }
              scored.sort((a, b) => b.score - a.score || (b.row.updated_at ?? 0) - (a.row.updated_at ?? 0));
              for (const s of scored.slice(0, 3)) {
                chosen.push({ row: s.row, matchReason: s.matchReason });
              }
            }
          }
          pendingSessionDrafts = chosen
            .map(({ row: d, matchReason }) => {
              let payload = {};
              try { payload = JSON.parse(d.payload_json || '{}'); } catch {}
              const tags = parseTagsJson(d.tags_json);
              return {
                draftId: d.draft_id,
                platform: d.platform ?? null,
                sessionId: d.session_id ?? null,
                projectKey: d.project_key ?? 'unassigned',
                zone: d.zone ?? 'knowledge',
                targetId: d.target_id ?? null,
                title: d.title,
                summary: d.summary,
                tags,
                payload,
                privacy: payload?.privacy ?? 'private',
                createdAt: d.created_at,
                expiresAt: d.expires_at,
                matchReason,
              };
            })
            .filter((d) => !accessOpts.profile || isEntryAuthorizedForProfile(accessOpts.profile, {
              text: `${d.title ?? ''}\n${d.summary ?? ''}\n${JSON.stringify(d.payload ?? {})}`,
              privacy: d.privacy ?? 'private',
              tags: d.tags ?? [],
            }, accessOpts));
        }
      } catch {}
    }

    const state = {
      unitKey,
      unitTaskId,
      parentTaskId: taskId,
      runId: effectiveRunId,
      refPrefix: effectiveRefPrefix,
      includeMemoryContext,
      allowedCorpusIds: allowedCorpusIds ? [...allowedCorpusIds] : null,
      boundTargets: boundTargets.map((t) => ({ ref: t.ref, space: t.space, id: t.id, version: t.version, totalCp: t.totalCp, targetEntryId: t.targetEntryId, occurredAt: t.occurredAt ?? null })),
      comparisonIncomplete: peerSelection.comparisonIncomplete,
      supplementarySearchDone: reusedRow?.state?.supplementarySearchDone ?? false,
      lastCoverageSum: reusedRow?.state?.lastCoverageSum ?? 0,
      stalls: reusedRow?.state?.stalls ?? 0,
    };

    if (reusedRow) {
      this.stateDb.prepare('UPDATE learning_units SET state_json = ?, updated_at = ? WHERE unit_id = ?')
        .run(JSON.stringify(state), now, unitId);
    } else {
      this.stateDb.prepare(`
        INSERT OR REPLACE INTO learning_units (
          unit_id, conv_id, seg_id, task_id, mode, write_space,
          turns, errors, stalls, state_json, final_plan_json, settled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, NULL, 0, ?)
      `).run(unitId, convId, segId, taskId, mode, writeSpace, JSON.stringify(state), now);
    }

    return {
      unitId,
      unitKey,
      parentTaskId: taskId,
      runId: effectiveRunId,
      reused: Boolean(reusedRow),
      convId,
      segId,
      unitTaskId,
      refPrefix: effectiveRefPrefix,
      mode,
      writeSpace,
      includeMemoryContext,
      boundTargets,
      peers: peerSelection.peers,
      temporalContext,
      projectTimelines,
      projectTimelineSummary,
      historicalPerspectives,
      domainKnowledgeOutline,
      preknowledgePacks,
      pendingSessionDrafts,
      policy: policy ?? null,
      comparisonIncomplete: peerSelection.comparisonIncomplete,
      deliveredTexts: new Map(),
      deliveredUserMessages: [],
      assembler: new ResultPartAssembler(),
    };
  }

  // Enforce targetOnly isolation on every read inside the unit (Spec §4.3.8)
  recordUnitRead(unit, { ref, space, id, version, part = 'body', startCp = 0, endCp, totalCp: explicitTotalCp = null, text = '', userMessages = [] }) {
    if (!unit.includeMemoryContext) {
      const allowed = new Set(unit.boundTargets.map((t) => t.id));
      if (!allowed.has(id)) {
        throw Object.assign(
          new Error(`targetOnly isolation violation: reading '${space}:${id}' outside allowedCorpusIds is forbidden.`),
          { code: 'TARGET_ONLY_SCOPE_VIOLATION' },
        );
      }
    }
    const textCp = Array.from(String(text ?? '')).length;
    const totalCp = Number.isInteger(explicitTotalCp) && explicitTotalCp >= textCp ? explicitTotalCp : textCp;
    const boundRef = ref || this.sessionMgr.bindRef(unit.unitTaskId, { space, id, version, deliveredLevel: 'partial_body', bodyTotal: totalCp });
    const cov = this.sessionMgr.recordDeliveryRange(unit.unitTaskId, boundRef, part, startCp, endCp ?? (startCp + textCp), totalCp);
    unit.deliveredTexts.set(boundRef, (unit.deliveredTexts.get(boundRef) ?? '') + text);
    for (const um of userMessages) {
      unit.deliveredUserMessages.push({ ref: boundRef, text: um.content ?? um.text, turnKind: um.turnKind ?? 'dialogue' });
    }
    return { ref: boundRef, coverage: cov };
  }

  // Check coverage progress across turns -> NEEDS_MATERIAL or COVERAGE_STALLED after 2 zero-progress turns (Spec §4.3.3)
  checkCoverageProgress(unit, { stallTurnLimit = 2 } = {}) {
    const row = this.stateDb.prepare('SELECT state_json, stalls, turns FROM learning_units WHERE unit_id = ?').get(unit.unitId);
    const state = JSON.parse(row.state_json);
    let coveredSum = 0;
    const incomplete = [];
    for (const t of unit.boundTargets) {
      const cov = this.sessionMgr.getRefCoverage(unit.unitTaskId, t.ref, 'body');
      coveredSum += cov.covered;
      if (!cov.complete) incomplete.push(t.ref);
    }
    if (incomplete.length === 0) {
      return { ok: true, complete: true, incomplete: [] };
    }
    const progressed = coveredSum > (state.lastCoverageSum ?? 0);
    const nextStalls = progressed ? 0 : (row.stalls ?? 0) + 1;
    state.lastCoverageSum = coveredSum;
    state.stalls = nextStalls;
    this.stateDb.prepare('UPDATE learning_units SET turns = turns + 1, stalls = ?, state_json = ?, updated_at = ? WHERE unit_id = ?')
      .run(nextStalls, JSON.stringify(state), Date.now(), unit.unitId);

    if (nextStalls >= stallTurnLimit) {
      return { ok: false, code: 'COVERAGE_STALLED', incomplete, stalls: nextStalls };
    }
    return { ok: false, code: 'NEEDS_MATERIAL', incomplete, stalls: nextStalls };
  }

  submitUnitResult(unit, { requestId, submission, modelVersion = null, indexIncomplete = false, budgetExceeded = false, now = Date.now() }) {
    const refsList = this.sessionMgr.listRefs(unit.unitTaskId);
    const deliveredRefs = new Map(refsList.map((r) => [r.shortRef, r]));

    const lockedTargets = unit.boundTargets.map((t) => {
      const cov = this.sessionMgr.getRefCoverage(unit.unitTaskId, t.ref, 'body');
      return { ...t, coveredComplete: cov.complete };
    });

    const res = this.committer.evaluateAndCommit({
      requestId,
      taskId: unit.parentTaskId ?? unit.unitTaskId,
      runId: unit.runId ?? null,
      unitId: unit.unitId ?? null,
      modelVersion,
      txKind: unit.mode,
      submission,
      context: {
        lockedTargets,
        deliveredRefs,
        deliveredSourceTexts: unit.deliveredTexts,
        deliveredUserMessages: unit.deliveredUserMessages,
        comparisonIncomplete: unit.comparisonIncomplete,
        supplementarySearchDone: unit.supplementarySearchDone ?? false,
        indexIncomplete,
        budgetExceeded,
        writeSpace: unit.writeSpace,
        draftTtlHours: unit.policy?.learning?.draftTtlHours ?? 720,
        reviseMaxShrinkRatio: unit.policy?.learning?.reviseMaxShrinkRatio ?? 0.25,
      },
      now,
    });

    if (res.ok) {
      this.stateDb.prepare('UPDATE learning_units SET settled = 1, final_plan_json = ?, updated_at = ? WHERE unit_id = ?')
        .run(JSON.stringify(compactFinalPlanForStorage(res)), now, unit.unitId);
    }
    return res;
  }
}

export function compactFinalPlanForStorage(res) {
  if (!res || typeof res !== 'object') return res;
  if (!res.aliasResult || typeof res.aliasResult !== 'object' || !('doc' in res.aliasResult)) {
    return res;
  }
  return {
    ...res,
    aliasResult: {
      changedCount: res.aliasResult.changedCount ?? 0,
      aliasEpoch: res.aliasResult.aliasEpoch ?? null,
    },
  };
}
