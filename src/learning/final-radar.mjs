// L0 Deterministic Structural Radar, Version-Map Delta, Baseline Seeding & Frozen 5+1 Vault Atlas
// Strictly read-only scans ($0 external API cost). Never mutates Markdown files.
import { estimateTokens, sha256Text } from '../core/constants.mjs';
import { isEntryAuthorizedForProfile } from '../core/data-access.mjs';

export function filterStaleFlagsForProfile(staleFlags = [], { authorizedIdSet = null, profile = null, policy = null, recipient = 'final_learning' } = {}) {
  const list = Array.isArray(staleFlags) ? staleFlags : [];
  if (!profile) return list;
  return list.filter((f) => {
    if (!f?.entryId) return false;
    if (authorizedIdSet && !authorizedIdSet.has(f.entryId)) return false;
    const tags = Array.isArray(f.tags) ? f.tags : [];
    const entryOk = isEntryAuthorizedForProfile(profile, {
      text: f.title ?? '',
      privacy: f.privacy ?? 'private',
      tags,
    }, { policy, recipient });
    if (!entryOk) return false;
    return isEntryAuthorizedForProfile(profile, {
      text: `${f.title ?? ''}\n${f.latestDetail ?? ''}`,
      privacy: f.privacy ?? policy?.privacy?.defaultCorpusPrivacy ?? 'private',
      tags,
    }, { policy, recipient });
  });
}
import {
  computeDistillationFingerprint,
  DISTILLATION_SCHEMA_VERSION,
  entryMatchesFinalScope,
  saveDistillationFingerprint,
} from '../governance/evidence-lineage.mjs';

export const FINAL_ATLAS_BASELINE_KEY = 'final_atlas_baseline:v2';

const ZONE_ORDER = Object.freeze({
  self: 0,
  project: 1,
  knowledge: 2,
  idea: 3,
  craft: 4,
});

function parseJson(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

const GENERIC_PARAM_KEYS = new Set([
  'n', 'm', 'k', 'd', 'p', 'q', 'r', 'i', 'j', 't', 'x', 'y', 'z', 'a', 'b', 'c',
  'id', 'mode', 'type', 'status', 'version', 'step', 'iter', 'idx',
]);

function membershipIdsOf(row) {
  const mems = parseJson(row?.memberships_json, []);
  if (!Array.isArray(mems)) return [];
  return mems.map((m) => String(m?.id ?? m ?? '')).filter(Boolean);
}

function tokenizeForOverlap(text) {
  const s = String(text ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  if (!s) return new Set();
  const out = new Set();
  for (const tok of s.split(/\s+/)) {
    if (!tok) continue;
    if (/^[\u4e00-\u9fff]+$/.test(tok)) {
      if (tok.length <= 2) {
        out.add(tok);
      } else {
        for (let i = 0; i <= tok.length - 2; i++) out.add(tok.slice(i, i + 2));
      }
    } else if (tok.length >= 2) {
      out.add(tok);
    }
  }
  return out;
}

function jaccardSet(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function collectActiveEntryVersionsMap(indexDb) {
  if (!indexDb) return {};
  const rows = indexDb.prepare(`
    SELECT id, version
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
    ORDER BY id ASC
  `).all();
  const out = {};
  for (const r of rows) {
    if (r?.id) out[r.id] = String(r.version ?? '');
  }
  return out;
}

export function readFinalLearningBaseline(stateDb) {
  if (!stateDb) return null;
  try {
    const row = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(FINAL_ATLAS_BASELINE_KEY);
    const parsed = parseJson(row?.value_json, null);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.entryVersions !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveFinalLearningBaseline(stateDb, { entryVersions, now = Date.now() } = {}) {
  if (!stateDb || stateDb._isReadOnly || !entryVersions || typeof entryVersions !== 'object') return false;
  const payload = {
    schemaVersion: DISTILLATION_SCHEMA_VERSION,
    entryCount: Object.keys(entryVersions).length,
    entryVersions,
    savedAt: now,
  };
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(FINAL_ATLAS_BASELINE_KEY, JSON.stringify(payload), now);
  return true;
}

export function computeVersionDelta(currentVersions = {}, savedVersions = null) {
  if (!savedVersions || typeof savedVersions !== 'object') {
    const allIds = Object.keys(currentVersions).sort();
    return {
      hasBaseline: false,
      added: allIds,
      modified: [],
      deleted: [],
      changedCount: allIds.length,
    };
  }
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [id, ver] of Object.entries(currentVersions)) {
    if (!Object.hasOwn(savedVersions, id)) added.push(id);
    else if (savedVersions[id] !== ver) modified.push(id);
  }
  for (const id of Object.keys(savedVersions)) {
    if (!Object.hasOwn(currentVersions, id)) deleted.push(id);
  }
  added.sort();
  modified.sort();
  deleted.sort();
  return {
    hasBaseline: true,
    added,
    modified,
    deleted,
    changedCount: added.length + modified.length + deleted.length,
  };
}

export function seedFinalLearningBaseline({ stateDb, indexDb, now = Date.now() } = {}) {
  if (!stateDb || !indexDb) return { ok: false, error: 'DB_REQUIRED' };
  const entryVersions = collectActiveEntryVersionsMap(indexDb);
  saveFinalLearningBaseline(stateDb, { entryVersions, now });

  const allActive = indexDb.prepare(`
    SELECT id, version, form, cognition_kind, knowledge_kind, project_status, memberships_json, tags_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
    ORDER BY id ASC
  `).all();

  let seededDomains = 0;
  for (const d of allActive.filter((e) => e.form === 'cognition' && e.cognition_kind === 'domain')) {
    const scopedVers = {};
    for (const e of allActive) {
      if (entryMatchesFinalScope(e, { scope: d.id, subtask: 'domain_distillation' })) {
        scopedVers[e.id] = String(e.version ?? '');
      }
    }
    const fp = computeDistillationFingerprint(indexDb, {
      scope: d.id,
      subtask: 'domain_distillation',
      policyEpoch: DISTILLATION_SCHEMA_VERSION,
    });
    saveDistillationFingerprint(stateDb, {
      scope: d.id,
      subtask: 'domain_distillation',
      fingerprint: fp,
      entryVersions: scopedVers,
      now,
    });
    seededDomains += 1;
  }

  let seededProjects = 0;
  for (const p of allActive.filter((e) => e.form === 'cognition' && e.cognition_kind === 'project' && !['parked', 'archived', 'done'].includes(e.project_status || 'active'))) {
    const scopedVers = {};
    for (const e of allActive) {
      if (entryMatchesFinalScope(e, { scope: p.id, subtask: 'cross_period_synthesis' })) {
        scopedVers[e.id] = String(e.version ?? '');
      }
    }
    const fp = computeDistillationFingerprint(indexDb, {
      scope: p.id,
      subtask: 'cross_period_synthesis',
      policyEpoch: DISTILLATION_SCHEMA_VERSION,
    });
    saveDistillationFingerprint(stateDb, {
      scope: p.id,
      subtask: 'cross_period_synthesis',
      fingerprint: fp,
      entryVersions: scopedVers,
      now,
    });
    seededProjects += 1;
  }

  return {
    ok: true,
    schemaVersion: DISTILLATION_SCHEMA_VERSION,
    entryCount: Object.keys(entryVersions).length,
    seededDomains,
    seededProjects,
    savedAt: now,
  };
}

export function scanVaultStructuralAnomalies(stateDb, indexDb, { now = Date.now() } = {}) {
  const baseline = readFinalLearningBaseline(stateDb);
  const currentVersions = collectActiveEntryVersionsMap(indexDb);
  const delta = computeVersionDelta(currentVersions, baseline?.entryVersions ?? null);

  if (!indexDb) {
    return {
      hasBaseline: delta.hasBaseline,
      baselineSavedAt: baseline?.savedAt ?? null,
      delta,
      pressureScore: 0,
      belongsToDrift: [],
      semanticOrphans: [],
      duplicateClusters: [],
      staleOpenQuestions: [],
      retirementCandidates: [],
      coverageAudit: {
        totalActivePublished: 0,
        activeCurrentCount: 0,
        retiredHistoricalCount: 0,
        userMaintainedCount: 0,
        parkedProjectEntriesCount: 0,
        openStaleFlagsCount: 0,
        actionableStaleFlagsCount: 0,
        retirementCandidatesCount: 0,
      },
      governanceSignals: {
        pendingFinalCount: 0,
        openReviewCases: [],
        adverseObservations: [],
        waitingDeferredGaps: [],
        pendingCandidates: [],
        activeSessionDrafts: 0,
        highFrictionTelemetry: [],
        staleFlags: [],
      },
      summary: {
        totalActivePublished: 0,
        activeCurrentCount: 0,
        retiredHistoricalCount: 0,
        userMaintainedCount: 0,
        parkedProjectEntriesCount: 0,
        deltaChangedCount: 0,
        belongsToDriftCount: 0,
        semanticOrphansCount: 0,
        duplicateClustersCount: 0,
        staleOpenQuestionsCount: 0,
        pendingFinalCount: 0,
        openReviewCasesCount: 0,
        adverseObservationsCount: 0,
        waitingDeferredGapsCount: 0,
        pendingCandidatesCount: 0,
        activeSessionDrafts: 0,
        highFrictionTelemetryCount: 0,
        openStaleFlagsCount: 0,
        actionableStaleFlagsCount: 0,
        retirementCandidatesCount: 0,
      },
    };
  }

  const entries = indexDb.prepare(`
    SELECT id, version, form, mem_type, cognition_kind, knowledge_kind, zone, project_status,
           title, purpose, body, event_at, updated_at, historical, privacy, user_maintained,
           memberships_json, basis_json, tags_json, aliases_json, parameters_json, open_questions_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
    ORDER BY id ASC
  `).all();

  const entryById = new Map(entries.map((e) => [e.id, e]));
  const inactiveProjectIds = new Set(
    entries
      .filter((e) => e.form === 'cognition' && e.cognition_kind === 'project' && ['parked', 'archived', 'done'].includes(e.project_status || 'active'))
      .map((e) => e.id),
  );
  const activeProjectCardDates = new Map();
  for (const e of entries) {
    if (e.form === 'cognition' && e.cognition_kind === 'project' && !inactiveProjectIds.has(e.id)) {
      const evStr = e.event_at ? String(e.event_at).slice(0, 10) : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(evStr)) {
        const ms = Date.parse(`${evStr}T00:00:00.000Z`);
        if (Number.isFinite(ms)) activeProjectCardDates.set(e.id, { date: evStr, ms });
      }
    }
  }

  let edges = [];
  try {
    edges = indexDb.prepare("SELECT from_id, rel_type, to_id FROM graph_edges WHERE space = 'main'").all();
  } catch {}
  const outEdgesById = new Map();
  const inSemEdgesById = new Map();
  const belongsToDrift = [];

  const memsById = new Map();
  for (const e of entries) {
    memsById.set(e.id, membershipIdsOf(e));
  }

  for (const ed of edges) {
    if (!outEdgesById.has(ed.from_id)) outEdgesById.set(ed.from_id, []);
    outEdgesById.get(ed.from_id).push(ed);
    if (ed.rel_type !== 'belongs_to') {
      if (!inSemEdgesById.has(ed.to_id)) inSemEdgesById.set(ed.to_id, 0);
      inSemEdgesById.set(ed.to_id, inSemEdgesById.get(ed.to_id) + 1);
    } else if (memsById.has(ed.from_id)) {
      const mems = memsById.get(ed.from_id);
      if (!mems.includes(ed.to_id)) {
        belongsToDrift.push({ id: ed.from_id, relationTarget: ed.to_id, memberships: mems });
      }
    }
  }

  // Semantic orphans (memory entries in knowledge/project/idea with 0 non-belongs_to edges)
  const semanticOrphans = [];
  const staleOpenQuestions = [];
  const clusterPool = [];
  const projectActiveNodesByProject = new Map();
  let retiredHistoricalCount = 0;
  let userMaintainedCount = 0;
  let parkedProjectEntriesCount = 0;

  for (const e of entries) {
    if (e.historical) retiredHistoricalCount += 1;
    if (e.user_maintained) userMaintainedCount += 1;
    const mems = memsById.get(e.id) ?? [];
    const belongsToInactiveProject = mems.length > 0 && mems.every((m) => inactiveProjectIds.has(m));
    if (inactiveProjectIds.has(e.id) || belongsToInactiveProject) parkedProjectEntriesCount += 1;
    if (e.zone === 'project' && e.form === 'memory' && !e.historical && !belongsToInactiveProject) {
      for (const mid of mems) {
        if (activeProjectCardDates.has(mid)) {
          if (!projectActiveNodesByProject.has(mid)) projectActiveNodesByProject.set(mid, []);
          projectActiveNodesByProject.get(mid).push(e);
        }
      }
    }
    const outList = outEdgesById.get(e.id) ?? [];
    const outSem = outList.filter((x) => x.rel_type !== 'belongs_to').length;
    const inSem = inSemEdgesById.get(e.id) ?? 0;

    if (e.form === 'memory' && ['knowledge', 'project', 'idea'].includes(e.zone) && !belongsToInactiveProject) {
      if (outSem === 0 && inSem === 0) {
        semanticOrphans.push({
          id: e.id,
          zone: e.zone,
          title: e.title,
          bodyLen: String(e.body ?? '').length,
          eventAt: e.event_at ? String(e.event_at).slice(0, 10) : null,
        });
      }
    }

    const oqs = parseJson(e.open_questions_json, []);
    if (Array.isArray(oqs) && oqs.length > 0 && !inactiveProjectIds.has(e.id) && !belongsToInactiveProject) {
      const refMs = e.event_at && /^\d{4}-\d{2}-\d{2}/.test(String(e.event_at))
        ? Date.parse(`${String(e.event_at).slice(0, 10)}T00:00:00.000Z`)
        : Number(e.updated_at ?? now);
      const ageDays = Number.isFinite(refMs) ? Math.floor((now - refMs) / 86_400_000) : 0;
      if (ageDays >= 21) {
        staleOpenQuestions.push({
          id: e.id,
          zone: e.zone,
          title: e.title,
          openQuestionsCount: oqs.length,
          ageDays,
        });
      }
    }

    if (e.form === 'memory' && !belongsToInactiveProject) {
      const basisIds = new Set(
        parseJson(e.basis_json, [])
          .map((b) => (typeof b === 'string' ? b : (b?.id ? `${b.space || 'corpus'}:${b.id}` : '')))
          .filter(Boolean),
      );
      const paramsObj = parseJson(e.parameters_json, {});
      const paramKeys = new Set(
        paramsObj && typeof paramsObj === 'object' && !Array.isArray(paramsObj)
          ? Object.keys(paramsObj)
              .map((k) => k.toLowerCase().trim())
              .filter((k) => k.length >= 2 && !GENERIC_PARAM_KEYS.has(k))
          : [],
      );
      const aliases = parseJson(e.aliases_json, []);
      const tags = parseJson(e.tags_json, []);
      const titleTokens = tokenizeForOverlap(`${e.title ?? ''} ${Array.isArray(aliases) ? aliases.join(' ') : ''}`);
      const topicTokens = tokenizeForOverlap(`${e.title ?? ''} ${Array.isArray(aliases) ? aliases.join(' ') : ''} ${Array.isArray(tags) ? tags.join(' ') : ''}`);
      clusterPool.push({
        id: e.id,
        zone: e.zone || 'knowledge',
        title: e.title,
        basisIds,
        paramKeys,
        titleTokens,
        topicTokens,
      });
    }
  }

  semanticOrphans.sort((a, b) => b.bodyLen - a.bodyLen || a.id.localeCompare(b.id));
  staleOpenQuestions.sort((a, b) => b.ageDays - a.ageDays || b.openQuestionsCount - a.openQuestionsCount);

  // Project retirement candidates (informational feed for L2 semantic review; never auto-retired by L0)
  const retirementCandidates = [];
  const seenRetirementIds = new Set();
  for (const [projectId, nodes] of projectActiveNodesByProject.entries()) {
    if (nodes.length <= 12) continue;
    const cardDate = activeProjectCardDates.get(projectId);
    if (!cardDate) continue;
    for (const node of nodes) {
      if (seenRetirementIds.has(node.id)) continue;
      const evStr = node.event_at ? String(node.event_at).slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(evStr)) continue;
      const nodeMs = Date.parse(`${evStr}T00:00:00.000Z`);
      if (!Number.isFinite(nodeMs)) continue;
      const ageBehindCardDays = Math.floor((cardDate.ms - nodeMs) / 86_400_000);
      if (ageBehindCardDays >= 14) {
        seenRetirementIds.add(node.id);
        retirementCandidates.push({
          id: node.id,
          projectId,
          title: node.title,
          eventAt: evStr,
          projectCardEventAt: cardDate.date,
          ageBehindCardDays,
          bodyLen: String(node.body ?? '').length,
        });
      }
    }
  }
  retirementCandidates.sort((a, b) => b.ageBehindCardDays - a.ageBehindCardDays || a.eventAt.localeCompare(b.eventAt) || a.id.localeCompare(b.id));
  const cappedRetirementCandidates = retirementCandidates.slice(0, 20);

  // Pairwise duplicate candidate detection within same zone
  const duplicateClusters = [];
  const usedInCluster = new Set();
  const byZone = new Map();
  for (const item of clusterPool) {
    if (!byZone.has(item.zone)) byZone.set(item.zone, []);
    byZone.get(item.zone).push(item);
  }
  for (const [zone, items] of byZone.entries()) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i];
        const b = items[j];
        let sharedBasis = 0;
        if (a.basisIds.size >= 2 && b.basisIds.size >= 2) {
          for (const x of a.basisIds) if (b.basisIds.has(x)) sharedBasis += 1;
        }
        const paramJac = (a.paramKeys.size >= 2 && b.paramKeys.size >= 2) ? jaccardSet(a.paramKeys, b.paramKeys) : 0;
        const titleJac = jaccardSet(a.titleTokens, b.titleTokens);
        const topicJac = jaccardSet(a.topicTokens, b.topicTokens);
        let reason = null;
        let score = 0;
        if ((sharedBasis >= 2 && topicJac >= 0.25) || (sharedBasis >= 3 && topicJac >= 0.15)) {
          reason = 'shared_basis';
          score = Number((0.55 + Math.min(0.25, sharedBasis * 0.08) + Math.min(0.2, topicJac * 0.4)).toFixed(2));
        } else if (titleJac >= 0.45) {
          reason = 'title_overlap';
          score = Number(titleJac.toFixed(2));
        } else if (paramJac >= 0.6 && topicJac >= 0.22) {
          reason = 'param_overlap';
          score = Number((paramJac * 0.7 + topicJac * 0.3).toFixed(2));
        }
        if (reason) {
          const pairKey = `${a.id}|${b.id}`;
          if (!usedInCluster.has(pairKey)) {
            usedInCluster.add(pairKey);
            duplicateClusters.push({ reason, zone, score, entryIds: [a.id, b.id] });
          }
        }
      }
    }
  }
  duplicateClusters.sort((a, b) => b.score - a.score || a.entryIds[0].localeCompare(b.entryIds[0]));

  // Governance signals
  let pendingFinalCount = 0;
  let openReviewCases = [];
  let adverseObservations = [];
  let waitingDeferredGaps = [];
  let pendingCandidates = [];
  let activeSessionDrafts = 0;
  let highFrictionTelemetry = [];
  const pendingReviewEntryIds = new Set();
  const staleFlags = [];

  try {
    const pRows = indexDb.prepare("SELECT id, target_ids_json, status FROM review_cases WHERE status IN ('pending_final', 'awaiting_user')").all();
    for (const r of pRows) {
      if (r.status === 'pending_final') pendingFinalCount += 1;
      if (r.id) pendingReviewEntryIds.add(r.id);
      const tIds = parseJson(r.target_ids_json, []);
      if (Array.isArray(tIds)) {
        for (const tid of tIds) if (tid) pendingReviewEntryIds.add(String(tid));
      }
    }
  } catch {}
  try {
    openReviewCases = indexDb.prepare(
      "SELECT review_id AS reviewId, id, status, flag_type AS flagType FROM review_cases WHERE status IN ('open', 'needs_rematerialize') ORDER BY created_at ASC LIMIT 20",
    ).all();
  } catch {}
  try {
    adverseObservations = indexDb.prepare(
      "SELECT event_id AS eventId, id, verdict, claim_id AS claimId FROM observation_events WHERE is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'revoked') ORDER BY observed_at DESC LIMIT 20",
    ).all();
  } catch {}
  try {
    pendingCandidates = indexDb.prepare(
      "SELECT id, title, zone, privacy, tags_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'candidate' ORDER BY updated_at DESC LIMIT 20",
    ).all();
  } catch {}
  if (stateDb) {
    try {
      waitingDeferredGaps = stateDb.prepare(
        "SELECT gap_key AS gapKey, project_key AS projectKey, related_entry_id AS relatedEntryId, missing_condition AS missingCondition, occurrence_count AS occurrenceCount FROM deferred_gaps WHERE status = 'waiting' ORDER BY updated_at DESC LIMIT 15",
      ).all();
    } catch {}
    try {
      activeSessionDrafts = Number(stateDb.prepare("SELECT COUNT(*) AS c FROM session_drafts WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > ?)").get(now)?.c ?? 0);
    } catch {}
    try {
      highFrictionTelemetry = stateDb.prepare(
        'SELECT entry_id AS id, adopted_refuted_count AS refuted, system_stale_delivery_count AS stale FROM memory_value_telemetry WHERE adopted_refuted_count > 0 OR system_stale_delivery_count > 0 LIMIT 20',
      ).all();
    } catch {}
    try {
      const flagRows = stateDb.prepare(
        "SELECT id, entry_id, detail, task_id, created_at FROM retrieval_feedback WHERE issue = 'stale' AND status = 'open' AND entry_id IS NOT NULL AND entry_id != '' ORDER BY created_at DESC",
      ).all();
      const byEntry = new Map();
      for (const fr of flagRows) {
        const eid = String(fr.entry_id).trim();
        const entryRow = entryById.get(eid);
        if (!entryRow) continue;
        if (!byEntry.has(eid)) {
          byEntry.set(eid, {
            entryId: eid,
            flagIds: [],
            flagSnapshots: [],
            count: 0,
            latestDetail: String(fr.detail ?? ''),
            latestAt: Number(fr.created_at ?? 0),
            zone: entryRow.zone ?? null,
            title: entryRow.title ?? eid,
            userMaintained: Boolean(entryRow.user_maintained),
            privacy: entryRow.privacy ?? 'private',
            tags: parseJson(entryRow.tags_json, []),
            hasPendingReview: pendingReviewEntryIds.has(eid),
          });
        }
        const agg = byEntry.get(eid);
        const detailText = String(fr.detail ?? '');
        const ts = Number(fr.created_at ?? 0);
        agg.flagIds.push(Number(fr.id));
        agg.flagSnapshots.push({
          id: Number(fr.id),
          detail: detailText,
          detailHash: sha256Text(detailText),
          createdAt: ts,
        });
        agg.count += 1;
        if (ts > agg.latestAt) {
          agg.latestAt = ts;
          agg.latestDetail = detailText;
        }
      }
      staleFlags.push(...byEntry.values());
      staleFlags.sort((a, b) => Number(a.hasPendingReview) - Number(b.hasPendingReview) || b.latestAt - a.latestAt || a.entryId.localeCompare(b.entryId));
    } catch {}
  }

  const actionableStaleFlags = staleFlags.filter((f) => !f.hasPendingReview);
  const coverageAudit = {
    totalActivePublished: entries.length,
    activeCurrentCount: Math.max(0, entries.length - retiredHistoricalCount),
    retiredHistoricalCount,
    userMaintainedCount,
    parkedProjectEntriesCount,
    openStaleFlagsCount: staleFlags.length,
    actionableStaleFlagsCount: actionableStaleFlags.length,
    retirementCandidatesCount: cappedRetirementCandidates.length,
  };

  const effChanged = delta.hasBaseline ? delta.changedCount : Math.min(delta.changedCount, 25);
  const pressureScore = Number((
    1.0 * effChanged +
    4.0 * duplicateClusters.length +
    2.0 * Math.min(staleOpenQuestions.length, 15) +
    0.15 * Math.min(semanticOrphans.length, 40) +
    1.0 * Math.min(waitingDeferredGaps.length, 10) +
    5.0 * highFrictionTelemetry.length +
    5.0 * adverseObservations.length +
    3.0 * openReviewCases.length +
    0.15 * Math.min(belongsToDrift.length, 40) +
    6.0 * Math.min(actionableStaleFlags.length, 10) +
    0.5 * Math.min(cappedRetirementCandidates.length, 20)
  ).toFixed(2));

  return {
    hasBaseline: delta.hasBaseline,
    baselineSavedAt: baseline?.savedAt ?? null,
    delta,
    pressureScore,
    belongsToDrift,
    semanticOrphans,
    duplicateClusters: duplicateClusters.slice(0, 15),
    staleOpenQuestions: staleOpenQuestions.slice(0, 20),
    retirementCandidates: cappedRetirementCandidates,
    coverageAudit,
    governanceSignals: {
      pendingFinalCount,
      openReviewCases,
      adverseObservations,
      waitingDeferredGaps,
      pendingCandidates,
      activeSessionDrafts,
      highFrictionTelemetry,
      staleFlags,
    },
    summary: {
      totalActivePublished: entries.length,
      activeCurrentCount: coverageAudit.activeCurrentCount,
      retiredHistoricalCount,
      userMaintainedCount,
      parkedProjectEntriesCount,
      deltaChangedCount: delta.changedCount,
      belongsToDriftCount: belongsToDrift.length,
      semanticOrphansCount: semanticOrphans.length,
      duplicateClustersCount: duplicateClusters.length,
      staleOpenQuestionsCount: staleOpenQuestions.length,
      pendingFinalCount,
      openReviewCasesCount: openReviewCases.length,
      adverseObservationsCount: adverseObservations.length,
      waitingDeferredGapsCount: waitingDeferredGaps.length,
      pendingCandidatesCount: pendingCandidates.length,
      activeSessionDrafts,
      highFrictionTelemetryCount: highFrictionTelemetry.length,
      openStaleFlagsCount: staleFlags.length,
      actionableStaleFlagsCount: actionableStaleFlags.length,
      retirementCandidatesCount: cappedRetirementCandidates.length,
    },
  };
}

export function buildFrozenVaultAtlas(indexDb, { profile = null, policy = null, recipient = 'final_learning', maxEntries = 1000 } = {}) {
  if (!indexDb) {
    return { atlasText: '', entryCount: 0, authorizedIds: [], entryVersions: {}, hierarchicalFallback: false, estimatedTokens: 0 };
  }
  const rows = indexDb.prepare(`
    SELECT id, version, form, mem_type, cognition_kind, knowledge_kind, zone, project_status,
           title, purpose, body, event_at, historical, privacy, user_maintained, memberships_json, tags_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
    ORDER BY id ASC
  `).all();

  const claimStats = new Map();
  try {
    const cRows = indexDb.prepare(`
      SELECT entry_id,
             COUNT(*) AS total,
             SUM(CASE WHEN claim_kind = 'user_intent' THEN 1 ELSE 0 END) AS ui
      FROM entry_claims
      WHERE space = 'main'
      GROUP BY entry_id
    `).all();
    for (const cr of cRows) {
      claimStats.set(cr.entry_id, { total: Number(cr.total ?? 0), ui: Number(cr.ui ?? 0) });
    }
  } catch {}

  const semRelCount = new Map();
  try {
    const rRows = indexDb.prepare(`
      SELECT from_id AS id, COUNT(*) AS c FROM graph_edges WHERE space = 'main' AND rel_type != 'belongs_to' GROUP BY from_id
    `).all();
    for (const rr of rRows) {
      semRelCount.set(rr.id, Number(rr.c ?? 0));
    }
  } catch {}

  const authorized = rows.filter((r) => !profile || isEntryAuthorizedForProfile(profile, {
    text: `${r.title ?? ''}\n${r.purpose ?? ''}`,
    privacy: r.privacy ?? 'private',
    tags: parseJson(r.tags_json, []),
  }, { policy, recipient }));

  authorized.sort((a, b) => {
    const za = ZONE_ORDER[a.zone] ?? 9;
    const zb = ZONE_ORDER[b.zone] ?? 9;
    if (za !== zb) return za - zb;
    const ca = a.form === 'cognition' ? 0 : 1;
    const cb = b.form === 'cognition' ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return String(a.id).localeCompare(String(b.id));
  });

  const entryVersions = {};
  const authorizedIds = [];
  for (const r of authorized) {
    entryVersions[r.id] = String(r.version ?? '');
    authorizedIds.push(r.id);
  }

  const formatLine = (r) => {
    const kind = r.form === 'cognition' ? `cog:${r.cognition_kind || 'core'}` : (r.form === 'skill' ? 'skill' : (r.knowledge_kind || r.mem_type || 'mem'));
    const evDate = r.event_at ? String(r.event_at).slice(0, 10) : '-';
    const mems = membershipIdsOf(r).join(',') || '-';
    const cs = claimStats.get(r.id) ?? { total: 0, ui: 0 };
    const rels = semRelCount.get(r.id) ?? 0;
    const flags = [];
    if (r.user_maintained) flags.push('UM');
    if (r.historical) flags.push('HIST');
    if (r.project_status && r.project_status !== 'active') flags.push(r.project_status);
    const flagStr = flags.length ? ` ${flags.join(',')}` : '';
    const title = String(r.title ?? r.id).replace(/\s+/g, ' ').trim();
    return `- ${r.id} | ${r.zone || '-'}/${kind} | ${evDate} | mem:${mems} | len:${String(r.body ?? '').length} c:${cs.total} ui:${cs.ui} rel:${rels}${flagStr} | ${title}`;
  };

  let hierarchicalFallback = false;
  let lines = [];
  if (authorized.length <= maxEntries) {
    lines = authorized.map(formatLine);
  } else {
    hierarchicalFallback = true;
    const priority = authorized.filter((r) => r.form === 'cognition' || ['self', 'craft', 'idea'].includes(r.zone));
    const rest = authorized.filter((r) => !(r.form === 'cognition' || ['self', 'craft', 'idea'].includes(r.zone)));
    const domainCounts = new Map();
    for (const r of rest) {
      const key = membershipIdsOf(r)[0] || 'unassigned';
      domainCounts.set(key, (domainCounts.get(key) ?? 0) + 1);
    }
    lines.push(`# 分层降级模式（全库 ${authorized.length} 条 > ${maxEntries} 阈值；先列认知卡与 self/craft/idea + 截断明细）`);
    for (const [dk, cnt] of [...domainCounts.entries()].sort()) {
      lines.push(`- [domain-summary] ${dk}: ${cnt} 条`);
    }
    lines.push(...priority.map(formatLine));
    const budgetRest = Math.max(0, maxEntries - priority.length);
    lines.push(...rest.slice(0, budgetRest).map(formatLine));
  }

  const atlasText = lines.join('\n');
  return {
    atlasText,
    entryCount: authorized.length,
    authorizedIds,
    entryVersions,
    hierarchicalFallback,
    estimatedTokens: estimateTokens(atlasText),
  };
}
