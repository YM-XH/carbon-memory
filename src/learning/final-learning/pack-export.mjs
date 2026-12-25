import crypto from 'node:crypto';
import path from 'node:path';
import { resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor, isEntryAuthorizedForProfile } from '../../core/data-access.mjs';
import { ensureDir, writeJsonAtomic } from '../../core/fs-atomic.mjs';
import {
  checkDistillationInputChanged,
  computeDistillationFingerprint,
  DISTILLATION_SCHEMA_VERSION,
  entryMatchesFinalScope,
} from '../../governance/evidence-lineage.mjs';
import { buildFrozenVaultAtlas, collectActiveEntryVersionsMap, filterStaleFlagsForProfile, scanVaultStructuralAnomalies } from '../final-radar.mjs';
import { summarizeRelearnRun } from '../relearn.mjs';
import { markCaseNeedsRematerialize } from './adjudication.mjs';
import {
  FINAL_LEARNING_SUBTASKS,
  FINAL_PACK_PREFIX,
  normalizeEvidenceRef,
  parseJson,
  parseTagsJson,
} from './constants.mjs';
import { collectDeliveredKeysForCases, collectFinalLearningCaseMaterials } from './evidence-materials.mjs';
import {
  collectTransitivePremises,
  computeActiveAdverseObsHash,
  extractDirectPremiseRefs,
  loadCanonicalEntryForUpdate,
  loadEntryAndClaims,
} from './premises.mjs';

function collectScopeEntries({ indexDb, subtask, domain = null, project = null, entryIds = null, since = null, until = null, maxTargets = 40 }) {
  if (!indexDb) return [];
  const cap = Math.max(1, Math.min(200, Number(maxTargets) || 40));
  const idFilter = Array.isArray(entryIds) && entryIds.length > 0 ? new Set(entryIds.filter(Boolean)) : null;

  let rows;
  if (idFilter) {
    const arr = [...idFilter];
    const ph = arr.map(() => '?').join(', ');
    rows = indexDb.prepare(`
      SELECT * FROM entries
      WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND id IN (${ph})
      ORDER BY updated_at DESC, COALESCE(event_at, '') DESC, id ASC
    `).all(...arr);
  } else if (subtask === 'domain_distillation') {
    rows = domain
      ? indexDb.prepare(`
          SELECT * FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, updated_at DESC, COALESCE(event_at, '') DESC, id ASC
        `).all(domain)
      : indexDb.prepare(`
          SELECT * FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
            AND form = 'memory' AND zone = 'knowledge'
          ORDER BY updated_at DESC, COALESCE(event_at, '') DESC, id ASC
          LIMIT ?
        `).all(cap * 3);
  } else {
    rows = project
      ? indexDb.prepare(`
          SELECT * FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, updated_at DESC, COALESCE(event_at, '') DESC, id ASC
        `).all(project)
      : indexDb.prepare(`
          SELECT * FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          ORDER BY updated_at DESC, COALESCE(event_at, '') DESC, id ASC
          LIMIT ?
        `).all(cap * 4);
  }

  const matched = [];
  for (const r of rows) {
    if (!entryMatchesFinalScope(r, { domain, project, subtask })) continue;
    if (since && r.event_at && String(r.event_at).slice(0, 10) < String(since).slice(0, 10)) continue;
    if (until && r.event_at && String(r.event_at).slice(0, 10) > String(until).slice(0, 10)) continue;
    matched.push(r);
  }
  const out = matched.slice(0, cap);
  out._totalMatched = matched.length;
  return out;
}

function buildScopePackTargets(rows, { indexDb, root, host, runtimeDir }) {
  const targets = [];
  const relations = [];
  const periods = new Set();
  const targetVersions = {};
  const targetAdverseObsHashes = {};
  const premiseVersions = {};
  const premiseAdverseObsHashes = {};
  const targetPremises = {};
  const deliveredKeys = new Set();

  for (const r of rows) {
    const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: r.id, version: r.version, host, runtimeDir });
    targetVersions[r.id] = r.version;
    targetAdverseObsHashes[r.id] = computeActiveAdverseObsHash(indexDb, r.id);
    deliveredKeys.add(`main:${r.id}`);
    deliveredKeys.add(`main:${r.id}@${r.version}`);
    const evDate = r.event_at ? String(r.event_at).slice(0, 10) : null;
    if (evDate && /^\d{4}-\d{2}/.test(evDate)) periods.add(evDate.slice(0, 7));
    const entryRels = loaded.meta?.relations ?? [];
    for (const rel of entryRels) {
      relations.push({ from: r.id, type: rel.type, to: rel.target, ...(rel.reason ? { reason: rel.reason } : {}) });
    }
    const directPremises = extractDirectPremiseRefs({
      meta: loaded.meta,
      claims: loaded.claims,
      indexDb,
      entryId: r.id,
      entryVersion: r.version,
    });
    const transitivePremises = collectTransitivePremises(directPremises, {
      indexDb, root, host, runtimeDir, excludeId: r.id,
    });
    if (transitivePremises.length > 0) {
      targetPremises[r.id] = transitivePremises.map(({ id, relationType, depth, viaId }) => ({ id, relationType, depth, viaId }));
      for (const p of transitivePremises) {
        if (!(p.id in premiseVersions)) {
          const liveP = indexDb ? loadEntryAndClaims(indexDb, p.id).row : null;
          premiseVersions[p.id] = liveP?.version ?? null;
          premiseAdverseObsHashes[p.id] = computeActiveAdverseObsHash(indexDb, p.id);
        }
      }
    }
    const basis = loaded.meta?.basis ?? parseJson(r.basis_json, []);
    for (const b of basis) {
      const br = normalizeEvidenceRef(b);
      if (!br) continue;
      const bsp = br.space || 'corpus';
      deliveredKeys.add(`${bsp}:${br.id}`);
      if (br.version) deliveredKeys.add(`${bsp}:${br.id}@${br.version}`);
    }
    let observations = [];
    try {
      observations = indexDb.prepare(
        'SELECT event_id, verdict, claim_id, evidence, observed_at FROM observation_events WHERE id = ? AND is_leaf = 1',
      ).all(r.id);
      for (const o of observations) if (o?.event_id) deliveredKeys.add(`feedback:${o.event_id}`);
    } catch {}
    const uiClaimCount = (loaded.claims ?? []).filter((c) => (c?.claimKind ?? c?.claim_kind) === 'user_intent').length;
    const isProtected = Boolean(r.user_maintained);
    const protectedEditRule = isProtected
      ? ((r.form === 'cognition' && r.cognition_kind === 'project' && (r.project_status || 'active') === 'active') ? 'dynamic_surface_only' : 'escalate_only')
      : null;
    targets.push({
      id: r.id,
      version: r.version,
      form: r.form,
      cognitionKind: r.cognition_kind ?? null,
      zone: r.zone,
      memType: r.mem_type,
      knowledgeKind: r.knowledge_kind,
      track: r.track ?? null,
      projectStatus: r.project_status ?? null,
      ideaStatus: r.idea_status ?? null,
      timelineModule: r.timeline_module ?? null,
      currentStage: r.current_stage ?? null,
      nextStep: r.next_step ?? null,
      title: r.title,
      purpose: r.purpose ?? '',
      eventAt: evDate,
      historical: Boolean(r.historical),
      userMaintained: isProtected,
      hasUserIntentClaims: uiClaimCount > 0,
      ...(protectedEditRule ? { protectedEditRule } : {}),
      memberships: loaded.meta?.memberships ?? parseJson(r.memberships_json, []),
      tags: loaded.meta?.tags ?? parseTagsJson(r.tags_json),
      aliases: loaded.meta?.aliases ?? parseJson(r.aliases_json, []),
      body: loaded.body ?? r.body ?? '',
      claims: loaded.claims ?? [],
      relations: entryRels,
      basis: basis.map((b) => (typeof b === 'object' && b ? { space: b.space || 'corpus', id: b.id } : b)),
      applicability: loaded.meta?.applicability ?? [],
      parameters: loaded.meta?.parameters ?? {},
      openQuestions: loaded.meta?.openQuestions ?? [],
      observations,
    });
  }
  return {
    targets,
    relations,
    timelinePeriods: [...periods].sort(),
    targetVersions,
    targetAdverseObsHashes,
    premiseVersions,
    premiseAdverseObsHashes,
    targetPremises,
    deliveredEvidenceKeys: [...deliveredKeys],
  };
}

export function exportFinalLearningPack({
  root,
  stateDb,
  indexDb,
  subtask = 'adjudication',
  caseIds = null,
  domain = null,
  project = null,
  entryIds = null,
  runId = null,
  taskId = null,
  since = null,
  until = null,
  maxTargets = 40,
  force = false,
  recipientProfile = null,
  policy = null,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const plansDir = path.join(layout.runtimeDir, 'plans');
  const packId = `flpack-${now}-${crypto.randomBytes(4).toString('hex')}`;
  const effSubtask = FINAL_LEARNING_SUBTASKS.includes(subtask) ? subtask : 'adjudication';
  const resolvedRecipient = typeof recipientProfile === 'object' && recipientProfile !== null
    ? recipientProfile
    : (policy?.models?.finalLearning?.dataAccess
        ? { id: policy.models.finalLearning.profile ?? 'finalLearning', dataAccess: policy.models.finalLearning.dataAccess }
        : null);

  // Scheme C L2 & F10: Range-based subtasks (vault_atlas_synthesis / domain_distillation / cross_period_synthesis / relearn_audit) work WITHOUT pending cases!
  if (effSubtask !== 'adjudication') {
    if (effSubtask === 'vault_atlas_synthesis') {
      const atlas = buildFrozenVaultAtlas(indexDb, {
        profile: resolvedRecipient,
        policy,
        recipient: 'final_learning',
      });
      const radar = scanVaultStructuralAnomalies(stateDb, indexDb, { now });
      const targetAdverseObsHashes = {};
      for (const id of atlas.authorizedIds) {
        targetAdverseObsHashes[id] = computeActiveAdverseObsHash(indexDb, id);
      }
      const allActiveVersions = resolvedRecipient ? collectActiveEntryVersionsMap(indexDb) : atlas.entryVersions;
      const allAdverseObsHashes = {};
      for (const id of Object.keys(allActiveVersions)) {
        allAdverseObsHashes[id] = id in targetAdverseObsHashes
          ? targetAdverseObsHashes[id]
          : computeActiveAdverseObsHash(indexDb, id);
      }
      const inputFingerprint = sha256Canonical(atlas.entryVersions);
      const authSet = new Set(atlas.authorizedIds);
      const isRestrictedProfile = Boolean(resolvedRecipient);
      const allowPrivateDeleted = !resolvedRecipient || resolvedRecipient?.dataAccess?.allowPrivate !== false;
      const rawStaleFlags = Array.isArray(radar.governanceSignals?.staleFlags) ? radar.governanceSignals.staleFlags : [];
      const rawRetirementCandidates = Array.isArray(radar.retirementCandidates) ? radar.retirementCandidates : [];
      const safeStaleFlags = filterStaleFlagsForProfile(rawStaleFlags, {
        authorizedIdSet: authSet,
        profile: resolvedRecipient,
        policy,
        recipient: 'final_learning',
      });
      const safeRetirementCandidates = isRestrictedProfile
        ? rawRetirementCandidates.filter((rc) => authSet.has(rc.id))
        : rawRetirementCandidates;
      const deliveredStaleFlags = safeStaleFlags.slice(0, 15);
      const openStaleFlagIdsByEntry = {};
      const openStaleFlagsByEntry = {};
      for (const f of deliveredStaleFlags) {
        if (f?.entryId && Array.isArray(f.flagIds) && f.flagIds.length > 0) {
          openStaleFlagIdsByEntry[f.entryId] = [...f.flagIds];
          openStaleFlagsByEntry[f.entryId] = Array.isArray(f.flagSnapshots) && f.flagSnapshots.length > 0
            ? f.flagSnapshots.map((s) => ({
                id: Number(s.id),
                detail: String(s.detail ?? ''),
                detailHash: String(s.detailHash ?? ''),
                createdAt: Number(s.createdAt ?? 0),
              }))
            : f.flagIds.map((fid) => ({
                id: Number(fid),
                detail: String(f.latestDetail ?? ''),
                detailHash: '',
                createdAt: Number(f.latestAt ?? 0),
              }));
        }
      }
      const excludedEntriesByDataAccess = Math.max(0, (radar.coverageAudit?.totalActivePublished ?? atlas.entryCount) - atlas.entryCount);
      const excludedStaleFlagsByDataAccess = Math.max(0, rawStaleFlags.length - safeStaleFlags.length);
      const safeCoverageAudit = {
        ...(radar.coverageAudit ?? {
          totalActivePublished: atlas.entryCount,
          activeCurrentCount: atlas.entryCount,
          retiredHistoricalCount: 0,
          userMaintainedCount: 0,
          parkedProjectEntriesCount: 0,
          openStaleFlagsCount: 0,
          actionableStaleFlagsCount: 0,
          retirementCandidatesCount: 0,
        }),
        excludedEntriesByDataAccess,
        excludedStaleFlagsByDataAccess,
        excludedByDataAccessCount: excludedEntriesByDataAccess + excludedStaleFlagsByDataAccess,
      };

      const serverManifest = {
        packId,
        runId: null,
        taskId,
        subtask: 'vault_atlas_synthesis',
        status: 'exported',
        recipientProfileId: resolvedRecipient?.id ?? null,
        scope: { vault: 'atlas', entryCount: atlas.entryCount, hierarchicalFallback: atlas.hierarchicalFallback },
        truncated: false,
        totalInScope: atlas.entryCount,
        inputFingerprint,
        targetVersions: atlas.entryVersions,
        targetAdverseObsHashes,
        premiseVersions: allActiveVersions,
        premiseAdverseObsHashes: allAdverseObsHashes,
        targetPremises: {},
        allowedTargetIds: atlas.authorizedIds,
        deliveredEvidenceKeys: atlas.authorizedIds.flatMap((id) => [`main:${id}`, `main:${id}@${atlas.entryVersions[id]}`]),
        openStaleFlagIdsByEntry,
        openStaleFlagsByEntry,
        coverageAudit: safeCoverageAudit,
        cases: [],
        createdAt: now,
      };
      stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(serverManifest), now);

      const safeDeltaAdded = isRestrictedProfile ? radar.delta.added.filter((id) => authSet.has(id)) : radar.delta.added;
      const safeDeltaModified = isRestrictedProfile ? radar.delta.modified.filter((id) => authSet.has(id)) : radar.delta.modified;
      const safeDeltaDeleted = allowPrivateDeleted ? radar.delta.deleted : [];
      const safeBelongsToDrift = isRestrictedProfile ? radar.belongsToDrift.filter((x) => authSet.has(x.id)) : radar.belongsToDrift;
      const safeSemanticOrphans = isRestrictedProfile ? radar.semanticOrphans.filter((x) => authSet.has(x.id)) : radar.semanticOrphans;
      const safeDuplicateClusters = isRestrictedProfile
        ? radar.duplicateClusters.filter((x) => Array.isArray(x.entryIds) && x.entryIds.every((id) => authSet.has(id)))
        : radar.duplicateClusters;
      const safeStaleOpenQuestions = isRestrictedProfile ? radar.staleOpenQuestions.filter((x) => authSet.has(x.id)) : radar.staleOpenQuestions;
      const safeWaitingDeferredGaps = isRestrictedProfile
        ? radar.governanceSignals.waitingDeferredGaps.filter((x) => (
            (!x.relatedEntryId || authSet.has(x.relatedEntryId))
            && isEntryAuthorizedForProfile(resolvedRecipient, {
              text: `${x.missingCondition ?? ''}`,
              privacy: policy?.privacy?.defaultCorpusPrivacy ?? 'private',
              tags: [],
            }, { policy, recipient: 'final_learning' })
          ))
        : radar.governanceSignals.waitingDeferredGaps;
      const safeOpenReviewCases = isRestrictedProfile
        ? radar.governanceSignals.openReviewCases.filter((x) => !x.id || authSet.has(x.id))
        : radar.governanceSignals.openReviewCases;
      const safeAdverseObservations = isRestrictedProfile
        ? radar.governanceSignals.adverseObservations.filter((x) => !x.id || authSet.has(x.id))
        : radar.governanceSignals.adverseObservations;
      const safeHighFrictionTelemetry = isRestrictedProfile
        ? radar.governanceSignals.highFrictionTelemetry.filter((x) => authSet.has(x.id))
        : radar.governanceSignals.highFrictionTelemetry;
      const safePendingCandidates = (isRestrictedProfile
        ? radar.governanceSignals.pendingCandidates.filter((x) => isEntryAuthorizedForProfile(resolvedRecipient, {
            text: `${x.title ?? ''}`,
            privacy: x.privacy ?? 'private',
            tags: parseJson(x.tags_json, []),
          }, { policy, recipient: 'final_learning' }))
        : radar.governanceSignals.pendingCandidates
      ).map(({ id, title, zone }) => ({ id, title, zone }));

      const safeRadarSummary = isRestrictedProfile
        ? {
            ...radar.summary,
            totalActivePublished: atlas.entryCount,
            deltaChangedCount: safeDeltaAdded.length + safeDeltaModified.length + safeDeltaDeleted.length,
            belongsToDriftCount: safeBelongsToDrift.length,
            semanticOrphansCount: safeSemanticOrphans.length,
            duplicateClustersCount: safeDuplicateClusters.length,
            staleOpenQuestionsCount: safeStaleOpenQuestions.length,
            openReviewCasesCount: safeOpenReviewCases.length,
            adverseObservationsCount: safeAdverseObservations.length,
            waitingDeferredGapsCount: safeWaitingDeferredGaps.length,
            pendingCandidatesCount: safePendingCandidates.length,
            highFrictionTelemetryCount: safeHighFrictionTelemetry.length,
            openStaleFlagsCount: safeStaleFlags.length,
            actionableStaleFlagsCount: safeStaleFlags.filter((f) => !f.hasPendingReview).length,
            retirementCandidatesCount: safeRetirementCandidates.length,
            ...(allowPrivateDeleted ? {} : { activeSessionDrafts: 0 }),
          }
        : radar.summary;

      const dynamicPayload = {
        schema: 'ym-vault-atlas-delta-v2',
        packId,
        subtask: 'vault_atlas_synthesis',
        entryCount: atlas.entryCount,
        hierarchicalFallback: atlas.hierarchicalFallback,
        hasBaseline: radar.hasBaseline,
        pressureScore: radar.pressureScore,
        coverageAudit: safeCoverageAudit,
        delta: {
          added: safeDeltaAdded.slice(0, 60),
          modified: safeDeltaModified.slice(0, 60),
          deleted: safeDeltaDeleted.slice(0, 60),
          changedCount: safeDeltaAdded.length + safeDeltaModified.length + safeDeltaDeleted.length,
        },
        radarSummary: safeRadarSummary,
        anomalies: {
          belongsToDrift: safeBelongsToDrift.slice(0, 20),
          semanticOrphans: safeSemanticOrphans.slice(0, 20),
          duplicateClusters: safeDuplicateClusters.slice(0, 15),
          staleOpenQuestions: safeStaleOpenQuestions.slice(0, 15),
          waitingDeferredGaps: safeWaitingDeferredGaps.slice(0, 10),
          openReviewCases: safeOpenReviewCases.slice(0, 10),
          adverseObservations: safeAdverseObservations.slice(0, 10),
          highFrictionTelemetry: safeHighFrictionTelemetry.slice(0, 10),
          pendingCandidates: safePendingCandidates.slice(0, 10),
          staleFlags: deliveredStaleFlags.map(({ entryId, count, latestDetail, latestAt, zone, title, userMaintained, hasPendingReview }) => ({
            entryId, count, latestDetail, latestAt, zone, title, userMaintained, hasPendingReview,
          })),
          retirementCandidates: safeRetirementCandidates.slice(0, 20),
        },
      };
      const pack = {
        schema: 'ym-final-learning-pack-v1',
        packId,
        subtask: 'vault_atlas_synthesis',
        status: 'exported',
        createdAt: new Date(now).toISOString(),
        scope: serverManifest.scope,
        truncated: false,
        totalInScope: atlas.entryCount,
        targetCount: atlas.entryCount,
        scopeTargets: [],
        frozenAtlasText: atlas.atlasText,
        atlasEstimatedTokens: atlas.estimatedTokens,
        dynamicPayload,
        inputFingerprint,
        caseCount: 0,
        cases: [],
      };
      ensureDir(plansDir);
      const packPath = path.join(plansDir, `final-pack-${packId}.json`);
      writeJsonAtomic(packPath, { ...pack, frozenAtlasText: '[stored-in-frozen-prefix]' });
      return { pack, packPath, manifest: serverManifest, staleCases: [] };
    }

    const materialsToCheck = [];
    let scopePackData = {
      targets: [],
      relations: [],
      timelinePeriods: [],
      targetVersions: {},
      targetAdverseObsHashes: {},
      premiseVersions: {},
      premiseAdverseObsHashes: {},
      targetPremises: {},
      deliveredEvidenceKeys: [],
    };
    let auditScope = null;
    let inputFingerprint = null;
    let emptyReason = null;
    let totalInScope = 0;
    let truncated = false;

    if (effSubtask === 'domain_distillation' || effSubtask === 'cross_period_synthesis') {
      const scopeKey = domain || project || 'global';
      const policyEpoch = DISTILLATION_SCHEMA_VERSION;
      if (!force && !entryIds?.length) {
        const fpCheck = checkDistillationInputChanged(stateDb, indexDb, { scope: scopeKey, subtask: effSubtask, policyEpoch });
        inputFingerprint = fpCheck.currentFingerprint ?? null;
        if (!fpCheck.changed) {
          emptyReason = 'input_unchanged';
        }
      }
      if (!emptyReason) {
        const rows = collectScopeEntries({ indexDb, subtask: effSubtask, domain, project, entryIds, since, until, maxTargets });
        totalInScope = Number(rows._totalMatched ?? rows.length);
        truncated = totalInScope > rows.length;
        if (rows.length === 0) {
          emptyReason = effSubtask === 'domain_distillation' ? 'no_domain_targets' : 'no_synthesis_targets';
        } else {
          scopePackData = buildScopePackTargets(rows, { indexDb, root, host, runtimeDir });
          inputFingerprint = inputFingerprint ?? computeDistillationFingerprint(indexDb, { scope: scopeKey, subtask: effSubtask, policyEpoch });
        }
      }
    } else if (effSubtask === 'relearn_audit') {
      let targetRunId = runId;
      if (!targetRunId && stateDb) {
        try {
          targetRunId = stateDb.prepare(
            "SELECT run_id FROM learning_tasks WHERE purpose = 'relearn' AND run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
          ).get()?.run_id ?? null;
        } catch {}
      }
      if (!targetRunId) {
        emptyReason = 'no_relearn_run_found';
      } else {
        const prRow = stateDb.prepare('SELECT * FROM preknowledge_runs WHERE run_id = ?').get(targetRunId);
        const receipts = stateDb.prepare('SELECT receipt_id, task_id, commit_id, results_json, created_at FROM learning_receipts WHERE run_id = ?').all(targetRunId);
        const summary = summarizeRelearnRun(stateDb, indexDb, targetRunId);
        const gaps = prRow?.gaps_json ? parseJson(prRow.gaps_json, []) : [];
        const touchedIds = new Set();
        for (const r of receipts) {
          for (const item of parseJson(r.results_json, [])) {
            for (const ap of item?.applied ?? []) if (ap?.id) touchedIds.add(ap.id);
          }
        }
        const entryRows = touchedIds.size > 0
          ? collectScopeEntries({ indexDb, subtask: 'relearn_audit', entryIds: [...touchedIds], maxTargets })
          : [];
        totalInScope = Number(entryRows._totalMatched ?? entryRows.length);
        truncated = totalInScope > entryRows.length;
        scopePackData = buildScopePackTargets(entryRows, { indexDb, root, host, runtimeDir });
        auditScope = {
          runId: targetRunId,
          status: prRow?.status ?? 'unknown',
          summary,
          gaps,
          receiptCount: receipts.length,
          receipts: receipts.map((r) => ({ receiptId: r.receipt_id, taskId: r.task_id, commitId: r.commit_id, createdAt: r.created_at })),
        };
      }
    }

    for (const t of scopePackData.targets) {
      materialsToCheck.push({
        id: `scope:${t.id}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${t.title}\n${t.body}\n${JSON.stringify(t.claims)}`,
          privacy: indexDb?.prepare("SELECT privacy FROM entries WHERE space='main' AND id=? LIMIT 1").get(t.id)?.privacy ?? 'private',
          policy,
        }),
      });
    }
    if (resolvedRecipient && materialsToCheck.length > 0) {
      assertProfileDataAccess(resolvedRecipient, materialsToCheck, { recipient: 'final_learning_pack', policy });
    }

    const scopeSpec = { domain, project, entryIds, runId: auditScope?.runId ?? runId, since, until, maxTargets };
    const serverManifest = {
      packId,
      runId: auditScope?.runId ?? runId,
      taskId,
      subtask: effSubtask,
      status: 'exported',
      recipientProfileId: resolvedRecipient?.id ?? null,
      scope: scopeSpec,
      totalInScope,
      truncated,
      inputFingerprint,
      targetVersions: scopePackData.targetVersions,
      targetAdverseObsHashes: scopePackData.targetAdverseObsHashes ?? {},
      premiseVersions: scopePackData.premiseVersions ?? {},
      premiseAdverseObsHashes: scopePackData.premiseAdverseObsHashes ?? {},
      targetPremises: scopePackData.targetPremises ?? {},
      allowedTargetIds: scopePackData.targets.map((t) => t.id),
      deliveredEvidenceKeys: scopePackData.deliveredEvidenceKeys,
      cases: [],
      createdAt: now,
    };
    stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(serverManifest), now);

    const pack = {
      schema: 'ym-final-learning-pack-v1',
      packId,
      subtask: effSubtask,
      status: 'exported',
      createdAt: new Date(now).toISOString(),
      scope: scopeSpec,
      totalInScope,
      truncated,
      ...(truncated ? { truncatedWarning: `该作用域共有 ${totalInScope} 条，本次仅导出最近更新的 ${scopePackData.targets.length} 条；请勿据此作出全域已清理结论。` } : {}),
      targetCount: scopePackData.targets.length,
      scopeTargets: scopePackData.targets,
      ...(Object.keys(scopePackData.targetPremises ?? {}).length ? { targetPremises: scopePackData.targetPremises } : {}),
      ...(scopePackData.timelinePeriods.length ? { timelinePeriods: scopePackData.timelinePeriods } : {}),
      ...(auditScope ? { auditScope } : {}),
      ...(inputFingerprint ? { inputFingerprint } : {}),
      ...(emptyReason ? { emptyReason } : {}),
      caseCount: 0,
      cases: [],
    };
    ensureDir(plansDir);
    const packPath = path.join(plansDir, `final-pack-${packId}.json`);
    writeJsonAtomic(packPath, pack);
    return { pack, packPath, manifest: serverManifest, staleCases: [] };
  }

  // Adjudication path (with F05 pre-export stale isolation + F03 server deliveredEvidenceKeys!)
  const explicitCaseIds = Array.isArray(caseIds) && caseIds.length > 0;
  let caseRows = [];
  if (explicitCaseIds) {
    const ph = caseIds.map(() => '?').join(', ');
    caseRows = indexDb.prepare(`SELECT * FROM review_cases WHERE review_id IN (${ph}) ORDER BY created_at ASC`).all(...caseIds);
  } else {
    caseRows = indexDb.prepare("SELECT * FROM review_cases WHERE status = 'pending_final' ORDER BY created_at ASC LIMIT 20").all();
  }

  const materialsToCheck = [];
  const exportedCases = [];
  const staleCases = [];
  const validCaseRows = [];
  for (const cr of caseRows) {
    const targetIds = parseJson(cr.target_ids_json, []);
    const allIds = targetIds.length > 0 ? targetIds : (cr.id ? [cr.id] : []);
    const existingVersions = parseJson(cr.existing_versions_json, {});

    // F05: On automatic queue exports, isolate stale cases into needs_rematerialize so independent valid cases proceed!
    if (!explicitCaseIds) {
      const staleDetails = [];
      for (const [tid, frozenVer] of Object.entries(existingVersions)) {
        if (!frozenVer) continue;
        const { row: liveRow } = loadEntryAndClaims(indexDb, tid);
        if (!liveRow || liveRow.version !== frozenVer) {
          staleDetails.push({ entryId: tid, expectedVersion: frozenVer, actualVersion: liveRow?.version ?? null });
        }
      }
      if (staleDetails.length > 0) {
        try {
          markCaseNeedsRematerialize({ root, stateDb, indexDb, caseRow: cr, staleDetails, host, runtimeDir, now });
        } catch {}
        staleCases.push({ escalationId: cr.review_id, reason: 'STALE_TARGET_VERSION', details: staleDetails });
        continue;
      }
    }

    const targetSnapshots = [];
    for (const tid of allIds) {
      const { row, claims } = loadEntryAndClaims(indexDb, tid);
      if (row) {
        existingVersions[tid] = existingVersions[tid] ?? row.version;
        targetSnapshots.push({
          id: tid,
          version: row.version,
          title: row.title,
          userMaintained: Boolean(row.user_maintained),
          body: row.body ?? '',
          claims,
        });
      }
    }
    materialsToCheck.push(
      ...collectFinalLearningCaseMaterials(cr, { indexDb, stateDb, root, policy, host, runtimeDir }),
    );
    validCaseRows.push(cr);
    exportedCases.push({
      escalationId: cr.review_id,
      caseVersion: Number(cr.case_version ?? 1),
      escalationKind: cr.escalation_kind ?? cr.flag_type,
      status: cr.status,
      targetIds: allIds,
      existingVersions,
      evidence: cr.evidence ?? '',
      sources: parseJson(cr.sources_json, []),
      proposedOps: parseJson(cr.proposed_ops_json, []),
      dependencyImpact: parseJson(cr.dependency_impact_json, {}),
      targets: targetSnapshots,
    });
  }

  // Enforce pre-export dataAccess gate (§9.2, T11, Audit #1)
  if (resolvedRecipient && materialsToCheck.length > 0) {
    assertProfileDataAccess(resolvedRecipient, materialsToCheck, { recipient: 'final_learning_pack', policy });
  }

  const deliveredEvidenceKeys = collectDeliveredKeysForCases(validCaseRows, indexDb);

  // Save authoritative SERVER-SIDE manifest in runtime_kv (never trusted from inside pack JSON!)
  const serverManifest = {
    packId,
    runId,
    taskId,
    subtask: 'adjudication',
    status: 'exported',
    recipientProfileId: resolvedRecipient?.id ?? null,
    deliveredEvidenceKeys,
    staleCases,
    cases: exportedCases.map((c) => ({
      escalationId: c.escalationId,
      caseVersion: c.caseVersion,
      targetIds: c.targetIds,
      existingVersions: c.existingVersions,
    })),
    createdAt: now,
  };
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(serverManifest), now);

  const pack = {
    schema: 'ym-final-learning-pack-v1',
    packId,
    subtask: 'adjudication',
    status: 'exported',
    createdAt: new Date(now).toISOString(),
    caseCount: exportedCases.length,
    cases: exportedCases,
    ...(staleCases.length > 0 ? { staleCases } : {}),
  };
  ensureDir(plansDir);
  const packPath = path.join(plansDir, `final-pack-${packId}.json`);
  writeJsonAtomic(packPath, pack);
  return { pack, packPath, manifest: serverManifest, staleCases };
}

export function listFinalLearningPacks(stateDb) {
  if (!stateDb) return [];
  try {
    return stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key LIKE ? ORDER BY updated_at DESC LIMIT 50')
      .all(`${FINAL_PACK_PREFIX}%`)
      .map((r) => parseJson(r.value_json, null))
      .filter(Boolean);
  } catch {
    return [];
  }
}
