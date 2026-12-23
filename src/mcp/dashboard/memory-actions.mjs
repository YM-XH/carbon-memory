import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDeviceId, resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { readTextUtf8, statSafe, writeTextAtomic } from '../../core/fs-atomic.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { appendLedgerEvent, computeEventId } from '../../domain/observations.mjs';
import { rollbackMaintenanceOp } from '../../domain/maintenance-rollback.mjs';
import { readArchivedSkillManifest, updateSkillFrontmatter } from '../../domain/skills.mjs';
import { commitSnapshot, readImmutableArchiveBlob, readManifest } from '../../domain/snapshot-committer.mjs';
import { materializeIndex, refreshAliasIndex } from '../../domain/materializer.mjs';
import { readRetrievalAliases, upsertEntryAliases } from '../../domain/retrieval-aliases.mjs';
import { queryActiveWorkCheckpoints, upsertProjectWorkProgress } from '../../domain/work-progress.mjs';
import { slugifyId, validEntryId } from '../../domain/types.mjs';
import { reapOrphanedRunningTasks } from '../../learning/scheduler.mjs';
import {
  ALLOWED_VERIFICATION_STATES,
  compareRevisions,
  deriveCandidateKind,
  deriveUiType,
  entryToUiSummary,
  getDashCtx,
  loadAliasesMap,
  MEMORY_TYPE_SPECS,
  memoryGroup,
  pageOf,
  parseJsonSafe,
  VERIFICATION_METHODS,
} from './shared.mjs';

function buildActiveGraphData(indexDb, { root, aliasesMap }) {
  const activeRows = indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active'").all();
  const edgesRows = indexDb.prepare("SELECT * FROM graph_edges WHERE space = 'main'").all();
  const negRows = indexDb.prepare("SELECT DISTINCT id, version FROM observation_events WHERE is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')").all();
  const revRows = indexDb.prepare("SELECT * FROM review_cases WHERE status = 'open'").all();

  const byId = new Map();
  for (const r of activeRows) {
    if (!byId.has(r.id)) byId.set(r.id, { published: null, candidate: null, rows: [] });
    const slot = byId.get(r.id);
    slot.rows.push(r);
    if (r.publication === 'published') slot.published = r;
    if (r.publication === 'candidate') slot.candidate = r;
  }

  const counterIds = new Set(negRows.map((n) => n.id));
  const conflictIds = new Set(revRows.filter((r) => r.flag_type === 'version_conflict').map((r) => r.id));
  const flaggedIds = new Set(revRows.map((r) => r.id));
  const topicMembers = new Map();
  const contradictsCount = new Map();

  for (const r of activeRows) {
    const memberships = parseJsonSafe(r.memberships_json, []);
    for (const m of memberships) {
      const mid = m?.id ?? m;
      if (!mid) continue;
      if (!topicMembers.has(mid)) topicMembers.set(mid, new Set());
      topicMembers.get(mid).add(r.id);
    }
  }
  for (const e of edgesRows) {
    if (e.rel_type === 'contradicts') {
      contradictsCount.set(e.from_id, (contradictsCount.get(e.from_id) ?? 0) + 1);
      contradictsCount.set(e.to_id, (contradictsCount.get(e.to_id) ?? 0) + 1);
    }
  }

  return { activeRows, edgesRows, byId, counterIds, conflictIds, flaggedIds, topicMembers, contradictsCount, aliasesMap, root };
}

function queryGraph(indexDb, args = {}, { root, aliasesMap }) {
  const { activeRows, edgesRows, byId, counterIds, conflictIds, flaggedIds, topicMembers, contradictsCount } = buildActiveGraphData(indexDb, { root, aliasesMap });
  const query = String(args.query ?? '').trim().toLowerCase();
  const centerId = args.centerId ? String(args.centerId).trim() : null;
  const depth = Math.max(1, Math.min(2, Number(args.depth) || 1));
  const includeContextTypes = Boolean(args.includeContextTypes);
  const relationType = args.relationType && args.relationType !== 'all' ? args.relationType : null;
  const direction = args.direction || 'both';
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 120));

  const primaryOf = (slot) => slot?.published ?? slot?.candidate ?? null;
  const allEntries = [...byId.entries()].map(([id, slot]) => {
    const p = primaryOf(slot);
    return { id, slot, primary: p, uiType: deriveUiType(p) };
  }).filter((x) => x.primary);

  const coreCognition = allEntries.find((x) => x.primary.form === 'cognition' && x.primary.cognition_kind === 'core')?.primary ?? null;

  // Build normalized edge list (including membership -> belongs_to edges)
  const edgeKeySet = new Set();
  const allEdges = [];
  const addEdge = (from, to, type, reason = '') => {
    if (!from || !to || from === to || !byId.has(from) || !byId.has(to)) return;
    const k = `${from}->${to}:${type}`;
    if (edgeKeySet.has(k)) return;
    edgeKeySet.add(k);
    allEdges.push({ from, to, type, reason });
  };
  for (const e of edgesRows) addEdge(e.from_id, e.to_id, e.rel_type, e.reason || '');
  for (const r of activeRows) {
    for (const m of parseJsonSafe(r.memberships_json, [])) {
      const mid = m?.id ?? m;
      if (mid && byId.has(mid)) addEdge(r.id, mid, 'belongs_to', '');
    }
  }
  // Synthesize read-only 5+1 backbone edges from rootless domain/project/self entries to core
  if (coreCognition) {
    const hasParent = new Set(allEdges.filter((e) => e.type === 'belongs_to').map((e) => e.from));
    for (const x of allEntries) {
      if (x.id === coreCognition.id || hasParent.has(x.id)) continue;
      const p = x.primary;
      const isTopCognition = p.form === 'cognition' && (p.cognition_kind === 'domain' || p.cognition_kind === 'project');
      if (isTopCognition || p.zone === 'self') {
        addEdge(x.id, coreCognition.id, 'belongs_to', '5+1 backbone');
      }
    }
  }

  const globalDegree = new Map();
  for (const e of allEdges) {
    globalDegree.set(e.from, (globalDegree.get(e.from) ?? 0) + 1);
    globalDegree.set(e.to, (globalDegree.get(e.to) ?? 0) + 1);
  }

  const topics = allEntries
    .filter((x) => x.primary.form === 'cognition' && x.primary.cognition_kind === 'project')
    .map((x) => {
      const members = topicMembers.get(x.id) ?? new Set();
      const mList = parseJsonSafe(x.primary.memberships_json, []);
      const domainId = mList[0]?.id ?? null;
      const children = [...members]
        .map((cid) => {
          const p = primaryOf(byId.get(cid));
          if (!p) return null;
          return {
            id: cid,
            version: p.version,
            title: p.title || cid,
            type: deriveUiType(p),
            degree: globalDegree.get(cid) ?? 0,
            hasContradicts: (contradictsCount.get(cid) ?? 0) > 0,
            hasCounterExample: counterIds.has(cid),
          };
        })
        .filter(Boolean)
        .sort((a, b) => Number(b.hasCounterExample || b.hasContradicts) - Number(a.hasCounterExample || a.hasContradicts) || b.degree - a.degree)
        .slice(0, 12);
      const tContra = [...members].reduce((s, cid) => s + ((contradictsCount.get(cid) ?? 0) > 0 || counterIds.has(cid) ? 1 : 0), 0);
      return {
        id: x.id,
        version: x.primary.version,
        cognitionKind: x.primary.cognition_kind,
        title: x.primary.title,
        purpose: x.primary.purpose,
        parentId: domainId,
        domainId,
        childrenCount: members.size,
        contradictsCount: tContra,
        children,
      };
    });

  const topicIdSet = new Set(topics.map((t) => t.id));
  const domains = allEntries
    .filter((x) => x.primary.form === 'cognition' && x.primary.cognition_kind === 'domain')
    .map((x) => {
      const childTopics = topics.filter((t) => t.domainId === x.id);
      const projChildren = allEntries
        .filter((e) => e.primary.form === 'cognition' && e.primary.cognition_kind === 'project' && parseJsonSafe(e.primary.memberships_json, []).some((m) => (m?.id ?? m) === x.id))
        .map((e) => ({ id: e.id, version: e.primary.version, title: e.primary.title }));
      const directCount = topicMembers.get(x.id)?.size ?? 0;
      const nestedCount = childTopics.reduce((s, t) => s + t.childrenCount, 0);
      return {
        id: x.id,
        version: x.primary.version,
        cognitionKind: 'domain',
        title: x.primary.title,
        purpose: x.primary.purpose,
        topicIds: [],
        projects: projChildren,
        childrenCount: Math.max(directCount, nestedCount),
        contradictsCount: childTopics.reduce((s, t) => s + t.contradictsCount, 0),
      };
    });

  // Compute cross-topic links for the Global Topic Architecture SVG
  const entryTopics = new Map();
  for (const r of activeRows) {
    const tIds = [];
    for (const m of parseJsonSafe(r.memberships_json, [])) {
      const mid = m?.id ?? m;
      if (mid && topicIdSet.has(mid)) tIds.push(mid);
    }
    if (topicIdSet.has(r.id)) tIds.push(r.id);
    if (tIds.length) entryTopics.set(r.id, [...new Set(tIds)]);
  }
  const linkAgg = new Map();
  for (const e of allEdges) {
    if (e.type === 'belongs_to') continue;
    const fromT = entryTopics.get(e.from) ?? [];
    const toT = entryTopics.get(e.to) ?? [];
    for (const a of fromT) {
      for (const b of toT) {
        if (a === b) continue;
        const [u, v] = a < b ? [a, b] : [b, a];
        const k = `${u}::${v}`;
        if (!linkAgg.has(k)) linkAgg.set(k, { from: u, to: v, count: 0, contradictsCount: 0 });
        const acc = linkAgg.get(k);
        acc.count++;
        if (e.type === 'contradicts') acc.contradictsCount++;
      }
    }
  }
  const topicLinks = [...linkAgg.values()].sort((a, b) => b.count - a.count).slice(0, 60);

  const matchesFilter = (entry) => {
    const p = entry.primary;
    if (!includeContextTypes && memoryGroup(entry.uiType) !== 'knowledge_network' && p.form !== 'cognition') return false;
    if (args.publication && args.publication !== 'all' && p.publication !== args.publication) return false;
    if (args.verification && args.verification !== 'all' && p.verification !== args.verification) return false;
    if (args.knowledgeKind && args.knowledgeKind !== 'all') {
      const kk = p.knowledge_kind || 'unclassified';
      if (kk !== args.knowledgeKind) return false;
    }
    return true;
  };

  let seedSet = new Set();
  if (centerId && byId.has(centerId)) {
    seedSet.add(centerId);
  } else if (query) {
    for (const e of allEntries) {
      if (!matchesFilter(e)) continue;
      const hay = `${e.id} ${e.primary.title} ${e.primary.purpose} ${(aliasesMap[e.id] ?? []).join(' ')}`.toLowerCase();
      if (hay.includes(query)) seedSet.add(e.id);
    }
  } else {
    for (const e of allEntries) {
      if (matchesFilter(e)) seedSet.add(e.id);
    }
  }

  const cogRankOf = (id) => {
    const p = primaryOf(byId.get(id));
    if (!p || p.form !== 'cognition') return 3;
    if (p.cognition_kind === 'core') return 0;
    if (p.cognition_kind === 'domain') return 1;
    if (p.cognition_kind === 'project') return 2;
    return 3;
  };
  const prioritizedSeeds = [...seedSet].sort((a, b) =>
    cogRankOf(a) - cogRankOf(b)
    || (globalDegree.get(b) ?? 0) - (globalDegree.get(a) ?? 0)
    || a.localeCompare(b),
  );
  const selectedIds = new Set(prioritizedSeeds.slice(0, limit));
  if (centerId && byId.has(centerId)) {
    let frontier = new Set([centerId]);
    for (let d = 0; d < depth && selectedIds.size < limit; d++) {
      const next = new Set();
      for (const e of allEdges) {
        if (relationType && e.type !== relationType) continue;
        if (direction !== 'incoming' && frontier.has(e.from) && !selectedIds.has(e.to)) {
          selectedIds.add(e.to); next.add(e.to);
        }
        if (direction !== 'outgoing' && frontier.has(e.to) && !selectedIds.has(e.from)) {
          selectedIds.add(e.from); next.add(e.from);
        }
        if (selectedIds.size >= limit) break;
      }
      frontier = next;
    }
  }

  const edges = allEdges.filter((e) =>
    selectedIds.has(e.from) && selectedIds.has(e.to) && (!relationType || e.type === relationType),
  );
  const degreeMap = new Map();
  for (const e of edges) {
    degreeMap.set(e.from, (degreeMap.get(e.from) ?? 0) + 1);
    degreeMap.set(e.to, (degreeMap.get(e.to) ?? 0) + 1);
  }

  const nodes = [...selectedIds].map((id) => {
    const slot = byId.get(id);
    const p = primaryOf(slot);
    const uiType = deriveUiType(p);
    const deg = degreeMap.get(id) ?? 0;
    return {
      id,
      title: p.title || id,
      type: uiType,
      typeLabel: MEMORY_TYPE_SPECS[uiType]?.label ?? uiType,
      form: p.form || 'memory',
      cognitionKind: p.cognition_kind ?? null,
      childrenCount: p.form === 'cognition' ? (topicMembers.get(id)?.size ?? 0) : 0,
      contradictsCount: contradictsCount.get(id) ?? 0,
      knowledgeKind: p.knowledge_kind ?? null,
      publication: p.publication,
      verification: p.verification,
      version: p.version,
      publishedVersion: slot.published?.version ?? null,
      candidateVersion: slot.candidate?.version ?? null,
      hasCandidatePeer: Boolean(slot.published && slot.candidate),
      candidateKind: slot.candidate ? deriveCandidateKind(slot.candidate, Boolean(slot.published)) : null,
      hasConflict: conflictIds.has(id),
      hasCounterExample: counterIds.has(id),
      flagged: flaggedIds.has(id),
      supersededBy: null,
      degree: deg,
      isolated: deg === 0,
      isCenter: id === centerId,
      isSeed: seedSet.has(id),
      zone: p.zone ?? (p.cognition_kind === 'core' ? 'self' : (p.cognition_kind === 'project' ? 'project' : 'knowledge')),
      memberships: parseJsonSafe(p.memberships_json, []).map((m) => m?.id ?? m).filter(Boolean),
      timelineModule: p.timeline_module ?? null,
    };
  }).sort((a, b) => Number(b.isCenter) - Number(a.isCenter) || Number(b.isSeed) - Number(a.isSeed) || b.degree - a.degree || a.id.localeCompare(b.id));

  const relationCounts = {};
  for (const e of edges) {
    relationCounts[e.type] = (relationCounts[e.type] ?? 0) + 1;
  }

  const centerPrimary = centerId ? primaryOf(byId.get(centerId)) : null;
  const totalKnowledgeNodes = allEntries.filter((e) => e.uiType === 'knowledge').length;
  const unassignedCount = allEntries.filter((e) => e.primary.form === 'memory' && parseJsonSafe(e.primary.memberships_json, []).length === 0).length;
  const totalMemberships = allEntries.reduce((s, e) => s + parseJsonSafe(e.primary.memberships_json, []).length, 0);

  return {
    nodes,
    edges,
    coreCognition: coreCognition ? { id: coreCognition.id, version: coreCognition.version, title: coreCognition.title } : null,
    domains,
    topics,
    topicLinks,
    unassignedCount,
    totalMemberships,
    centerId,
    isTopicCenter: Boolean(centerPrimary && centerPrimary.form === 'cognition' && centerPrimary.cognition_kind === 'project'),
    isDomainCenter: Boolean(centerPrimary && centerPrimary.form === 'cognition' && centerPrimary.cognition_kind === 'domain'),
    depth,
    includeContextTypes,
    truncated: totalKnowledgeNodes > nodes.filter((n) => n.type === 'knowledge').length && !query && !centerId,
    totalKnowledgeNodes,
    totalEdges: allEdges.length,
    relationCounts,
    diagnostics: {
      danglingCount: 0,
      dangling: [],
      conflictCount: conflictIds.size,
      hierarchyCycles: [],
      dependencyCycles: [],
    },
  };
}

export function handleMemoryAction(name, args, { root, stateDb, indexDb, host, runtimeDir }) {
  const aliasesMap = loadAliasesMap(root, { host, runtimeDir });

  switch (name) {
    case 'ym_dashboard_memories': {
      const activeRows = indexDb.prepare(`
        SELECT * FROM entries
        WHERE space = 'main' AND lifecycle = 'active'
        ORDER BY
          CASE WHEN form = 'cognition' THEN 0 ELSE 1 END ASC,
          CASE WHEN publication = 'published' THEN 0 ELSE 1 END ASC,
          updated_at DESC,
          COALESCE(event_at, '') DESC,
          id ASC
      `).all();
      const negIds = new Set(
        indexDb.prepare("SELECT DISTINCT id FROM observation_events WHERE is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')").all().map((r) => r.id),
      );
      const conflictIds = new Set(
        indexDb.prepare("SELECT DISTINCT id FROM review_cases WHERE status = 'open' AND flag_type = 'version_conflict'").all().map((r) => r.id),
      );
      const flaggedIds = new Set(
        indexDb.prepare("SELECT DISTINCT id FROM review_cases WHERE status = 'open'").all().map((r) => r.id),
      );

      const pubById = new Map();
      const candById = new Map();
      const childrenCountById = new Map();
      for (const r of activeRows) {
        if (r.publication === 'published') pubById.set(r.id, r);
        if (r.publication === 'candidate') candById.set(r.id, r);
        for (const m of parseJsonSafe(r.memberships_json, [])) {
          const mid = m?.id ?? m;
          if (mid) childrenCountById.set(mid, (childrenCountById.get(mid) ?? 0) + 1);
        }
      }

      const availableProjects = activeRows
        .filter((r) => r.publication === 'published' && r.form === 'cognition' && r.cognition_kind === 'project')
        .map((r) => ({
          id: r.id,
          version: r.version,
          title: r.title,
          zone: r.zone || 'project',
          track: r.track || 'research',
          projectStatus: r.project_status || 'active',
          currentStage: r.current_stage || null,
          nextStep: r.next_step || null,
          openQuestions: parseJsonSafe(r.open_questions_json, []),
          eventAt: r.event_at || null,
        }));
      const availableTopics = activeRows
        .filter((r) => r.publication === 'published' && r.form === 'cognition' && ['domain', 'project'].includes(r.cognition_kind))
        .map((r) => ({ id: r.id, version: r.version, kind: r.cognition_kind, cognitionKind: r.cognition_kind, title: r.title, childrenCount: childrenCountById.get(r.id) ?? 0 }));
      const allEdgesList = indexDb.prepare("SELECT from_id, to_id, rel_type FROM graph_edges WHERE space = 'main'").all();
      const relCountMap = new Map();
      const contraAlertIds = new Set();
      for (const e of allEdgesList) {
        relCountMap.set(e.from_id, (relCountMap.get(e.from_id) ?? 0) + 1);
        relCountMap.set(e.to_id, (relCountMap.get(e.to_id) ?? 0) + 1);
        if (e.rel_type === 'contradicts') { contraAlertIds.add(e.from_id); contraAlertIds.add(e.to_id); }
      }
      const coreRow = activeRows.find((r) => r.publication === 'published' && r.form === 'cognition' && r.cognition_kind === 'core') ?? null;

      const query = String(args.query ?? '').trim().toLowerCase();
      const inferRowZone = (r) => r.zone || (r.form === 'skill' || r.mem_type === 'rule' ? 'craft' : r.mem_type === 'idea' ? 'idea' : r.knowledge_kind ? 'knowledge' : (r.cognition_kind === 'project' || r.mem_type === 'experience') ? 'project' : 'knowledge');
      const filtered = activeRows.filter((r) => {
        const uiType = deriveUiType(r);
        const grp = memoryGroup(uiType);
        const hasPub = pubById.has(r.id);
        const candKind = deriveCandidateKind(r, hasPub);
        const rowZone = inferRowZone(r);

        if (args.includeHistorical === false && r.historical) return false;
        if (args.zone && args.zone !== 'all' && rowZone !== args.zone) return false;
        if (args.track && args.track !== 'all' && (r.track || 'research') !== args.track) return false;
        if (args.projectStatus && args.projectStatus !== 'all' && (r.project_status || 'active') !== args.projectStatus) return false;
        if (args.privacy && args.privacy !== 'all' && (r.privacy || 'private') !== args.privacy) return false;
        if (args.group && args.group !== 'all' && grp !== args.group) return false;
        if (args.type && args.type !== 'all' && uiType !== args.type) return false;
        if (args.cognitionKind && args.cognitionKind !== 'all') {
          if (args.cognitionKind === 'cognition' && r.form !== 'cognition') return false;
          else if (args.cognitionKind === 'memory' && r.form !== 'memory') return false;
          else if (['core', 'domain', 'project'].includes(args.cognitionKind) && r.cognition_kind !== args.cognitionKind) return false;
        }
        if (args.status && args.status !== 'all') {
          if (args.status === 'published' && r.publication !== 'published') return false;
          if (args.status === 'candidate' && r.publication !== 'candidate') return false;
          if (args.status === 'conflict' && !conflictIds.has(r.id)) return false;
          if (args.status === 'flagged' && !flaggedIds.has(r.id) && !negIds.has(r.id)) return false;
          if (args.status === 'review' && r.publication !== 'candidate' && !flaggedIds.has(r.id) && !negIds.has(r.id)) return false;
        }
        if (args.verification && args.verification !== 'all' && r.verification !== args.verification) return false;
        if (args.review && args.review !== 'all') {
          if (args.review === 'conflict' && !conflictIds.has(r.id)) return false;
          else if (args.review === 'flagged' && !flaggedIds.has(r.id) && !negIds.has(r.id)) return false;
          else if (args.review === 'pending' && r.publication !== 'candidate') return false;
          else if (args.review === 'knowledge' && !['knowledge_new', 'knowledge_revision'].includes(candKind)) return false;
          else if (args.review === 'authorization' && !['authorization_new', 'authorization_revision'].includes(candKind)) return false;
          else if (['knowledge_new', 'knowledge_revision', 'authorization_new', 'authorization_revision'].includes(args.review) && candKind !== args.review) return false;
        }
        if (args.principleScope && args.principleScope !== 'all') {
          const ps = r.principle_scope || 'unclassified';
          if (ps !== args.principleScope) return false;
        }
        if (args.knowledgeKind && args.knowledgeKind !== 'all') {
          const kk = r.knowledge_kind || 'unclassified';
          if (kk !== args.knowledgeKind) return false;
        }
        if (args.outcome && args.outcome !== 'all' && r.outcome !== args.outcome) return false;
        if (args.projectId) {
          const memberships = parseJsonSafe(r.memberships_json, []);
          const pIds = parseJsonSafe(r.project_ids_json, []);
          if (r.id !== args.projectId && !pIds.includes(args.projectId) && !memberships.some((m) => (m?.id ?? m) === args.projectId)) return false;
        }
        if (args.topicId) {
          const memberships = parseJsonSafe(r.memberships_json, []);
          if (args.topicId === '__unassigned__') {
            if (memberships.length > 0 || r.form === 'cognition') return false;
          } else if (r.id !== args.topicId && !memberships.some((m) => (m?.id ?? m) === args.topicId)) {
            return false;
          }
        }
        if (query) {
          const hay = `${r.id} ${r.title} ${r.purpose} ${r.tags_json} ${(aliasesMap[r.id] ?? []).join(' ')} ${(r.body ?? '').slice(0, 600)}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });

      if (args.sort === 'timeline') {
        const dateOf = (r) => r.event_at || (r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 10) : '0000-00-00');
        filtered.sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || (a.updated_at ?? 0) - (b.updated_at ?? 0));
      }

      const page = pageOf(filtered, args.offset ?? 0, args.limit ?? 100, 2000);
      return {
        memories: {
          ...page,
          logicalTotal: new Set(filtered.map((r) => r.id)).size,
          hasUnknownVerification: activeRows.some((r) => r.verification === 'unknown'),
          hasUnclassifiedPrinciple: activeRows.some((r) => deriveUiType(r) === 'principle' && !r.principle_scope),
          coreCognition: coreRow ? { id: coreRow.id, version: coreRow.version, title: coreRow.title } : null,
          unassignedCount: activeRows.filter((r) => r.form === 'memory' && parseJsonSafe(r.memberships_json, []).length === 0).length,
          availableProjects,
          availableTopics,
          identityConflicts: [],
          items: page.items.map((r) => {
            const hasPub = pubById.has(r.id);
            const peerCand = r.publication === 'published' ? candById.get(r.id) : null;
            return {
              ...entryToUiSummary(r, { root, aliasesMap, hasPublishedPeer: hasPub }),
              versionConflict: conflictIds.has(r.id),
              hasIdentityConflict: false,
              flagged: flaggedIds.has(r.id),
              hasCounterExample: negIds.has(r.id),
              relationCount: relCountMap.get(r.id) ?? 0,
              relationAlerts: contraAlertIds.has(r.id) ? [{ type: 'contradicts' }] : [],
              ...(r.form === 'cognition' ? { childrenCount: childrenCountById.get(r.id) ?? 0 } : {}),
              hasCandidatePeer: peerCand?.version ?? null,
              candidatePeerKind: peerCand ? deriveCandidateKind(peerCand, true) : null,
              candidatePeerVerification: peerCand?.verification ?? null,
            };
          }),
        },
      };
    }

    case 'ym_dashboard_graph':
      return { graph: queryGraph(indexDb, args, { root, aliasesMap }) };

    case 'ym_dashboard_memory': {
      const id = String(args.id ?? '').trim();
      const version = args.version ? String(args.version).trim() : null;
      let row = version
        ? indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND version = ?").get(id, version)
        : indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(id);

      if (!row && version) {
        const blob = readImmutableArchiveBlob(root, id, version, { host, runtimeDir });
        if (blob !== null) {
          row = {
            space: 'main', id, version, publication: 'archived', form: 'memory', mem_type: 'knowledge',
            verification: 'unknown', lifecycle: 'archived', title: id, purpose: '', body: blob,
            tags_json: '[]', aliases_json: '[]', memberships_json: '[]', basis_json: '[]', provenance_json: '{}',
            project_ids_json: '[]', updated_at: Date.now(),
          };
        } else {
          const archivedSkill = readArchivedSkillManifest(root, id, version, { host, runtimeDir });
          if (archivedSkill?.manifest) {
            const sm = archivedSkill.manifest;
            row = {
              space: 'main', id, version: sm.version, publication: 'archived', form: 'skill', mem_type: null,
              verification: 'not_applicable', lifecycle: 'archived', title: sm.title || id, purpose: sm.purpose || '',
              body: sm.body ?? '', tags_json: JSON.stringify(sm.meta?.tags ?? []), aliases_json: JSON.stringify(sm.meta?.aliases ?? []),
              memberships_json: '[]', basis_json: '[]', provenance_json: '{}', project_ids_json: '[]',
              track: sm.meta?.track ?? null, zone: 'craft', user_maintained: sm.meta?.userMaintained ? 1 : 0,
              skill_manifest_json: JSON.stringify(sm), rel_path: `memory/archive-skills/${id}/${sm.version}/SKILL.md`,
              updated_at: Date.now(),
            };
          }
        }
      }
      if (!row) throw new Error(`找不到记忆条目 ${id}${version ? `@${version.slice(0, 12)}` : ''}。`);

      const allPeers = indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active'").all(id);
      const verifiedPeerRaw = row.publication !== 'published' ? allPeers.find((p) => p.publication === 'published') ?? null : null;
      const candidatePeerRaw = row.publication !== 'candidate' ? allPeers.find((p) => p.publication === 'candidate') ?? null : null;

      const body = row.body ?? '';
      const bodyOffset = Math.max(0, Number(args.bodyOffset) || 0);
      const bodyLimit = Math.max(500, Math.min(32_000, Number(args.bodyLimit) || 16_000));
      const bodySlice = body.slice(bodyOffset, bodyOffset + bodyLimit);
      const nextBodyOffset = bodyOffset + bodySlice.length < body.length ? bodyOffset + bodySlice.length : null;

      const claims = indexDb.prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
        .all(row.space ?? 'main', row.id, row.version)
        .map((c) => ({
          claimId: c.claim_id,
          claimVersion: c.claim_version,
          statement: c.statement,
          conditions: parseJsonSafe(c.conditions_json, {}),
          parameters: parseJsonSafe(c.parameters_json, {}),
        }));
      const lookupInfo = (targetId) => {
        const hit = indexDb.prepare("SELECT id, version, title, form, mem_type, rule_kind FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(targetId);
        if (!hit) return null;
        const ut = deriveUiType(hit);
        return { id: hit.id, version: hit.version, title: hit.title || hit.id, type: ut, typeLabel: MEMORY_TYPE_SPECS[ut]?.label ?? ut };
      };
      const outgoingRaw = indexDb.prepare("SELECT to_id AS target, to_version AS targetVersion, rel_type AS type, reason FROM graph_edges WHERE space = 'main' AND from_id = ? AND from_version = ?").all(id, row.version);
      const incomingRaw = indexDb.prepare("SELECT from_id AS source, from_version AS sourceVersion, rel_type AS type, reason FROM graph_edges WHERE space = 'main' AND to_id = ?").all(id);
      const outgoing = outgoingRaw.map((r) => ({ ...r, targetInfo: lookupInfo(r.target) }));
      const incoming = incomingRaw.map((r) => ({ ...r, from: r.source, sourceInfo: lookupInfo(r.source) }));
      const relationAlerts = [
        ...outgoing.filter((r) => ['contradicts', 'supersedes'].includes(r.type) && r.targetInfo).map((r) => ({ type: r.type, id: r.target, version: r.targetInfo.version, title: r.targetInfo.title, reason: r.reason })),
        ...incoming.filter((r) => ['contradicts', 'supersedes'].includes(r.type) && r.sourceInfo).map((r) => ({ type: r.type, id: r.from, version: r.sourceInfo.version, title: r.sourceInfo.title, reason: r.reason })),
      ];

      // Children for cognition entries (core / domain / project / topic)
      const allActive = indexDb.prepare("SELECT id, version, title, form, cognition_kind, mem_type, rule_kind, verification, memberships_json, project_ids_json, event_at, updated_at, purpose FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'").all();
      const cognitionChildren = row.form === 'cognition'
        ? allActive.filter((e) => e.id !== id && parseJsonSafe(e.memberships_json, []).some((m) => (m?.id ?? m) === id))
            .map((e) => {
              const ut = deriveUiType(e);
              return { id: e.id, version: e.version, title: e.title || e.id, type: ut, typeLabel: MEMORY_TYPE_SPECS[ut]?.label ?? ut, verification: e.verification };
            })
        : [];
      const projectLinkedEntries = (row.form === 'cognition' && row.cognition_kind === 'project')
        ? allActive.filter((e) => e.id !== id && parseJsonSafe(e.project_ids_json, []).includes(id))
            .map((e) => {
              const ut = deriveUiType(e);
              return { id: e.id, version: e.version, title: e.title || e.id, type: ut, typeLabel: MEMORY_TYPE_SPECS[ut]?.label ?? ut, verification: e.verification, displayDate: e.event_at || null };
            })
        : [];
      const associatedSkills = allActive
        .filter((e) => e.form === 'skill' && (outgoing.some((r) => r.target === e.id) || incoming.some((r) => r.from === e.id) || parseJsonSafe(e.memberships_json, []).some((m) => (m?.id ?? m) === id)))
        .map((e) => ({ id: e.id, version: e.version, title: e.title || e.id, description: e.purpose || '' }));

      // Archived immutable versions from memory/archive/<id>/*.md or memory/archive-skills/<id>/<ver>/
      const layout = resolveLayout(root, { host, runtimeDir });
      const history = [];
      let skillManifest = null;
      let skillParts = [];
      if (row.form === 'skill') {
        const skillArchDir = path.join(layout.archiveSkillsDir, id);
        if (statSafe(skillArchDir)?.isDirectory()) {
          for (const ent of fs.readdirSync(skillArchDir, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const ver = ent.name;
            if (ver === row.version) continue;
            const mStat = statSafe(path.join(skillArchDir, ver, 'manifest.json')) ?? statSafe(path.join(skillArchDir, ver, 'SKILL.md'));
            history.push({ version: ver, title: `${id} (${ver.slice(0, 7)})`, archivedAt: mStat ? mStat.mtimeMs : null, reason: '' });
          }
          history.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
        }
        skillManifest = parseJsonSafe(row.skill_manifest_json, null);
        const rawFiles = Array.isArray(skillManifest?.files) ? skillManifest.files : [];
        skillParts = rawFiles.map((f) => {
          const workPath = path.join(layout.skillsDir, id, f.rel);
          const archPath = path.join(layout.archiveSkillsDir, id, row.version, f.rel);
          const chosen = statSafe(workPath)?.isFile() ? workPath : archPath;
          return {
            rel: f.rel,
            size: f.size ?? 0,
            fileUri: pathToFileURL(path.resolve(chosen)).href,
          };
        });
      } else {
        const archDir = path.join(layout.archiveDir, id);
        if (statSafe(archDir)?.isDirectory()) {
          for (const fn of fs.readdirSync(archDir)) {
            if (!fn.endsWith('.md')) continue;
            const ver = fn.slice(0, -3);
            if (ver === row.version) continue;
            const st = statSafe(path.join(archDir, fn));
            history.push({ version: ver, title: `${id} (${ver.slice(0, 7)})`, archivedAt: st ? st.mtimeMs : null, reason: '' });
          }
          history.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
        }
      }

      const verifRow = indexDb.prepare('SELECT * FROM verification_projections WHERE id = ? AND claim_version = ? ORDER BY updated_at DESC LIMIT 1').get(row.id, row.version);
      const obsEvents = indexDb.prepare('SELECT * FROM observation_events WHERE id = ? ORDER BY observed_at DESC LIMIT 40').all(id);
      const revCases = indexDb.prepare("SELECT * FROM review_cases WHERE id = ? AND status = 'open'").all(id);
      const basis = parseJsonSafe(row.basis_json, []);
      const corpusSources = basis.filter((b) => b.space === 'corpus').map((b) => b.id);
      const feedbackSources = obsEvents.map((e) => e.feedback_id || e.event_id);

      const summary = entryToUiSummary(row, { root, aliasesMap, hasPublishedPeer: Boolean(verifiedPeerRaw || row.publication === 'published') });
      const provObj = parseJsonSafe(row.provenance_json, {});
      let pendingEscalations = [];
      try {
        pendingEscalations = indexDb.prepare(
          "SELECT review_id, status, escalation_kind, flag_type, case_version, evidence, six_elements_json, created_at FROM review_cases WHERE id = ? AND status IN ('pending_final', 'awaiting_user') ORDER BY created_at DESC LIMIT 20",
        ).all(id).map((c) => ({
          escalationId: c.review_id,
          status: c.status,
          escalationKind: c.escalation_kind ?? c.flag_type,
          caseVersion: Number(c.case_version ?? 1),
          evidence: c.evidence,
          sixElements: parseJsonSafe(c.six_elements_json, null),
          createdAt: c.created_at ? new Date(c.created_at).toISOString() : null,
        }));
      } catch {
        pendingEscalations = [];
      }
      let maintenanceAudits = [];
      try {
        maintenanceAudits = stateDb.prepare(
          'SELECT op_id, entry_id, action, verification_status, original_expression, session_id, corpus_id, audit_detail, created_at, updated_at FROM maintenance_audits WHERE entry_id = ? ORDER BY created_at DESC LIMIT 10',
        ).all(id).map((a) => ({
          opId: a.op_id,
          action: a.action,
          verificationStatus: a.verification_status,
          originalExpression: a.original_expression ?? null,
          sessionId: a.session_id ?? null,
          corpusId: a.corpus_id ?? null,
          auditDetail: a.audit_detail ?? null,
          createdAt: a.created_at ? new Date(a.created_at).toISOString() : null,
        }));
      } catch {
        maintenanceAudits = [];
      }
      return {
        memory: {
          ...summary,
          userMaintained: Boolean(row.user_maintained),
          userMaintainedInfo: provObj?.userMaintained ?? null,
          selfKind: row.self_kind ?? null,
          craftKind: row.craft_kind ?? null,
          openQuestions: parseJsonSafe(row.open_questions_json, []),
          falsifiedReason: row.falsified_reason ?? null,
          pendingEscalations,
          maintenanceAudits,
          summary: row.purpose || body.slice(0, 260),
          body: bodySlice,
          bodyOffset,
          bodyLength: body.length,
          nextBodyOffset,
          truncated: nextBodyOffset !== null || bodyOffset > 0,
          claims,
          relations: outgoing,
          outgoingRelations: outgoing,
          incomingRelations: incoming,
          relationAlerts,
          relatedEntries: [],
          cognitionChildren,
          projectLinkedEntries,
          associatedSkills,
          verificationRecord: verifRow ? {
            state: verifRow.state,
            method: verifRow.method,
            evidence: verifRow.evidence,
            updatedAt: verifRow.updated_at ? new Date(verifRow.updated_at).toISOString() : null,
          } : null,
          reviewPolicy: {},
          related: outgoing.map((e) => e.target),
          identityConflict: null,
          revisionDiff: verifiedPeerRaw
            ? compareRevisions(verifiedPeerRaw.body, body)
            : candidatePeerRaw
              ? compareRevisions(body, candidatePeerRaw.body)
              : null,
          verifiedPeer: verifiedPeerRaw ? {
            version: verifiedPeerRaw.version,
            title: verifiedPeerRaw.title,
            file: verifiedPeerRaw.rel_path ?? null,
            publication: 'published',
            verification: verifiedPeerRaw.verification,
            bodyPreview: (verifiedPeerRaw.body ?? '').slice(0, 16_000),
            bodyLength: (verifiedPeerRaw.body ?? '').length,
          } : null,
          candidatePeer: candidatePeerRaw ? {
            version: candidatePeerRaw.version,
            title: candidatePeerRaw.title,
            file: candidatePeerRaw.rel_path ?? null,
            publication: 'candidate',
            verification: candidatePeerRaw.verification,
            candidateKind: deriveCandidateKind(candidatePeerRaw, true),
            bodyPreview: (candidatePeerRaw.body ?? '').slice(0, 16_000),
            bodyLength: (candidatePeerRaw.body ?? '').length,
          } : null,
          feedbackEvidence: obsEvents.map((e) => ({
            eventId: e.event_id,
            feedbackId: e.feedback_id,
            version: e.version,
            claimId: e.claim_id,
            verdict: e.verdict,
            method: e.method,
            evidence: e.evidence,
            userQuote: e.user_quote,
            isLeaf: Boolean(e.is_leaf),
            isResolved: Boolean(e.is_resolved),
            superseded: Boolean(e.is_resolved),
            observed: e.observed_at ? new Date(e.observed_at).toISOString() : null,
            observedAt: e.observed_at ? new Date(e.observed_at).toISOString() : null,
          })),
          reviewFlags: revCases.map((c) => ({
            reviewId: c.review_id,
            flagType: c.flag_type,
            reason: c.flag_type,
            evidence: c.evidence,
            direction: c.direction,
            claimId: c.claim_id,
            createdAt: c.created_at ? new Date(c.created_at).toISOString() : null,
          })),
          sources: corpusSources,
          feedbackSources: feedbackSources.slice(0, 50),
          history: history.slice(0, 20),
          ...(row.form === 'skill' ? { skillManifest, skillParts } : {}),
        },
      };
    }

    case 'ym_dashboard_source': {
      if (args.feedbackJobId) {
        const ev = indexDb.prepare('SELECT * FROM observation_events WHERE event_id = ? OR feedback_id = ? OR legacy_feedback_job_id = ? LIMIT 1')
          .get(args.feedbackJobId, args.feedbackJobId, args.feedbackJobId);
        if (!ev) throw new Error(`找不到反馈来源 ${args.feedbackJobId}。`);
        return {
          source: {
            kind: 'feedback',
            feedbackJobId: ev.feedback_id || ev.event_id,
            eventId: ev.event_id,
            verdict: ev.verdict,
            method: ev.method,
            evidence: ev.evidence,
            userQuote: ev.user_quote,
            observedAt: ev.observed_at ? new Date(ev.observed_at).toISOString() : null,
            taskRecord: {
              task: ev.feedback_id || ev.event_id,
              verdict: ev.verdict,
              evidence: [ev.evidence, ev.user_quote].filter(Boolean).join('\n'),
            },
            pruned: false,
          },
        };
      }
      if (args.corpusId) {
        const recRow = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(args.corpusId);
        if (!recRow) throw new Error(`找不到语料来源 ${args.corpusId}。`);
        const fullPath = path.join(root, recRow.part_rel_path);
        const fd = fs.openSync(fullPath, 'r');
        let rawMsgs = [];
        try {
          const buf = Buffer.alloc(recRow.byte_length);
          fs.readSync(fd, buf, 0, recRow.byte_length, recRow.byte_offset);
          const rec = JSON.parse(buf.toString('utf8').trim());
          rawMsgs = rec.messages ?? [];
        } finally {
          fs.closeSync(fd);
        }
        const startIdx = Math.max(0, Number(args.start) || 0);
        const pageSize = 8;
        const sliceMsgs = rawMsgs.slice(startIdx, startIdx + pageSize).map((m, i) => ({
          index: startIdx + i,
          role: m.role,
          content: String(m.content ?? ''),
        }));
        const next = startIdx + sliceMsgs.length < rawMsgs.length ? { start: startIdx + sliceMsgs.length } : null;
        return {
          source: {
            kind: 'corpus',
            corpusId: args.corpusId,
            platform: recRow.platform,
            projectKey: recRow.project_key,
            source: { turnId: recRow.turn_id, sessionId: recRow.session_id, platform: recRow.platform },
            messages: sliceMsgs,
            next,
            totalMessages: rawMsgs.length,
          },
        };
      }
      throw new Error('请提供 corpusId 或 feedbackJobId。');
    }

    case 'ym_dashboard_review': {
      if (!args.confirmed) throw new Error('审阅操作需要 confirmed=true。');
      const manifest = readManifest(root, { host, runtimeDir });
      const id = String(args.id ?? '').trim();
      const version = String(args.version ?? '').trim();
      const candVer = manifest.committedHeads.candidate[id];
      if (!candVer || candVer !== version) {
        throw new Error(`候选条目 ${id}@${version.slice(0, 12)} 与当前候选头不匹配，请刷新后重试。`);
      }
      const raw = readImmutableArchiveBlob(root, id, version, { host, runtimeDir });
      if (raw === null) throw new Error(`归档原文缺失：${id}@${version}。`);

      let ops;
      if (args.action === 'promote') {
        ops = [{ kind: 'verified', id, content: raw }, { kind: 'delete_candidate', id }];
      } else if (args.action === 'archive') {
        ops = [{ kind: 'delete_candidate', id }];
      } else if (args.action === 'rebase') {
        // Rebase: persist review_resolution in Tier-1 ledger AND update indexDb so re-materialization never resurrects it!
        const openRevs = indexDb
          .prepare("SELECT review_id FROM review_cases WHERE id = ? AND flag_type = 'version_conflict' AND status = 'open'")
          .all(id);
        const now = Date.now();
        const deviceId = getDeviceId(host);
        for (const rev of openRevs) {
          const feedbackId = `rev-res:${rev.review_id}`;
          const signature = sha256Canonical({ kind: 'review_resolution', reviewId: rev.review_id, resolution: 'rebase', reason: args.reason ?? '' });
          const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: now });
          appendLedgerEvent(root, {
            schema: 'ym-ledger-event-v1',
            kind: 'review_resolution',
            eventId,
            feedbackId,
            parentEventIds: [],
            feedbackRevision: 1,
            boundCommitId: null,
            deviceId,
            reviewId: rev.review_id,
            resolution: 'rebase',
            reason: args.reason ?? '',
            signature,
            observedAt: now,
          }, { host, runtimeDir });
        }
        indexDb.prepare("UPDATE review_cases SET status = 'resolved' WHERE id = ? AND flag_type = 'version_conflict'").run(id);
        return { ok: true, review: { id, version, action: 'rebase', reason: args.reason } };
      } else {
        throw new Error(`不支持的审阅操作：${args.action}`);
      }

      const commit = commitSnapshot({
        root,
        stateDb,
        requestId: `dash-review-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        txKind: 'manual_promote',
        operations: ops,
        host,
        runtimeDir,
      });
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
      return { ok: true, id, version, action: args.action, reason: args.reason, snapshotId: commit.snapshotId };
    }

    case 'ym_dashboard_review_issues': {
      const titleMap = new Map(
        indexDb.prepare("SELECT id, title FROM entries WHERE space = 'main' AND lifecycle = 'active'").all().map((r) => [r.id, r.title]),
      );
      const issues = [];
      const openCases = indexDb.prepare("SELECT * FROM review_cases WHERE status = 'open' ORDER BY created_at DESC").all();
      for (const c of openCases) {
        issues.push({
          kind: c.flag_type === 'duplicate' ? 'duplicate' : c.flag_type === 'outdated' ? 'outdated' : 'conflict',
          issueType: c.flag_type === 'version_conflict' ? 'conflict' : 'v2_conflict',
          reviewId: c.review_id,
          id: c.id,
          title: titleMap.get(c.id) || c.id,
          version: c.existing_version,
          claimId: c.claim_id,
          flagType: c.flag_type,
          evidence: c.evidence,
          direction: c.direction,
          createdAt: c.created_at ? new Date(c.created_at).toISOString() : null,
        });
      }
      const negs = indexDb.prepare("SELECT * FROM observation_events WHERE is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked') ORDER BY observed_at DESC").all();
      for (const n of negs) {
        issues.push({
          kind: 'conflict',
          issueType: 'counterexample',
          eventId: n.event_id,
          id: n.id,
          title: titleMap.get(n.id) || n.id,
          version: n.version,
          claimId: n.claim_id,
          verdict: n.verdict,
          evidence: n.evidence,
          direction: '请核查反例并决定修订或保留',
          createdAt: n.observed_at ? new Date(n.observed_at).toISOString() : null,
        });
      }
      const cands = indexDb.prepare("SELECT id, version, title, form, mem_type, rule_kind, verification, updated_at FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'candidate' ORDER BY updated_at DESC").all();
      for (const cd of cands) {
        issues.push({
          kind: 'verification',
          issueType: 'candidate',
          id: cd.id,
          version: cd.version,
          title: cd.title,
          type: deriveUiType(cd),
          evidence: `候选版本 (${cd.verification || 'to_verify'})`,
          createdAt: cd.updated_at ? new Date(cd.updated_at).toISOString() : null,
        });
      }
      const filter = args.issue && args.issue !== 'all' ? args.issue : null;
      const filtered = filter
        ? issues.filter((x) => {
          if (filter === 'flagged') return x.issueType === 'counterexample' || x.issueType === 'v2_conflict' || x.kind === 'conflict';
          return x.kind === filter || x.issueType === filter;
        })
        : issues;
      return { review: pageOf(filtered, args.offset ?? 0, 30) };
    }

    case 'ym_dashboard_verification': {
      if (!args.confirmed) throw new Error('更新验证状态需要 confirmed=true。');
      const id = String(args.id ?? '').trim();
      const version = String(args.version ?? '').trim();
      const state = String(args.state ?? '').trim();
      const method = String(args.method ?? 'user-review').trim();
      if (!ALLOWED_VERIFICATION_STATES.includes(state)) throw new Error(`无效验证状态：${state}`);
      if (!VERIFICATION_METHODS.includes(method)) throw new Error(`无效验证方式：${method}`);
      const now = Date.now();
      const deviceId = getDeviceId(host);
      const evidenceStr = String(args.evidence ?? '');
      const feedbackId = `verif:${id}:${version}`;
      const signature = sha256Canonical({ kind: 'verification', id, version, state, method, evidence: evidenceStr });
      const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: now });
      appendLedgerEvent(root, {
        schema: 'ym-ledger-event-v1',
        kind: 'verification',
        eventId,
        feedbackId,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId,
        id,
        version,
        claimId: '',
        claimVersion: version,
        state,
        method,
        evidence: evidenceStr,
        signature,
        observedAt: now,
      }, { host, runtimeDir });
      indexDb.prepare(`
        INSERT OR REPLACE INTO verification_projections(id, claim_id, claim_version, event_id, bound_commit_id, state, method, evidence, updated_at)
        VALUES (?, '', ?, ?, NULL, ?, ?, ?, ?)
      `).run(id, version, eventId, state, method, evidenceStr, now);
      indexDb.prepare("UPDATE entries SET verification = ? WHERE space = 'main' AND id = ? AND version = ?").run(state, id, version);
      return { verification: { ok: true, id, version, state, method, evidence: evidenceStr, updatedAt: new Date(now).toISOString() } };
    }

    case 'ym_memory_save': {
      if (!args.confirmed) throw new Error('保存记忆需要 confirmed=true。');
      const id = args.id && validEntryId(args.id) ? args.id : slugifyId(args.title || String(args.text ?? '').slice(0, 40), `note-${Date.now()}`);
      const existing = indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(id);
      if (args.expectedVersion && existing && existing.version !== args.expectedVersion) {
        throw new Error(`版本冲突：当前版本为 ${existing.version.slice(0, 12)}，与预期版本不一致，请刷新后重试。`);
      }
      if (existing?.form === 'skill') {
        const layout = resolveLayout(root, { host, runtimeDir });
        const skillSrcDir = path.join(layout.skillsDir, id);
        const skillMdPath = path.join(skillSrcDir, 'SKILL.md');
        const rawPrev = readTextUtf8(skillMdPath, null) ?? readTextUtf8(path.join(layout.archiveSkillsDir, id, existing.version, 'SKILL.md'), null);
        if (rawPrev === null) throw new Error(`找不到 Skill 源码：${skillMdPath}`);
        const updates = {};
        if (args.track !== undefined) updates.track = args.track || null;
        const bodyOverride = (typeof args.text === 'string' && args.text.trim() && args.text.trim() !== String(existing.body ?? '').trim())
          ? args.text
          : undefined;
        const updatedText = updateSkillFrontmatter(rawPrev, updates, { body: bodyOverride });
        writeTextAtomic(skillMdPath, updatedText, { allowInPlaceFallback: true });
        const nowMs = Date.now();
        const commit = commitSnapshot({
          root,
          stateDb,
          requestId: `dash-skill-save-${nowMs}-${crypto.randomBytes(4).toString('hex')}`,
          txKind: 'manual_promote',
          operations: [{ kind: 'skill', id, skillSrcDir }],
          host,
          runtimeDir,
        });
        materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
        const updatedRow = indexDb.prepare("SELECT version, track FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(id);
        return { saved: { id, version: updatedRow?.version ?? existing.version, publication: 'published', track: updatedRow?.track ?? null, snapshotId: commit.snapshotId } };
      }
      // Load full canonical frontmatter from archive blob so Carbon metadata (claims, purpose, aliases, basis, provenance, parameters, authorityQuote) is NEVER stripped on edit!
      let prevMeta = {};
      if (existing?.version) {
        const rawPrev = readImmutableArchiveBlob(root, existing.id, existing.version, { host, runtimeDir });
        if (rawPrev) {
          try { prevMeta = parseFrontmatterDocument(rawPrev, { id: existing.id }).meta ?? {}; } catch {}
        }
      }
      const rawType = args.type ?? (existing ? deriveUiType(existing) : 'knowledge');
      const isRuleUi = ['preference', 'principle', 'role', 'constraint'].includes(rawType);
      const keepCognition = existing?.form === 'cognition' && !args.allowTypeChange && (rawType === 'knowledge' || rawType === 'project');
      const form = keepCognition
        ? 'cognition'
        : (rawType === 'skill' ? 'skill' : rawType === 'project' ? 'cognition' : 'memory');
      const canonicalType = form === 'memory' ? (isRuleUi ? 'rule' : rawType) : undefined;
      const nextBody = args.append && existing?.body
        ? `${String(existing.body).trimEnd()}\n\n${String(args.text ?? '')}`
        : String(args.text ?? '');
      const nextMeta = {
        ...prevMeta,
        form,
        ...(canonicalType ? { type: canonicalType } : {}),
        ...(isRuleUi ? { ruleKind: rawType } : {}),
        ...(form === 'cognition' ? { cognitionKind: keepCognition ? (existing.cognition_kind || prevMeta.cognitionKind) : 'project' } : {}),
        ...(args.knowledgeKind !== undefined ? { knowledgeKind: args.knowledgeKind || undefined } : {}),
        ...(args.principleScope !== undefined ? { principleScope: args.principleScope || undefined } : {}),
        ...(args.zone !== undefined ? { zone: args.zone || undefined } : {}),
        ...(args.track !== undefined ? { track: args.track || undefined } : {}),
        ...(args.projectStatus !== undefined ? { projectStatus: args.projectStatus || undefined } : {}),
        ...(args.timelineModule !== undefined ? { timelineModule: args.timelineModule || undefined } : {}),
        ...(args.ideaStatus !== undefined ? { ideaStatus: args.ideaStatus || undefined } : {}),
        ...(args.privacy !== undefined ? { privacy: args.privacy || undefined } : {}),
        ...(args.currentStage !== undefined ? { currentStage: args.currentStage || undefined } : {}),
        ...(args.nextStep !== undefined ? { nextStep: args.nextStep || undefined } : {}),
        ...(Array.isArray(args.openQuestions) ? { openQuestions: args.openQuestions } : {}),
        ...(args.eventAt !== undefined ? { eventAt: args.eventAt || undefined } : {}),
        ...(args.outcome !== undefined ? { outcome: args.outcome || undefined } : {}),
        title: args.title || existing?.title || prevMeta.title || id,
        ...(args.purpose !== undefined ? { purpose: String(args.purpose).trim() } : {}),
        tags: args.tags ?? parseJsonSafe(existing?.tags_json, prevMeta.tags ?? []),
        projectIds: args.projectIds ?? parseJsonSafe(existing?.project_ids_json, prevMeta.projectIds ?? []),
        ...(args.relations !== undefined ? { relations: args.relations } : {}),
        ...(args.related !== undefined ? { related: args.related } : {}),
        memberships: Array.isArray(args.memberships)
          ? args.memberships
              .map((m) => (typeof m === 'string'
                ? { space: 'main', id: m.trim() }
                : (m && typeof m.id === 'string'
                  ? { space: String(m.space || 'main').trim() || 'main', id: m.id.trim() }
                  : null)))
              .filter((m) => m && m.id)
          : parseJsonSafe(existing?.memberships_json, prevMeta.memberships ?? []),
        previousVersion: existing?.version ?? null,
        baseVersion: existing?.version ?? null,
      };
      if (form !== 'memory') delete nextMeta.type;
      if (!isRuleUi) { delete nextMeta.ruleKind; delete nextMeta.principleScope; }
      if (form !== 'cognition') delete nextMeta.cognitionKind;

      const targetKind = args.apply ? 'verified' : 'candidate';
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const opId = `maint-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
      const directiveRef = `dir-${opId}`;
      if (targetKind === 'verified') {
        const prevUm = nextMeta.provenance?.userMaintained ?? {};
        const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
        const initExpr = prevUm.originalExpression || String(args.reason || args.title || id).slice(0, 600);
        nextMeta.userMaintained = true;
        nextMeta.provenance = {
          ...(nextMeta.provenance ?? {}),
          userMaintained: {
            markedBy: prevUm.markedBy ?? 'user_direct',
            markedAt: prevUm.markedAt ?? nowIso,
            directiveRef: prevUm.directiveRef ?? directiveRef,
            originalExpression: initExpr,
            history: [
              ...prevHist,
              {
                at: nowIso,
                actor: 'user',
                action: existing ? 'updated' : 'marked',
                reason: String(args.reason || '面板直接保存').slice(0, 400),
                prevVersion: existing?.version ?? null,
                opId,
              },
            ],
          },
        };
      }
      const finalRendered = renderCanonicalMarkdown(nextMeta, nextBody, { claims: prevMeta.claims });
      const ops = targetKind === 'verified'
        ? [{ kind: 'verified', id, content: finalRendered.content }, { kind: 'delete_candidate', id }]
        : [{ kind: 'candidate', id, content: finalRendered.content }];

      const commit = commitSnapshot({
        root,
        stateDb,
        requestId: `dash-save-${nowMs}-${crypto.randomBytes(4).toString('hex')}`,
        txKind: targetKind === 'verified' ? 'manual_promote' : 'manual_candidate',
        operations: ops,
        host,
        runtimeDir,
      });
      if (targetKind === 'verified') {
        try {
          stateDb.prepare(`
            INSERT INTO maintenance_audits (
              op_id, request_id, directive_ref, actor, action, entry_id, prev_version, next_version,
              commit_id, snapshot_id, patch_summary_json, original_expression, verification_status,
              created_at, updated_at
            ) VALUES (?, ?, ?, 'user_direct', ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)
          `).run(
            opId,
            commit.commitId || opId,
            directiveRef,
            existing ? 'update' : 'create',
            id,
            existing?.version ?? null,
            finalRendered.version,
            commit.commitId ?? null,
            commit.snapshotId ?? null,
            JSON.stringify({ title: nextMeta.title, changedFields: Object.keys(args).filter((k) => !['confirmed', 'apply', 'expectedVersion'].includes(k)) }),
            nextMeta.provenance?.userMaintained?.originalExpression ?? null,
            nowMs,
            nowMs,
          );
        } catch {}
      }
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
      return { saved: { id, version: finalRendered.version, publication: targetKind === 'verified' ? 'published' : 'candidate', userMaintained: targetKind === 'verified', opId: targetKind === 'verified' ? opId : null, snapshotId: commit.snapshotId } };
    }

    case 'ym_memory_protection': {
      if (!args.confirmed) throw new Error('调整保护状态需要 confirmed=true。');
      const id = String(args.id ?? '').trim();
      if (!id || !validEntryId(id)) throw new Error('缺少合法的条目 ID。');
      const manifest = readManifest(root, { host, runtimeDir });
      const skillSha = manifest.committedHeads?.skills?.[id] ?? null;
      const curSha = manifest.committedHeads?.verified?.[id] ?? null;
      if (!curSha && skillSha) {
        if (args.expectedVersion && skillSha !== args.expectedVersion) {
          throw new Error(`版本冲突：当前版本为 ${skillSha.slice(0, 12)}，与预期版本不一致，请刷新后重试。`);
        }
        const layout = resolveLayout(root, { host, runtimeDir });
        const skillSrcDir = path.join(layout.skillsDir, id);
        const skillMdPath = path.join(skillSrcDir, 'SKILL.md');
        const rawSkill = readTextUtf8(skillMdPath, null) ?? readTextUtf8(path.join(layout.archiveSkillsDir, id, skillSha, 'SKILL.md'), null);
        if (!rawSkill) throw new Error(`缺失 Skill 源码：${skillMdPath}`);
        const enable = args.action === 'set_protected';
        const nowMs = Date.now();
        const opId = `prot-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
        const directiveRef = `dir-${opId}`;
        const nextRaw = updateSkillFrontmatter(rawSkill, { userMaintained: enable ? true : null });
        writeTextAtomic(skillMdPath, nextRaw, { allowInPlaceFallback: true });
        const commit = commitSnapshot({
          root,
          stateDb,
          requestId: `dash-prot-${opId}`,
          txKind: 'manual_promote',
          operations: [{ kind: 'skill', id, skillSrcDir }],
          host,
          runtimeDir,
        });
        const nextVer = commit.snapshotId ? (readManifest(root, { host, runtimeDir }).committedHeads?.skills?.[id] ?? skillSha) : skillSha;
        try {
          stateDb.prepare(`
            INSERT INTO maintenance_audits (
              op_id, request_id, directive_ref, actor, action, entry_id, prev_version, next_version,
              commit_id, snapshot_id, patch_summary_json, original_expression, verification_status,
              created_at, updated_at
            ) VALUES (?, ?, ?, 'user_direct', ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)
          `).run(
            opId, commit.commitId || opId, directiveRef, enable ? 'set_protected' : 'release_protection',
            id, skillSha, nextVer, commit.commitId ?? null, commit.snapshotId ?? null,
            JSON.stringify({ userMaintained: enable, form: 'skill' }), String(args.reason || id).slice(0, 600),
            nowMs, nowMs,
          );
        } catch {}
        materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
        return { ok: true, id, userMaintained: enable, version: nextVer, opId, snapshotId: commit.snapshotId };
      }
      if (!curSha) throw new Error(`找不到已发布条目：${id}`);
      if (args.expectedVersion && curSha !== args.expectedVersion) {
        throw new Error(`版本冲突：当前版本为 ${curSha.slice(0, 12)}，与预期版本不一致，请刷新后重试。`);
      }
      const raw = readImmutableArchiveBlob(root, id, curSha, { host, runtimeDir });
      if (!raw) throw new Error(`缺失归档原文：${id}@${curSha}`);
      const doc = parseFrontmatterDocument(raw, { id });
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const opId = `prot-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
      const directiveRef = `dir-${opId}`;
      const enable = args.action === 'set_protected';
      const prevUm = doc.meta.provenance?.userMaintained ?? {};
      const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
      const nextMeta = {
        ...doc.meta,
        userMaintained: enable,
        previousVersion: curSha,
        baseVersion: curSha,
        provenance: {
          ...(doc.meta.provenance ?? {}),
          userMaintained: {
            markedBy: prevUm.markedBy ?? 'user_direct',
            markedAt: prevUm.markedAt ?? nowIso,
            directiveRef: prevUm.directiveRef ?? directiveRef,
            originalExpression: prevUm.originalExpression || String(args.reason || id).slice(0, 600),
            history: [
              ...prevHist,
              {
                at: nowIso,
                actor: 'user',
                action: enable ? 'marked' : 'released',
                reason: String(args.reason || (enable ? '面板设置保护' : '面板解除保护')).slice(0, 400),
                prevVersion: curSha,
                opId,
              },
            ],
          },
        },
      };
      const rendered = renderCanonicalMarkdown(nextMeta, doc.body ?? '', { claims: doc.claims });
      const commit = commitSnapshot({
        root,
        stateDb,
        requestId: `dash-prot-${opId}`,
        txKind: 'manual_promote',
        operations: [{ kind: 'verified', id, content: rendered.content }],
        host,
        runtimeDir,
      });
      try {
        stateDb.prepare(`
          INSERT INTO maintenance_audits (
            op_id, request_id, directive_ref, actor, action, entry_id, prev_version, next_version,
            commit_id, snapshot_id, patch_summary_json, original_expression, verification_status,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'user_direct', ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)
        `).run(
          opId, commit.commitId || opId, directiveRef, enable ? 'set_protected' : 'release_protection',
          id, curSha, rendered.version, commit.commitId ?? null, commit.snapshotId ?? null,
          JSON.stringify({ userMaintained: enable }), nextMeta.provenance.userMaintained.originalExpression,
          nowMs, nowMs,
        );
      } catch {}
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
      return { ok: true, id, userMaintained: enable, version: rendered.version, opId, snapshotId: commit.snapshotId };
    }

    case 'ym_memory_rollback_op': {
      if (!args.confirmed) throw new Error('回退操作需要 confirmed=true。');
      return rollbackMaintenanceOp({
        root,
        stateDb,
        indexDb,
        opId: String(args.opId ?? '').trim(),
        actor: 'user',
        reason: String(args.reason ?? '面板按操作号回退'),
        host,
        runtimeDir,
      });
    }

    case 'ym_memory_archive': {
      const id = String(args.id ?? '').trim();
      const version = String(args.version ?? '').trim();
      const manifest = readManifest(root, { host, runtimeDir });
      const verSha = manifest.committedHeads?.verified?.[id] ?? null;
      const candSha = manifest.committedHeads?.candidate?.[id] ?? null;
      const skillSha = manifest.committedHeads?.skills?.[id] ?? null;
      const ops = [];
      if (version) {
        if (verSha === version) ops.push({ kind: 'delete_verified', id });
        if (candSha === version) ops.push({ kind: 'delete_candidate', id });
        if (skillSha === version) ops.push({ kind: 'delete_skill', id });
        if (ops.length === 0) {
          throw new Error(`版本不匹配：${id}@${version.slice(0, 12)} 已不是当前活跃版本，请刷新后重试。`);
        }
      } else {
        if (verSha) ops.push({ kind: 'delete_verified', id });
        if (candSha) ops.push({ kind: 'delete_candidate', id });
        if (skillSha) ops.push({ kind: 'delete_skill', id });
      }
      const commit = commitSnapshot({
        root,
        stateDb,
        requestId: `dash-archive-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        txKind: 'manual_archive',
        operations: ops,
        host,
        runtimeDir,
      });
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
      return { archived: { ok: true, id, version, reason: args.reason ?? '', snapshotId: commit.snapshotId } };
    }

    case 'ym_dashboard_reconcile_hold': {
      if (!args.confirmed) throw new Error('处置未确认付费请求需要 confirmed=true。');
      const attemptId = typeof args.attemptId === 'string' ? args.attemptId.trim() : '';
      if (!attemptId) throw new Error('处置未确认付费请求缺少合法的 attemptId。');
      const row = stateDb.prepare('SELECT * FROM usage_attempts WHERE attempt_id = ?').get(attemptId);
      if (!row || row.lifecycle_state !== 'dispatched_unconfirmed') {
        throw new Error(`请求 ${attemptId} 不处于 dispatched_unconfirmed 状态。`);
      }
      const now = Date.now();
      if (args.resolution === 'confirmed_unexecuted') {
        stateDb.prepare(`
          UPDATE usage_attempts
          SET lifecycle_state = 'provider_confirmed_unexecuted', retry_eligibility = 'allow_send',
              settled_micros = 0, settled_at = ?, error_code = 'MANUAL_RECONCILED_UNEXECUTED'
          WHERE attempt_id = ?
        `).run(now, attemptId);
        stateDb.prepare("UPDATE usage_operations SET status = 'active', updated_at = ? WHERE operation_id = ?").run(now, row.operation_id);
      } else {
        stateDb.prepare(`
          UPDATE usage_attempts
          SET lifecycle_state = 'committed', retry_eligibility = 'done',
              settled_micros = reserved_micros, settled_at = ?, committed_at = ?, error_code = 'MANUAL_RECONCILED_BILLED'
          WHERE attempt_id = ?
        `).run(now, now, attemptId);
        stateDb.prepare("UPDATE usage_operations SET status = 'failed', updated_at = ? WHERE operation_id = ?").run(now, row.operation_id);
      }
      const ctx = getDashCtx(root);
      const activeInMemoryTaskIds = new Set(
        [...(ctx?.learningTasks?.values?.() ?? [])]
          .filter((t) => t && t.status === 'running')
          .map((t) => t.taskId || t.id)
          .filter(Boolean),
      );
      const activeDrainTaskId = ctx?.activeDrain && !ctx.activeDrain.done ? (ctx.activeDrain.activeTaskId ?? null) : null;
      const reapedTasks = reapOrphanedRunningTasks(stateDb, { activeInMemoryTaskIds, activeDrainTaskId, now });
      let reconciledTask = null;
      const opRow = stateDb.prepare('SELECT task_id FROM usage_operations WHERE operation_id = ?').get(row.operation_id);
      const parentTaskId = opRow?.task_id ? String(opRow.task_id).split(':')[0] : null;
      if (parentTaskId && !activeInMemoryTaskIds.has(parentTaskId) && activeDrainTaskId !== parentTaskId) {
        const taskRow = stateDb.prepare("SELECT task_id, status FROM learning_tasks WHERE task_id = ? AND status IN ('running', 'unconfirmed_hold')").get(parentTaskId);
        const remHolds = stateDb.prepare(`
          SELECT COUNT(*) AS c
          FROM usage_operations uo
          JOIN usage_attempts ua ON ua.operation_id = uo.operation_id
          WHERE (uo.task_id = ? OR uo.task_id LIKE ?) AND ua.lifecycle_state = 'dispatched_unconfirmed'
        `).get(parentTaskId, `${parentTaskId}:%`).c;
        if (taskRow && remHolds === 0) {
          const completedCount = stateDb.prepare("SELECT COUNT(*) AS c FROM learning_targets WHERE task_id = ? AND status = 'completed'").get(parentTaskId).c;
          const nextStatus = completedCount > 0 ? 'partial' : 'interrupted';
          stateDb.prepare("UPDATE learning_tasks SET status = ?, last_error = 'RECONCILED_AFTER_INTERRUPT', ended_at = COALESCE(ended_at, ?), updated_at = ? WHERE task_id = ?")
            .run(nextStatus, now, now, parentTaskId);
          reconciledTask = { taskId: parentTaskId, prevStatus: taskRow.status, nextStatus };
        }
      }
      return { ok: true, attemptId, resolution: args.resolution, reconciledTask, reapedTasks };
    }

    case 'ym_dashboard_aliases': {
      if (args.action === 'list') {
        return readRetrievalAliases(root, { host, runtimeDir });
      }
      if (!args.entryId) throw new Error('更新旁路别名需要提供 entryId。');
      const res = upsertEntryAliases(root, stateDb, args.entryId, args.phrases ?? [], { replace: true, host, runtimeDir });
      refreshAliasIndex(root, stateDb, indexDb, { host, runtimeDir });
      return res;
    }

    case 'ym_dashboard_work_progress': {
      if (args.action === 'upsert' && args.projectId) {
        const saved = upsertProjectWorkProgress(root, stateDb, {
          projectId: args.projectId,
          workId: args.workId,
          goal: args.goal,
          status: args.status,
          completed: args.completed,
          pending: args.pending,
          blockedBy: args.blockedBy,
          nextAction: args.nextAction,
        }, { host, runtimeDir });
        return { saved, works: queryActiveWorkCheckpoints(stateDb, args.projectId) };
      }
      return { works: queryActiveWorkCheckpoints(stateDb, args.projectId ?? null) };
    }

    default:
      return undefined;
  }
}
