import { evaluateRestrictions } from '../../domain/observations.mjs';
import { readProjectWorkProgress, verifyWorkArtifactDigests } from '../../domain/work-progress.mjs';
import { collectCognitionDescendants } from '../../search/engine.mjs';
import { parseJson } from './entry-loader.mjs';

// section = 'task_context' — One-shot project recovery (Spec §3.3.3)
export function buildTaskContextItem(ctx, {
  entry,
  ref,
  entryState,
  paramEval,
  leafEvents,
  latestByFeedbackId,
  mergedConditions,
  args,
  taskId,
}) {
  const workDoc = readProjectWorkProgress(ctx.root, entry.id, { host: ctx.host, runtimeDir: ctx.runtimeDir });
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
  const allActive = ctx.indexDb
    .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'")
    .all();
  const projectDesc = collectCognitionDescendants(ctx.indexDb, [entry.id]);
  const otherProjectRoots = allActive
    .filter((r) => r.form === 'cognition' && r.cognition_kind === 'project' && r.id !== entry.id)
    .map((r) => r.id);
  const otherProjectDesc = otherProjectRoots.length > 0
    ? collectCognitionDescendants(ctx.indexDb, otherProjectRoots)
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
  const selOpenReviews = ctx.indexDb.prepare(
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
    const mClaims = ctx.indexDb
      .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
      .all(mRow.space, mRow.id, mRow.version)
      .map((c) => ({
        claimId: c.claim_id, claimVersion: c.claim_version, statement: c.statement,
        conditions: parseJson(c.conditions_json, {}), parameters: parseJson(c.parameters_json, {}),
      }));
    const mRestr = evaluateRestrictions(mEntry, {
      claims: mClaims, leafEvents, allEventsByFeedbackId: latestByFeedbackId, requestedConditions: mergedConditions,
    });
    const mRef = ctx._bindRefSafe(taskId, { space: mRow.space, id: mRow.id, version: mRow.version, deliveredLevel: 'located' });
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
  const gaps = ctx.stateDb
    ? ctx.stateDb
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

  return {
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
    pendingEscalations: ctx._queryPendingEscalationsForId(entry.id),
    deferredGaps: gaps,
    nextReadRefs,
    memberCount: memberIds.size,
  };
}

// section = 'provenance'
export function buildProvenanceItem(ctx, { entry, ref }) {
  const evLinks = ctx.indexDb
    .prepare('SELECT * FROM claim_evidence_links WHERE space = ? AND entry_id = ? AND entry_version = ?')
    .all(entry.space, entry.id, entry.version);
  return {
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
  };
}

// section = 'updates'
export function buildUpdatesItem(ctx, { entry, ref, entryState, paramEval }) {
  const latestRow = ctx.indexDb
    .prepare("SELECT version, publication FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
    .get(entry.space, entry.id);
  const openReviews = ctx.indexDb
    .prepare("SELECT * FROM review_cases WHERE (id = ? OR target_ids_json LIKE ?) AND status IN ('open', 'pending_final', 'awaiting_user')")
    .all(entry.id, `%"${entry.id}"%`);
  return {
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
    pendingEscalations: ctx._queryPendingEscalationsForId(entry.id),
  };
}

// section = 'history'
export function buildHistoryItem(ctx, { entry, ref }) {
  const events = ctx.indexDb
    .prepare('SELECT * FROM observation_events WHERE id = ? ORDER BY observed_at DESC LIMIT 50')
    .all(entry.id);
  const uses = ctx.indexDb
    .prepare('SELECT * FROM observation_uses WHERE id = ? ORDER BY observed_at DESC LIMIT 50')
    .all(entry.id);
  return {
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
  };
}
