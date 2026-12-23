import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDeviceId, CARBON_VERSION, estimateTokens, PROTOCOL_VERSION, resolveLayout, sha256Canonical, sliceCodePoints } from '../core/constants.mjs';
import { readJsonSafe, statSafe } from '../core/fs-atomic.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { checkIndexIntegrity, probeSqliteRuntime, readVisibilityState, scanCloudConflictFiles } from '../storage/sqlite-db.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from '../domain/markdown.mjs';
import { readManifest, commitSnapshot, readImmutableArchiveBlob } from '../domain/snapshot-committer.mjs';
import { evaluateRestrictions, recordWorkFeedback, appendLedgerEvent, computeEventId } from '../domain/observations.mjs';
import { queryActiveWorkCheckpoints, readProjectWorkProgress, upsertProjectWorkProgress, verifyWorkArtifactDigests } from '../domain/work-progress.mjs';
import { queueAliasPromotion } from '../domain/retrieval-aliases.mjs';
import { materializeIndex, runReadBracket } from '../domain/materializer.mjs';
import { readSkillPart } from '../domain/skills.mjs';
import { slugifyId, validEntryId } from '../domain/types.mjs';
import { collectCognitionDescendants, loadEffectiveObservations, searchMemory } from '../search/engine.mjs';
import { matchParameters } from '../search/param-matcher.mjs';
import { detectQueryTargetDomains, fuseTwoDimensional } from '../search/rrf-merge.mjs';
import { TaskSessionManager } from '../contracts/task-session.mjs';
import { DASHBOARD_URI } from '../contracts/schemas.mjs';
import { loadCorpusSessionWindow } from '../corpus/session-window.mjs';
import { recordSessionDelivery } from '../governance/evidence-lineage.mjs';

export const PENDING_SESSION_OPS = Symbol('ym.pendingSessionOps');

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function formatEntryState(entry, restr, paramEval = null) {
  const paramBlocks = Boolean(paramEval?.paramBlocksApply);
  const candidateBlocked = entry.publication === 'candidate';
  return {
    publication: entry.publication,
    verification: entry.verification,
    lifecycle: entry.lifecycle,
    useState: restr.useState,
    canApply: !candidateBlocked && Boolean(restr.canApply) && !paramBlocks,
    restrictions: restr.restrictions,
    claimRestrictions: restr.claimRestrictions,
  };
}

function readCorpusRecordById(root, indexDb, corpusId) {
  const row = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(corpusId);
  if (!row) return null;
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return null;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    return { row, record: JSON.parse(buf.toString('utf8').trim()) };
  } finally {
    fs.closeSync(fd);
  }
}

function resolveTargetLocator(indexDb, session, taskId, target, overlay) {
  if (!target || typeof target !== 'object') throw new Error('Missing target locator.');
  if (target.ref) {
    const resolved = session?.resolveRef(taskId, target.ref);
    if (!resolved) {
      const looksLikePermanentId = !/^(?:U\d+_)?[MCF]\d+$/.test(String(target.ref));
      const hint = looksLikePermanentId
        ? ` 'ref' 仅接受本会话返回的短引用（M#/C#/F#）；按永久条目 ID 读取请改传 { space: "main", id: "${target.ref}" }。`
        : '';
      throw new Error(`Unknown short ref '${target.ref}' in task '${taskId}'.${hint}`);
    }
    return resolved;
  }
  const space = target.space || 'main';
  const id = target.id === '@core' ? 'core' : target.id;
  if (!id) throw new Error('Locator requires either ref or id.');
  if (space === 'main' && !target.version) {
    const hasOvPub = overlay?.overriddenEntries?.has(`published:${id}`);
    const ovPub = hasOvPub ? overlay.overriddenEntries.get(`published:${id}`) : undefined;
    if (ovPub) return { space, id, version: ovPub.version, shortRef: null };
    const hasOvCand = overlay?.overriddenEntries?.has(`candidate:${id}`);
    const ovCand = hasOvCand ? overlay.overriddenEntries.get(`candidate:${id}`) : undefined;
    if (hasOvPub && ovPub === null) {
      if (ovCand) return { space, id, version: ovCand.version, shortRef: null };
      if (!hasOvCand) {
        const candRow = indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'candidate' AND lifecycle = 'active' LIMIT 1")
          .get(id);
        if (candRow) return { space, id, version: candRow.version, shortRef: null };
      }
      return { space, id, version: null, shortRef: null };
    }
    const row = indexDb
      .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
      .get(id);
    if (row) {
      if (hasOvCand && ovCand === null && row.version) {
        const pubCheck = indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'published' AND lifecycle = 'active' LIMIT 1")
          .get(id);
        return { space, id, version: pubCheck?.version ?? null, shortRef: null };
      }
      return { space, id, version: row.version, shortRef: null };
    }
    if (ovCand) return { space, id, version: ovCand.version, shortRef: null };
  }
  if (space === 'corpus' && !target.version) {
    const row = indexDb.prepare('SELECT content_hash FROM corpus_records WHERE corpus_id = ?').get(id);
    if (row) return { space, id, version: row.content_hash, shortRef: null };
  }
  return { space, id, version: target.version ?? null, shortRef: null };
}

function loadEntryWithClaims(root, indexDb, overlay, space, id, version) {
  // Check Read-Bracket overlay first (distinguishing explicit deletion null from absent!)
  let deletedPublished = false;
  let deletedCandidate = false;
  for (const pub of ['published', 'candidate']) {
    const key = `${pub}:${id}`;
    if (overlay?.overriddenEntries?.has(key)) {
      const ov = overlay.overriddenEntries.get(key);
      if (ov === null) {
        if (pub === 'published') deletedPublished = true;
        else deletedCandidate = true;
        continue;
      }
      if (ov && (!version || ov.version === version)) {
        return { entry: ov, claims: ov.claims ?? [] };
      }
    }
  }
  const row = version
    ? indexDb.prepare('SELECT * FROM entries WHERE space = ? AND id = ? AND version = ?').get(space, id, version)
    : indexDb.prepare("SELECT * FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(space, id);
  if (row) {
    if (!version && ((row.publication === 'published' && deletedPublished) || (row.publication === 'candidate' && deletedCandidate))) {
      return null;
    }
    const claims = indexDb
      .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
      .all(row.space, row.id, row.version)
      .map((c) => ({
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
        conditions: parseJson(c.conditions_json, {}),
        parameters: parseJson(c.parameters_json, {}),
        evidenceRefs: parseJson(c.evidence_refs_json, []),
      }));
    return {
      entry: {
        space: row.space,
        id: row.id,
        version: row.version,
        publication: row.publication,
        form: row.form,
        memType: row.mem_type,
        cognitionKind: row.cognition_kind,
        knowledgeKind: row.knowledge_kind,
        ruleKind: row.rule_kind,
        strength: row.strength,
        principleScope: row.principle_scope,
        verification: row.verification,
        lifecycle: row.lifecycle,
        title: row.title,
        purpose: row.purpose,
        body: row.body,
        tags: parseJson(row.tags_json, []),
        aliases: parseJson(row.aliases_json, []),
        applicability: parseJson(row.applicability_json, []),
        parameters: parseJson(row.parameters_json, {}),
        projectIds: parseJson(row.project_ids_json, []),
        memberships: parseJson(row.memberships_json, []),
        basis: parseJson(row.basis_json, []),
        provenance: parseJson(row.provenance_json, {}),
        skillManifest: parseJson(row.skill_manifest_json, null),
        eventAt: row.event_at,
        outcome: row.outcome,
        zone: row.zone ?? null,
        track: row.track ?? null,
        projectStatus: row.project_status ?? null,
        timelineModule: row.timeline_module ?? null,
        ideaStatus: row.idea_status ?? null,
        privacy: row.privacy ?? 'private',
        currentStage: row.current_stage ?? null,
        nextStep: row.next_step ?? null,
        userMaintained: Boolean(row.user_maintained),
        selfKind: row.self_kind ?? null,
        craftKind: row.craft_kind ?? null,
        openQuestions: parseJson(row.open_questions_json, []),
        falsifiedReason: row.falsified_reason ?? null,
        historical: Boolean(row.historical),
        relPath: row.rel_path,
      },
      claims,
    };
  }
  // Historical archive fallback when exact version requested
  if (version) {
    const blob = readImmutableArchiveBlob(root, id, version);
    if (blob !== null) {
      return {
        entry: {
          space,
          id,
          version,
          publication: 'archived',
          form: 'memory',
          memType: 'knowledge',
          verification: 'unknown',
          lifecycle: 'archived',
          title: id,
          purpose: '',
          body: blob,
          tags: [],
          aliases: [],
          memberships: [],
          basis: [],
          provenance: {},
        },
        claims: [],
      };
    }
  }
  return null;
}

export class WorkHandlers {
  constructor({ root, stateDb, indexDb, writerBridge = null, host, runtimeDir } = {}) {
    this.root = path.resolve(root);
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.writerBridge = writerBridge; // If present (main MCP thread), writes delegate to control-worker
    this.host = host;
    this.runtimeDir = runtimeDir;
    this.session = stateDb && !stateDb._isReadOnly ? new TaskSessionManager(stateDb) : null;
    this.readSession = stateDb ? new TaskSessionManager(stateDb) : null;
  }

  _bindRefSafe(taskId, info) {
    if (this.session) {
      return this.session.bindRef(taskId, info);
    }
    return null;
  }

  // 1. memory_catalog (Spec §3.3.1)
  handleCatalog(args = {}) {
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 25));
    const view = args.view === 'relations' ? 'relations' : 'children';
    const taskId = args.task || `work-${crypto.randomUUID()}`;
    if (this.session) this.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });

    const bracket = runReadBracket(this.stateDb, this.indexDb, this.root, ({ visibility, overlay }) => {
      const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(this.indexDb, overlay);
      const nodes = Array.isArray(args.nodes) ? args.nodes : [];

      if (nodes.length === 0) {
        // v0.14 Pure 5+1 root catalog: @zone:* virtual directories + core/domain/project/skill
        const zoneList = ['self', 'project', 'knowledge', 'idea', 'craft'];
        const zoneCounts = this.indexDb
          .prepare("SELECT COALESCE(zone, 'knowledge') AS z, COUNT(*) AS cnt FROM entries WHERE space = 'main' AND lifecycle = 'active' GROUP BY COALESCE(zone, 'knowledge')")
          .all();
        const zoneCountMap = Object.fromEntries(zoneCounts.map((r) => [r.z, r.cnt]));
        const virtualDirs = zoneList.map((z) => ({
          id: `@zone:${z}`,
          space: 'main',
          virtual: true,
          form: 'virtual',
          zone: z,
          count: zoneCountMap[z] ?? 0,
        }));

        // Count direct timeline children per project
        const allActiveMemberships = this.indexDb
          .prepare("SELECT memberships_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND form = 'memory'")
          .all();
        const nodeCountById = new Map();
        for (const mr of allActiveMemberships) {
          for (const m of parseJson(mr.memberships_json, [])) {
            const mid = m?.id ?? m;
            if (mid) nodeCountById.set(mid, (nodeCountById.get(mid) ?? 0) + 1);
          }
        }

        const topRows = this.indexDb.prepare(`
          SELECT * FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
            AND (form = 'skill' OR (form = 'cognition' AND cognition_kind IN ('core', 'domain', 'project')))
          ORDER BY CASE cognition_kind WHEN 'core' THEN 0 WHEN 'domain' THEN 1 WHEN 'project' THEN 2 ELSE 3 END, id ASC
          LIMIT ?
        `).all(limit);

        const items = topRows.map((r) => {
          const entry = {
            space: r.space, id: r.id, version: r.version, publication: r.publication, form: r.form,
            memType: r.mem_type, cognitionKind: r.cognition_kind, ruleKind: r.rule_kind,
            verification: r.verification, lifecycle: r.lifecycle, title: r.title, purpose: r.purpose,
            provenance: parseJson(r.provenance_json, {}), basis: parseJson(r.basis_json, []),
          };
          const restr = evaluateRestrictions(entry, { leafEvents, allEventsByFeedbackId: latestByFeedbackId, requestedConditions: args.conditions ?? {} });
          const ref = this._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
          return {
            ...(ref ? { ref } : {}),
            space: r.space,
            id: r.id,
            version: r.version,
            form: r.form,
            type: r.cognition_kind ?? r.mem_type ?? r.form,
            zone: r.zone ?? null,
            track: r.track ?? null,
            projectStatus: r.project_status ?? null,
            currentStage: r.current_stage ?? null,
            nextStep: r.next_step ?? null,
            openQuestions: parseJson(r.open_questions_json, []),
            privacy: r.privacy ?? 'private',
            nodeCount: nodeCountById.get(r.id) ?? 0,
            title: r.title,
            purpose: r.purpose,
            state: formatEntryState(entry, restr),
          };
        });

        return { task: taskId, snapshotId: visibility.snapshot_id, view, virtualDirs, items };
      }

      // Specific nodes requested
      const sections = [];
      const isBatchNodes = nodes.length > 1;
      for (const rawNodeLoc of nodes) {
        try {
          let nodeLoc = rawNodeLoc;
          if (nodeLoc?.id === '@workspace') {
            if (!args._workspaceProjectId) {
              throw new Error('当前未识别到匹配的工作区项目（@workspace）；请显式传入具体项目 id。');
            }
            nodeLoc = { ...nodeLoc, id: args._workspaceProjectId };
          }
          if (typeof nodeLoc.id === 'string' && nodeLoc.id.startsWith('@zone:')) {
            const z = nodeLoc.id.slice('@zone:'.length);
            const rows = this.indexDb
              .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND COALESCE(zone, 'knowledge') = ? ORDER BY publication = 'published' DESC, COALESCE(event_at, '') DESC, id ASC LIMIT ?")
              .all(z, limit);
            sections.push({
              node: { id: nodeLoc.id, virtual: true, zone: z },
              children: rows.map((r) => {
                const ref = this._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
                return {
                  ...(ref ? { ref } : {}),
                  space: r.space,
                  id: r.id,
                  version: r.version,
                  form: r.form,
                  type: r.cognition_kind ?? r.mem_type ?? r.form,
                  zone: r.zone ?? z,
                  knowledgeKind: r.knowledge_kind ?? null,
                  track: r.track ?? null,
                  projectStatus: r.project_status ?? null,
                  eventAt: r.event_at ?? null,
                  timelineModule: r.timeline_module ?? null,
                  ideaStatus: r.idea_status ?? null,
                  historical: Boolean(r.historical),
                  title: r.title,
                  publication: r.publication,
                  verification: r.verification,
                };
              }),
            });
            continue;
          }
          if (typeof nodeLoc.id === 'string' && nodeLoc.id.startsWith('@type:')) {
            throw new Error('v0.14.0 已移除旧 @type:* 虚拟目录；请改用 @zone:self|project|knowledge|idea|craft。');
          }

          const resolved = resolveTargetLocator(this.indexDb, this.readSession, taskId, nodeLoc, overlay);
          if (view === 'relations') {
            const outgoing = this.indexDb
              .prepare('SELECT to_id, to_version, rel_type, reason FROM graph_edges WHERE space = ? AND from_id = ?')
              .all(resolved.space, resolved.id);
            const incoming = this.indexDb
              .prepare('SELECT from_id, from_version, rel_type, reason FROM graph_edges WHERE space = ? AND to_id = ?')
              .all(resolved.space, resolved.id);
            sections.push({
              node: resolved,
              relations: {
                outgoing: outgoing.map((e) => ({ targetId: e.to_id, targetVersion: e.to_version, type: e.rel_type, reason: e.reason })),
                incoming: incoming.map((e) => ({ sourceId: e.from_id, sourceVersion: e.from_version, type: e.rel_type, reason: e.reason })),
              },
            });
          } else {
            // Children: chronological timeline order (event_at DESC NULLS LAST, id ASC)
            const allActive = this.indexDb
              .prepare("SELECT * FROM entries WHERE space = ? AND lifecycle = 'active' ORDER BY CASE WHEN event_at IS NULL OR event_at = '' THEN 1 ELSE 0 END, event_at DESC, publication = 'published' DESC, id ASC")
              .all(resolved.space);
            const children = allActive
              .filter((r) => parseJson(r.memberships_json, []).some((m) => (m.id ?? m) === resolved.id))
              .slice(0, limit)
              .map((r) => {
                const ref = this._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
                return {
                  ...(ref ? { ref } : {}),
                  space: r.space,
                  id: r.id,
                  version: r.version,
                  form: r.form,
                  type: r.cognition_kind ?? r.mem_type ?? r.form,
                  zone: r.zone ?? null,
                  knowledgeKind: r.knowledge_kind ?? null,
                  eventAt: r.event_at ?? null,
                  timelineModule: r.timeline_module ?? null,
                  historical: Boolean(r.historical),
                  title: r.title,
                  purpose: r.purpose,
                  publication: r.publication,
                  verification: r.verification,
                };
              });
            sections.push({ node: resolved, children });
          }
        } catch (err) {
          if (isBatchNodes) {
            sections.push({ node: rawNodeLoc ?? null, error: err?.message ?? String(err) });
            continue;
          }
          throw err;
        }
      }

      return { task: taskId, snapshotId: visibility.snapshot_id, view, sections };
    }, { host: this.host, runtimeDir: this.runtimeDir });

    return bracket.response;
  }

  // 2. memory_search (Spec §3.3.2)
  handleSearch(args = {}) {
    const taskId = args.task || `work-${crypto.randomUUID()}`;
    if (this.session) this.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
    const maxTokens = args.maxTokens ? Math.max(100, Math.min(32000, Number(args.maxTokens))) : null;

    // Preload active project IDs once per search call instead of querying inside formatItem loop
    const projectIdsSet = new Set(
      this.indexDb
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
      const ref = this._bindRefSafe(taskId, { space: it.space, id: it.id, version: it.version, deliveredLevel: 'located' });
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
      const policy = loadPolicy(this.root, { host: this.host, runtimeDir: this.runtimeDir });
      for (const qSpec of args.queries.slice(0, 6)) {
        const res = searchMemory({
          root: this.root,
          stateDb: this.stateDb,
          indexDb: this.indexDb,
          query: qSpec.query,
          source: 'memory',
          filter: qSpec.filter ?? args.filter ?? {},
          conditions: args.conditions ?? {},
          prioritizePublished,
          limit: qSpec.limit ?? limit,
          host: this.host,
          runtimeDir: this.runtimeDir,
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
        const mergeDesc = mergeDomains.size > 0 ? collectCognitionDescendants(this.indexDb, [...mergeDomains]) : null;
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
      root: this.root,
      stateDb: this.stateDb,
      indexDb: this.indexDb,
      query: args.query,
      source: args.source ?? 'memory',
      filter: args.filter ?? {},
      corpusFilters: args.corpusFilters ?? {},
      conditions: args.conditions ?? {},
      prioritizePublished,
      limit,
      host: this.host,
      runtimeDir: this.runtimeDir,
    });

    const formattedItems = res.items.map(formatItem);
    const budgetedItems = applySearchTokenBudget(formattedItems);
    const shownKeys = new Set(budgetedItems.items.map((x) => `${x.id}:${x.version}`));
    const extraCandidates = prioritizePublished
      ? (res.candidateItems ?? [])
          .filter((c) => !shownKeys.has(`${c.id}:${c.version}`))
          .slice(0, 3)
          .map((c) => {
            const ref = this._bindRefSafe(taskId, { space: c.space, id: c.id, version: c.version, deliveredLevel: 'located' });
            return { ...(ref ? { ref } : {}), id: c.id, version: c.version, title: c.title, publication: c.publication, canApply: false };
          })
      : [];
    const formattedCorpus = (res.corpusItems ?? []).map((c) => {
      const ref = this._bindRefSafe(taskId, { space: 'corpus', id: c.id, version: c.version, deliveredLevel: 'located' });
      return { ...(ref ? { ref } : {}), ...c };
    });
    const budgetedCorpus = applySearchTokenBudget(formattedCorpus);
    const anyTruncated = budgetedItems.truncated || budgetedCorpus.truncated;

    const formattedColdFallback = (res.coldFallbackItems ?? []).map((c) => {
      const ref = this._bindRefSafe(taskId, { space: 'corpus', id: c.id, version: c.version, deliveredLevel: 'located' });
      return { ...(ref ? { ref } : {}), ...c };
    });

    return {
      task: taskId,
      lookupId: res.lookupId,
      snapshotId: res.snapshotId,
      feedbackEpoch: res.feedbackEpoch,
      recallTier: res.recallTier,
      items: budgetedItems.items,
      layers: res.layers ?? { formalIds: [], ideaIds: [], historicalIds: [] },
      ...(extraCandidates.length ? { candidates: extraCandidates } : {}),
      ...(budgetedCorpus.items.length ? { corpusItems: budgetedCorpus.items } : {}),
      ...(formattedColdFallback.length ? { coldFallbackItems: formattedColdFallback, coldFallbackHint: res.coldFallbackHint } : {}),
      ...(anyTruncated ? { truncated: true } : {}),
    };
  }

  // 3. memory_read (Spec §3.3.3)
  handleRead(args = {}) {
    const taskId = args.task || `work-${crypto.randomUUID()}`;
    if (this.session) this.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
    const maxTokens = Math.max(100, Math.min(32000, Number(args.maxTokens) || 2400));

    // Resolve optional cursor to resume truncated read cleanly
    let reqItems = Array.isArray(args.items) ? [...args.items] : [];
    if (args.cursor) {
      const cur = this.readSession?.readCursor(args.cursor);
      if (!cur) throw new Error(`Unknown or expired cursor '${args.cursor}'.`);
      const p = cur.payload ?? {};
      const resumedItem = {
        target: p.target,
        part: p.part ?? 'body',
        range: { start: Number(p.nextStart) || 0 },
      };
      if (reqItems.length === 0) {
        reqItems = [resumedItem];
      } else {
        reqItems[0] = { ...reqItems[0], ...resumedItem, target: reqItems[0].target ?? resumedItem.target };
      }
    }

    const pendingOps = { deliveryRanges: [], pendingCursors: [] };
    const isBatch = reqItems.length > 1;

    const bracket = runReadBracket(this.stateDb, this.indexDb, this.root, ({ visibility, overlay }) => {
      const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(this.indexDb, overlay);
      const outItems = [];
      let remainingTokens = maxTokens;

      for (const reqItem of reqItems) {
        const section = reqItem.section ?? 'body';
        let rawTarget = reqItem.target;
        if (rawTarget?.id === '@workspace') {
          if (args._workspaceProjectId) {
            rawTarget = { ...rawTarget, id: args._workspaceProjectId };
          } else {
            const msg = '当前未识别到匹配的工作区项目（@workspace）；请显式传入具体项目 id。';
            if (isBatch) {
              outItems.push({ target: rawTarget, error: msg });
              continue;
            }
            throw new Error(msg);
          }
        }
        let resolved;
        try {
          resolved = resolveTargetLocator(this.indexDb, this.readSession, taskId, rawTarget, overlay);
        } catch (err) {
          if (isBatch) {
            outItems.push({ target: rawTarget ?? null, error: err?.message ?? String(err) });
            continue;
          }
          throw err;
        }

        // Feedback / counterexample reading (space === 'feedback' -> F# refs)
        if (resolved.space === 'feedback') {
          const evRow = this.indexDb
            .prepare('SELECT * FROM observation_events WHERE event_id = ? OR feedback_id = ? ORDER BY feedback_revision DESC LIMIT 1')
            .get(resolved.id, resolved.id);
          if (!evRow) {
            outItems.push({ target: resolved, error: 'not_found' });
            continue;
          }
          const fbText = [
            `eventId: ${evRow.event_id}`,
            `entry: ${evRow.id}@${evRow.version}${evRow.claim_id ? `#${evRow.claim_id}` : ''}`,
            `verdict: ${evRow.verdict} (${evRow.method})`,
            evRow.scope_json && evRow.scope_json !== '{}' ? `scope: ${evRow.scope_json}` : null,
            evRow.parameters_json && evRow.parameters_json !== '{}' ? `parameters: ${evRow.parameters_json}` : null,
            evRow.user_quote ? `userQuote: ${evRow.user_quote}` : null,
            `evidence: ${evRow.evidence}`,
          ].filter(Boolean).join('\n');
          const sliced = sliceCodePoints(fbText, reqItem.range?.start ?? 0, reqItem.range?.end);
          const ref = resolved.shortRef || this._bindRefSafe(taskId, {
            space: 'feedback',
            id: evRow.event_id,
            version: String(evRow.feedback_revision ?? 1),
            deliveredLevel: sliced.truncated ? 'partial_body' : 'full_body',
            bodyTotal: sliced.total,
          });
          if (this.session && ref) {
            this.session.recordDeliveryRange(taskId, ref, reqItem.part ?? 'body', sliced.start, sliced.end, sliced.total);
          } else if (!this.session) {
            pendingOps.deliveryRanges.push({
              space: 'feedback', id: evRow.event_id, version: String(evRow.feedback_revision ?? 1),
              shortRef: ref ?? null, partName: reqItem.part ?? 'body', start: sliced.start, end: sliced.end, total: sliced.total,
            });
          }
          outItems.push({
            ...(ref ? { ref } : {}),
            space: 'feedback',
            id: evRow.event_id,
            version: String(evRow.feedback_revision ?? 1),
            feedbackId: evRow.feedback_id,
            entryId: evRow.id,
            claimId: evRow.claim_id,
            verdict: evRow.verdict,
            content: sliced.text,
            range: { start: sliced.start, end: sliced.end, total: sliced.total },
            truncated: sliced.truncated,
          });
          continue;
        }

        // Corpus reading
        if (resolved.space === 'corpus') {
          const found = readCorpusRecordById(this.root, this.indexDb, resolved.id);
          if (!found) {
            outItems.push({ target: resolved, error: 'not_found' });
            continue;
          }
          const fullText = found.record.messages.map((m, i) => `[${i}] ${m.role}(${m.kind}): ${m.content}`).join('\n\n');
          const sliced = sliceCodePoints(fullText, reqItem.range?.start ?? 0, reqItem.range?.end);
          const ref = resolved.shortRef || this._bindRefSafe(taskId, { space: 'corpus', id: resolved.id, version: found.row.content_hash, deliveredLevel: sliced.truncated ? 'partial_body' : 'full_body', bodyTotal: sliced.total });
          if (this.session && ref) {
            this.session.recordDeliveryRange(taskId, ref, reqItem.part ?? 'body', sliced.start, sliced.end, sliced.total);
          } else if (!this.session) {
            pendingOps.deliveryRanges.push({
              space: 'corpus', id: resolved.id, version: found.row.content_hash,
              shortRef: ref ?? null, partName: reqItem.part ?? 'body', start: sliced.start, end: sliced.end, total: sliced.total,
            });
          }
          const occurredAt = found.record?.time?.completedAt
            ? String(found.record.time.completedAt).slice(0, 10)
            : (found.row.completed_at ? new Date(found.row.completed_at).toISOString().slice(0, 10) : null);
          const sessionWindow = reqItem.contextWindow
            ? loadCorpusSessionWindow(this.root, this.indexDb, resolved.id, {
                beforeTurns: reqItem.beforeTurns ?? 2,
                afterTurns: reqItem.afterTurns ?? 1,
                maxContextChars: reqItem.maxContextChars ?? 4000,
              })
            : null;
          outItems.push({
            ...(ref ? { ref } : {}),
            space: 'corpus',
            id: resolved.id,
            version: found.row.content_hash,
            turnKind: found.row.turn_kind,
            projectKey: found.row.project_key,
            projectConfidence: found.row.project_confidence,
            ...(occurredAt ? { occurredAt } : {}),
            content: sliced.text,
            range: { start: sliced.start, end: sliced.end, total: sliced.total },
            truncated: sliced.truncated,
            ...(sessionWindow ? { sessionWindow } : {}),
          });
          continue;
        }

        // Memory / Cognition / Skill reading
        const loaded = loadEntryWithClaims(this.root, this.indexDb, overlay, resolved.space, resolved.id, resolved.version);
        if (!loaded) {
          outItems.push({ target: resolved, error: 'not_found' });
          continue;
        }
        const { entry, claims } = loaded;
        // Share exact parameter/condition matching with memory_search (P1 #2)
        let savedTaskConditions = {};
        if (this.stateDb && taskId) {
          try {
            const wt = this.stateDb.prepare('SELECT conditions_json FROM work_tasks WHERE task_id = ?').get(taskId);
            if (wt?.conditions_json) savedTaskConditions = parseJson(wt.conditions_json, {});
          } catch {}
        }
        const mergedConditions = { ...savedTaskConditions, ...(args.conditions ?? {}) };
        const paramEval = matchParameters({
          query: reqItem.claim ?? '',
          conditions: mergedConditions,
          candidateParameters: entry.parameters ?? {},
          candidateClaims: claims,
          displayedText: `${entry.title}\n${entry.body ?? ''}`,
          extractFromText: false,
        });
        const restr = evaluateRestrictions(entry, {
          claims,
          leafEvents,
          allEventsByFeedbackId: latestByFeedbackId,
          requestedConditions: mergedConditions,
          requestedParameters: paramEval.requested.parameters,
        });
        const entryState = formatEntryState(entry, restr, paramEval);
        const ref = resolved.shortRef || this._bindRefSafe(taskId, { space: entry.space, id: entry.id, version: entry.version, deliveredLevel: 'metadata' });

        // section = 'task_context' — One-shot project recovery (Spec §3.3.3)!
        if (section === 'task_context') {
          const workDoc = readProjectWorkProgress(this.root, entry.id, { host: this.host, runtimeDir: this.runtimeDir });
          const activeWorks = workDoc.works.filter((w) => w.status !== 'completed');
          const completedWorks = workDoc.works.filter((w) => w.status === 'completed');
          const activeWork =
            activeWorks.find((w) => w.workId === workDoc.activeWorkId) ??
            activeWorks[0] ??
            workDoc.works.find((w) => w.workId === workDoc.activeWorkId) ??
            workDoc.works[0] ??
            null;
          const effectiveWorkspaceRoot = args.workspaceRoot ?? args._workspaceRoot ?? null;
          const artifactDrift = activeWork && effectiveWorkspaceRoot
            ? verifyWorkArtifactDigests(activeWork, effectiveWorkspaceRoot)
            : null;

          // Collect all active entries belonging to this project via cognition hierarchy (project + child topics)
          // and only accept project_ids_json matches when the entry isn't exclusively owned by a different project's hierarchy!
          const allActive = this.indexDb
            .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'")
            .all();
          const projectDesc = collectCognitionDescendants(this.indexDb, [entry.id]);
          const otherProjectRoots = allActive
            .filter((r) => r.form === 'cognition' && r.cognition_kind === 'project' && r.id !== entry.id)
            .map((r) => r.id);
          const otherProjectDesc = otherProjectRoots.length > 0
            ? collectCognitionDescendants(this.indexDb, otherProjectRoots)
            : new Set();

          const projectMembers = allActive.filter((r) => {
            const idL = r.id.toLowerCase();
            if (r.id === entry.id || projectDesc.has(idL)) return true;
            const mems = parseJson(r.memberships_json, []);
            if (mems.some((m) => projectDesc.has(String(m.id ?? m).toLowerCase()))) return true;
            // Fallback to project_ids_json only if not exclusively anchored in another project's topic tree
            const pIds = parseJson(r.project_ids_json, []);
            if (pIds.includes(entry.id)) {
              const ownedByOtherTree = otherProjectDesc.has(idL) || mems.some((m) => otherProjectDesc.has(String(m.id ?? m).toLowerCase()));
              return !ownedByOtherTree;
            }
            return false;
          });
          const memberIds = new Set(projectMembers.map((r) => r.id));

          // Active decisions, verified & published key facts, milestones & pitfalls (including open negative review cases)
          const activeDecisions = [];
          const verifiedKeyClaims = [];
          const publishedKeyFacts = [];
          const recentMilestones = [];
          const knownFailuresAndPitfalls = [];
          const candidateNextReads = [];
          const selOpenReviews = this.indexDb.prepare(
            "SELECT review_id, status, escalation_kind, flag_type, evidence, claim_id FROM review_cases WHERE (id = ? OR target_ids_json LIKE ?) AND ((status = 'open' AND flag_type IN ('refutes', 'rolled_back', 'outdated')) OR status IN ('pending_final', 'awaiting_user'))",
          );
          const dateFromRow = (row) => {
            if (row.event_at && /^\d{4}-\d{2}-\d{2}/.test(String(row.event_at))) return String(row.event_at).slice(0, 10);
            const m = String(row.title || row.id || '').match(/(20\d{2}[-/.]\d{2}[-/.]\d{2})/);
            if (m) return m[1].replace(/[/.]/g, '-');
            return null;
          };

          for (const mRow of projectMembers) {
            const mEntry = {
              space: mRow.space, id: mRow.id, version: mRow.version, publication: mRow.publication,
              form: mRow.form, memType: mRow.mem_type, cognitionKind: mRow.cognition_kind,
              ruleKind: mRow.rule_kind, verification: mRow.verification, lifecycle: mRow.lifecycle,
              title: mRow.title, purpose: mRow.purpose, provenance: parseJson(mRow.provenance_json, {}),
              basis: parseJson(mRow.basis_json, []),
            };
            const mClaims = this.indexDb
              .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
              .all(mRow.space, mRow.id, mRow.version)
              .map((c) => ({
                claimId: c.claim_id, claimVersion: c.claim_version, statement: c.statement,
                conditions: parseJson(c.conditions_json, {}), parameters: parseJson(c.parameters_json, {}),
              }));
            const mRestr = evaluateRestrictions(mEntry, {
              claims: mClaims, leafEvents, allEventsByFeedbackId: latestByFeedbackId, requestedConditions: mergedConditions,
            });
            const mRef = this._bindRefSafe(taskId, { space: mRow.space, id: mRow.id, version: mRow.version, deliveredLevel: 'located' });
            const refPart = mRef ? { ref: mRef } : {};
            const rowDate = dateFromRow(mRow);

            if (mRow.mem_type === 'decision' && mRestr.useState === 'effective') {
              activeDecisions.push({ ...refPart, id: mRow.id, version: mRow.version, title: mRow.title, purpose: mRow.purpose });
            }
            if (mRow.verification === 'verified' && mRestr.useState === 'effective') {
              if (mClaims.length > 0) {
                for (const c of mClaims) {
                  if (!mRestr.claimRestrictions[c.claimId]?.length) {
                    verifiedKeyClaims.push({ ...refPart, id: mRow.id, version: mRow.version, claimId: c.claimId, claimVersion: c.claimVersion, statement: c.statement, parameters: c.parameters });
                  }
                }
              } else {
                verifiedKeyClaims.push({ ...refPart, id: mRow.id, version: mRow.version, title: mRow.title, purpose: mRow.purpose });
              }
            }
            // Concise published key facts for single-call projectBrief (never blank just because only 8/149 entries have `verified`!)
            if (mRow.id !== entry.id && mRestr.useState === 'effective') {
              const isVer = mRow.verification === 'verified';
              if (mClaims.length > 0) {
                const topClaims = mClaims.filter((c) => !mRestr.claimRestrictions[c.claimId]?.length).slice(0, 2);
                for (const c of topClaims) {
                  publishedKeyFacts.push({
                    ...refPart,
                    id: mRow.id,
                    title: mRow.title,
                    statement: String(c.statement ?? '').slice(0, 220),
                    verified: isVer,
                    date: rowDate,
                    updatedAt: mRow.updated_at ?? 0,
                  });
                }
              } else if (mRow.purpose || mRow.title) {
                publishedKeyFacts.push({
                  ...refPart,
                  id: mRow.id,
                  title: mRow.title,
                  statement: String(mRow.purpose || mRow.title).slice(0, 220),
                  verified: isVer,
                  date: rowDate,
                  updatedAt: mRow.updated_at ?? 0,
                });
              }
              if (mRow.mem_type === 'experience' || mRow.mem_type === 'decision') {
                const takeaway = mClaims[0]?.statement || mRow.purpose || mRow.title;
                recentMilestones.push({
                  ...refPart,
                  id: mRow.id,
                  type: mRow.mem_type,
                  date: rowDate,
                  title: mRow.title,
                  takeaway: String(takeaway ?? '').slice(0, 200),
                  updatedAt: mRow.updated_at ?? 0,
                });
              }
            }
            if (mRow.mem_type === 'experience' && mRow.outcome === 'failure') {
              knownFailuresAndPitfalls.push({ kind: 'failure_experience', ...refPart, id: mRow.id, version: mRow.version, title: mRow.title, eventAt: mRow.event_at });
            }
            if (mRestr.restrictions.length > 0 || Object.keys(mRestr.claimRestrictions).length > 0) {
              knownFailuresAndPitfalls.push({
                kind: 'active_counterexample',
                ...refPart,
                id: mRow.id,
                version: mRow.version,
                title: mRow.title,
                useState: mRestr.useState,
                restrictions: mRestr.restrictions,
                claimRestrictions: mRestr.claimRestrictions,
              });
            }
            const openNegReviews = selOpenReviews.all(mRow.id, `%"${mRow.id}"%`);
            for (const rv of openNegReviews) {
              const isEscalation = rv.status === 'pending_final' || rv.status === 'awaiting_user';
              knownFailuresAndPitfalls.push({
                kind: isEscalation ? 'pending_escalation' : 'open_review_flag',
                ...refPart,
                id: mRow.id,
                version: mRow.version,
                title: mRow.title,
                status: rv.status,
                flagType: rv.flag_type,
                ...(rv.escalation_kind ? { escalationKind: rv.escalation_kind } : {}),
                reviewId: rv.review_id,
                claimId: rv.claim_id || '',
                evidence: rv.evidence,
              });
            }
            if (mRow.id !== entry.id) {
              candidateNextReads.push({
                ...refPart,
                id: mRow.id,
                version: mRow.version,
                title: mRow.title,
                type: mRow.cognition_kind ?? mRow.mem_type ?? mRow.form,
                date: rowDate,
                updatedAt: mRow.updated_at ?? 0,
              });
            }
          }

          // Sort recent milestones & key facts by recency / verification for crisp single-call briefing
          recentMilestones.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || b.updatedAt - a.updatedAt);
          publishedKeyFacts.sort((a, b) => Number(b.verified) - Number(a.verified) || String(b.date || '').localeCompare(String(a.date || '')) || b.updatedAt - a.updatedAt);
          candidateNextReads.sort((a, b) => Number(b.type === 'topic') - Number(a.type === 'topic') || String(b.date || '').localeCompare(String(a.date || '')) || b.updatedAt - a.updatedAt);
          const nextReadRefs = candidateNextReads.slice(0, 8).map(({ date: _d, updatedAt: _u, ...rest }) => rest);

          // Pending deferred gaps from stateDb
          const gaps = this.stateDb
            ? this.stateDb
                .prepare("SELECT * FROM deferred_gaps WHERE status = 'waiting' AND (project_key = ? OR related_entry_id = ?) ORDER BY occurrence_count DESC LIMIT 10")
                .all(entry.id, entry.id)
                .map((g) => ({
                  gapKey: g.gap_key,
                  relatedEntryId: g.related_entry_id,
                  relatedClaimId: g.related_claim_id,
                  missingCondition: g.missing_condition,
                  occurrenceCount: g.occurrence_count,
                }))
            : [];

          // Build single-call concise projectBrief (eliminates multi-round body reads to learn current project state!)
          const summaryText = String(entry.body ?? entry.purpose ?? '')
            .replace(/^#\s+.*\r?\n+/m, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 420);
          const latestRecordedAt = recentMilestones.find((m) => m.date)?.date
            ?? publishedKeyFacts.find((f) => f.date)?.date
            ?? null;
          const openIssues = [...new Set([
            ...(entry.openQuestions ?? []),
            ...(activeWork?.openIssues ?? []),
            ...(activeWork?.pending ?? []),
            ...(activeWork?.blockedBy ?? []).map((b) => `阻塞：${b}`),
            ...gaps.map((g) => `待补证：${g.missingCondition}`),
            ...knownFailuresAndPitfalls
              .filter((p) => p.kind === 'open_review_flag' || p.kind === 'pending_escalation')
              .map((p) => p.kind === 'pending_escalation'
                ? `待裁决(${p.status})：${p.title} — ${String(p.evidence ?? '').slice(0, 120)}`
                : `待审(${p.flagType})：${p.title} — ${String(p.evidence ?? '').slice(0, 120)}`),
          ])].slice(0, 12);

          const projectBrief = {
            summary: summaryText,
            currentState: activeWork
              ? {
                  hasLiveWorkCheckpoint: true,
                  status: activeWork.status,
                  stage: activeWork.stage || null,
                  goal: activeWork.goal,
                  completed: (activeWork.completed ?? []).slice(-4),
                  nextAction: activeWork.nextAction || null,
                  lastConfirmedAt: activeWork.lastConfirmedAt,
                }
              : {
                  hasLiveWorkCheckpoint: false,
                  latestRecordedAt,
                  recentMilestones: recentMilestones.slice(0, 3).map(({ updatedAt: _u, ...m }) => m),
                },
            keyFacts: publishedKeyFacts.slice(0, 10).map(({ updatedAt: _u, ...f }) => f),
            openIssues,
            pitfalls: [
              ...knownFailuresAndPitfalls.slice(0, 6),
              ...((activeWork?.rejectedPaths ?? []).slice(0, 4).map((rp) => ({ kind: 'rejected_path', path: rp.path, reason: rp.reason }))),
            ],
          };

          const timelineEntries = projectMembers
            .filter((mRow) => mRow.id !== entry.id && mRow.cognition_kind !== 'topic')
            .map((mRow) => ({
              id: mRow.id,
              date: dateFromRow(mRow) ?? (mRow.updated_at ? new Date(mRow.updated_at).toISOString().slice(0, 10) : null),
              module: mRow.timeline_module ?? mRow.mem_type ?? mRow.cognition_kind ?? '节点',
              status: mRow.historical ? 'superseded' : 'active',
              title: mRow.title,
              takeaway: String(mRow.purpose || mRow.body?.replace(/^#\s+.*\r?\n+/m, '').trim() || mRow.title).replace(/\s+/g, ' ').slice(0, 220),
              updatedAt: mRow.updated_at ?? 0,
            }))
            .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || b.updatedAt - a.updatedAt);

          const projectTimelineBrief = {
            projectCard: {
              id: entry.id,
              title: entry.title,
              track: entry.track ?? 'research',
              projectStatus: entry.projectStatus ?? 'active',
              purpose: entry.purpose,
              currentStage: entry.currentStage ?? activeWork?.stage ?? null,
              nextStep: entry.nextStep ?? activeWork?.nextAction ?? null,
              openQuestions: entry.openQuestions ?? [],
            },
            timelineIndex: timelineEntries.map(({ id: tid, date, module, status, title }) => ({ id: tid, date, module, status, title })),
            recentNodes: timelineEntries
              .filter((t) => t.status === 'active')
              .slice(0, 4)
              .map(({ id: tid, date, module, title, takeaway }) => ({ id: tid, date, module, title, takeaway })),
            supersededCount: timelineEntries.filter((t) => t.status === 'superseded').length,
          };

          outItems.push({
            ...(ref ? { ref } : {}),
            space: entry.space,
            id: entry.id,
            version: entry.version,
            section: 'task_context',
            title: entry.title,
            state: entryState,
            conditionMatch: paramEval.conditionMatch,
            conflictingConditions: paramEval.conflictingConditions,
            missingLiterals: paramEval.missingLiterals,
            canApply: entryState.canApply,
            projectBrief,
            projectTimelineBrief,
            workProgress: {
              activeWork,
              activeWorks,
              completedCount: completedWorks.length,
              ...(args.includeCompleted ? { completedWorks } : {}),
              ...(artifactDrift ? { artifactDrift } : {}),
            },
            activeDecisions,
            verifiedKeyClaims: verifiedKeyClaims.slice(0, 15),
            knownFailuresAndPitfalls,
            pendingEscalations: this._queryPendingEscalationsForId(entry.id),
            deferredGaps: gaps,
            nextReadRefs,
            memberCount: memberIds.size,
          });
          continue;
        }

        // section = 'provenance'
        if (section === 'provenance') {
          const evLinks = this.indexDb
            .prepare('SELECT * FROM claim_evidence_links WHERE space = ? AND entry_id = ? AND entry_version = ?')
            .all(entry.space, entry.id, entry.version);
          outItems.push({
            ...(ref ? { ref } : {}),
            space: entry.space,
            id: entry.id,
            version: entry.version,
            section: 'provenance',
            basis: entry.basis,
            provenance: entry.provenance,
            evidenceLinks: evLinks.map((l) => ({
              claimId: l.claim_id,
              claimVersion: l.claim_version,
              sourceSpace: l.source_space,
              sourceId: l.source_id,
              sourceVersion: l.source_version,
              part: l.part_name,
              range: l.start_cp != null ? { start: l.start_cp, end: l.end_cp } : null,
              kind: l.link_kind,
              note: l.note,
            })),
          });
          continue;
        }

        // section = 'updates'
        if (section === 'updates') {
          const latestRow = this.indexDb
            .prepare("SELECT version, publication FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
            .get(entry.space, entry.id);
          const openReviews = this.indexDb
            .prepare("SELECT * FROM review_cases WHERE (id = ? OR target_ids_json LIKE ?) AND status IN ('open', 'pending_final', 'awaiting_user')")
            .all(entry.id, `%"${entry.id}"%`);
          outItems.push({
            ...(ref ? { ref } : {}),
            space: entry.space,
            id: entry.id,
            version: entry.version,
            section: 'updates',
            versionChanged: Boolean(latestRow && latestRow.version !== entry.version),
            latestVersion: latestRow?.version ?? entry.version,
            state: entryState,
            conditionMatch: paramEval.conditionMatch,
            conflictingConditions: paramEval.conflictingConditions,
            missingLiterals: paramEval.missingLiterals,
            canApply: entryState.canApply,
            openReviews: openReviews.map((r) => ({
              reviewId: r.review_id,
              status: r.status,
              escalationKind: r.escalation_kind ?? null,
              flagType: r.flag_type,
              evidence: r.evidence,
              claimId: r.claim_id,
            })),
            pendingEscalations: this._queryPendingEscalationsForId(entry.id),
          });
          continue;
        }

        // section = 'history'
        if (section === 'history') {
          const events = this.indexDb
            .prepare('SELECT * FROM observation_events WHERE id = ? ORDER BY observed_at DESC LIMIT 50')
            .all(entry.id);
          const uses = this.indexDb
            .prepare('SELECT * FROM observation_uses WHERE id = ? ORDER BY observed_at DESC LIMIT 50')
            .all(entry.id);
          outItems.push({
            ...(ref ? { ref } : {}),
            space: entry.space,
            id: entry.id,
            version: entry.version,
            section: 'history',
            events: events.map((e) => ({
              eventId: e.event_id,
              feedbackId: e.feedback_id,
              revision: e.feedback_revision,
              claimId: e.claim_id,
              claimVersion: e.claim_version,
              verdict: e.verdict,
              method: e.method,
              scope: parseJson(e.scope_json, {}),
              evidence: e.evidence,
              isLeaf: Boolean(e.is_leaf),
              isResolved: Boolean(e.is_resolved),
              observedAt: new Date(e.observed_at).toISOString(),
            })),
            uses: uses.map((u) => ({
              useKey: u.use_key,
              claimId: u.claim_id,
              claimVersion: u.claim_version,
              taskId: u.task_id,
              adoptedFor: u.adopted_for,
              outcomeState: u.outcome_state,
              observedAt: new Date(u.observed_at).toISOString(),
            })),
          });
          continue;
        }

        // Default section = 'body'
        // O(1) claim evidence lookup when reqItem.claim is passed!
        let claimEvidenceHits = null;
        if (reqItem.claim) {
          const qClaim = String(reqItem.claim).trim().toLowerCase();
          const matchedClaim = claims.find(
            (c) => c.claimId.toLowerCase() === qClaim || c.statement.toLowerCase().includes(qClaim),
          );
          if (matchedClaim) {
            const links = this.indexDb
              .prepare('SELECT * FROM claim_evidence_links WHERE space = ? AND entry_id = ? AND claim_id = ? AND claim_version = ?')
              .all(entry.space, entry.id, matchedClaim.claimId, matchedClaim.claimVersion);
            claimEvidenceHits = {
              mode: 'o1_indexed_claim',
              claim: matchedClaim,
              links: links.map((l) => ({
                sourceSpace: l.source_space,
                sourceId: l.source_id,
                sourceVersion: l.source_version,
                part: l.part_name,
                range: l.start_cp != null ? { start: l.start_cp, end: l.end_cp } : null,
              })),
            };
          } else {
            // Fallback substring search across entry_claims & body
            const bodyStr = entry.body ?? '';
            const idxPos = bodyStr.toLowerCase().indexOf(qClaim);
            claimEvidenceHits = {
              mode: 'body_locate',
              found: idxPos >= 0,
              range: idxPos >= 0 ? { start: Array.from(bodyStr.slice(0, idxPos)).length, end: Array.from(bodyStr.slice(0, idxPos + qClaim.length)).length } : null,
            };
          }
        }

        let contentText = entry.body ?? '';
        let partName = reqItem.part ?? 'body';
        if (entry.form === 'skill' && reqItem.part && reqItem.part !== 'body') {
          const layout = resolveLayout(this.root, { host: this.host, runtimeDir: this.runtimeDir });
          const skillDir = path.join(layout.skillsDir, entry.id);
          const partContent = readSkillPart(skillDir, reqItem.part);
          if (partContent !== null) contentText = partContent;
        }

        // Token budget auto-truncation by Unicode code points
        const startCp = reqItem.range?.start ?? 0;
        let endCp = reqItem.range?.end;
        const fullSlice = sliceCodePoints(contentText, startCp, endCp);
        let finalSlice = fullSlice;
        let nextCursor = null;
        if (estimateTokens(fullSlice.text) > remainingTokens && fullSlice.text.length > 80) {
          // Binary search codepoint cutoff fitting remainingTokens
          const cps = Array.from(fullSlice.text);
          let lo = 40;
          let hi = cps.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (estimateTokens(cps.slice(0, mid).join('')) <= remainingTokens) lo = mid;
            else hi = mid - 1;
          }
          finalSlice = sliceCodePoints(contentText, startCp, startCp + lo);
          const cursorPayload = {
            target: { space: entry.space, id: entry.id, version: entry.version },
            part: partName,
            nextStart: finalSlice.end,
          };
          if (this.session) {
            nextCursor = this.session.createCursor(taskId, 'memory_read', visibility.snapshot_id, cursorPayload);
          } else {
            pendingOps.pendingCursors.push({
              itemIndex: outItems.length,
              toolName: 'memory_read',
              snapshotId: visibility.snapshot_id,
              payload: cursorPayload,
            });
          }
        }
        remainingTokens = Math.max(80, remainingTokens - estimateTokens(finalSlice.text));

        if (this.session && ref) {
          this.session.recordDeliveryRange(taskId, ref, partName, finalSlice.start, finalSlice.end, finalSlice.total);
        } else if (!this.session) {
          pendingOps.deliveryRanges.push({
            space: entry.space, id: entry.id, version: entry.version,
            shortRef: ref ?? null, partName, start: finalSlice.start, end: finalSlice.end, total: finalSlice.total,
          });
        }

        // Attach liveProject summary for project cognition nodes (Spec §3.3.3)
        let liveProject = null;
        if (entry.form === 'cognition' && entry.cognitionKind === 'project') {
          const wp = readProjectWorkProgress(this.root, entry.id, { host: this.host, runtimeDir: this.runtimeDir });
          liveProject = {
            activeWorkId: wp.activeWorkId,
            activeWork: wp.works.find((w) => w.workId === wp.activeWorkId) ?? null,
          };
        }

        outItems.push({
          ...(ref ? { ref } : {}),
          space: entry.space,
          id: entry.id,
          version: entry.version,
          form: entry.form,
          type: entry.cognitionKind ?? entry.memType ?? entry.form,
          title: entry.title,
          purpose: entry.purpose,
          state: entryState,
          conditionMatch: paramEval.conditionMatch,
          conflictingConditions: paramEval.conflictingConditions,
          missingLiterals: paramEval.missingLiterals,
          canApply: entryState.canApply,
          userMaintained: Boolean(entry.userMaintained ?? entry.user_maintained),
          ...(entry.selfKind ? { selfKind: entry.selfKind } : {}),
          ...(entry.craftKind ? { craftKind: entry.craftKind } : {}),
          ...(entry.openQuestions?.length ? { openQuestions: entry.openQuestions } : {}),
          ...(entry.falsifiedReason ? { falsifiedReason: entry.falsifiedReason } : {}),
          ...(paramEval.claimMatches?.length ? { claimMatches: paramEval.claimMatches } : {}),
          ...(paramEval.parallelConditions?.length ? { parallelConditions: paramEval.parallelConditions } : {}),
          ...(paramEval.missingDistinguishingKeys?.length ? { missingDistinguishingKeys: paramEval.missingDistinguishingKeys } : {}),
          pendingEscalations: this._queryPendingEscalationsForId(entry.id),
          ...(entry.parameters && Object.keys(entry.parameters).length > 0 ? { parameters: entry.parameters } : {}),
          claims,
          part: partName,
          content: entry.body === null ? null : finalSlice.text,
          range: { start: finalSlice.start, end: finalSlice.end, total: finalSlice.total },
          truncated: finalSlice.truncated,
          ...(nextCursor ? { nextCursor } : {}),
          ...(liveProject ? { liveProject } : {}),
          ...(claimEvidenceHits ? { claimEvidence: claimEvidenceHits } : {}),
          ...(entry.skillManifest ? { skillParts: entry.skillManifest.files?.map((f) => f.rel) } : {}),
        });
      }

      const resp = { task: taskId, snapshotId: visibility.snapshot_id, feedbackEpoch: visibility.feedback_epoch, items: outItems };
      if (args._sessionId && this.stateDb && !this.stateDb._isReadOnly && outItems.length > 0) {
        try {
          recordSessionDelivery(this.stateDb, {
            platform: args._platform || 'unknown',
            hostInstance: args._hostInstance || 'default',
            sessionId: args._sessionId,
            turnId: args._turnId || null,
            turnOrder: Number.isInteger(args._turnOrder) ? args._turnOrder : null,
            deliveredAt: Number.isFinite(args._nowMs) ? args._nowMs : Date.now(),
            entries: outItems.filter((it) => it && !it.error && it.space !== 'corpus' && it.id).map((it) => ({
              id: it.id,
              version: it.version ?? null,
            })),
          });
        } catch {}
      }
      if (!this.session && (pendingOps.deliveryRanges.length > 0 || pendingOps.pendingCursors.length > 0)) {
        Object.defineProperty(resp, PENDING_SESSION_OPS, { value: pendingOps, enumerable: false });
      }
      return resp;
    }, { host: this.host, runtimeDir: this.runtimeDir });

    return bracket.response;
  }

  // 4. memory_remember (Spec §3.3.4 + 0.13.0 Direct-Write 5+1 Modes)
  _commitDirectVerified({ ops, requestIdPrefix, txKind = 'remember_direct' }) {
    const commit = commitSnapshot({
      root: this.root,
      stateDb: this.stateDb,
      requestId: `${requestIdPrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      txKind,
      operations: ops,
      host: this.host,
      runtimeDir: this.runtimeDir,
    });
    materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir });
    return commit;
  }

  _loadVerifiedRaw(id) {
    const manifest = readManifest(this.root, { host: this.host, runtimeDir: this.runtimeDir });
    const sha = manifest.committedHeads.verified?.[id];
    if (!sha) return null;
    const raw = readImmutableArchiveBlob(this.root, id, sha, { host: this.host, runtimeDir: this.runtimeDir });
    if (!raw) return null;
    return parseFrontmatterDocument(raw, { id });
  }

  _queryPendingEscalationsForId(id) {
    if (!id || !this.indexDb) return [];
    try {
      const rows = this.indexDb.prepare(`
        SELECT review_id, case_version, escalation_kind, flag_type, evidence, status, target_ids_json, sources_json, created_at
        FROM review_cases
        WHERE status IN ('pending_final', 'awaiting_user')
          AND (id = ? OR target_ids_json LIKE ?)
        ORDER BY created_at DESC
        LIMIT 10
      `).all(id, `%"${id}"%`);
      return rows.map((r) => ({
        escalationId: r.review_id,
        caseVersion: r.case_version ?? 1,
        kind: r.escalation_kind ?? r.flag_type ?? 'escalation',
        status: r.status,
        summary: r.evidence ?? '',
        sources: parseJson(r.sources_json, []),
        createdAt: r.created_at ?? null,
      }));
    } catch {
      return [];
    }
  }

  _recordMaintenanceAudit({
    opId,
    requestId,
    directiveRef,
    actor = 'work_model_explicit',
    action,
    entryId,
    prevVersion = null,
    nextVersion = null,
    commitId = null,
    snapshotId = null,
    patchSummary = {},
    originalExpression = null,
    verificationStatus = 'pending_corpus_audit',
    sessionMeta = {},
    now = Date.now(),
  }) {
    try {
      this.stateDb.prepare(`
        INSERT INTO maintenance_audits (
          op_id, request_id, directive_ref, actor, action, entry_id, prev_version, next_version,
          commit_id, snapshot_id, patch_summary_json, original_expression, verification_status,
          platform, host_instance, session_id, turn_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        opId, requestId, directiveRef, actor, action, entryId, prevVersion, nextVersion,
        commitId, snapshotId, JSON.stringify(patchSummary ?? {}), originalExpression, verificationStatus,
        sessionMeta.platform ?? null, sessionMeta.hostInstance ?? null,
        sessionMeta.sessionId ?? null, sessionMeta.turnId ?? null,
        now, now,
      );
    } catch {}
  }

  _loadIntersectingPendingCaseEvents(entryId, { opId, action, nextVersion, now = Date.now() }) {
    if (!this.indexDb) return [];
    const deviceId = getDeviceId(this.host);
    try {
      const openCases = this.indexDb.prepare(`
        SELECT review_id, case_version FROM review_cases
        WHERE status IN ('pending_final', 'awaiting_user', 'open')
          AND (id = ? OR target_ids_json LIKE ?)
      `).all(entryId, `%"${entryId}"%`);
      return openCases.map((c) => {
        const feedbackId = `rev-recheck:${c.review_id}:${opId}`;
        const signature = sha256Canonical({ kind: 'review_resolution', reviewId: c.review_id, opId, action, status: 'needs_recheck' });
        const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: now });
        return {
          schema: 'ym-ledger-event-v1',
          kind: 'review_resolution',
          eventId,
          feedbackId,
          parentEventIds: [],
          feedbackRevision: 1,
          deviceId,
          reviewId: c.review_id,
          caseVersion: (c.case_version ?? 1) + 1,
          status: 'needs_recheck',
          resolution: 'user_direct_override',
          resolutionReason: `用户显式维护操作 ${opId} (${action}) 修改了目标 ${entryId}，原待决案需重新核对。`,
          resolvedVersion: nextVersion ?? null,
          adjudicatedBy: 'user',
          signature,
          observedAt: now,
        };
      });
    } catch {
      return [];
    }
  }

  handleRemember(args = {}) {
    // v0.16 Hard cutover (Spec §4.2): reject legacy `recordKind` calls explicitly with zero silent fallback!
    if (args.recordKind !== undefined && args.recordKind !== null) {
      const err = new Error(
        `LEGACY_RECORD_KIND_REMOVED: v0.16.0 已废除 recordKind="${args.recordKind}"（含 work_progress / candidate_memory）。仅在用户明确要求维护时使用 memory_remember(action: "create" | "update" | "deactivate" | "release_protection")。`,
      );
      err.code = 'LEGACY_RECORD_KIND_REMOVED';
      throw err;
    }

    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!['create', 'update', 'deactivate', 'release_protection'].includes(action)) {
      const err = new Error('memory_remember 需要明确指定 action（create | update | deactivate | release_protection）。');
      err.code = 'INVALID_REMEMBER_ACTION';
      throw err;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const todayIso = nowIso.slice(0, 10);
    const requestId = (typeof args.requestId === 'string' && args.requestId.trim())
      ? args.requestId.trim()
      : `maint-req-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;

    // Idempotency check via maintenance_audits.request_id
    if (args.requestId) {
      try {
        const priorAudit = this.stateDb.prepare('SELECT * FROM maintenance_audits WHERE request_id = ?').get(requestId);
        if (priorAudit) {
          return {
            recorded: true,
            idempotentReplay: true,
            action: priorAudit.action,
            opId: priorAudit.op_id,
            directiveRef: priorAudit.directive_ref,
            id: priorAudit.entry_id,
            version: priorAudit.next_version,
            snapshotId: priorAudit.snapshot_id,
            verificationStatus: priorAudit.verification_status,
            diffSummary: parseJson(priorAudit.patch_summary_json, {}),
          };
        }
      } catch {}
    }

    const sessionMeta = {
      platform: args._platform ?? null,
      hostInstance: args._hostInstance ?? null,
      sessionId: (typeof args._sessionId === 'string' && !args._sessionId.startsWith('work-')) ? args._sessionId : null,
      turnId: args._turnId ?? null,
    };
    const opId = `maint-${nowMs}-${crypto.randomBytes(4).toString('hex')}`;
    const directiveRef = `dir-${opId}`;
    const origExpr = String(args.userQuote || args.userDirective || args.reason || args.title || '').trim().slice(0, 600);
    const normMemberships = Array.isArray(args.memberships)
      ? args.memberships.map((m) => (typeof m === 'string' ? { space: 'main', id: m } : { space: m.space || 'main', id: m.id })).filter((m) => m.id)
      : null;

    // Action: deactivate (scoped revocation/deactivation, preserves full history & user_maintained record)
    if (action === 'deactivate') {
      const targetId = String(args.id ?? '').trim();
      if (!targetId || !validEntryId(targetId)) {
        throw new Error('memory_remember(action="deactivate") 需要合法的条目 id。');
      }
      const existingDoc = this._loadVerifiedRaw(targetId);
      if (!existingDoc) {
        throw new Error(`找不到已发布条目：${targetId}`);
      }
      if (args.expectedVersion && existingDoc.version !== args.expectedVersion) {
        const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      const deviceId = getDeviceId(this.host);
      const cleanClaimId = String(args.claimId ?? '').trim();
      const reasonText = String(args.reason || args.userDirective || args.userQuote || '用户明确要求停用记忆').trim().slice(0, 1000);
      const scopeObj = args.scope && typeof args.scope === 'object' ? args.scope : {};
      const bodyPayload = {
        verdict: 'revoked',
        method: 'primary-source',
        evidence: reasonText,
        scope: scopeObj,
        parameters: {},
        source: null,
        ...(origExpr ? { userQuote: origExpr } : {}),
      };
      const signature = sha256Canonical(bodyPayload);
      const feedbackId = sha256Canonical(['deactivate', targetId, existingDoc.version, cleanClaimId, scopeObj, opId]);
      const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt: nowMs });
      const matchedClaim = cleanClaimId && Array.isArray(existingDoc.claims)
        ? existingDoc.claims.find((c) => c.claimId === cleanClaimId)
        : null;
      const targetClaimVersion = matchedClaim?.claimVersion ?? existingDoc.version;
      const ev = {
        schema: 'ym-ledger-event-v1',
        kind: 'feedback',
        eventId,
        legacyFeedbackJobId: null,
        feedbackId,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId,
        evidenceKey: JSON.stringify(['directive', directiveRef]),
        id: targetId,
        version: existingDoc.version,
        claimId: cleanClaimId,
        claimVersion: targetClaimVersion,
        taskId: args.task || directiveRef,
        shortRef: null,
        ...bodyPayload,
        authority: 'user_explicit',
        rootEvidenceKeys: [],
        isDerivedEcho: false,
        signature,
        observedAt: nowMs,
      };
      appendLedgerEvent(this.root, ev, { host: this.host, runtimeDir: this.runtimeDir });
      try {
        this.stateDb.exec('BEGIN IMMEDIATE');
        const vis = this.stateDb.prepare('SELECT feedback_epoch FROM visibility_state WHERE singleton_id = 1').get();
        const nextEp = (vis?.feedback_epoch ?? 0) + 1;
        this.stateDb.prepare('UPDATE visibility_state SET feedback_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(nextEp, nowMs);
        this.stateDb.prepare('INSERT INTO recent_feedback_buffer(feedback_epoch, event_id, event_json, created_at) VALUES (?, ?, ?, ?)').run(nextEp, eventId, JSON.stringify(ev), nowMs);
        this.stateDb.exec('COMMIT');
      } catch (e) {
        try { this.stateDb.exec('ROLLBACK'); } catch {}
        throw e;
      }
      this._recordMaintenanceAudit({
        opId, requestId, directiveRef, actor: 'work_model_explicit', action: 'deactivate',
        entryId: targetId, prevVersion: existingDoc.version, nextVersion: existingDoc.version,
        patchSummary: { deactivated: true, claimId: cleanClaimId || null, scope: scopeObj, reason: reasonText },
        originalExpression: origExpr || reasonText,
        verificationStatus: 'pending_corpus_audit',
        sessionMeta,
        now: nowMs,
      });
      materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir });
      return {
        recorded: true,
        action: 'deactivate',
        opId,
        directiveRef,
        id: targetId,
        version: existingDoc.version,
        eventId,
        claimId: cleanClaimId || null,
        scope: scopeObj,
        verificationStatus: 'pending_corpus_audit',
        authority: 'user_explicit',
      };
    }

    // Action: release_protection (explicitly clear userMaintained without deleting history or reviving revoked content)
    if (action === 'release_protection') {
      const targetId = String(args.id ?? '').trim();
      if (!targetId || !validEntryId(targetId)) {
        throw new Error('memory_remember(action="release_protection") 需要合法的条目 id。');
      }
      const existingDoc = this._loadVerifiedRaw(targetId);
      if (!existingDoc) {
        throw new Error(`找不到已发布条目：${targetId}`);
      }
      if (args.expectedVersion && existingDoc.version !== args.expectedVersion) {
        const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      const prevUm = existingDoc.meta.provenance?.userMaintained ?? {};
      const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
      const nextMeta = {
        ...existingDoc.meta,
        userMaintained: false,
        previousVersion: existingDoc.version,
        baseVersion: existingDoc.version,
        provenance: {
          ...(existingDoc.meta.provenance ?? {}),
          userMaintained: {
            markedBy: prevUm.markedBy ?? 'work_model_explicit',
            markedAt: prevUm.markedAt ?? nowIso,
            directiveRef: prevUm.directiveRef ?? directiveRef,
            originalExpression: prevUm.originalExpression || origExpr || targetId,
            history: [
              ...prevHist,
              {
                at: nowIso,
                actor: 'user',
                action: 'released',
                reason: String(args.reason || args.userDirective || '用户明确解除保护').slice(0, 400),
                prevVersion: existingDoc.version,
                opId,
              },
            ],
          },
        },
      };
      const rendered = renderCanonicalMarkdown(nextMeta, existingDoc.body ?? '', { claims: existingDoc.claims });
      const commit = commitSnapshot({
        root: this.root,
        stateDb: this.stateDb,
        requestId,
        txKind: 'remember_direct',
        operations: [{ kind: 'verified', id: targetId, content: rendered.content }],
        host: this.host,
        runtimeDir: this.runtimeDir,
      });
      this._recordMaintenanceAudit({
        opId, requestId, directiveRef, actor: 'work_model_explicit', action: 'release_protection',
        entryId: targetId, prevVersion: existingDoc.version, nextVersion: rendered.version,
        commitId: commit.commitId ?? null, snapshotId: commit.snapshotId ?? null,
        patchSummary: { userMaintained: { from: Boolean(existingDoc.meta.userMaintained), to: false } },
        originalExpression: nextMeta.provenance.userMaintained.originalExpression,
        verificationStatus: 'pending_corpus_audit',
        sessionMeta,
        now: nowMs,
      });
      materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir });
      return {
        recorded: true,
        action: 'release_protection',
        opId,
        directiveRef,
        id: targetId,
        userMaintained: false,
        prevVersion: existingDoc.version,
        version: rendered.version,
        snapshotId: commit.snapshotId,
        verificationStatus: 'pending_corpus_audit',
      };
    }

    // Actions: create | update (immediate write to main + userMaintained=true + immutable snapshot + audit)
    const isCreate = action === 'create';
    let targetId = args.id && validEntryId(args.id) ? args.id : null;
    if (action === 'update' && !targetId) {
      throw new Error('memory_remember(action="update") 需要合法的条目 id。');
    }
    const existingDoc = targetId ? this._loadVerifiedRaw(targetId) : null;
    if (action === 'update' && !existingDoc) {
      throw new Error(`找不到要修订的已发布条目：${targetId}`);
    }
    if (isCreate && existingDoc) {
      const err = new Error(`ENTRY_ALREADY_EXISTS: 条目 "${targetId}" 已存在；如需修订请改用 action="update" 并绑定 expectedVersion。`);
      err.code = 'ENTRY_ALREADY_EXISTS';
      throw err;
    }
    if (existingDoc && args.expectedVersion && existingDoc.version !== args.expectedVersion) {
      const err = new Error(`VERSION_CONFLICT: 当前版本为 ${existingDoc.version.slice(0, 12)}，与 expectedVersion 不一致。`);
      err.code = 'VERSION_CONFLICT';
      throw err;
    }
    if (isCreate && (typeof args.text !== 'string' || !args.text.trim())) {
      throw new Error('memory_remember(action="create") 需要非空 text。');
    }

    const title = (typeof args.title === 'string' && args.title.trim())
      ? args.title.trim()
      : existingDoc?.title
        || String(args.text ?? '').trim().split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 80)
        || 'memory-entry';
    if (!targetId) {
      targetId = `mem-${slugifyId(title, 'note').slice(0, 32)}-${crypto.randomBytes(3).toString('hex')}`;
    }

    const baseMeta = existingDoc?.meta ?? {};
    const form = args.form ?? baseMeta.form ?? (args.cognitionKind ? 'cognition' : 'memory');
    const rawType = args.type ?? baseMeta.memType ?? 'knowledge';
    const isRuleType = ['rule', 'preference', 'principle', 'role', 'constraint'].includes(rawType);
    const memType = form === 'memory' ? (isRuleType ? 'rule' : rawType) : null;
    const ruleKind = memType === 'rule'
      ? (args.ruleKind ?? (rawType === 'rule' ? (baseMeta.ruleKind ?? 'principle') : rawType))
      : null;
    const cognitionKind = form === 'cognition' ? (args.cognitionKind ?? baseMeta.cognitionKind ?? 'project') : null;
    const prevUm = baseMeta.provenance?.userMaintained ?? {};
    const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
    const preservedOriginalExpr = prevUm.originalExpression || origExpr || title;
    const keepUserMaintained = (action === 'update' && args.preserveProtection === true)
      ? Boolean(baseMeta.userMaintained)
      : true;
    const nextProvenance = {
      ...(baseMeta.provenance ?? {}),
      origin: 'work_model_explicit',
      recordedAt: nowIso,
      ...(keepUserMaintained ? {
        userMaintained: {
          markedBy: prevUm.markedBy ?? 'work_model_explicit',
          markedAt: prevUm.markedAt ?? nowIso,
          directiveRef: prevUm.directiveRef ?? directiveRef,
          originalExpression: preservedOriginalExpr,
          history: [
            ...prevHist,
            {
              at: nowIso,
              actor: 'user',
              action: isCreate ? 'marked' : 'updated',
              reason: String(args.reason || args.userDirective || (isCreate ? '用户明确要求创建记忆' : '用户明确要求修订记忆')).slice(0, 400),
              prevVersion: existingDoc?.version ?? null,
              opId,
            },
          ],
        },
      } : {}),
    };
    if (!keepUserMaintained) {
      delete nextProvenance.userMaintained;
    }

    const nextMeta = {
      ...baseMeta,
      form,
      memType,
      cognitionKind,
      ruleKind,
      strength: memType === 'rule' ? (args.strength ?? baseMeta.strength ?? 'default') : null,
      principleScope: memType === 'rule' && ruleKind === 'principle' ? (args.principleScope ?? baseMeta.principleScope ?? null) : null,
      knowledgeKind: memType === 'knowledge' ? (args.knowledgeKind ?? baseMeta.knowledgeKind ?? 'fact') : null,
      selfKind: args.selfKind !== undefined ? args.selfKind : (baseMeta.selfKind ?? null),
      craftKind: args.craftKind !== undefined ? args.craftKind : (baseMeta.craftKind ?? null),
      zone: args.zone ?? baseMeta.zone ?? (cognitionKind === 'project' ? 'project' : memType === 'idea' ? 'idea' : isRuleType ? 'craft' : 'knowledge'),
      track: args.track !== undefined ? args.track : (baseMeta.track ?? null),
      projectStatus: args.projectStatus !== undefined ? args.projectStatus : (baseMeta.projectStatus ?? null),
      timelineModule: args.timelineModule !== undefined ? args.timelineModule : (baseMeta.timelineModule ?? null),
      ideaStatus: args.ideaStatus !== undefined ? args.ideaStatus : (baseMeta.ideaStatus ?? null),
      falsifiedReason: args.falsifiedReason !== undefined ? args.falsifiedReason : (baseMeta.falsifiedReason ?? null),
      openQuestions: Array.isArray(args.openQuestions) ? args.openQuestions : (baseMeta.openQuestions ?? []),
      privacy: args.privacy ?? baseMeta.privacy ?? 'private',
      eventAt: args.eventAt ?? baseMeta.eventAt ?? todayIso,
      outcome: args.outcome !== undefined ? args.outcome : (baseMeta.outcome ?? null),
      currentStage: args.currentStage !== undefined ? args.currentStage : (baseMeta.currentStage ?? null),
      nextStep: args.nextStep !== undefined ? args.nextStep : (baseMeta.nextStep ?? null),
      title,
      purpose: args.purpose !== undefined ? args.purpose : (baseMeta.purpose ?? ''),
      tags: Array.isArray(args.tags) ? args.tags : (baseMeta.tags ?? []),
      aliases: Array.isArray(args.aliases) ? args.aliases : (baseMeta.aliases ?? []),
      applicability: Array.isArray(args.applicability) ? args.applicability : (baseMeta.applicability ?? []),
      parameters: args.parameters !== undefined ? args.parameters : (baseMeta.parameters ?? {}),
      memberships: normMemberships !== null ? normMemberships : (baseMeta.memberships ?? []),
      relations: Array.isArray(args.relations) ? args.relations : (baseMeta.relations ?? []),
      userMaintained: keepUserMaintained,
      previousVersion: existingDoc?.version ?? null,
      baseVersion: existingDoc?.version ?? null,
      provenance: nextProvenance,
    };

    let nextBody;
    if (typeof args.text === 'string' && args.text.trim()) {
      nextBody = args.append && existingDoc?.body
        ? `${existingDoc.body.trimEnd()}\n\n${args.text.trim()}`
        : args.text.trim();
      if (!nextBody.startsWith('# ')) nextBody = `# ${title}\n\n${nextBody}`;
    } else {
      nextBody = existingDoc?.body ?? `# ${title}`;
    }
    const nextClaims = Array.isArray(args.claims) ? args.claims : (existingDoc?.claims ?? []);
    const rendered = renderCanonicalMarkdown(nextMeta, nextBody, { claims: nextClaims });
    const companionEvents = this._loadIntersectingPendingCaseEvents(targetId, { opId, action, nextVersion: rendered.version, now: nowMs });
    const commit = commitSnapshot({
      root: this.root,
      stateDb: this.stateDb,
      requestId,
      txKind: 'remember_direct',
      operations: [{ kind: 'verified', id: targetId, content: rendered.content }, { kind: 'delete_candidate', id: targetId }],
      host: this.host,
      runtimeDir: this.runtimeDir,
    });
    for (const ev of companionEvents) {
      appendLedgerEvent(this.root, ev, { host: this.host, runtimeDir: this.runtimeDir });
    }
    const diffSummary = {
      action,
      changedFields: Object.keys(args).filter((k) => !['action', 'requestId', 'expectedVersion', 'userDirective', 'userQuote', 'task'].includes(k) && !k.startsWith('_')),
      bodyChanged: nextBody !== (existingDoc?.body ?? null),
      prevVersion: existingDoc?.version ?? null,
      nextVersion: rendered.version,
      recheckedCaseIds: companionEvents.map((e) => e.reviewId),
    };
    this._recordMaintenanceAudit({
      opId, requestId, directiveRef, actor: 'work_model_explicit', action,
      entryId: targetId, prevVersion: existingDoc?.version ?? null, nextVersion: rendered.version,
      commitId: commit.commitId ?? null, snapshotId: commit.snapshotId ?? null,
      patchSummary: diffSummary,
      originalExpression: preservedOriginalExpr,
      verificationStatus: 'pending_corpus_audit',
      sessionMeta,
      now: nowMs,
    });
    materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir });

    return {
      recorded: true,
      action,
      opId,
      directiveRef,
      publication: 'published',
      zone: nextMeta.zone,
      id: targetId,
      prevVersion: existingDoc?.version ?? null,
      version: rendered.version,
      userMaintained: keepUserMaintained,
      snapshotId: commit.snapshotId,
      verificationStatus: 'pending_corpus_audit',
      diffSummary,
      rollbackHint: `如需撤回，可按操作号 ${opId} 回退。`,
    };
  }

  // 5. memory_feedback (Spec §3.3.5)
  handleFeedback(args = {}) {
    if (!args.ref && !(args.id && args.version)) {
      throw new Error('memory_feedback requires either ref or (id + version).');
    }
    let targetId = args.id;
    let targetVersion = args.version;
    let shortRef = args.ref ?? null;

    if (shortRef) {
      const resolved = this.session?.resolveRef(args.task, shortRef);
      if (!resolved) throw new Error(`Short ref '${shortRef}' not found in task '${args.task}'.`);
      targetId = resolved.id;
      targetVersion = resolved.version;
    }

    const loaded = loadEntryWithClaims(this.root, this.indexDb, null, 'main', targetId, targetVersion);
    if (!loaded) {
      throw new Error(`Target entry '${targetId}@${targetVersion}' not found.`);
    }

    return recordWorkFeedback({
      root: this.root,
      stateDb: this.stateDb,
      indexDb: this.indexDb,
      targetRow: {
        id: loaded.entry.id,
        version: loaded.entry.version,
        form: loaded.entry.form,
        memType: loaded.entry.memType,
        ruleKind: loaded.entry.ruleKind,
        ref: shortRef,
        claims: loaded.claims,
      },
      input: { ...args, _serverAuthority: 'user_explicit' },
      host: this.host,
      runtimeDir: this.runtimeDir,
    });
  }

  // 6. memory_retrieval_feedback (Spec §3.3.6)
  handleRetrievalFeedback(args = {}) {
    const validIssues = new Set(['irrelevant', 'missing', 'poor_excerpt', 'wrong_scope', 'stale', 'helpful']);
    if (!validIssues.has(args.issue)) {
      throw new Error(`Invalid retrieval feedback issue: '${args.issue}'`);
    }
    const now = Date.now();
    const res = this.stateDb.prepare(`
      INSERT INTO retrieval_feedback (task_id, lookup_id, short_ref, query_text, issue, detail, promoted_to_aliases, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `).run(args.task, args.lookupId, args.ref ?? null, args.query ?? null, args.issue, args.detail, now);

    let queuedForAlias = false;
    if (args.issue === 'missing' && args.ref && args.query) {
      const resolved = this.session?.resolveRef(args.task, args.ref);
      const entryId = resolved?.id ?? args.ref;
      queueAliasPromotion(this.root, {
        entryId,
        query: args.query,
        lookupId: args.lookupId,
        detail: args.detail,
        now,
        host: this.host,
        runtimeDir: this.runtimeDir,
      });
      queuedForAlias = true;
    }

    return {
      recorded: true,
      id: Number(res.lastInsertRowid),
      issue: args.issue,
      queuedForAlias,
    };
  }

  // 7. memory_status (Spec §3.3.7)
  handleStatus(args = {}, { fast = false } = {}) {
    const layout = resolveLayout(this.root, { host: this.host, runtimeDir: this.runtimeDir });
    const policy = loadPolicy(this.root, { host: this.host, runtimeDir: this.runtimeDir });
    const visibility = readVisibilityState(this.stateDb);
    const probe = probeSqliteRuntime();
    const cacheKey = `${visibility.snapshot_id}|${visibility.indexed_snapshot_id}|${layout.runtimeDir}`;
    const nowMs = Date.now();
    let integrity;
    if (
      fast
      && this._fastIntegrityCache
      && this._fastIntegrityCache.key === cacheKey
      && (nowMs - this._fastIntegrityCache.at) < 30_000
    ) {
      integrity = this._fastIntegrityCache.result;
    } else {
      integrity = checkIndexIntegrity(this.indexDb, {
        root: this.root,
        expectedSnapshotId: visibility.indexed_snapshot_id,
        skipQuickCheck: fast,
      });
      if (fast) {
        this._fastIntegrityCache = { key: cacheKey, at: nowMs, result: integrity };
      }
    }

    const pendingCorpus = this.stateDb
      .prepare("SELECT COUNT(*) AS cnt, MIN(updated_at) AS oldest FROM corpus_progress WHERE learn_status IN ('pending', 'retry_wait')")
      .get();
    const pendingFeedback = this.stateDb
      .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM feedback_jobs WHERE status IN ('pending', 'retry_wait')")
      .get();
    const unconfirmedHolds = this.stateDb
      .prepare("SELECT COUNT(*) AS cnt FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'")
      .get();
    const openReviews = this.indexDb
      .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'open'")
      .get();
    const pendingFinalReviews = this.indexDb
      .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'pending_final'")
      .get();
    const awaitingUserReviews = this.indexDb
      .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'awaiting_user'")
      .get();
    const countsByPub = this.indexDb
      .prepare("SELECT publication, COUNT(*) AS cnt FROM entries WHERE space = 'main' AND lifecycle = 'active' GROUP BY publication")
      .all();
    const pubMap = Object.fromEntries(countsByPub.map((r) => [r.publication, r.cnt]));
    const activeWorks = queryActiveWorkCheckpoints(this.stateDb);
    const quarantineItems = statSafe(layout.quarantineDir)?.isDirectory()
      ? fs.readdirSync(layout.quarantineDir)
      : [];
    const cloudScan = scanCloudConflictFiles([layout.runtimeDir, layout.memoryDir, layout.ledgerDir], layout.quarantineDir, { quarantine: false });

    const pendingTotal = (pendingCorpus?.cnt ?? 0) + (pendingFeedback?.cnt ?? 0);
    return {
      status: integrity.ok ? 'ready' : 'degraded',
      version: CARBON_VERSION,
      protocol: PROTOCOL_VERSION,
      library: this.root,
      state: layout.runtimeDir,
      pending: pendingTotal,
      visibility: {
        snapshotId: visibility.snapshot_id,
        commitId: visibility.commit_id,
        indexedSnapshotId: visibility.indexed_snapshot_id,
        feedbackEpoch: visibility.feedback_epoch,
        materializedFeedbackEpoch: visibility.materialized_feedback_epoch,
        policyEpoch: visibility.policy_epoch,
        aliasEpoch: visibility.alias_epoch,
        workEpoch: visibility.work_epoch,
      },
      sqlite: {
        version: probe.version,
        walResetFixed: probe.walResetFixed,
        hasFts5: probe.hasFts5,
        concurrencyMode: probe.concurrencyMode,
        indexHealthy: integrity.ok,
        integrityIssues: integrity.issues,
      },
      entries: {
        published: pubMap.published ?? 0,
        candidate: pubMap.candidate ?? 0,
      },
      queues: {
        corpusPending: pendingCorpus?.cnt ?? 0,
        corpusOldestAt: pendingCorpus?.oldest ? new Date(pendingCorpus.oldest).toISOString() : null,
        feedbackPending: pendingFeedback?.cnt ?? 0,
        feedbackOldestAt: pendingFeedback?.oldest ? new Date(pendingFeedback.oldest).toISOString() : null,
        unconfirmedHolds: unconfirmedHolds?.cnt ?? 0,
        openReviews: openReviews?.cnt ?? 0,
        pendingFinalReviews: pendingFinalReviews?.cnt ?? 0,
        awaitingUserReviews: awaitingUserReviews?.cnt ?? 0,
      },
      activeWorks,
      ...(args?._workspace ? { workspace: args._workspace } : {}),
      alerts: {
        quarantineCount: quarantineItems.length,
        syncConflictCount: cloudScan.conflicts.length,
        syncConflicts: cloudScan.conflicts.slice(0, 10),
      },
      dreaming: {
        enabled: Boolean(policy.dreaming?.enabled),
        profile: policy.dreaming?.profile ?? 'ds',
        singleStageDefault: Boolean(policy.dreaming?.singleStageDefault ?? true),
      },
      dashboard: {
        uri: DASHBOARD_URI,
      },
    };
  }

  // 8. ym_open_dashboard (Spec §3.3.8)
  handleOpenDashboard(args = {}) {
    const status = this.handleStatus(args);
    return {
      opened: true,
      resourceUri: DASHBOARD_URI,
      summary: `YM-memory Carbon v${CARBON_VERSION} (${status.status}) · published=${status.entries.published}, candidate=${status.entries.candidate}, pending=${status.pending}, holds=${status.queues.unconfirmedHolds}`,
      cliHint: '若当前宿主不支持 MCP UI，可运行 `ym status` 或 `ym doctor` 查看本地状态。',
      status,
    };
  }
}
