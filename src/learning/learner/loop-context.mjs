import { estimateTokens } from '../../core/constants.mjs';
import {
  evaluateSessionCachePreRollover,
  stripPriorTurnReasoningContent,
} from '../session-pec.mjs';
import {
  buildFrozenLearnerPrefix,
  buildLearnerSystemPrompt,
  buildLearnerUnitUserPrompt,
  hasCurrentLearnerPrefixVersion,
} from '../learner-prompts.mjs';
import {
  buildDomainKnowledgeOutline,
  buildHistoricalThreePerspectives,
  buildProjectTimelineOutline,
  buildProjectTimelineSummary,
  buildTemporalContext,
} from '../learning-unit.mjs';
import {
  buildMaterialCheckItem,
  checkItemDataAccess,
  collectInitialOutboundMaterials,
  hydratePreknowledgeBackingEvidence,
} from './access-filter.mjs';

export function resolveSegmentLastActivityAt(stateDb, sess, seg, accessState) {
  const fromAccess = Number(accessState?.lastLlmAt);
  if (Number.isFinite(fromAccess) && fromAccess > 0) return fromAccess;
  if (stateDb && sess?.conv_id && seg?.seg_id) {
    try {
      const row = stateDb
        .prepare('SELECT MAX(updated_at) AS ts FROM learning_units WHERE conv_id = ? AND seg_id = ? AND settled = 1')
        .get(sess.conv_id, seg.seg_id);
      const fromUnit = Number(row?.ts);
      if (Number.isFinite(fromUnit) && fromUnit > 0) return fromUnit;
    } catch {}
  }
  const fromSess = Number(sess?.updated_at);
  if (Number.isFinite(fromSess) && fromSess > 0) return fromSess;
  const fromSeg = Number(seg?.created_at);
  if (Number.isFinite(fromSeg) && fromSeg > 0) return fromSeg;
  return null;
}

// Build initial conversation messages with byte-0 frozen prefix & append-only active segment turns
// (NEVER head-drop committed turns inside an active segment — segment bounds are governed by Dynamic EOQ PEC switch!)
// R1: For explicit restricted profiles, NEVER reuse a cached frozen prefix / prior turns / PEC summary that differs from the profile-filtered prefix!
export function prepareLearnerSessionSegment({
  stateDb,
  indexDb,
  sessionManager,
  convId,
  unit,
  mode,
  profile,
  policy,
  isRestrictedProfile,
  profileAccessHash,
  currentModelKey,
  now,
}) {
  let accessScopeMismatch = false;
  let pecSummary = null;
  let priorTurns = [];
  let frozenPrefixMessages = null;
  let cognitionInFrozenPrefix = false;
  let domainOutlineInFrozenPrefix = false;
  let preRolloverInfo = null;

  if (sessionManager && convId && unit.includeMemoryContext) {
    const sess = stateDb.prepare('SELECT conv_id, active_seg_id, access_state_json, updated_at FROM learning_sessions WHERE conv_id = ?').get(convId);
    const seg = sess ? stateDb.prepare('SELECT seg_id, frozen_prefix_json, pec_summary_json, committed_turns_json, created_at FROM conversation_segments WHERE seg_id = ?').get(sess.active_seg_id) : null;
    if (seg) {
      let accessState = {};
      try { accessState = JSON.parse(sess.access_state_json || '{}') ?? {}; } catch {}
      const storedScope = accessState.prefixAccessHash ?? (accessState.authScopeKey && accessState.authScopeKey !== 'default' ? accessState.authScopeKey : null);
      let storedPrefix = [];
      let storedTurns = [];
      try { storedPrefix = JSON.parse(seg.frozen_prefix_json || '[]'); } catch {}
      try { storedTurns = JSON.parse(seg.committed_turns_json || '[]'); } catch {}
      if (!Array.isArray(storedPrefix)) storedPrefix = [];
      if (!Array.isArray(storedTurns)) storedTurns = [];
      const hasStoredPrefix = storedPrefix.length > 0;
      const hasStoredTurns = storedTurns.length > 0;
      const candidatePrefix = buildFrozenLearnerPrefix({ mode, includeMemoryContext: true, indexDb, profile, policy });

      const tryCachePreRollover = () => {
        if (!hasStoredTurns || typeof sessionManager.rolloverSegmentForCacheInvalidation !== 'function') return false;
        const lastActivityAt = resolveSegmentLastActivityAt(stateDb, sess, seg, accessState);
        const preEval = evaluateSessionCachePreRollover({
          storedTurns,
          storedTurnsRaw: seg.committed_turns_json,
          storedModelKey: accessState.lastModelKey ?? null,
          currentModelKey,
          lastActivityAt,
          profile,
          policy,
          now,
        });
        if (!preEval.shouldRollover) return false;
        const rollRes = sessionManager.rolloverSegmentForCacheInvalidation({
          convId,
          reason: preEval.reason,
          modelKey: currentModelKey,
          accessScopeHash: !storedScope ? profileAccessHash : null,
          indexDb,
          now,
        });
        if (rollRes?.action !== 'cache_pre_rolled_over') return false;
        pecSummary = rollRes.pecSummary ?? null;
        priorTurns = [];
        if (rollRes.segId && rollRes.segId !== unit.segId) {
          unit.segId = rollRes.segId;
          try {
            stateDb.prepare('UPDATE learning_units SET seg_id = ? WHERE unit_id = ?').run(rollRes.segId, unit.unitId);
          } catch {}
        }
        preRolloverInfo = {
          reason: preEval.reason,
          fromSegId: rollRes.fromSegId,
          toSegId: rollRes.toSegId,
          droppedTurnsCount: rollRes.droppedTurnsCount,
          droppedTurnsTokens: rollRes.droppedTurnsTokens,
          idleMs: preEval.idleMs,
          ttlMs: preEval.ttlMs,
          previousModelKey: preEval.previousModelKey,
          currentModelKey: preEval.currentModelKey,
        };
        return true;
      };

      if (isRestrictedProfile && (hasStoredPrefix || hasStoredTurns) && storedScope !== profileAccessHash) {
        // Incompatible permission view: do NOT leak prior turns / PEC summary or mutate the stored segment!
        accessScopeMismatch = true;
        frozenPrefixMessages = candidatePrefix;
        priorTurns = [];
        pecSummary = null;
      } else if (!hasStoredPrefix) {
        frozenPrefixMessages = sessionManager.ensureSegmentFrozenPrefix(seg.seg_id, candidatePrefix);
        sessionManager.stampSessionPrefixAccessHash?.(convId, profileAccessHash, { now });
        if (!tryCachePreRollover()) {
          if (seg.pec_summary_json) {
            try { pecSummary = JSON.parse(seg.pec_summary_json); } catch {}
          }
          priorTurns = stripPriorTurnReasoningContent(storedTurns);
        }
      } else if (!hasCurrentLearnerPrefixVersion(storedPrefix)) {
        // P1-1: Existing segment holds an outdated frozen protocol prefix -> upgrade segment cleanly while preserving history!
        const upRes = sessionManager.rolloverSegmentForPrefixUpgrade({
          convId,
          newFrozenPrefix: candidatePrefix,
          accessScopeHash: profileAccessHash,
          modelKey: currentModelKey,
          indexDb,
          now,
        });
        frozenPrefixMessages = candidatePrefix;
        pecSummary = upRes?.pecSummary ?? null;
        priorTurns = [];
        if (upRes?.segId && upRes.segId !== unit.segId) {
          unit.segId = upRes.segId;
          try {
            stateDb.prepare('UPDATE learning_units SET seg_id = ? WHERE unit_id = ?').run(upRes.segId, unit.unitId);
          } catch {}
        }
        if (upRes?.action === 'prefix_upgraded_segment') {
          preRolloverInfo = {
            reason: 'prefix_upgrade',
            fromSegId: seg.seg_id,
            toSegId: upRes?.segId ?? seg.seg_id,
            droppedTurnsCount: storedTurns.length,
            droppedTurnsTokens: estimateTokens(seg.committed_turns_json || '[]'),
            previousModelKey: accessState.lastModelKey ?? null,
            currentModelKey,
          };
        }
      } else {
        frozenPrefixMessages = storedPrefix;
        if (!storedScope) {
          sessionManager.stampSessionPrefixAccessHash?.(convId, profileAccessHash, { now });
        }
        if (!tryCachePreRollover()) {
          if (seg.pec_summary_json) {
            try { pecSummary = JSON.parse(seg.pec_summary_json); } catch {}
          }
          priorTurns = stripPriorTurnReasoningContent(storedTurns);
        }
      }
      cognitionInFrozenPrefix = frozenPrefixMessages.some(
        (m) => typeof m?.content === 'string' && m.content.includes('冻结领域与项目图谱快照'),
      );
      domainOutlineInFrozenPrefix = frozenPrefixMessages.some(
        (m) => typeof m?.content === 'string' && m.content.includes('冻结领域知识大纲'),
      );
    }
  }

  return {
    accessScopeMismatch,
    pecSummary,
    priorTurns,
    frozenPrefixMessages,
    cognitionInFrozenPrefix,
    domainOutlineInFrozenPrefix,
    preRolloverInfo,
  };
}

// Filter peers/preknowledge/drafts, recompute restricted-profile outlines/timelines,
// inline authorized locked target bodies (0-RTT), and assemble initial messages array.
export function prepareLearnerLoopContext({
  root,
  indexDb,
  unit,
  unitRunner,
  profile,
  policy,
  mode,
  isRestrictedProfile,
  frozenPrefixMessages,
  priorTurns,
  pecSummary,
  cognitionInFrozenPrefix,
  domainOutlineInFrozenPrefix,
  now,
}) {
  // R1: Filter out unauthorized peers/preknowledge AND recompute outlines/timelines/perspectives with profile dataAccess
  // so restricted profiles NEVER see private project names, knowledge titles, or timeline headers even if createUnit() omitted profile!
  const lookupPriv = (space, id, fallbackPrivacy, fallbackTags) => {
    if (fallbackPrivacy) return { privacy: fallbackPrivacy, tags: Array.isArray(fallbackTags) ? fallbackTags : [] };
    if (!indexDb || !id) return { privacy: 'private', tags: [] };
    try {
      const r = indexDb.prepare(
        "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
      ).get(space || 'main', id);
      if (!r) return { privacy: 'private', tags: [] };
      let parsedTags = [];
      try { parsedTags = JSON.parse(r.tags_json || '[]'); } catch {}
      return { privacy: r.privacy ?? 'private', tags: Array.isArray(parsedTags) ? parsedTags : [] };
    } catch {
      return { privacy: 'private', tags: [] };
    }
  };
  const safePeers = (unit.peers ?? []).filter((p) => {
    const meta = lookupPriv(p.space || 'main', p.id, p.privacy, p.tags);
    const pm = buildMaterialCheckItem({
      id: `peer:${p.id}`,
      text: `${p.title ?? ''}\n${p.purpose ?? ''}`,
      privacy: meta.privacy,
      tags: meta.tags,
      policy,
    });
    return checkItemDataAccess(profile, pm, { policy, recipient: mode }).ok;
  }).map((p) => {
    const meta = lookupPriv(p.space || 'main', p.id, p.privacy, p.tags);
    return p.privacy ? p : { ...p, privacy: meta.privacy, tags: meta.tags };
  });
  const safePreknowledge = (unit.preknowledgePacks ?? []).filter((pk) => {
    const meta = lookupPriv(pk.space, pk.id, pk.privacy, pk.tags);
    const pm = buildMaterialCheckItem({
      id: `pre:${pk.id}`,
      text: `${pk.title ?? ''}`,
      privacy: meta.privacy,
      tags: meta.tags,
      policy,
    });
    return checkItemDataAccess(profile, pm, { policy, recipient: mode }).ok;
  }).map((pk) => {
    const meta = lookupPriv(pk.space, pk.id, pk.privacy, pk.tags);
    return pk.privacy ? pk : { ...pk, privacy: meta.privacy, tags: meta.tags };
  });

  let safeDomainOutline = unit.domainKnowledgeOutline;
  let safeProjectTimelines = unit.projectTimelines;
  let safeProjectTimelineSummary = unit.projectTimelineSummary;
  let safeHistoricalPerspectives = unit.historicalPerspectives;
  let safeTemporalContext = unit.temporalContext;
  if (isRestrictedProfile && unit.includeMemoryContext && indexDb) {
    const accessOpts = { profile, policy, recipient: mode };
    safeDomainOutline = buildDomainKnowledgeOutline(indexDb, { limit: 160, ...accessOpts });
    safeTemporalContext = buildTemporalContext(indexDb, unit.boundTargets ?? [], { now, ...accessOpts });
    const pKeys = new Set(
      (unit.boundTargets ?? []).flatMap((t) => [t.targetProjectId, t.projectKey]).filter((k) => k && k !== 'unassigned'),
    );
    const earliestOccurredAt = (unit.boundTargets ?? [])
      .map((t) => (typeof t.occurredAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
      .filter(Boolean)
      .sort()[0] ?? null;
    safeProjectTimelines = {};
    safeProjectTimelineSummary = {};
    safeHistoricalPerspectives = {};
    for (const pk of pKeys) {
      const outline = buildProjectTimelineOutline(indexDb, pk, {
        anchorDate: safeTemporalContext.anchorDate,
        frontierLimit: 12,
        historicalLimit: 24,
        windowDays: 21,
        limit: 36,
        ...accessOpts,
      });
      if (outline.length > 0) safeProjectTimelines[pk] = outline;
      const summary = buildProjectTimelineSummary(indexDb, pk, accessOpts);
      if (summary.totalNodes > 0) safeProjectTimelineSummary[pk] = summary;
      if (earliestOccurredAt) {
        try {
          const p3 = buildHistoricalThreePerspectives(indexDb, { eventAt: earliestOccurredAt, projectId: pk, budget: 16, now, ...accessOpts });
          if (p3?.activated) safeHistoricalPerspectives[pk] = p3;
        } catch {}
      }
    }
  }
  const safeDrafts = (Array.isArray(unit.pendingSessionDrafts) ? unit.pendingSessionDrafts : []).filter((d) => {
    const dm = buildMaterialCheckItem({
      id: `draft:${d.draftId}`,
      text: `${d.title ?? ''}\n${d.summary ?? ''}\n${JSON.stringify(d.payload ?? {})}`,
      privacy: d.privacy ?? 'private',
      tags: d.tags ?? [],
      policy,
    });
    return checkItemDataAccess(profile, dm, { policy, recipient: mode }).ok;
  });
  const safeUnit = {
    ...unit,
    peers: safePeers,
    preknowledgePacks: safePreknowledge,
    pendingSessionDrafts: safeDrafts,
    domainKnowledgeOutline: safeDomainOutline,
    projectTimelines: safeProjectTimelines,
    projectTimelineSummary: safeProjectTimelineSummary,
    historicalPerspectives: safeHistoricalPerspectives,
    temporalContext: safeTemporalContext,
  };
  const outboundMaterials = collectInitialOutboundMaterials(safeUnit, { pecSummary, policy });
  for (const d of safeDrafts) {
    outboundMaterials.push(buildMaterialCheckItem({
      id: `draft:${d.draftId}`,
      text: `${d.title ?? ''}\n${d.summary ?? ''}`,
      privacy: d.privacy ?? 'private',
      tags: d.tags ?? [],
      policy,
    }));
  }

  const prefixMessages = Array.isArray(frozenPrefixMessages) && frozenPrefixMessages.length > 0
    ? frozenPrefixMessages
    : [{ role: 'system', content: buildLearnerSystemPrompt({ mode, includeMemoryContext: unit.includeMemoryContext }) }];

  // 0-RTT inline pre-delivery: inject authorized lockedTarget bodies directly into userBrief
  // so simple units & settled session bundles (up to 12 turns / 24k tok) can complete in 1 turn.
  const inlineBudgetTokens = Math.min(28_000, Math.floor((profile.maxInputTokens ?? 160_000) * 0.22));
  const inlineMaterials = [];
  let usedInlineTokens = 0;
  if (!unit.deliveredFullKeys) unit.deliveredFullKeys = new Set();
  for (const t of safeUnit.boundTargets ?? []) {
    if (typeof t.text !== 'string' || t.text.length === 0) continue;
    const tok = estimateTokens(t.text);
    if (usedInlineTokens + tok <= inlineBudgetTokens || (inlineMaterials.length === 0 && tok <= 24_000)) {
      const totalCp = Array.from(t.text).length;
      unitRunner.recordUnitRead(unit, {
        ref: t.ref,
        space: t.space,
        id: t.id,
        version: t.version,
        part: 'body',
        startCp: 0,
        endCp: totalCp,
        totalCp,
        text: t.text,
        userMessages: t.userMessages ?? [],
      });
      hydratePreknowledgeBackingEvidence(root, indexDb, unit, t.ref, t.space, t.id, t.version);
      unit.deliveredFullKeys.add(`${t.space}:${t.id}:${t.version ?? ''}:body:0:${totalCp}`);
      inlineMaterials.push({
        ref: t.ref,
        space: t.space,
        id: t.id,
        version: t.version,
        ...(t.occurredAt ? { occurredAt: t.occurredAt } : {}),
        content: t.text,
        ...(t.sessionWindow?.formattedView ? { sessionContext: t.sessionWindow.formattedView } : {}),
      });
      usedInlineTokens += tok;
    }
  }

  const userBrief = buildLearnerUnitUserPrompt({
    unit: safeUnit,
    unitRunner,
    indexDb,
    includeMemoryContext: unit.includeMemoryContext,
    pecSummary,
    cognitionInFrozenPrefix,
    domainOutlineInFrozenPrefix,
    pecInSegmentHead: priorTurns.length > 0,
    inlineMaterials,
    profile,
    policy,
  });

  const messages = [
    ...prefixMessages,
    ...priorTurns,
    { role: 'user', content: userBrief },
  ];

  return {
    outboundMaterials,
    messages,
    unitTurnStartIdx: messages.length - 1,
  };
}
