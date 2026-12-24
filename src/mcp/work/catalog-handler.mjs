import crypto from 'node:crypto';
import { evaluateRestrictions } from '../../domain/observations.mjs';
import { runReadBracket } from '../../domain/materializer.mjs';
import { loadEffectiveObservations } from '../../search/engine.mjs';
import { formatEntryState, parseJson, resolveTargetLocator } from './entry-loader.mjs';

// 1. memory_catalog (Spec §3.3.1)
export function handleCatalog(ctx, args = {}) {
  const limit = Math.max(1, Math.min(50, Number(args.limit) || 25));
  const view = args.view === 'relations' ? 'relations' : 'children';
  const taskId = args.task || `work-${crypto.randomUUID()}`;
  if (ctx.session) ctx.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });

  const bracket = runReadBracket(ctx.stateDb, ctx.indexDb, ctx.root, ({ visibility, overlay }) => {
    const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(ctx.indexDb, overlay);
    const nodes = Array.isArray(args.nodes) ? args.nodes : [];

    if (nodes.length === 0) {
      // v0.14 Pure 5+1 root catalog: @zone:* virtual directories + core/domain/project/skill
      const zoneList = ['self', 'project', 'knowledge', 'idea', 'craft'];
      const zoneCounts = ctx.indexDb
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
      const allActiveMemberships = ctx.indexDb
        .prepare("SELECT memberships_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND form = 'memory'")
        .all();
      const nodeCountById = new Map();
      for (const mr of allActiveMemberships) {
        for (const m of parseJson(mr.memberships_json, [])) {
          const mid = m?.id ?? m;
          if (mid) nodeCountById.set(mid, (nodeCountById.get(mid) ?? 0) + 1);
        }
      }

      const topRows = ctx.indexDb.prepare(`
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
        const ref = ctx._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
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
          const rows = ctx.indexDb
            .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND COALESCE(zone, 'knowledge') = ? ORDER BY publication = 'published' DESC, COALESCE(event_at, '') DESC, id ASC LIMIT ?")
            .all(z, limit);
          sections.push({
            node: { id: nodeLoc.id, virtual: true, zone: z },
            children: rows.map((r) => {
              const ref = ctx._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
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

        const resolved = resolveTargetLocator(ctx.indexDb, ctx.readSession, taskId, nodeLoc, overlay);
        if (view === 'relations') {
          const outgoing = ctx.indexDb
            .prepare('SELECT to_id, to_version, rel_type, reason FROM graph_edges WHERE space = ? AND from_id = ?')
            .all(resolved.space, resolved.id);
          const incoming = ctx.indexDb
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
          const allActive = ctx.indexDb
            .prepare("SELECT * FROM entries WHERE space = ? AND lifecycle = 'active' ORDER BY CASE WHEN event_at IS NULL OR event_at = '' THEN 1 ELSE 0 END, event_at DESC, publication = 'published' DESC, id ASC")
            .all(resolved.space);
          const children = allActive
            .filter((r) => parseJson(r.memberships_json, []).some((m) => (m.id ?? m) === resolved.id))
            .slice(0, limit)
            .map((r) => {
              const ref = ctx._bindRefSafe(taskId, { space: r.space, id: r.id, version: r.version, deliveredLevel: 'located' });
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
  }, { host: ctx.host, runtimeDir: ctx.runtimeDir });

  return bracket.response;
}
