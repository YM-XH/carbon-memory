import crypto from 'node:crypto';
import { sha256Canonical } from '../core/constants.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor } from '../core/data-access.mjs';
import { readCorpusRecordAt } from '../corpus/session-window.mjs';
import { expandRootEvidenceKeys } from '../governance/evidence-lineage.mjs';
import { LearningScheduler } from './scheduler.mjs';
import { loadProviderProfile } from './providers.mjs';

function resolveRelearnStageProfiles({
  root,
  profile = null,
  profileId = null,
  preProfile = null,
  preProfileId = null,
  formalProfile = null,
  formalProfileId = null,
  policy = null,
  host = null,
  runtimeDir = null,
}) {
  const hasExplicitOverride = Boolean(profile || profileId);
  const effFormalId = formalProfileId
    || formalProfile?.id
    || (hasExplicitOverride ? (profileId || profile?.id) : null)
    || policy?.models?.formalLearning?.profile
    || policy?.dreaming?.profile
    || null;
  const effPreId = preProfileId
    || preProfile?.id
    || (hasExplicitOverride ? (profileId || profile?.id) : null)
    || policy?.models?.prelearning?.profile
    || effFormalId
    || null;
  const effFormal = formalProfile
    || (hasExplicitOverride && profile && (!effFormalId || profile.id === effFormalId) ? profile : null)
    || (root && effFormalId ? loadProviderProfile(root, effFormalId, { host, runtimeDir }) : null);
  const effPre = preProfile
    || (hasExplicitOverride && profile && (!effPreId || profile.id === effPreId) ? profile : null)
    || (root && effPreId ? loadProviderProfile(root, effPreId, { host, runtimeDir }) : null);
  return {
    preProfileId: effPreId,
    preProfile: effPre,
    formalProfileId: effFormalId,
    formalProfile: effFormal,
  };
}

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function parseDateMs(str, endOfDay = false) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str.trim())) return null;
  const iso = endOfDay ? `${str.trim()}T23:59:59.999Z` : `${str.trim()}T00:00:00.000Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function findCorpusIdsByPreviousModel(stateDb, previousModel) {
  const matched = new Set();
  const modelsUsed = new Set();
  if (!stateDb || !previousModel) return { matched, modelsUsed };
  const needle = String(previousModel).trim().toLowerCase();
  if (!needle) return { matched, modelsUsed };

  // Check learning_tasks + learning_targets (uses model_version or profile_id)
  try {
    const rows = stateDb.prepare(`
      SELECT lt.target_id, tk.profile_id, tk.model_version
      FROM learning_targets lt
      JOIN learning_tasks tk ON tk.task_id = lt.task_id
      WHERE lt.target_kind = 'corpus'
    `).all();
    for (const r of rows) {
      const mVer = String(r.model_version ?? '').trim();
      const prof = String(r.profile_id ?? '').trim();
      if (mVer) modelsUsed.add(mVer);
      if (prof) modelsUsed.add(prof);
      if (mVer.toLowerCase() === needle || prof.toLowerCase() === needle) {
        matched.add(r.target_id);
      }
    }
  } catch {}

  // Also check learning_receipts joined with learning_tasks (and model_version column only when present!)
  try {
    const cols = new Set(stateDb.prepare('PRAGMA table_info(learning_receipts)').all().map((c) => c.name));
    const rcpts = cols.has('model_version')
      ? stateDb.prepare(`
          SELECT r.results_json, COALESCE(r.model_version, tk.model_version) AS model_version, tk.profile_id
          FROM learning_receipts r
          LEFT JOIN learning_tasks tk ON tk.task_id = r.task_id
        `).all()
      : stateDb.prepare(`
          SELECT r.results_json, tk.model_version, tk.profile_id
          FROM learning_receipts r
          LEFT JOIN learning_tasks tk ON tk.task_id = r.task_id
        `).all();
    for (const r of rcpts) {
      const mVer = String(r.model_version ?? '').trim();
      const prof = String(r.profile_id ?? '').trim();
      if (mVer) modelsUsed.add(mVer);
      if (prof) modelsUsed.add(prof);
      if (mVer.toLowerCase() !== needle && prof.toLowerCase() !== needle) continue;
      const results = parseJson(r.results_json, []);
      if (Array.isArray(results)) {
        for (const item of results) {
          if (item?.targetId) matched.add(item.targetId);
          else if (item?.id) matched.add(item.id);
        }
      }
    }
  } catch {}

  return { matched, modelsUsed };
}

function findCorpusIdsByEntry(indexDb, entryId) {
  const corpusIds = new Set();
  const missingSourceGaps = [];
  if (!indexDb || !entryId) return { corpusIds, missingSourceGaps };

  const entryRow = indexDb.prepare(`
    SELECT space, id, version, basis_json
    FROM entries
    WHERE space = 'main' AND id = ?
    ORDER BY lifecycle = 'active' DESC, publication = 'published' DESC, updated_at DESC
    LIMIT 1
  `).get(entryId);

  if (!entryRow) {
    missingSourceGaps.push({ reason: 'entry_not_found', entryId });
    return { corpusIds, missingSourceGaps };
  }

  const claimRows = indexDb.prepare(`
    SELECT claim_id, evidence_refs_json
    FROM entry_claims
    WHERE space = ? AND entry_id = ? AND entry_version = ?
  `).all(entryRow.space, entryRow.id, entryRow.version);

  const basisList = parseJson(entryRow.basis_json, []);
  const claimRefs = claimRows.flatMap((c) => parseJson(c.evidence_refs_json, []));
  const expanded = expandRootEvidenceKeys(indexDb, [...basisList, ...claimRefs]);

  for (const key of expanded.rootEvidenceKeys) {
    if (key.startsWith('corpus:')) {
      const parts = key.split(':');
      if (parts[1]) corpusIds.add(parts[1]);
    }
  }
  for (const g of expanded.missingLineageGaps) {
    missingSourceGaps.push(g);
  }
  return { corpusIds, missingSourceGaps };
}

function normalizeFilters(filters = {}) {
  return {
    project: filters.project ? String(filters.project).trim() : null,
    domain: filters.domain ? String(filters.domain).trim() : null,
    since: filters.since ? String(filters.since).trim() : null,
    until: filters.until ? String(filters.until).trim() : null,
    previousModel: filters.previousModel ? String(filters.previousModel).trim() : null,
    entry: filters.entry ? String(filters.entry).trim() : null,
    includeSkipped: Boolean(filters.includeSkipped),
    all: Boolean(filters.all),
  };
}

// Relearn Preview (v0.16 §8.4)
export function previewRelearn({
  root,
  stateDb,
  indexDb,
  filters = {},
  freshPrelearning = 'auto',
  profile = null,
  profileId = null,
  preProfile = null,
  preProfileId = null,
  formalProfile = null,
  formalProfileId = null,
  policy = null,
  host = null,
  runtimeDir = null,
} = {}) {
  const f = normalizeFilters(filters);
  const hasAnyFilter = Boolean(f.project || f.domain || f.since || f.until || f.previousModel || f.entry || f.all);
  if (!hasAnyFilter) {
    throw Object.assign(new Error('Relearn requires at least one filter (--project, --domain, --since, --until, --previous-model, --entry, or --all).'), { code: 'RELEARN_FILTER_REQUIRED' });
  }

  const progRows = stateDb.prepare('SELECT * FROM corpus_progress').all();
  const progById = new Map(progRows.map((p) => [p.corpus_id, p]));
  const recRows = indexDb.prepare(`
    SELECT corpus_id, platform, session_id, project_key, turn_kind, completed_at, part_rel_path, byte_offset, byte_length, content_hash
    FROM corpus_records
    ORDER BY completed_at ASC, corpus_id ASC
  `).all();

  const sinceMs = parseDateMs(f.since, false);
  const untilMs = parseDateMs(f.until, true);
  const prevModelInfo = f.previousModel ? findCorpusIdsByPreviousModel(stateDb, f.previousModel) : null;
  const entryInfo = f.entry ? findCorpusIdsByEntry(indexDb, f.entry) : null;
  const missingSourceGaps = [...(entryInfo?.missingSourceGaps ?? [])];

  const matchedTargets = [];
  const seenIds = new Set();
  const projectSet = new Set();
  let minMs = Infinity;
  let maxMs = -Infinity;

  for (const r of recRows) {
    if (seenIds.has(r.corpus_id)) continue;
    const p = progById.get(r.corpus_id);
    const learnStatus = p?.learn_status ?? 'pending';
    if (learnStatus === 'skipped' && !f.includeSkipped) continue;

    if (sinceMs !== null && (r.completed_at ?? 0) < sinceMs) continue;
    if (untilMs !== null && (r.completed_at ?? 0) > untilMs) continue;

    if (f.project) {
      const tpIds = parseJson(p?.target_project_ids_json, []);
      const matchesProj = (
        p?.target_project_id === f.project ||
        p?.project_key === f.project ||
        r.project_key === f.project ||
        tpIds.includes(f.project)
      );
      if (!matchesProj) continue;
    }

    if (f.domain) {
      const dHints = parseJson(p?.domain_hints_json, []);
      const tags = parseJson(p?.tags_json, []);
      const matchesDomain = dHints.includes(f.domain) || tags.includes(f.domain) || p?.category_id === f.domain;
      if (!matchesDomain) continue;
    }

    if (prevModelInfo && !prevModelInfo.matched.has(r.corpus_id)) continue;
    if (entryInfo && !entryInfo.corpusIds.has(r.corpus_id)) continue;

    seenIds.add(r.corpus_id);
    const resolvedProj = p?.target_project_id ?? r.project_key ?? 'unassigned';
    if (resolvedProj !== 'unassigned') projectSet.add(resolvedProj);
    if (Number.isFinite(r.completed_at)) {
      if (r.completed_at < minMs) minMs = r.completed_at;
      if (r.completed_at > maxMs) maxMs = r.completed_at;
    }
    matchedTargets.push({
      corpusId: r.corpus_id,
      contentHash: r.content_hash,
      platform: r.platform,
      sessionId: r.session_id,
      projectKey: resolvedProj,
      learnStatus,
      completedAt: r.completed_at,
      partRelPath: r.part_rel_path,
      byteOffset: r.byte_offset,
      byteLength: r.byte_length,
      sensitivity: p?.sensitivity ?? 'standard',
    });
  }

  // Track any backing corpus IDs from --entry that no longer exist in corpus_records
  if (entryInfo) {
    for (const cid of entryInfo.corpusIds) {
      if (!seenIds.has(cid)) {
        missingSourceGaps.push({ reason: 'corpus_record_missing', corpusId: cid });
      }
    }
  }

  // Determine whether prelearning will run and resolve per-stage profiles (R7)
  const stageProfiles = resolveRelearnStageProfiles({
    root, profile, profileId, preProfile, preProfileId, formalProfile, formalProfileId, policy, host, runtimeDir,
  });
  const spanDays = Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs >= minMs
    ? Math.round((maxMs - minMs) / 86400000)
    : 0;
  const preliminaryUsePrelearning = freshPrelearning === 'auto'
    ? (matchedTargets.length >= 20 || spanDays > 30 || projectSet.size > 1)
    : Boolean(freshPrelearning);

  const stageChecks = [];
  if (stageProfiles.formalProfile) stageChecks.push({ recipient: 'relearn:formal_learning', prof: stageProfiles.formalProfile });
  if (preliminaryUsePrelearning && stageProfiles.preProfile && stageProfiles.preProfile.id !== stageProfiles.formalProfile?.id) {
    stageChecks.push({ recipient: 'relearn:prelearning', prof: stageProfiles.preProfile });
  }

  // Check per-profile dataAccess authorization across ALL stages that will run (zero sensitive text leakage!)
  const authorizedTargets = [];
  const unauthorizedTargets = [];
  for (const t of matchedTargets) {
    if (stageChecks.length === 0) {
      authorizedTargets.push(t);
      continue;
    }
    const raw = root ? readCorpusRecordAt(root, { part_rel_path: t.partRelPath, byte_offset: t.byteOffset, byte_length: t.byteLength }) : null;
    const text = (raw?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
    const floor = classifyLocalPrivacyFloor({
      text,
      sensitivity: t.sensitivity,
      sourcePath: t.partRelPath,
      policy,
    });
    let blockedErr = null;
    for (const sc of stageChecks) {
      try {
        assertProfileDataAccess(sc.prof, [{ id: t.corpusId, privacyFloor: floor }], {
          recipient: sc.recipient,
          policy,
        });
      } catch (err) {
        if (err?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
          blockedErr = { err, stage: sc.recipient };
          break;
        }
        throw err;
      }
    }
    if (blockedErr) {
      unauthorizedTargets.push({
        corpusId: t.corpusId,
        reason: 'DATA_ACCESS_NOT_AUTHORIZED',
        stage: blockedErr.stage,
        restrictedCategories: blockedErr.err.restrictedCategories ?? [],
      });
    } else {
      authorizedTargets.push(t);
    }
  }

  const usePrelearning = freshPrelearning === 'auto'
    ? (authorizedTargets.length >= 20 || spanDays > 30 || projectSet.size > 1)
    : Boolean(freshPrelearning);

  const scopeHash = sha256Canonical({
    filters: f,
    targets: matchedTargets.map((t) => [t.corpusId, t.contentHash]),
    usePrelearning,
  });

  const estimatedFormalCalls = Math.ceil(authorizedTargets.length / 2);
  const estimatedPrelearnCalls = usePrelearning ? Math.ceil(authorizedTargets.length / 3) : 0;

  return {
    scopeHash,
    filters: f,
    targetCount: matchedTargets.length,
    authorizedCount: authorizedTargets.length,
    unauthorizedCount: unauthorizedTargets.length,
    unauthorizedTargets,
    missingSourceGaps,
    usePrelearning,
    prelearningProfileId: usePrelearning ? stageProfiles.preProfileId : null,
    formalLearningProfileId: stageProfiles.formalProfileId,
    spanDays,
    projectCount: projectSet.size,
    estimatedCalls: {
      prelearning: estimatedPrelearnCalls,
      formalLearning: estimatedFormalCalls,
      total: estimatedPrelearnCalls + estimatedFormalCalls,
    },
    previousModelsUsed: [...(prevModelInfo?.modelsUsed ?? [])].sort(),
    targets: authorizedTargets.map((t) => ({
      corpusId: t.corpusId,
      contentHash: t.contentHash,
      projectKey: t.projectKey,
      learnStatus: t.learnStatus,
      completedAt: t.completedAt,
    })),
  };
}

// Relearn Start (v0.16 §8.4): freezes an independent run bound to scopeHash, preserves old corpus_progress!
export function startRelearn({
  root,
  stateDb,
  indexDb,
  filters = {},
  freshPrelearning = 'auto',
  expectedScopeHash = null,
  profile = null,
  profileId = null,
  preProfile = null,
  preProfileId = null,
  formalProfile = null,
  formalProfileId = null,
  policy = null,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const preview = previewRelearn({
    root, stateDb, indexDb, filters, freshPrelearning,
    profile, profileId, preProfile, preProfileId, formalProfile, formalProfileId,
    policy, host, runtimeDir,
  });
  if (expectedScopeHash && preview.scopeHash !== expectedScopeHash) {
    return {
      ok: false,
      code: 'RELEARN_SCOPE_CHANGED',
      expectedScopeHash,
      currentScopeHash: preview.scopeHash,
      preview,
    };
  }
  if (preview.authorizedCount === 0) {
    return {
      ok: false,
      code: preview.unauthorizedCount > 0 ? 'DATA_ACCESS_NOT_AUTHORIZED' : 'NO_RELEARN_TARGETS',
      scopeHash: preview.scopeHash,
      targetCount: 0,
      unauthorizedCount: preview.unauthorizedCount,
      missingSourceGaps: preview.missingSourceGaps,
    };
  }

  const runId = `relearn-${now}-${crypto.randomBytes(4).toString('hex')}`;
  const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
  const frozenTargets = preview.targets.map((t) => ({
    id: t.corpusId,
    kind: 'corpus',
    version: t.contentHash,
  }));
  const scopeMeta = {
    filters: preview.filters,
    scopeHash: preview.scopeHash,
    unauthorizedCount: preview.unauthorizedCount,
    missingSourceGaps: preview.missingSourceGaps.length,
  };
  const stageProfiles = resolveRelearnStageProfiles({
    root, profile, profileId, preProfile, preProfileId, formalProfile, formalProfileId, policy, host, runtimeDir,
  });

  let prelearningTaskId = null;
  if (preview.usePrelearning) {
    const sourceHashes = Object.fromEntries(preview.targets.map((t) => [t.corpusId, t.contentHash]));
    sched.registerPreknowledgeRun({ runId, taskId: runId, sourceHashes, now });
    prelearningTaskId = sched.createTask({
      taskId: `${runId}:pre`,
      runId,
      mode: 'prelearning',
      purpose: 'relearn',
      subtask: 'prelearning',
      scope: scopeMeta,
      origin: 'manual',
      profileId: stageProfiles.preProfileId,
      modelVersion: stageProfiles.preProfile?.model ?? null,
      includeMemoryContext: true,
      targets: frozenTargets,
      atomicClaim: false,
      initialStatus: 'queued',
      now,
    });
  }

  const formalTaskId = sched.createTask({
    taskId: `${runId}:formal`,
    runId,
    mode: 'formal_learning',
    purpose: 'relearn',
    subtask: 'formal_learning',
    scope: scopeMeta,
    origin: 'manual',
    profileId: stageProfiles.formalProfileId,
    modelVersion: stageProfiles.formalProfile?.model ?? null,
    includeMemoryContext: true,
    targets: frozenTargets,
    atomicClaim: false,
    initialStatus: 'queued',
    now,
  });

  return {
    ok: true,
    runId,
    scopeHash: preview.scopeHash,
    usePrelearning: preview.usePrelearning,
    preknowledgeSpace: preview.usePrelearning ? `pre:${runId}` : null,
    prelearningTaskId,
    formalTaskId,
    prelearningProfileId: preview.usePrelearning ? stageProfiles.preProfileId : null,
    formalLearningProfileId: stageProfiles.formalProfileId,
    targetCount: preview.authorizedCount,
    unauthorizedCount: preview.unauthorizedCount,
    missingSourceGaps: preview.missingSourceGaps,
  };
}

// Relearn Outcome Summary separating target processing, escalations & actual main-store changes (v0.16 §8.4, F09)
export function summarizeRelearnRun(stateDb, indexDb, runId) {
  const out = {
    runId,
    processedTargets: 0,
    mainStoreChanges: 0,
    recoveredOmissions: 0,
    correctedErrors: 0,
    upheld: 0,
    escalated: 0,
    insufficientEvidence: 0,
    technicalIncomplete: 0,
    totalTargets: 0,
  };
  if (!stateDb || !runId) return out;
  const formalTasks = stateDb.prepare("SELECT task_id FROM learning_tasks WHERE run_id = ? AND mode = 'formal_learning'").all(runId);
  const taskIds = formalTasks.map((t) => t.task_id);
  if (taskIds.length === 0) return out;

  // Build receipt lookup keyed by `${receiptId}::${targetId}` & fallback `${targetId}::${targetVersion}`
  const rcptByIdTarget = new Map();
  const rcptByTargetVer = new Map();
  try {
    const rcpts = stateDb.prepare('SELECT receipt_id, results_json FROM learning_receipts WHERE run_id = ?').all(runId);
    for (const r of rcpts) {
      const results = parseJson(r.results_json, []);
      if (!Array.isArray(results)) continue;
      for (const item of results) {
        if (!item?.targetId) continue;
        if (r.receipt_id) rcptByIdTarget.set(`${r.receipt_id}::${item.targetId}`, item);
        rcptByTargetVer.set(`${item.targetId}::${item.targetVersion ?? ''}`, item);
      }
    }
  } catch {}

  const ph = taskIds.map(() => '?').join(', ');
  const tgts = stateDb.prepare(
    `SELECT target_id, target_version, status, outcome, receipt_id, error_detail FROM learning_targets WHERE task_id IN (${ph})`,
  ).all(...taskIds);
  out.totalTargets = tgts.length;
  for (const t of tgts) {
    if (t.status !== 'completed') {
      out.technicalIncomplete++;
      continue;
    }
    out.processedTargets++;
    const rcptItem = (t.receipt_id && rcptByIdTarget.get(`${t.receipt_id}::${t.target_id}`))
      || rcptByTargetVer.get(`${t.target_id}::${t.target_version ?? ''}`)
      || null;
    const applied = Array.isArray(rcptItem?.applied) ? rcptItem.applied : [];
    const escIds = Array.isArray(rcptItem?.escalationIds) ? rcptItem.escalationIds : [];
    const hasEscalation = Boolean(rcptItem?.escalated || escIds.length > 0 || t.outcome === 'escalated');
    const hasMutation = applied.length > 0;
    const hasCreate = applied.some((a) => a?.action === 'create');
    const hasReviseOrDiscard = applied.some((a) => a?.action === 'revise' || a?.action === 'discard');

    if (hasEscalation) out.escalated++;
    if (hasMutation) {
      out.mainStoreChanges++;
      if (hasReviseOrDiscard || t.outcome === 'corrected') out.correctedErrors++;
      else if (hasCreate || !applied.some((a) => a?.action)) out.recoveredOmissions++;
    } else if (t.outcome === 'insufficient_evidence') {
      out.insufficientEvidence++;
    } else if (t.outcome === 'no_change') {
      out.upheld++;
    } else if (t.outcome === 'corrected') {
      out.correctedErrors++;
    } else if (!hasEscalation && !rcptItem) {
      // Legacy fallback when receipt row is absent
      out.recoveredOmissions++;
    }
  }
  return out;
}
