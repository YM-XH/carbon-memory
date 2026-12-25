import { loadPolicy } from '../../core/policy.mjs';
import { applyMarkdownPatchOps, evaluateAntiDestructionGuards } from '../../domain/markdown-patch.mjs';
import { inferDefaultZone, normalizeSingleTrackMeta } from '../../domain/types.mjs';
import {
  computeMonotonicEntryPrivacy,
  enforceKnowledgeZoneAndMemberships,
  extractNewlyAddedRefs,
  loadActiveProjectIdSet,
} from '../write-invariants.mjs';
import { evaluateFactAndLineageForOp } from './fact-and-lineage.mjs';
import {
  isProjectDynamicSurfaceOnlyRevise,
  normalizeLatexDelimiters,
  parseJson,
  sanitizeCommitClaims,
  STAGE2_TX_KINDS,
} from './helpers.mjs';
import {
  bindAndLoadExistingTarget,
  buildStageDraftPlan,
  createRefResolver,
  extractPureDraftDiscard,
  handleDiscardOp,
  handleReinforceOp,
  preResolveCreateIds,
} from './op-special-handlers.mjs';

// Per-op validation, normalization, Gate A/T1, structural guards, and fact/lineage evaluation.
export function validateAndPlanOperations({
  root,
  stateDb,
  indexDb,
  operations,
  txKind,
  writeSpace,
  context,
  lockedTargets,
  deliveredRefs,
  deliveredSourceTexts,
  deliveredUserMessages,
  comparisonIncomplete,
  supplementarySearchDone,
  indexIncomplete,
  budgetExceeded,
  requestId,
  taskId,
  now,
}) {
  const preIds = preResolveCreateIds({ indexDb, operations, txKind });
  if (!preIds.ok) return preIds;

  const resolveRefOrId = createRefResolver({ tempRefMap: preIds.tempRefMap, deliveredRefs });
  const batchDiscardIds = new Set(
    operations
      .filter((op) => op?.action === 'discard')
      .map((op) => op.id ?? deliveredRefs.get(op.targetRef)?.id)
      .filter(Boolean),
  );

  const plannedNodes = [];
  const reinforcedNodes = [];
  const stagedDraftPlans = [];
  const draftResolutions = [];
  const aliasBackfillMap = {};
  const rejectedOps = [];
  const companionEvents = [];
  const advisories = [];
  const recheckTriggers = [];
  const effectivePolicy = context?.policy ?? (() => {
    try { return root ? loadPolicy(root) : null; } catch { return null; }
  })();
  const activeProjectSet = loadActiveProjectIdSet(indexDb);

  for (let idx = 0; idx < operations.length; idx++) {
    const op = operations[idx];

    // Sidecar alias_backfill NEVER touches Markdown versions!
    if (op.action === 'alias_backfill') {
      const entryId = op.id ?? deliveredRefs.get(op.targetRef)?.id;
      const phrases = [...(op.searchAliases ?? []), ...(op.aliases ?? [])];
      if (entryId && phrases.length > 0) {
        aliasBackfillMap[entryId] = [...(aliasBackfillMap[entryId] ?? []), ...phrases];
      }
      continue;
    }

    // Isolated cross-session draft buffer (zero main snapshot mutation)
    if (op.action === 'stage_draft') {
      stagedDraftPlans.push(buildStageDraftPlan({ indexDb, op, idx, requestId, context, deliveredRefs, lockedTargets }));
      continue;
    }

    // Pure session_drafts discard without touching main entries
    const pureDraftDiscard = extractPureDraftDiscard(op);
    if (pureDraftDiscard.matched) {
      if (pureDraftDiscard.resolution) draftResolutions.push(pureDraftDiscard.resolution);
      continue;
    }

    // Resolve target existing entry strictly bound to deliveredRefs for revise / reinforce / discard
    const targetRes = bindAndLoadExistingTarget({
      indexDb,
      op,
      idx,
      deliveredRefs,
      preResolvedId: preIds.preResolvedIds.get(idx),
    });
    if (!targetRes.ok) return targetRes;
    const { targetBound, entryId, existingRow } = targetRes;

    // Action: reinforce -> append commit-bound `supports` evidence WITHOUT mutating Markdown version!
    if (op.action === 'reinforce') {
      const reinf = handleReinforceOp({ stateDb, indexDb, op, idx, entryId, existingRow, deliveredRefs, context, requestId, taskId, now });
      if (!reinf.ok) return reinf;
      if (reinf.companionEvent) companionEvents.push(reinf.companionEvent);
      reinforcedNodes.push(reinf.reinforcedNode);
      continue;
    }

    // Rule 8a: orphanedBasis discard guard
    if (op.action === 'discard') {
      const disc = handleDiscardOp({ indexDb, op, idx, entryId, existingRow, batchDiscardIds });
      if (!disc.ok) return disc;
      if (disc.rejectedOp) rejectedOps.push(disc.rejectedOp);
      if (disc.recheckTrigger) recheckTriggers.push(disc.recheckTrigger);
      if (disc.plannedNode) plannedNodes.push(disc.plannedNode);
      continue;
    }

    // Find active unresolved negative observations & open review cases on targetId
    const activeNegatives = existingRow
      ? indexDb
          .prepare("SELECT * FROM observation_events WHERE id = ? AND is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')")
          .all(entryId)
      : [];
    const openReviews = existingRow
      ? indexDb.prepare("SELECT * FROM review_cases WHERE id = ? AND status = 'open'").all(entryId)
      : [];

    // Rule 1: NEEDS_COUNTEREXAMPLE_READ hard stop!
    if (op.publishRequested && (activeNegatives.length > 0 || openReviews.length > 0)) {
      const oldReadFull = targetBound && targetBound.deliveredLevel === 'full_body';
      const unreadNegs = activeNegatives.filter((neg) => {
        for (const [, bound] of deliveredRefs) {
          if (bound.space === 'feedback' && (bound.id === neg.event_id || bound.id === neg.feedback_id) && bound.deliveredLevel === 'full_body') {
            return false;
          }
        }
        return true;
      });
      if (!oldReadFull || unreadNegs.length > 0 || (comparisonIncomplete && !supplementarySearchDone)) {
        return {
          ok: false,
          code: 'NEEDS_COUNTEREXAMPLE_READ',
          index: idx,
          id: entryId,
          unreadCounterexampleIds: unreadNegs.map((n) => n.event_id),
          oldVersionReadFull: Boolean(oldReadFull),
          expectedFields: ['memory_read', 'addresses'],
          message: `operations[${idx}] 目标 ${entryId} 存在活跃反例或未决审查，尚未完整读取旧版及全部活跃反例，硬阻断自动发布。请先 memory_read 读完旧版与反例后再提交。`,
        };
      }
    }

    const holdReasons = [];
    let wantsPublish = Boolean(op.publishRequested) && writeSpace === 'main';

    // Rule 2: Incomplete retrieval forbids auto-publishing creates!
    if (op.action === 'create' && (indexIncomplete || budgetExceeded)) {
      wantsPublish = false;
      holdReasons.push(indexIncomplete ? 'INDEX_INCOMPLETE_HOLD' : 'BUDGET_EXCEEDED_HOLD');
    }

    // Resolve M#/N# short refs inside memberships & relations (handles DeepSeek targetId / bare string friction)
    const normalizedMemberships = Array.isArray(op.memberships)
      ? op.memberships
          .map((m) => {
            if (typeof m === 'string') return resolveRefOrId(m, m);
            if (m && typeof m === 'object') {
              const resolved = resolveRefOrId(m.ref, m.id);
              return resolved ? { space: m.space || resolved.space || 'main', id: resolved.id } : null;
            }
            return null;
          })
          .filter(Boolean)
      : undefined;

    const normalizedRelations = Array.isArray(op.relations)
      ? op.relations
          .map((r) => {
            if (!r || typeof r !== 'object') return null;
            const rawTarget = r.target ?? r.targetId ?? null;
            const resolved = resolveRefOrId(r.targetRef, rawTarget);
            if (!resolved) return null;
            return {
              type: r.type,
              target: resolved.id,
              ...(r.targetVersion ? { targetVersion: r.targetVersion } : {}),
              ...(r.reason ? { reason: r.reason } : {}),
            };
          })
          .filter(Boolean)
      : undefined;

    // Sanitize LLM-supplied claims (e.g. decimal dots in claimId like "density-0.005" -> "density-0-005" & resolve short refs in evidenceRefs)
    const sanitizedClaims = sanitizeCommitClaims(op.claims, deliveredRefs);

    let existingClaimRowsMapped = [];
    if (existingRow && indexDb) {
      try {
        existingClaimRowsMapped = indexDb
          .prepare("SELECT * FROM entry_claims WHERE space = 'main' AND entry_id = ? AND entry_version = ?")
          .all(existingRow.id, existingRow.version)
          .map((c) => ({
            claimId: c.claim_id,
            claimVersion: c.claim_version,
            claimKind: c.claim_kind ?? null,
            statement: c.statement,
            subject: c.subject ?? null,
            metric: c.metric ?? null,
            result: c.result ?? null,
            unit: c.unit ?? null,
            validFrom: c.valid_from ?? null,
            validTo: c.valid_to ?? null,
            conditions: parseJson(c.conditions_json, {}),
            parameters: parseJson(c.parameters_json, {}),
            evidenceRefs: parseJson(c.evidence_refs_json, []),
          }));
      } catch {}
    }

    const isDynProjectRefresh = isProjectDynamicSurfaceOnlyRevise(op, existingRow);
    const shouldPreserveExistingStructure = (isDynProjectRefresh || op.action === 'patch_revise') && indexDb && existingRow;
    let preservedRelations = normalizedRelations ?? [];
    let preservedClaims = sanitizedClaims;
    const existingProv = isDynProjectRefresh ? parseJson(existingRow?.provenance_json, {}) : null;
    if (shouldPreserveExistingStructure) {
      if (op.relations === undefined) {
        try {
          const edgeRows = indexDb
            .prepare("SELECT rel_type, to_id, to_version, reason FROM graph_edges WHERE space = 'main' AND from_id = ? AND from_version = ?")
            .all(existingRow.id, existingRow.version);
          preservedRelations = edgeRows.map((e) => ({
            type: e.rel_type,
            target: e.to_id,
            ...(e.to_version ? { targetVersion: e.to_version } : {}),
            ...(e.reason ? { reason: e.reason } : {}),
          }));
        } catch {}
      }
      if (op.claims === undefined) {
        preservedClaims = existingClaimRowsMapped;
      }
    }

    // Normalize metadata
    const effectiveForm = op.form ?? existingRow?.form ?? 'memory';
    if (op.action === 'create' && Boolean(op.historical) && effectiveForm === 'cognition') {
      return {
        ok: false,
        code: 'HISTORICAL_COGNITION_FORBIDDEN',
        index: idx,
        id: entryId,
        expectedFields: ['historical', 'form'],
        message: `operations[${idx}] (${entryId}) 禁止将 core/domain/project 认知卡标记为 historical: true。`,
      };
    }
    const meta = normalizeSingleTrackMeta({
      form: effectiveForm,
      type: op.type ?? existingRow?.mem_type ?? 'knowledge',
      cognitionKind: op.cognitionKind ?? existingRow?.cognition_kind,
      knowledgeKind: op.knowledgeKind ?? existingRow?.knowledge_kind,
      ruleKind: op.ruleKind ?? existingRow?.rule_kind,
      strength: op.strength ?? existingRow?.strength,
      principleScope: op.principleScope ?? existingRow?.principle_scope,
      title: op.title ?? existingRow?.title ?? entryId,
      purpose: op.purpose ?? existingRow?.purpose ?? '',
      tags: op.tags ?? parseJson(existingRow?.tags_json, []),
      aliases: (op.type === 'rule' || existingRow?.mem_type === 'rule')
        ? parseJson(existingRow?.aliases_json, [])
        : (op.aliases ?? parseJson(existingRow?.aliases_json, [])),
      applicability: op.applicability ?? parseJson(existingRow?.applicability_json, []),
      parameters: op.parameters ?? parseJson(existingRow?.parameters_json, {}),
      memberships: normalizedMemberships ?? parseJson(existingRow?.memberships_json, []),
      relations: preservedRelations,
      claims: preservedClaims,
      claimLineage: op.claimLineage ?? null,
      eventAt: op.eventAt ?? existingRow?.event_at,
      historical: op.action === 'create' ? Boolean(op.historical) : Boolean(existingRow?.historical),
      outcome: op.outcome ?? existingRow?.outcome,
      zone: op.zone ?? existingRow?.zone ?? null,
      track: op.track ?? existingRow?.track ?? null,
      projectStatus: op.projectStatus ?? existingRow?.project_status ?? null,
      timelineModule: op.timelineModule ?? existingRow?.timeline_module ?? null,
      ideaStatus: op.ideaStatus ?? existingRow?.idea_status ?? null,
      privacy: op.privacy ?? existingRow?.privacy ?? null,
      currentStage: op.currentStage ?? existingRow?.current_stage ?? null,
      nextStep: op.nextStep !== undefined ? op.nextStep : (existingRow?.next_step ?? null),
      openQuestions: Array.isArray(op.openQuestions) ? op.openQuestions : parseJson(existingRow?.open_questions_json, []),
      ...(isDynProjectRefresh ? {
        userMaintained: Boolean(existingRow?.user_maintained),
        provenance: existingProv,
      } : {}),
      authorityQuote: op.authorityQuote ?? existingRow?.authority_quote,
      previous: existingRow?.version ?? null,
      baseVersion: existingRow?.version ?? null,
    }, { id: entryId });
    if (!meta.zone) {
      meta.zone = inferDefaultZone({ form: meta.form, cognitionKind: meta.cognitionKind, memType: meta.memType, id: entryId, memberships: meta.memberships, timelineModule: meta.timelineModule });
    }

    // v0.14 Gate A: `topic` cognition tier is permanently removed across ALL channels
    if (meta.form === 'cognition' && (op.cognitionKind === 'topic' || meta.cognitionKind === 'topic')) {
      return {
        ok: false,
        code: 'TOPIC_REMOVED_IN_V014',
        index: idx,
        id: entryId,
        expectedFields: ['memberships'],
        message: `operations[${idx}] (${entryId}) 在 v0.14.0 中已彻底移除 topic 层级；请直接通过 memberships 挂入正式 project/domain 或写入 zone="knowledge"。`,
      };
    }

    // v0.16 §6.1: Open 5-zone ordinary formal learning autonomy!
    if (!STAGE2_TX_KINDS.has(txKind) && txKind !== 'remember' && txKind !== 'remember_direct') {
      if (op.action === 'create' && meta.form === 'cognition' && meta.cognitionKind === 'domain') {
        if (!entryId.startsWith('domain-')) {
          return {
            ok: false,
            code: 'INVALID_DOMAIN_ID',
            index: idx,
            id: entryId,
            expectedFields: ['id'],
            message: `operations[${idx}] (${entryId}) 新建知识领域 ID 必须以 "domain-" 开头。`,
          };
        }
        meta.zone = 'knowledge';
      }
    }

    // v0.16 §6.1: Remove mechanical uncertainty-phrase ban & 12 KB hard reject / 8 KB draft demotion!
    const isDirectWrite = txKind === 'remember' || txKind === 'remember_direct';
    const isStage1Learning = !STAGE2_TX_KINDS.has(txKind) && !isDirectWrite;
    const isRevisionAction = op.action === 'revise' || op.action === 'patch_revise';
    let rawProposedBody = op.content;
    const explicitRemovedHeadings = Array.isArray(op.removedHeadings) ? [...op.removedHeadings] : [];
    if (op.action === 'patch_revise') {
      const patchRes = applyMarkdownPatchOps(existingRow?.body ?? '', op.patchOps);
      if (!patchRes.ok) {
        return {
          ok: false,
          code: patchRes.code,
          index: idx,
          id: entryId,
          heading: patchRes.heading ?? null,
          availableHeadings: patchRes.availableHeadings ?? [],
          expectedFields: ['patchOps'],
          message: `operations[${idx}] (${entryId}) ${patchRes.message}`,
        };
      }
      rawProposedBody = patchRes.body;
      for (const po of op.patchOps ?? []) {
        if (po?.op === 'delete_section' && po?.confirmDelete === true && po?.heading) {
          explicitRemovedHeadings.push(po.heading);
        }
      }
    } else if (isDynProjectRefresh && (rawProposedBody === undefined || rawProposedBody === null)) {
      rawProposedBody = existingRow?.body ?? '';
    }
    const normalizedOpContent = (!isDirectWrite && (op.action === 'create' || isRevisionAction) && typeof rawProposedBody === 'string')
      ? normalizeLatexDelimiters(rawProposedBody)
      : rawProposedBody;
    const candidateBodyText = String(normalizedOpContent ?? existingRow?.body ?? '');
    const prevRefs = existingRow
      ? [
          ...parseJson(existingRow.basis_json, []),
          ...existingClaimRowsMapped.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])),
        ]
      : [];
    const mainSourceRefs = (Array.isArray(op.sourceIds) ? op.sourceIds : [])
      .map((sRef) => deliveredRefs.get(sRef))
      .filter((dr) => dr?.space === 'main' && dr?.id)
      .map((dr) => ({ space: 'main', id: dr.id }));
    const nextRefs = [
      ...(Array.isArray(op.basis) ? op.basis : []),
      ...preservedClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])),
      ...mainSourceRefs,
    ];
    meta.privacy = computeMonotonicEntryPrivacy({
      title: meta.title,
      body: candidateBodyText,
      claims: preservedClaims,
      tags: meta.tags,
      indexDb,
      policy: effectivePolicy,
      existingPrivacy: existingRow?.privacy ?? null,
      newMainRefs: extractNewlyAddedRefs(prevRefs, nextRefs),
      requestedPrivacy: op.privacy ?? null,
      allowExplicitDowngrade: isDirectWrite,
    });
    if (isStage1Learning && isRevisionAction && !isDynProjectRefresh && activeNegatives.length === 0) {
      const maxShrinkRatio = Number(context.reviseMaxShrinkRatio ?? 0.25);
      const guardRes = evaluateAntiDestructionGuards(existingRow?.body ?? '', candidateBodyText, {
        maxShrinkRatio,
        removedHeadings: explicitRemovedHeadings,
        allowShrinkage: false,
      });
      if (!guardRes.ok) {
        return {
          ok: false,
          code: guardRes.code,
          index: idx,
          id: entryId,
          oldLength: guardRes.oldLength,
          newLength: guardRes.newLength,
          shrinkRatio: guardRes.shrinkRatio,
          maxShrinkRatio: guardRes.maxShrinkRatio,
          missingHeadings: guardRes.missingHeadings,
          expectedFields: [op.action === 'patch_revise' ? 'patchOps' : 'content', 'removedHeadings'],
          message: `operations[${idx}] (${entryId}) ${guardRes.message}`,
        };
      }
    }
    if (isStage1Learning && (op.action === 'create' || isRevisionAction)) {
      const contentBytes = Buffer.byteLength(candidateBodyText, 'utf8');
      if (contentBytes > 8192) {
        advisories.push({
          code: 'LARGE_CONTENT_ADVISORY',
          id: entryId,
          contentBytes,
          message: '正文较大，完整推导与条件表可分段读取。',
        });
      }
    }

    // Auto-anchor eventAt strictly from direct assertion sources + Temporal Awareness Gate T1 (v0.16 §8.2, T09)
    if (!isDirectWrite && (op.action === 'create' || isRevisionAction)) {
      const directRefList = Array.isArray(op.directSourceIds) && op.directSourceIds.length > 0
        ? op.directSourceIds
        : (Array.isArray(op.sourceIds) ? op.sourceIds : []);
      const auxRefSet = new Set(Array.isArray(op.auxiliarySourceIds) ? op.auxiliarySourceIds : []);
      const srcRefSet = new Set(directRefList.filter((r) => !auxRefSet.has(r)));
      const matchedDates = lockedTargets
        .filter((t) => t && t.space !== 'main' && t.occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt) && (srcRefSet.size === 0 ? false : srcRefSet.has(t.ref)))
        .map((t) => t.occurredAt)
        .sort();
      const fallbackDates = matchedDates.length > 0
        ? matchedDates
        : (!Array.isArray(op.sourceIds) || op.sourceIds.length === 0
            ? lockedTargets
                .filter((t) => t && t.space !== 'main' && t.occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt) && !auxRefSet.has(t.ref))
                .map((t) => t.occurredAt)
                .sort()
            : []);
      const latestOccurredAt = fallbackDates.at(-1) ?? null;

      const existingEventAt = existingRow?.event_at && /^\d{4}-\d{2}-\d{2}/.test(String(existingRow.event_at))
        ? String(existingRow.event_at).slice(0, 10)
        : null;
      const occMs = latestOccurredAt ? Date.parse(`${latestOccurredAt}T00:00:00Z`) : NaN;
      const existMs = existingEventAt ? Date.parse(`${existingEventAt}T00:00:00Z`) : NaN;

      let latestKnownEventAt = existingEventAt;
      if (meta.form === 'cognition' && meta.cognitionKind === 'project' && indexDb) {
        try {
          const pNodes = indexDb.prepare(`
            SELECT event_at, memberships_json FROM entries
            WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
              AND form = 'memory' AND event_at IS NOT NULL AND event_at != ''
          `).all();
          for (const pn of pNodes) {
            let pMems = [];
            try { pMems = JSON.parse(pn.memberships_json || '[]'); } catch {}
            if (!pMems.some((m) => String(m?.id ?? m ?? '') === entryId)) continue;
            const dStr = String(pn.event_at).slice(0, 10);
            if (/^\d{4}-\d{2}-\d{2}$/.test(dStr) && (!latestKnownEventAt || dStr > latestKnownEventAt)) {
              latestKnownEventAt = dStr;
            }
          }
        } catch {}
      }
      const latestKnownMs = latestKnownEventAt ? Date.parse(`${latestKnownEventAt}T00:00:00Z`) : NaN;

      // Gate T1: Forbid historical backfill from overwriting a newer cognition:project card
      if (
        isStage1Learning &&
        isRevisionAction &&
        meta.form === 'cognition' &&
        meta.cognitionKind === 'project' &&
        Number.isFinite(latestKnownMs) &&
        Number.isFinite(occMs) &&
        occMs < latestKnownMs
      ) {
        const mutatesCardState = op.currentStage !== undefined || op.nextStep !== undefined || op.openQuestions !== undefined || op.projectStatus !== undefined || op.content !== undefined || op.action === 'patch_revise';
        if (mutatesCardState) {
          return {
            ok: false,
            code: 'HISTORICAL_CARD_OVERWRITE_FORBIDDEN',
            index: idx,
            id: entryId,
            existingEventAt: latestKnownEventAt,
            sourceOccurredAt: latestOccurredAt,
            expectedFields: ['operations'],
            message: `operations[${idx}] (${entryId}) 源语料日期 (${latestOccurredAt}) 早于项目最新已知时间 (${latestKnownEventAt})，禁止用历史语料覆写当前项目名片状态；请改写为带 eventAt="${latestOccurredAt}" 的独立历史时间轴节点（historical: true）。`,
          };
        }
      }

      if (op.action === 'create') {
        if (latestOccurredAt && !meta.eventAt) {
          meta.eventAt = latestOccurredAt;
        }
      } else if (isRevisionAction) {
        const evDateStr = typeof meta.eventAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(meta.eventAt)
          ? meta.eventAt.slice(0, 10)
          : null;
        const evMs = evDateStr ? Date.parse(`${evDateStr}T00:00:00Z`) : NaN;
        if (meta.form === 'cognition' && meta.cognitionKind === 'project' && Number.isFinite(latestKnownMs)) {
          if (!Number.isFinite(evMs) || evMs < latestKnownMs) {
            meta.eventAt = latestKnownEventAt;
          }
        } else if (Number.isFinite(existMs) && (!Number.isFinite(evMs) || evMs < existMs)) {
          meta.eventAt = existingEventAt;
        } else if (!meta.eventAt && latestOccurredAt) {
          meta.eventAt = latestOccurredAt;
        }
      }
    }

    // v0.16 §6.1 & G12 #4: Keep structural ID/membership guards; remove private MATLAB regex & mechanical holds!
    if (isStage1Learning && (op.action === 'create' || isRevisionAction)) {
      const isSlugLike = (s) => {
        const t = String(s ?? '').trim();
        if (!t) return true;
        if (t.toLowerCase() === String(entryId).toLowerCase()) return true;
        if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/i.test(t) && !/\s/.test(t)) return true;
        return false;
      };
      if (op.action === 'create' && isSlugLike(meta.title)) {
        const h1Match = candidateBodyText.match(/^\s*#\s+([^\r\n]+)/);
        const h1Title = h1Match ? h1Match[1].trim() : '';
        if (h1Title && !isSlugLike(h1Title)) {
          meta.title = h1Title;
        } else {
          return {
            ok: false,
            code: 'SLUG_TITLE_FORBIDDEN',
            index: idx,
            id: entryId,
            expectedFields: ['title'],
            message: `operations[${idx}] (${entryId}) 的标题缺失或为英文 slug，请提供清晰可读的标题。`,
          };
        }
      }
      if (meta.zone === 'idea' && meta.form === 'memory' && !meta.track) {
        meta.track = 'general';
      }
    }

    // Shared knowledge-zone isolation, project/domain membership guard & stale belongs_to cleanup
    if (isStage1Learning && (op.action === 'create' || isRevisionAction) && meta.form === 'memory') {
      const invRes = enforceKnowledgeZoneAndMemberships({
        entryId,
        meta,
        indexDb,
        activeProjectSet,
        enforceKnowledgeGuards: true,
        validateExplicitDomains: false,
        allowLegacyTopicIds: true,
      });
      if (!invRes.ok) {
        return {
          ok: false,
          code: invRes.code,
          index: idx,
          id: entryId,
          expectedFields: invRes.expectedFields,
          message: `operations[${idx}] (${entryId}) ${invRes.message}`,
        };
      }
    }

    // Route sidecar `searchAliases` on create/revise/patch_revise (including craft/rule) straight to memory/retrieval/aliases.json
    if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
      aliasBackfillMap[entryId] = [...(aliasBackfillMap[entryId] ?? []), ...op.searchAliases];
    }

    // Rules 5, 6, 7, 4, addresses validation, strong dependency collection
    const flRes = evaluateFactAndLineageForOp({
      root,
      stateDb,
      indexDb,
      op,
      idx,
      entryId,
      existingRow,
      existingClaimRowsMapped,
      existingProv,
      isDynProjectRefresh,
      isDirectWrite,
      isRevisionAction,
      activeNegatives,
      meta,
      normalizedOpContent,
      holdReasons,
      wantsPublish,
      deliveredRefs,
      deliveredSourceTexts,
      deliveredUserMessages,
      requestId,
      taskId,
    });
    if (!flRes.ok) return flRes;

    for (const adv of flRes.opAdvisories) advisories.push(adv);
    if (flRes.recheckTrigger && !recheckTriggers.some((rt) => rt.sourceId === entryId)) {
      recheckTriggers.push(flRes.recheckTrigger);
    }
    if (flRes.draftResolution) draftResolutions.push(flRes.draftResolution);

    plannedNodes.push({
      key: `op-${idx}`,
      action: op.action,
      id: entryId,
      tempRef: op.tempRef ?? null,
      meta,
      proposedContent: flRes.proposedContent,
      normalizedClaims: flRes.normalizedClaims,
      version: null,
      content: null,
      targetPublication: flRes.wantsPublish ? 'published' : 'candidate',
      dependsOn: flRes.dependsOn,
      holdReasons,
      sourceIds: Array.isArray(op.sourceIds) && op.sourceIds.length > 0 ? [...op.sourceIds] : null,
    });
  }

  return {
    ok: true,
    plannedNodes,
    reinforcedNodes,
    stagedDraftPlans,
    draftResolutions,
    aliasBackfillMap,
    rejectedOps,
    companionEvents,
    advisories,
    recheckTriggers,
  };
}
