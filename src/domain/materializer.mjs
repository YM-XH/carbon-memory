import fs from 'node:fs';
import path from 'node:path';
import { normalizePosixRel, resolveLayout, sha256Text, TOKENIZER_VERSION } from '../core/constants.mjs';
import { readJsonSafe, readTextUtf8, statSafe, walkFilesRecursive } from '../core/fs-atomic.mjs';
import { assertWriterVersionCompatible, checkpointWal, isSameVisibility, readVisibilityState, setIndexMeta, stampWriterVersion } from '../storage/sqlite-db.mjs';
import { parseFrontmatterDocument } from './markdown.mjs';
import { aggregateEntryVerification } from './claims.mjs';
import { computeCausalLeaves, computeEvidenceKey, readAllLedgerEvents } from './observations.mjs';
import { collectChangedHeadsBetween, collectSnapshotAncestors, readImmutableArchiveBlob, readManifest } from './snapshot-committer.mjs';
import { computeSkillManifest, listActiveSkills, readArchivedSkillManifest } from './skills.mjs';
import { syncAllWorkFilesToStateDb } from './work-progress.mjs';
import { readRetrievalAliases } from './retrieval-aliases.mjs';
import { inferDefaultZone, isVerificationApplicable } from './types.mjs';
import { extractStructuredAnchors, formatParamTokens, segmentBodyIntoPassages, tokenizeForFts } from '../search/tokenizer.mjs';
import { ConceptBridge } from '../search/concept-bridge.mjs';

function buildEntryRecordFromDoc({ space = 'main', id, publication, doc, relPath, verificationState, skillManifest = null, projectIdSet = null, now = Date.now(), updatedAt = null }) {
  const m = doc.meta;
  const fullTextForAnchors = [doc.title, m.purpose, doc.body ?? '', ...doc.claims.map((c) => c.statement)].join('\n');
  const anchors = extractStructuredAnchors(fullTextForAnchors, m.parameters);
  // Merge claim parameters into entry parameters map for overview visibility
  const mergedParams = { ...anchors.parameters };
  for (const c of doc.claims) {
    for (const [k, v] of Object.entries(c.parameters ?? {})) {
      if (!Object.hasOwn(mergedParams, k)) mergedParams[k] = v;
    }
  }
  return {
    space,
    id,
    version: doc.version,
    publication,
    form: m.form,
    mem_type: m.memType,
    cognition_kind: m.cognitionKind,
    knowledge_kind: m.knowledgeKind,
    rule_kind: m.ruleKind,
    strength: m.strength,
    principle_scope: m.principleScope,
    verification: verificationState,
    lifecycle: publication === 'archived' ? 'archived' : 'active',
    title: doc.title || id,
    purpose: m.purpose || '',
    body: doc.body,
    tags_json: JSON.stringify(m.tags ?? []),
    aliases_json: JSON.stringify(m.aliases ?? []),
    applicability_json: JSON.stringify(m.applicability ?? []),
    parameters_json: JSON.stringify(mergedParams),
    project_ids_json: JSON.stringify(
      Array.isArray(m.memberships)
        ? [...new Set(m.memberships.map((x) => x?.id ?? x).filter((mid) => mid && (!projectIdSet || projectIdSet.has(mid))))]
        : [],
    ),
    memberships_json: JSON.stringify(m.memberships ?? []),
    basis_json: JSON.stringify(m.basis ?? []),
    claim_lineage_json: m.claimLineage ? JSON.stringify(m.claimLineage) : null,
    provenance_json: JSON.stringify(m.provenance ?? {}),
    skill_manifest_json: skillManifest ? JSON.stringify(skillManifest) : null,
    base_version: m.baseVersion,
    previous_version: m.previousVersion,
    historical: m.historical ? 1 : 0,
    current_id: m.currentId,
    session_injection: m.sessionInjection ? 1 : 0,
    event_at: m.eventAt,
    outcome: m.outcome,
    authority_quote: m.authorityQuote,
    hold_reasons_json: m.holdReasons ? JSON.stringify(m.holdReasons) : null,
    zone: m.zone ?? inferDefaultZone({ form: m.form, cognitionKind: m.cognitionKind, memType: m.memType, id, memberships: m.memberships }),
    track: m.track ?? (m.cognitionKind === 'project' ? 'research' : null),
    project_status: m.projectStatus ?? (m.cognitionKind === 'project' ? 'active' : null),
    timeline_module: m.timelineModule ?? null,
    idea_status: m.ideaStatus ?? (m.memType === 'idea' ? 'incubating' : null),
    privacy: m.privacy ?? 'private',
    current_stage: m.currentStage ?? null,
    next_step: m.nextStep ?? null,
    user_maintained: m.userMaintained === true ? 1 : 0,
    self_kind: m.selfKind ?? null,
    craft_kind: m.craftKind ?? null,
    open_questions_json: JSON.stringify(m.openQuestions ?? []),
    falsified_reason: m.falsifiedReason ?? null,
    rel_path: relPath,
    updated_at: Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : now,
    claims: doc.claims,
    relations: m.relations ?? [],
    basis: m.basis ?? [],
    tags: m.tags ?? [],
    aliases: m.aliases ?? [],
    anchors,
  };
}

function insertPassagesForEntry(indexDb, entry, bridge, insertPassageStmt, insertPassageFtsStmt) {
  const sidecarAliases = bridge.getEntryAliases(entry.id);
  const allAliases = [...(entry.aliases ?? []), ...sidecarAliases];
  const titleTokens = tokenizeForFts(`${entry.title} ${entry.id}`);
  const aliasTokens = tokenizeForFts(allAliases.join(' '));
  const tagTokens = tokenizeForFts((entry.tags ?? []).join(' '));
  const purposeTokens = tokenizeForFts(entry.purpose ?? '');
  const fullDocText = `${entry.title} ${entry.purpose} ${allAliases.join(' ')} ${(entry.tags ?? []).join(' ')} ${entry.body ?? ''}`;
  const conceptTokens = bridge.deriveConceptTokensForDocument(fullDocText);

  const emitPassage = ({ claimId = '', startCp = 0, endCp = 0, snippet = '', explicitParams = {} }) => {
    const segAnchors = extractStructuredAnchors(snippet, explicitParams);
    // Notice: stripBareNumbersFromParams keeps d=5000 atomic so '5000' doesn't match 'K=5000'!
    const paramTokens = formatParamTokens(segAnchors.parameters);
    const bodyTokens = tokenizeForFts(snippet, { stripBareNumbersFromParams: true });
    const res = insertPassageStmt.run(
      entry.space,
      entry.id,
      entry.version,
      claimId,
      entry.publication,
      startCp,
      endCp,
      snippet,
      JSON.stringify(segAnchors.parameters),
      JSON.stringify(segAnchors.entities),
      JSON.stringify(segAnchors.models),
      JSON.stringify(segAnchors.measurements),
      titleTokens,
      aliasTokens,
      conceptTokens,
      paramTokens,
      tagTokens,
      purposeTokens,
      bodyTokens,
    );
    const passageId = Number(res.lastInsertRowid);
    insertPassageFtsStmt.run(
      passageId,
      titleTokens,
      aliasTokens,
      conceptTokens,
      paramTokens,
      tagTokens,
      purposeTokens,
      bodyTokens,
    );
  };

  // Emit structured claim passages first (exact claim-level parameter isolation!)
  for (const c of entry.claims ?? []) {
    const condText = Object.entries(c.conditions ?? {}).map(([k, v]) => `${k}=${v}`).join(' ');
    const snippet = `${c.statement}${condText ? ' [' + condText + ']' : ''}`;
    emitPassage({
      claimId: c.claimId,
      startCp: 0,
      endCp: Array.from(snippet).length,
      snippet,
      explicitParams: { ...(c.conditions ?? {}), ...(c.parameters ?? {}) },
    });
  }

  // Emit body passages
  const bodySegs = segmentBodyIntoPassages(entry.body ?? '');
  if (bodySegs.length === 0 && (entry.claims ?? []).length === 0) {
    // Pure navigation cognition node (content: null) still gets 1 metadata passage for FTS discovery
    emitPassage({
      claimId: '',
      startCp: 0,
      endCp: 0,
      snippet: `${entry.title} ${entry.purpose}`.trim(),
      explicitParams: JSON.parse(entry.parameters_json || '{}'),
    });
  } else {
    const entryParams = JSON.parse(entry.parameters_json || '{}');
    for (const seg of bodySegs) {
      const segAnchors = extractStructuredAnchors(seg.snippet);
      // Only inherit entry-level params if segment doesn't specify conflicting value for the same key
      const combined = { ...entryParams, ...segAnchors.parameters };
      emitPassage({
        claimId: '',
        startCp: seg.startCp,
        endCp: seg.endCp,
        snippet: seg.snippet,
        explicitParams: combined,
      });
    }
  }
}

function projectLedgerEvents(root, indexDb, ancestorCommitIds, opts = {}) {
  const rawEvents = readAllLedgerEvents(root, opts);
  const visibleEvents = rawEvents.filter((ev) => !ev.boundCommitId || ancestorCommitIds.has(ev.boundCommitId));
  const feedbackRaw = visibleEvents.filter((ev) => ev.kind === 'feedback');
  const feedbackWithLeaves = computeCausalLeaves(feedbackRaw);

  const insObs = indexDb.prepare(`
    INSERT OR REPLACE INTO observation_events (
      event_id, legacy_feedback_job_id, feedback_id, parent_event_ids_json, feedback_revision,
      bound_commit_id, is_leaf, is_resolved, resolved_by_claim_version, device_id, evidence_key,
      id, version, claim_id, claim_version, task_id, short_ref, verdict, method,
      scope_json, parameters_json, evidence, source_record, source_revision,
      adopted_for, user_quote, signature, authority, root_evidence_keys_json, is_derived_echo, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const ev of feedbackWithLeaves) {
    insObs.run(
      ev.eventId,
      ev.legacyFeedbackJobId ?? null,
      ev.feedbackId,
      JSON.stringify(ev.parentEventIds ?? []),
      ev.feedbackRevision ?? 1,
      ev.boundCommitId ?? null,
      ev.isLeaf ? 1 : 0,
      ev.isResolved ? 1 : 0,
      ev.resolvedByClaimVersion ?? null,
      ev.deviceId ?? 'unknown',
      ev.evidenceKey ?? computeEvidenceKey({ space: 'feedback', id: ev.eventId, version: String(ev.feedbackRevision ?? 1), source: ev.source }),
      ev.id,
      ev.version,
      ev.claimId ?? '',
      ev.claimVersion ?? ev.version,
      ev.taskId ?? null,
      ev.shortRef ?? null,
      ev.verdict,
      ev.method ?? 'work-result',
      JSON.stringify(ev.scope ?? {}),
      JSON.stringify(ev.parameters ?? {}),
      ev.evidence ?? '',
      ev.source?.record ?? null,
      ev.source?.revision ?? null,
      ev.adoptedFor ?? null,
      ev.userQuote ?? null,
      ev.signature ?? '',
      ev.authority ?? 'legacy_unknown',
      JSON.stringify(ev.rootEvidenceKeys ?? []),
      ev.isDerivedEcho ? 1 : 0,
      ev.observedAt ?? 0,
    );
  }

  // Project observation_uses
  const insUse = indexDb.prepare(`
    INSERT OR REPLACE INTO observation_uses (
      use_key, event_id, device_id, id, version, claim_id, claim_version,
      task_id, short_ref, adopted_for, scope_json, outcome_state, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const useEvents = visibleEvents.filter((ev) => ev.kind === 'use');
  // Map task outcomes from feedback events
  const taskOutcomes = new Map();
  for (const fb of feedbackWithLeaves) {
    if (!fb.isLeaf || !fb.taskId) continue;
    const k = `${fb.id}:${fb.claimId ?? ''}:${fb.taskId}`;
    if (fb.verdict === 'supports') taskOutcomes.set(k, 'supported');
    else if (fb.verdict === 'refutes') taskOutcomes.set(k, 'refuted');
    else if (fb.verdict === 'rolled_back') taskOutcomes.set(k, 'rolled_back');
  }
  for (const u of useEvents) {
    const k = `${u.id}:${u.claimId ?? ''}:${u.taskId ?? ''}`;
    const outcomeState = u.outcomeState && u.outcomeState !== 'unobserved'
      ? u.outcomeState
      : taskOutcomes.get(k) ?? 'unobserved';
    insUse.run(
      u.useKey,
      u.eventId,
      u.deviceId ?? 'unknown',
      u.id,
      u.version,
      u.claimId ?? '',
      u.claimVersion ?? u.version,
      u.taskId ?? '',
      u.shortRef ?? null,
      u.adoptedFor ?? '',
      JSON.stringify(u.scope ?? {}),
      outcomeState,
      u.observedAt ?? 0,
    );
  }

  // Project verification_projections keyed by (id, claim_id, claim_version)
  const insVer = indexDb.prepare(`
    INSERT OR REPLACE INTO verification_projections (
      id, claim_id, claim_version, event_id, bound_commit_id, state, method, evidence, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const verEvents = visibleEvents.filter((ev) => ev.kind === 'verification');
  const verMap = new Map();
  for (const v of verEvents) {
    const claimId = v.claimId ?? '';
    const claimVersion = v.claimVersion ?? v.version;
    const mapKey = `${v.id}:${claimId}:${claimVersion}`;
    const prev = verMap.get(mapKey);
    if (!prev || (v.observedAt ?? 0) >= (prev.observedAt ?? 0)) {
      verMap.set(mapKey, v);
      insVer.run(
        v.id,
        claimId,
        claimVersion,
        v.eventId,
        v.boundCommitId ?? null,
        v.state,
        v.method ?? 'manual',
        v.evidence ?? null,
        v.observedAt ?? 0,
      );
    }
  }

  // Project review_cases (unifies legacy review/review_resolution + v0.16 escalation/adjudication)
  const insRev = indexDb.prepare(`
    INSERT OR REPLACE INTO review_cases (
      review_id, device_id, request_id, bound_commit_id, task_id,
      id, existing_version, claim_id, claim_version, flag_type,
      evidence, direction, sources_json, status,
      case_version, escalation_kind, target_ids_json, existing_versions_json,
      proposed_ops_json, dependency_impact_json, six_elements_json,
      adjudication_outcome, adjudicated_by,
      resolution, resolution_reason, resolved_version, created_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const revEvents = visibleEvents.filter((ev) => ['review', 'review_resolution', 'escalation', 'adjudication'].includes(ev.kind));
  const revState = new Map();
  for (const r of revEvents) {
    const rid = r.reviewId ?? r.escalationId;
    if (!rid) continue;
    if (r.kind === 'review') {
      revState.set(rid, { ...r, reviewId: rid, status: r.status ?? 'open', caseVersion: r.caseVersion ?? 1 });
    } else if (r.kind === 'escalation') {
      const prev = revState.get(rid);
      const nextVersion = prev ? Math.max((prev.caseVersion ?? 1) + 1, r.caseVersion ?? 1) : (r.caseVersion ?? 1);
      const targetIds = Array.isArray(r.targetIds) && r.targetIds.length
        ? r.targetIds
        : (r.id ? [r.id] : (prev?.targetIds ?? []));
      const existingVersions = r.existingVersions && typeof r.existingVersions === 'object'
        ? r.existingVersions
        : (r.id && r.existingVersion ? { [r.id]: r.existingVersion } : (prev?.existingVersions ?? {}));
      revState.set(rid, {
        ...(prev ?? {}),
        ...r,
        reviewId: rid,
        id: r.id ?? targetIds[0] ?? prev?.id ?? null,
        existingVersion: r.existingVersion ?? (targetIds[0] ? existingVersions[targetIds[0]] : null) ?? prev?.existingVersion ?? null,
        targetIds,
        existingVersions,
        flagType: r.flagType ?? r.escalationKind ?? 'escalation',
        escalationKind: r.escalationKind ?? r.flagType ?? prev?.escalationKind ?? null,
        evidence: r.evidence ?? r.impactSummary ?? prev?.evidence ?? '',
        sources: r.sources ?? r.sourceIds ?? prev?.sources ?? [],
        proposedOps: r.proposedOps ?? prev?.proposedOps ?? [],
        dependencyImpact: r.dependencyImpact ?? prev?.dependencyImpact ?? {},
        sixElements: r.sixElements ?? prev?.sixElements ?? null,
        status: r.status ?? 'pending_final',
        caseVersion: nextVersion,
        createdAt: prev?.createdAt ?? r.createdAt ?? r.observedAt ?? 0,
      });
    } else if (r.kind === 'adjudication' && revState.has(rid)) {
      const cur = revState.get(rid);
      revState.set(rid, {
        ...cur,
        status: r.status ?? (r.outcome === 'escalate_to_user' ? 'awaiting_user' : 'resolved'),
        caseVersion: Math.max((cur.caseVersion ?? 1) + 1, r.caseVersion ?? 1),
        adjudicationOutcome: r.outcome ?? r.adjudicationOutcome ?? null,
        adjudicatedBy: r.adjudicatedBy ?? r.actor ?? null,
        sixElements: r.sixElements ?? cur.sixElements ?? null,
        resolution: r.outcome ?? r.resolution ?? null,
        resolutionReason: r.evidenceSummary ?? r.resolutionReason ?? null,
        resolvedVersion: r.resolvedVersion ?? null,
        resolvedAt: r.status === 'awaiting_user' ? null : (r.observedAt ?? Date.now()),
      });
    } else if (r.kind === 'review_resolution' && revState.has(rid)) {
      const cur = revState.get(rid);
      revState.set(rid, {
        ...cur,
        status: r.status ?? 'resolved',
        caseVersion: Math.max((cur.caseVersion ?? 1) + 1, r.caseVersion ?? 1),
        resolution: r.resolution ?? null,
        resolutionReason: r.resolutionReason ?? null,
        resolvedVersion: r.resolvedVersion ?? null,
        adjudicatedBy: r.adjudicatedBy ?? r.actor ?? cur.adjudicatedBy ?? null,
        resolvedAt: r.status === 'needs_recheck' ? null : (r.observedAt ?? Date.now()),
      });
    }
  }
  for (const r of revState.values()) {
    insRev.run(
      r.reviewId,
      r.deviceId ?? 'unknown',
      r.requestId ?? '',
      r.boundCommitId ?? null,
      r.taskId ?? null,
      r.id ?? null,
      r.existingVersion ?? null,
      r.claimId ?? '',
      r.claimVersion ?? null,
      r.flagType ?? 'outdated',
      r.evidence ?? '',
      r.direction ?? 'review',
      JSON.stringify(r.sources ?? []),
      r.status ?? 'open',
      r.caseVersion ?? 1,
      r.escalationKind ?? null,
      JSON.stringify(r.targetIds ?? (r.id ? [r.id] : [])),
      JSON.stringify(r.existingVersions ?? (r.id && r.existingVersion ? { [r.id]: r.existingVersion } : {})),
      JSON.stringify(r.proposedOps ?? []),
      JSON.stringify(r.dependencyImpact ?? {}),
      r.sixElements ? JSON.stringify(r.sixElements) : null,
      r.adjudicationOutcome ?? null,
      r.adjudicatedBy ?? null,
      r.resolution ?? null,
      r.resolutionReason ?? null,
      r.resolvedVersion ?? null,
      r.createdAt ?? r.observedAt ?? 0,
      r.resolvedAt ?? null,
    );
  }

  return { verMap, feedbackCount: feedbackWithLeaves.length, useCount: useEvents.length };
}

function projectCorpusFiles(root, indexDb, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.corpusDir)?.isDirectory()) return 0;
  const files = walkFilesRecursive(layout.corpusDir, { filter: (_, name) => name.endsWith('.jsonl') });
  const insRec = indexDb.prepare(`
    INSERT OR REPLACE INTO corpus_records (
      corpus_id, platform, session_id, turn_id, project_key, project_confidence,
      project_name, project_path, turn_kind, started_at, completed_at,
      part_rel_path, byte_offset, byte_length, content_hash, user_tokens, assistant_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insFts = indexDb.prepare(`
    INSERT INTO corpus_fts(rowid, user_tokens, assistant_tokens) VALUES (?, ?, ?)
  `);
  const insFp = indexDb.prepare(`
    INSERT OR REPLACE INTO file_fingerprints(rel_path, file_kind, mtime_ns, byte_size, content_sha256, last_verified_at)
    VALUES (?, 'corpus', ?, ?, ?, ?)
  `);

  const seenCorpus = new Set();
  let count = 0;
  const now = Date.now();
  for (const file of files) {
    const st = fs.statSync(file);
    const rel = normalizePosixRel(root, file);
    if (rel.startsWith('corpus/index/')) continue;
    const buf = fs.readFileSync(file);
    const text = buf.toString('utf8');
    insFp.run(rel, Math.trunc(st.mtimeMs * 1e6), st.size, sha256Text(text), now);

    let byteOffset = 0;
    const rawLines = text.split('\n');
    for (const rawLine of rawLines) {
      const byteLength = Buffer.byteLength(rawLine + '\n', 'utf8');
      const trimmed = rawLine.trim();
      if (trimmed) {
        try {
          const obj = JSON.parse(trimmed);
          const corpusId = obj.corpusId ?? obj.id;
          if (corpusId && Array.isArray(obj.messages) && obj.messages.length > 0 && !seenCorpus.has(corpusId)) {
            seenCorpus.add(corpusId);
            const messages = Array.isArray(obj.messages) ? obj.messages : [];
            const userText = messages.filter((m) => m.role === 'user').map((m) => m.content ?? '').join('\n');
            const assistantText = messages.filter((m) => m.role === 'assistant').map((m) => m.content ?? '').join('\n');
            const userTokens = tokenizeForFts(userText);
            const assistantTokens = tokenizeForFts(assistantText);
            const startedMs = Number.isFinite(Date.parse(obj.time?.startedAt)) ? Date.parse(obj.time.startedAt) : now;
            const completedMs = Number.isFinite(Date.parse(obj.time?.completedAt)) ? Date.parse(obj.time.completedAt) : startedMs;
            const projectPath = obj.project?.path ?? null;
            const projectKey = obj.project?.key ?? (projectPath ? `project-${sha256Text(projectPath.toLowerCase()).slice(0, 16)}` : 'unassigned');
            const projectConfidence = obj.project?.confidence ?? (projectPath ? 'high' : 'unassigned');
            const res = insRec.run(
              corpusId,
              obj.source?.platform ?? 'codex',
              obj.source?.sessionId ?? '',
              obj.source?.turnId ?? '',
              projectKey,
              projectConfidence,
              obj.project?.name ?? null,
              projectPath,
              obj.turnKind ?? 'dialogue',
              startedMs,
              completedMs,
              rel,
              byteOffset,
              byteLength,
              obj.contentHash ?? sha256Text(trimmed),
              userTokens,
              assistantTokens,
            );
            insFts.run(Number(res.lastInsertRowid), userTokens, assistantTokens);
            count++;
          }
        } catch {
          // Skip malformed line
        }
      }
      byteOffset += byteLength;
    }
  }
  return count;
}

// Full authoritative materialization from Tier 1 files into index.sqlite (and syncs work_checkpoints into state.sqlite)
export function materializeIndex(root, stateDb, indexDb, { includeCorpus = true, host, runtimeDir, now = Date.now() } = {}) {
  assertWriterVersionCompatible(indexDb, stateDb);
  const layout = resolveLayout(root, { host, runtimeDir });
  const manifest = readManifest(root, { host, runtimeDir });
  const { commitIds: ancestorCommitIds } = collectSnapshotAncestors(root, manifest.snapshotId, { host, runtimeDir });
  const bridge = new ConceptBridge(root, { host, runtimeDir });
  const aliasesDoc = readRetrievalAliases(root, { host, runtimeDir });

  indexDb.exec('BEGIN IMMEDIATE');
  try {
    // Clear derived tables cleanly before full rebuild (preserving rowid integrity for external-content FTS5)
    for (const tbl of [
      'entries', 'entry_claims', 'graph_edges', 'claim_evidence_links',
      'observation_events', 'observation_uses', 'verification_projections',
      'review_cases', 'passages', 'file_fingerprints',
    ]) {
      indexDb.exec(`DELETE FROM ${tbl}`);
    }
    indexDb.exec("INSERT INTO passages_fts(passages_fts) VALUES('delete-all')");
    if (includeCorpus) {
      indexDb.exec('DELETE FROM corpus_records');
      indexDb.exec("INSERT INTO corpus_fts(corpus_fts) VALUES('delete-all')");
    }

    // 1. Project ledger events first so verification_projections & observations are ready
    const { verMap } = projectLedgerEvents(root, indexDb, ancestorCommitIds, { host, runtimeDir });

    // Prepare statements
    const insEntry = indexDb.prepare(`
      INSERT OR REPLACE INTO entries (
        space, id, version, publication, form, mem_type, cognition_kind, knowledge_kind,
        rule_kind, strength, principle_scope, verification, lifecycle, title, purpose, body,
        tags_json, aliases_json, applicability_json, parameters_json, project_ids_json,
        memberships_json, basis_json, claim_lineage_json, provenance_json, skill_manifest_json,
        base_version, previous_version, historical, current_id, session_injection,
        event_at, outcome, authority_quote, hold_reasons_json,
        zone, track, project_status, timeline_module, idea_status, privacy, current_stage, next_step,
        user_maintained, self_kind, craft_kind, open_questions_json, falsified_reason,
        rel_path, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const insClaim = indexDb.prepare(`
      INSERT OR REPLACE INTO entry_claims (
        space, entry_id, entry_version, claim_id, claim_version, claim_kind, statement,
        subject, metric, result, unit, valid_from, valid_to,
        conditions_json, parameters_json, evidence_refs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insEdge = indexDb.prepare(`
      INSERT OR REPLACE INTO graph_edges (
        edge_key, space, from_id, from_version, to_id, to_version, rel_type, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insEvLink = indexDb.prepare(`
      INSERT INTO claim_evidence_links (
        space, entry_id, entry_version, claim_id, claim_version, evidence_key,
        source_space, source_id, source_version, part_name, start_cp, end_cp, link_kind, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insPassage = indexDb.prepare(`
      INSERT INTO passages (
        space, entry_id, version, claim_id, publication, start_cp, end_cp, snippet,
        parameters_json, entities_json, models_json, measurements_json,
        title_tokens, alias_tokens, concept_tokens, param_tokens, tag_tokens, purpose_tokens, body_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insPassageFts = indexDb.prepare(`
      INSERT INTO passages_fts(
        rowid, title_tokens, alias_tokens, concept_tokens, param_tokens, tag_tokens, purpose_tokens, body_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFp = indexDb.prepare(`
      INSERT OR REPLACE INTO file_fingerprints(rel_path, file_kind, mtime_ns, byte_size, content_sha256, last_verified_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const resolveVerification = (id, doc, publication) => {
      if (!isVerificationApplicable(doc.meta)) return 'not_applicable';
      if (doc.claims.length > 0) {
        const states = doc.claims.map((c) => {
          const hit = verMap.get(`${id}:${c.claimId}:${c.claimVersion}`);
          if (hit) return hit.state;
          const docHit = verMap.get(`${id}::${doc.version}`);
          return docHit ? docHit.state : 'to_verify';
        });
        return aggregateEntryVerification(states, 'to_verify');
      }
      const hit = verMap.get(`${id}::${doc.version}`);
      if (hit) return hit.state;
      if (doc.meta.verification) return doc.meta.verification;
      return publication === 'candidate' ? 'to_verify' : 'to_verify';
    };

    const insertFullEntry = (entry) => {
      insEntry.run(
        entry.space, entry.id, entry.version, entry.publication, entry.form, entry.mem_type,
        entry.cognition_kind, entry.knowledge_kind, entry.rule_kind, entry.strength,
        entry.principle_scope, entry.verification, entry.lifecycle, entry.title, entry.purpose,
        entry.body, entry.tags_json, entry.aliases_json, entry.applicability_json,
        entry.parameters_json, entry.project_ids_json, entry.memberships_json, entry.basis_json,
        entry.claim_lineage_json, entry.provenance_json, entry.skill_manifest_json,
        entry.base_version, entry.previous_version, entry.historical, entry.current_id,
        entry.session_injection, entry.event_at, entry.outcome, entry.authority_quote,
        entry.hold_reasons_json,
        entry.zone, entry.track, entry.project_status, entry.timeline_module, entry.idea_status,
        entry.privacy, entry.current_stage, entry.next_step,
        entry.user_maintained ?? 0, entry.self_kind ?? null, entry.craft_kind ?? null,
        entry.open_questions_json ?? '[]', entry.falsified_reason ?? null,
        entry.rel_path, entry.updated_at,
      );

      for (const c of entry.claims ?? []) {
        insClaim.run(
          entry.space, entry.id, entry.version, c.claimId, c.claimVersion,
          c.claimKind ?? null, c.statement,
          c.subject ?? null, c.metric ?? null, c.result ?? null, c.unit ?? null,
          c.validFrom ?? null, c.validTo ?? null,
          JSON.stringify(c.conditions ?? {}), JSON.stringify(c.parameters ?? {}),
          JSON.stringify(c.evidenceRefs ?? []),
        );
        for (const evRef of c.evidenceRefs ?? []) {
          insEvLink.run(
            entry.space, entry.id, entry.version, c.claimId, c.claimVersion,
            computeEvidenceKey({ space: evRef.space, id: evRef.id, version: evRef.version }),
            evRef.space, evRef.id, evRef.version ?? '', evRef.part ?? 'body',
            evRef.start ?? null, evRef.end ?? null, 'claim_span', evRef.note ?? null,
          );
        }
      }

      for (const b of entry.basis ?? []) {
        insEvLink.run(
          entry.space, entry.id, entry.version, '', entry.version,
          computeEvidenceKey({ space: b.space, id: b.id, version: b.version }),
          b.space, b.id, b.version ?? '', b.part ?? 'body',
          b.start ?? null, b.end ?? null, 'basis', b.note ?? null,
        );
      }

      for (const r of entry.relations ?? []) {
        const edgeKey = sha256Text(`${entry.space}:${entry.id}:${entry.version}:${r.type}:${r.target}:${r.targetVersion ?? ''}`);
        insEdge.run(edgeKey, entry.space, entry.id, entry.version, r.target, r.targetVersion ?? null, r.type, r.reason ?? null);
      }
      // Also emit belongs_to edges from memberships for graph traversal
      const mems = JSON.parse(entry.memberships_json || '[]');
      for (const mem of mems) {
        const edgeKey = sha256Text(`${entry.space}:${entry.id}:${entry.version}:belongs_to:${mem.id}:`);
        insEdge.run(edgeKey, entry.space, entry.id, entry.version, mem.id, null, 'belongs_to', 'membership');
      }

      // Mark resolved observation_events if active published entry addresses them
      if (entry.publication === 'published') {
        const prov = JSON.parse(entry.provenance_json || '{}');
        for (const addr of prov.addresses ?? []) {
          if (addr?.eventId) {
            indexDb.prepare('UPDATE observation_events SET is_resolved = 1, resolved_by_claim_version = ? WHERE event_id = ?').run(entry.version, addr.eventId);
          } else if (addr?.feedbackId) {
            indexDb.prepare('UPDATE observation_events SET is_resolved = 1, resolved_by_claim_version = ? WHERE feedback_id = ? AND (? IS NULL OR feedback_revision = ?)').run(
              entry.version, addr.feedbackId, addr.revision ?? null, addr.revision ?? null,
            );
          }
        }
      }

      insertPassagesForEntry(indexDb, entry, bridge, insPassage, insPassageFts);
    };

    // 2. Materialize active verified & candidate heads from manifest (authoritative archive blobs!)
    // Pre-parse docs once so projectIdSet is exact when deriving project_ids_json from memberships
    const loadedDocs = [];
    const projectIdSet = new Set();
    for (const [bucket, pubLabel, workDir] of [
      ['verified', 'published', layout.verifiedDir],
      ['candidate', 'candidate', layout.candidateDir],
    ]) {
      const heads = manifest.committedHeads[bucket] ?? {};
      for (const [id, sha] of Object.entries(heads)) {
        if (!sha) continue;
        let raw = readImmutableArchiveBlob(root, id, sha, { host, runtimeDir });
        let relPath = `memory/archive/${id}/${sha}.md`;
        if (raw === null) {
          const fallbackPath = path.join(workDir, `${id}.md`);
          raw = readTextUtf8(fallbackPath, null);
          relPath = normalizePosixRel(root, fallbackPath);
        }
        if (raw === null) continue;
        const doc = parseFrontmatterDocument(raw, { id });
        if (doc.meta.form === 'cognition' && doc.meta.cognitionKind === 'project') {
          projectIdSet.add(id);
        }
        loadedDocs.push({ bucket, pubLabel, id, raw, relPath, doc });
      }
    }

    const entryCount = { verified: 0, candidate: 0, skills: 0 };
    for (const { bucket, pubLabel, id, raw, relPath, doc } of loadedDocs) {
      const verification = resolveVerification(id, doc, pubLabel);
      const st = statSafe(path.join(root, relPath));
      const rec = buildEntryRecordFromDoc({
        space: 'main', id, publication: pubLabel, doc, relPath, verificationState: verification, projectIdSet, now,
        updatedAt: st?.mtimeMs ?? now,
      });
      insertFullEntry(rec);
      insFp.run(relPath, bucket, st ? Math.trunc(st.mtimeMs * 1e6) : now * 1e6, Buffer.byteLength(raw, 'utf8'), doc.version, now);
      entryCount[bucket]++;
    }

    // 3. Materialize active skills from manifest (or skills/ directory)
    const skillHeads = manifest.committedHeads.skills ?? {};
    const activeSkillIds = new Set(Object.keys(skillHeads));
    for (const sk of listActiveSkills(root, { host, runtimeDir })) {
      activeSkillIds.add(sk.id);
    }
    for (const skillId of activeSkillIds) {
      const expectedVer = skillHeads[skillId];
      let skillManifest = null;
      let relPath = `skills/${skillId}/SKILL.md`;
      if (expectedVer) {
        const archived = readArchivedSkillManifest(root, skillId, expectedVer, { host, runtimeDir });
        if (archived?.manifest) {
          skillManifest = archived.manifest;
          relPath = `memory/archive-skills/${skillId}/${expectedVer}/SKILL.md`;
        }
      }
      if (!skillManifest) {
        skillManifest = computeSkillManifest(path.join(layout.skillsDir, skillId), skillId);
      }
      if (!skillManifest) continue;
      const doc = {
        id: skillId,
        version: skillManifest.version,
        title: skillManifest.title || skillId,
        body: skillManifest.body ?? '',
        claims: [],
        meta: {
          ...skillManifest.meta,
          form: 'skill',
          memType: null,
          cognitionKind: null,
          purpose: skillManifest.purpose || '',
        },
      };
      const st = statSafe(path.join(root, relPath));
      const rec = buildEntryRecordFromDoc({
        space: 'main', id: skillId, publication: 'published', doc, relPath,
        verificationState: 'not_applicable', skillManifest, now,
        updatedAt: st?.mtimeMs ?? now,
      });
      insertFullEntry(rec);
      entryCount.skills++;
    }

    // 3b. Re-materialize active preknowledge runs from Tier-2 .ym-runtime/preknowledge/ (isolated from main!)
    if (statSafe(layout.preknowledgeDir)?.isDirectory()) {
      const retiredSpaces = new Set();
      if (stateDb) {
        try {
          const deadRuns = stateDb.prepare("SELECT run_id, task_id FROM preknowledge_runs WHERE status IN ('retired', 'purged')").all();
          for (const dr of deadRuns) {
            if (dr.run_id) retiredSpaces.add(`pre:${dr.run_id}`.replace(/[^A-Za-z0-9._-]+/g, '_'));
            if (dr.task_id) retiredSpaces.add(`pre:${dr.task_id}`.replace(/[^A-Za-z0-9._-]+/g, '_'));
          }
        } catch {}
      }
      for (const dirEntry of fs.readdirSync(layout.preknowledgeDir, { withFileTypes: true })) {
        if (!dirEntry.isDirectory()) continue;
        if (retiredSpaces.has(dirEntry.name)) continue;
        const spaceDir = path.join(layout.preknowledgeDir, dirEntry.name);
        const spaceName = dirEntry.name.startsWith('pre_') ? `pre:${dirEntry.name.slice(4)}` : dirEntry.name;
        for (const f of fs.readdirSync(spaceDir).filter((n) => n.endsWith('.md')).sort()) {
          const full = path.join(spaceDir, f);
          const raw = readTextUtf8(full, null);
          if (raw === null) continue;
          const id = f.slice(0, -3);
          const doc = parseFrontmatterDocument(raw, { id });
          const effectiveSpace = doc.meta?.provenance?.writeSpace || spaceName;
          const relPath = normalizePosixRel(root, full);
          const st = statSafe(full);
          const rec = buildEntryRecordFromDoc({
            space: effectiveSpace, id, publication: 'preknowledge', doc, relPath, verificationState: 'to_verify', now,
            updatedAt: st?.mtimeMs ?? now,
          });
          insertFullEntry(rec);
        }
      }
    }

    // 4. Materialize corpus if requested
    const corpusCount = includeCorpus ? projectCorpusFiles(root, indexDb, { host, runtimeDir }) : 0;

    // 5. Read current feedback epoch from stateDb
    const vis = stateDb ? readVisibilityState(stateDb) : { feedback_epoch: 0 };
    const materializedFbEpoch = vis.feedback_epoch ?? 0;

    setIndexMeta(indexDb, {
      snapshot_id: manifest.snapshotId,
      materialized_feedback_epoch: String(materializedFbEpoch),
      alias_epoch: String(aliasesDoc.aliasEpoch ?? 0),
      tokenizer_ver: TOKENIZER_VERSION,
      materialized_at: String(now),
    });
    stampWriterVersion(indexDb, null);

    indexDb.exec('COMMIT');

    // 6. Sync state.sqlite visibility_state, writer lock & work_checkpoints
    if (stateDb) {
      stampWriterVersion(null, stateDb);
      stateDb.prepare(`
        UPDATE visibility_state
        SET snapshot_id = ?, commit_id = ?, indexed_snapshot_id = ?,
            materialized_feedback_epoch = ?, alias_epoch = ?, updated_at = ?
        WHERE singleton_id = 1
      `).run(
        manifest.snapshotId,
        manifest.commitId,
        manifest.snapshotId,
        materializedFbEpoch,
        aliasesDoc.aliasEpoch ?? 0,
        now,
      );
      // v0.16: work_progress runtime sync retired; historical memory/work/*.json remains untouched for migration audit only.
    }

    try { checkpointWal(indexDb, 'TRUNCATE', { retries: 1 }); } catch {}

    return {
      snapshotId: manifest.snapshotId,
      materializedFeedbackEpoch: materializedFbEpoch,
      aliasEpoch: aliasesDoc.aliasEpoch ?? 0,
      entryCount,
      corpusCount,
    };
  } catch (err) {
    try { indexDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

// Refresh ONLY alias_tokens in passages & passages_fts when alias_epoch advances (zero Markdown/version change!)
export function refreshAliasIndex(root, stateDb, indexDb, { host, runtimeDir, now = Date.now() } = {}) {
  const bridge = new ConceptBridge(root, { host, runtimeDir });
  const aliasesDoc = readRetrievalAliases(root, { host, runtimeDir });
  indexDb.exec('BEGIN IMMEDIATE');
  try {
    const entries = indexDb.prepare('SELECT space, id, version, title, purpose, body, tags_json, aliases_json FROM entries').all();
    const updPassage = indexDb.prepare('UPDATE passages SET alias_tokens = ?, concept_tokens = ? WHERE passage_id = ?');
    const delFts = indexDb.prepare(`
      INSERT INTO passages_fts(passages_fts, rowid, title_tokens, alias_tokens, concept_tokens, param_tokens, tag_tokens, purpose_tokens, body_tokens)
      VALUES('delete', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = indexDb.prepare(`
      INSERT INTO passages_fts(rowid, title_tokens, alias_tokens, concept_tokens, param_tokens, tag_tokens, purpose_tokens, body_tokens)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const selPassages = indexDb.prepare('SELECT * FROM passages WHERE space = ? AND entry_id = ? AND version = ?');

    for (const e of entries) {
      const sidecar = bridge.getEntryAliases(e.id);
      const allAliases = [...JSON.parse(e.aliases_json || '[]'), ...sidecar];
      const newAliasTokens = tokenizeForFts(allAliases.join(' '));
      const fullDocText = `${e.title} ${e.purpose} ${allAliases.join(' ')} ${JSON.parse(e.tags_json || '[]').join(' ')} ${e.body ?? ''}`;
      const newConceptTokens = bridge.deriveConceptTokensForDocument(fullDocText);
      const pRows = selPassages.all(e.space, e.id, e.version);
      for (const p of pRows) {
        if (p.alias_tokens === newAliasTokens && p.concept_tokens === newConceptTokens) continue;
        delFts.run(p.passage_id, p.title_tokens, p.alias_tokens, p.concept_tokens, p.param_tokens, p.tag_tokens, p.purpose_tokens, p.body_tokens);
        updPassage.run(newAliasTokens, newConceptTokens, p.passage_id);
        insFts.run(p.passage_id, p.title_tokens, newAliasTokens, newConceptTokens, p.param_tokens, p.tag_tokens, p.purpose_tokens, p.body_tokens);
      }
    }
    setIndexMeta(indexDb, { alias_epoch: String(aliasesDoc.aliasEpoch ?? 0) });
    indexDb.exec('COMMIT');
    if (stateDb) {
      stateDb.prepare('UPDATE visibility_state SET alias_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(
        aliasesDoc.aliasEpoch ?? 0, now,
      );
    }
    return { aliasEpoch: aliasesDoc.aliasEpoch ?? 0 };
  } catch (err) {
    try { indexDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

// Build live Read-Bracket overlay when indexDb lags behind snapshot_id or feedback_epoch (Spec §1.4.3)
export function buildReadOverlay(root, stateDb, indexDb, visibility, { host, runtimeDir } = {}) {
  const overlay = {
    snapshotLag: visibility.indexed_snapshot_id !== visibility.snapshot_id,
    feedbackLag: visibility.materialized_feedback_epoch < visibility.feedback_epoch,
    overriddenEntries: new Map(), // `${publication}:${id}` -> entry object | null (deleted)
    unmaterializedFeedbackEvents: [],
    hopsMerged: 0,
  };

  // 1. Multi-hop snapshot changedHeads union (V1 -> V2 -> V3)
  if (overlay.snapshotLag) {
    const manifest = readManifest(root, { host, runtimeDir });
    const diff = collectChangedHeadsBetween(root, visibility.indexed_snapshot_id, visibility.snapshot_id, { host, runtimeDir });
    overlay.hopsMerged = diff.hops;

    const loadHead = (pub, id, sha) => {
      if (!sha) {
        overlay.overriddenEntries.set(`${pub}:${id}`, null);
        return;
      }
      const raw = readImmutableArchiveBlob(root, id, sha, { host, runtimeDir });
      if (raw === null) return;
      const doc = parseFrontmatterDocument(raw, { id });
      let verState = isVerificationApplicable(doc.meta) ? 'to_verify' : 'not_applicable';
      if (indexDb && isVerificationApplicable(doc.meta)) {
        try {
          const vp = indexDb.prepare("SELECT state FROM verification_projections WHERE id = ? AND claim_id = '' AND claim_version = ?").get(id, sha);
          if (vp?.state) verState = vp.state;
        } catch {}
      }
      const relPath = `memory/archive/${id}/${sha}.md`;
      const st = statSafe(path.join(root, relPath));
      const rec = buildEntryRecordFromDoc({
        space: 'main', id, publication: pub, doc, relPath,
        verificationState: verState,
        updatedAt: st?.mtimeMs ?? Date.now(),
      });
      overlay.overriddenEntries.set(`${pub}:${id}`, rec);
    };

    if (diff.reachable) {
      for (const id of diff.changedVerified) {
        loadHead('published', id, manifest.committedHeads.verified[id] ?? null);
      }
      for (const id of diff.changedCandidate) {
        loadHead('candidate', id, manifest.committedHeads.candidate[id] ?? null);
      }
    } else {
      // Unreachable across fork -> full comparison against manifest.committedHeads
      for (const [id, sha] of Object.entries(manifest.committedHeads.verified ?? {})) {
        const cur = indexDb.prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'published' AND lifecycle = 'active'").get(id);
        if (!cur || cur.version !== sha) loadHead('published', id, sha);
      }
      for (const [id, sha] of Object.entries(manifest.committedHeads.candidate ?? {})) {
        const cur = indexDb.prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'candidate' AND lifecycle = 'active'").get(id);
        if (!cur || cur.version !== sha) loadHead('candidate', id, sha);
      }
    }
  }

  // 2. Unmaterialized feedback delta from state.sqlite.recent_feedback_buffer
  if (overlay.feedbackLag && stateDb) {
    const rows = stateDb
      .prepare('SELECT event_json FROM recent_feedback_buffer WHERE feedback_epoch > ? AND feedback_epoch <= ? ORDER BY feedback_epoch ASC')
      .all(visibility.materialized_feedback_epoch, visibility.feedback_epoch);
    for (const r of rows) {
      try {
        const ev = JSON.parse(r.event_json);
        overlay.unmaterializedFeedbackEvents.push(ev);
      } catch {}
    }
  }

  return overlay;
}

// Read-Bracket Protocol (Spec §1.4.3): vBefore -> execute(overlay) -> vAfter
export function runReadBracket(stateDb, indexDb, root, executeFn, { host, runtimeDir, onVolatile = null, testHookAfterExecute = null } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const vBefore = readVisibilityState(stateDb);
    const overlay = buildReadOverlay(root, stateDb, indexDb, vBefore, { host, runtimeDir });
    const response = executeFn({ visibility: vBefore, overlay, attempt });
    if (testHookAfterExecute) testHookAfterExecute(attempt, vBefore);
    const vAfter = readVisibilityState(stateDb);
    if (isSameVisibility(vBefore, vAfter)) {
      return { response, visibility: vAfter, retried: attempt > 0, volatile: false };
    }
  }
  // Persistent high-frequency write contention -> conservative restriction marking
  const vFinal = readVisibilityState(stateDb);
  const overlay = buildReadOverlay(root, stateDb, indexDb, vFinal, { host, runtimeDir });
  let response = executeFn({ visibility: vFinal, overlay, attempt: 2, volatile: true });
  if (onVolatile) response = onVolatile(response, vFinal);
  return { response, visibility: vFinal, retried: true, volatile: true };
}
