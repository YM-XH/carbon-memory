import crypto from 'node:crypto';
import path from 'node:path';
import { getDeviceId, resolveLayout, sha256Canonical } from '../core/constants.mjs';
import { ensureDir, readJsonSafe, readTextUtf8, writeJsonAtomic } from '../core/fs-atomic.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor, isEntryAuthorizedForProfile, strictestPrivacy } from '../core/data-access.mjs';
import { readCorpusRecordAt } from '../corpus/session-window.mjs';
import { normalizeClaims } from '../domain/claims.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from '../domain/markdown.mjs';
import { applyMarkdownPatchOps, evaluateAntiDestructionGuards } from '../domain/markdown-patch.mjs';
import { computeEventId } from '../domain/observations.mjs';
import { batchUpsertAliases, readRetrievalAliases } from '../domain/retrieval-aliases.mjs';
import { commitSnapshot, readImmutableArchiveBlob, recoverCommitFromJournal } from '../domain/snapshot-committer.mjs';
import { materializeIndex, refreshAliasIndex } from '../domain/materializer.mjs';
import { isUserProtectedEntry, normalizeSingleTrackMeta } from '../domain/types.mjs';
import { checkOrphanedBasisOnDiscard } from '../governance/basis-guard.mjs';
import { enqueueDownstreamRecheck } from '../governance/downstream-recheck.mjs';
import { verifyQuantitativeFacts, verifyRevisionStructuredConsistency } from '../governance/fact-verifier.mjs';
import {
  checkDistillationInputChanged,
  computeDistillationFingerprint,
  DISTILLATION_SCHEMA_VERSION,
  entryMatchesFinalScope,
  saveDistillationFingerprint,
} from '../governance/evidence-lineage.mjs';
import {
  buildFrozenVaultAtlas,
  collectActiveEntryVersionsMap,
  saveFinalLearningBaseline,
  scanVaultStructuralAnomalies,
} from './final-radar.mjs';
import { summarizeRelearnRun } from './relearn.mjs';

export const FINAL_LEARNING_SUBTASKS = Object.freeze([
  'adjudication',
  'cross_period_synthesis',
  'domain_distillation',
  'relearn_audit',
  'vault_atlas_synthesis',
]);

export const REQUIRED_SIX_ELEMENTS = Object.freeze([
  'originalIntent',
  'newEvidence',
  'conflictReason',
  'confirmedFacts',
  'decisionNeeded',
  'recommendation',
]);

const VALID_ADJUDICATION_OUTCOMES = new Set([
  'uphold_original',
  'narrow_conditions',
  'correct_objective',
  'escalate_to_user',
]);

const PREMISE_REL_TYPES = new Set(['depends_on', 'supported_by', 'extends']);

function computeActiveAdverseObsHash(indexDb, entryId) {
  if (!indexDb || !entryId) return '';
  try {
    const rows = indexDb.prepare(`
      SELECT event_id FROM observation_events
      WHERE id = ? AND is_leaf = 1 AND is_resolved = 0 AND verdict IN ('revoked', 'refutes')
      ORDER BY event_id ASC
    `).all(entryId);
    return rows.length > 0 ? sha256Canonical(rows.map((r) => r.event_id)) : '';
  } catch {
    return '';
  }
}

function recordPremiseSeed(map, id, relationType, explicitVersion = null, excludeId = null) {
  const pid = typeof id === 'string' ? id.trim() : '';
  if (!pid || pid === excludeId) return;
  const existing = map.get(pid);
  if (!existing) {
    map.set(pid, { relationType, explicitVersion: explicitVersion || null });
  } else if (!existing.explicitVersion && explicitVersion) {
    existing.explicitVersion = explicitVersion;
  }
}

function extractDirectPremiseRefs({ meta = null, claims = [], op = null, indexDb = null, entryId = null, entryVersion = null } = {}) {
  const out = new Map();
  const addRelList = (rels) => {
    for (const rel of Array.isArray(rels) ? rels : []) {
      const rType = String(rel?.type ?? '').trim();
      if (!PREMISE_REL_TYPES.has(rType)) continue;
      recordPremiseSeed(out, rel?.target ?? rel?.targetId, rType, rel?.targetVersion ?? null, entryId);
    }
  };
  addRelList(meta?.relations);
  addRelList(op?.relations);

  if (indexDb && entryId) {
    try {
      const outEdges = entryVersion
        ? indexDb.prepare(
          "SELECT rel_type, to_id FROM graph_edges WHERE space = 'main' AND from_id = ? AND from_version = ? AND rel_type IN ('depends_on', 'supported_by', 'extends')",
        ).all(entryId, entryVersion)
        : indexDb.prepare(
          "SELECT rel_type, to_id FROM graph_edges WHERE space = 'main' AND from_id = ? AND rel_type IN ('depends_on', 'supported_by', 'extends')",
        ).all(entryId);
      for (const e of outEdges) {
        recordPremiseSeed(out, e?.to_id, e?.rel_type || 'depends_on', null, entryId);
      }
    } catch {}
    try {
      const inEdges = indexDb.prepare(`
        SELECT ge.from_id
        FROM graph_edges ge
        JOIN entries e ON e.space = 'main' AND e.id = ge.from_id AND e.version = ge.from_version
        WHERE ge.space = 'main' AND ge.to_id = ? AND ge.rel_type = 'supports'
          AND e.lifecycle = 'active' AND e.publication = 'published'
      `).all(entryId);
      for (const e of inEdges) {
        recordPremiseSeed(out, e?.from_id, 'supported_by', null, entryId);
      }
    } catch {}
  }

  const addMainBasisList = (list, relType = 'basis') => {
    for (const b of Array.isArray(list) ? list : []) {
      const ref = normalizeEvidenceRef(b);
      if (!ref || (ref.space && ref.space !== 'main')) continue;
      // Plain strings without prefix default to corpus/unknown in normalizeEvidenceRef only if space is null
      if (!ref.space) continue;
      recordPremiseSeed(out, ref.id, relType, ref.version ?? null, entryId);
    }
  };
  addMainBasisList(meta?.basis, 'basis');
  addMainBasisList(op?.basis, 'basis');
  addMainBasisList(op?.evidenceRefs, 'evidence');
  for (const c of Array.isArray(claims) ? claims : []) {
    addMainBasisList(c?.evidenceRefs, 'claim_evidence');
  }
  for (const c of Array.isArray(op?.claims) ? op.claims : []) {
    addMainBasisList(c?.evidenceRefs, 'claim_evidence');
  }
  for (const pid of Array.isArray(op?.premiseIds) ? op.premiseIds : []) {
    recordPremiseSeed(out, pid, 'premise', null, entryId);
  }
  return out;
}

function collectTransitivePremises(startSeeds, { indexDb = null, root = null, host = null, runtimeDir = null, maxDepth = 5, excludeId = null } = {}) {
  const result = new Map();
  const queue = [];
  for (const [id, info] of startSeeds.entries()) {
    if (!id || id === excludeId) continue;
    result.set(id, { id, relationType: info.relationType, explicitVersion: info.explicitVersion ?? null, depth: 1, viaId: excludeId });
    queue.push({ id, depth: 1 });
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth >= maxDepth || !indexDb) continue;
    const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: cur.id, host, runtimeDir });
    if (!loaded.row) continue;
    const nextRefs = extractDirectPremiseRefs({
      meta: loaded.meta,
      claims: loaded.claims,
      indexDb,
      entryId: cur.id,
      entryVersion: loaded.row.version,
    });
    for (const [nid, ninfo] of nextRefs.entries()) {
      if (!nid || nid === excludeId) continue;
      if (result.has(nid)) {
        const prev = result.get(nid);
        if (!prev.explicitVersion && ninfo.explicitVersion) prev.explicitVersion = ninfo.explicitVersion;
        continue;
      }
      result.set(nid, { id: nid, relationType: ninfo.relationType, explicitVersion: ninfo.explicitVersion ?? null, depth: cur.depth + 1, viaId: cur.id });
      queue.push({ id: nid, depth: cur.depth + 1 });
    }
  }
  return [...result.values()];
}

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

function stableJson(val) {
  return JSON.stringify(val ?? null);
}

// Structural Red Lines Enforcer (v0.16 §7.3, T07 + Scheme C range sovereignty & inheritance fix):
// Program guards hard structural invariants; Final Learning judges semantic boundary inside those lines!
function isDynamicProjectSurfaceOnlyOp(existingRow, op) {
  if (!op || op.action === 'merge_into' || op._mergeRole === 'target' || op._mergeRole === 'source') return false;
  if (!existingRow || existingRow.form !== 'cognition' || existingRow.cognition_kind !== 'project') return false;
  if ((existingRow.project_status || 'active') !== 'active') return false;
  const touchesDynamic = op.currentStage !== undefined || op.openQuestions !== undefined || op.nextStep !== undefined || (Array.isArray(op.searchAliases) && op.searchAliases.length > 0);
  if (!touchesDynamic) return false;
  if (op.action === 'patch_revise' && Array.isArray(op.patchOps) && op.patchOps.length > 0) return false;
  if (op.content !== undefined && op.content !== null && String(op.content).trim() !== String(existingRow.body ?? '').trim()) return false;
  if (op.title !== undefined && String(op.title).trim() !== String(existingRow.title ?? '').trim()) return false;
  if (op.purpose !== undefined && String(op.purpose).trim() !== String(existingRow.purpose ?? '').trim()) return false;
  if (op.projectStatus !== undefined && op.projectStatus !== existingRow.project_status) return false;
  if (op.memberships !== undefined || op.claims !== undefined || op.tags !== undefined || op.aliases !== undefined || op.applicability !== undefined || op.parameters !== undefined || op.userMaintained !== undefined || op.relations !== undefined || op.basis !== undefined || op.eventAt !== undefined) return false;
  return true;
}

export function validateFinalLearningStructuralRedLines({
  existingRow = null,
  existingClaims = [],
  proposedOp = {},
  isUserRuling = false,
  isRangeTask = false,
} = {}) {
  if (isUserRuling) {
    return { ok: true, violations: [] };
  }
  const violations = [];
  const protectedEntry = isUserProtectedEntry(existingRow);

  if (protectedEntry) {
    if (proposedOp.userMaintained === false) {
      violations.push({ code: 'cannot_release_user_maintained', id: existingRow.id });
    }
    if (proposedOp.action === 'discard' || proposedOp.action === 'merge_into' || proposedOp.lifecycle === 'archived') {
      violations.push({ code: 'cannot_discard_protected', id: existingRow.id });
    }
    if (proposedOp.currentId && proposedOp.currentId !== existingRow.current_id) {
      violations.push({ code: 'cannot_redirect_protected', id: existingRow.id });
    }
    if (proposedOp.craftKind !== undefined && existingRow.craft_kind && proposedOp.craftKind !== existingRow.craft_kind) {
      violations.push({ code: 'cannot_alter_protected_craft_kind', id: existingRow.id });
    }
    if (proposedOp.strength !== undefined && existingRow.strength && proposedOp.strength !== existingRow.strength) {
      violations.push({ code: 'cannot_alter_protected_strength', id: existingRow.id });
    }
    if (proposedOp.ruleKind !== undefined && existingRow.rule_kind && proposedOp.ruleKind !== existingRow.rule_kind) {
      violations.push({ code: 'cannot_alter_protected_rule_kind', id: existingRow.id });
    }
    if (proposedOp.principleScope !== undefined && existingRow.principle_scope && proposedOp.principleScope !== existingRow.principle_scope) {
      violations.push({ code: 'cannot_alter_protected_scope', id: existingRow.id });
    }
    if (proposedOp.projectStatus !== undefined && existingRow.project_status && proposedOp.projectStatus !== existingRow.project_status) {
      violations.push({ code: 'cannot_alter_protected_project_status', id: existingRow.id });
    }
    // Forbid narrowing applicability / scope of protected rule or craft intent entries
    if (existingRow.mem_type === 'rule' || existingRow.zone === 'craft') {
      const prevApp = parseJson(existingRow.applicability_json, []);
      if (Array.isArray(proposedOp.applicability) && Array.isArray(prevApp) && prevApp.length > 0) {
        const nextSet = new Set(proposedOp.applicability.map(String));
        if (prevApp.some((a) => !nextSet.has(String(a)))) {
          violations.push({ code: 'cannot_narrow_protected_intent', id: existingRow.id });
        }
      }
      if (proposedOp.applicability !== undefined && prevApp.length === 0 && proposedOp.applicability.length > 0 && proposedOp.narrowsRuleScope) {
        violations.push({ code: 'cannot_narrow_protected_intent', id: existingRow.id });
      }
    }
    // Check immutable originalExpression preservation
    const prevProv = parseJson(existingRow.provenance_json, {});
    const prevOrig = prevProv?.userMaintained?.originalExpression ?? null;
    const nextOrig = proposedOp.provenance?.userMaintained?.originalExpression;
    if (prevOrig && nextOrig !== undefined && nextOrig !== prevOrig) {
      violations.push({ code: 'cannot_alter_original_expression', id: existingRow.id });
    }
    // Range-task sovereignty boundary (Scheme C P0-4): never mutate protected body/title/purpose/claims directly in range tasks!
    if (isRangeTask && proposedOp.action !== 'link_relations' && !isDynamicProjectSurfaceOnlyOp(existingRow, proposedOp)) {
      violations.push({ code: 'cannot_mutate_protected_in_range_task', id: existingRow.id });
    }
  }

  // Regardless of userMaintained flag, system may NEVER alter/delete/downgrade user_intent claims (§7.3)!
  // Fix P1-2: when proposedOp.claims is omitted on non-destructive updates (revise/patch_revise/patch_meta/link_relations),
  // existingClaims are inherited intact — do NOT falsely reject with user_intent_claims_dropped!
  const intentClaims = (Array.isArray(existingClaims) ? existingClaims : [])
    .filter((c) => (c?.claimKind ?? c?.claim_kind) === 'user_intent');
  if (intentClaims.length > 0) {
    const isDestructiveOnSource = proposedOp.action === 'discard' || (proposedOp.action === 'merge_into' && proposedOp._mergeRole === 'source');
    if (isDestructiveOnSource) {
      violations.push({ code: 'user_intent_claims_dropped', id: existingRow?.id ?? null });
    } else if (Array.isArray(proposedOp.claims)) {
      const nextById = new Map(proposedOp.claims.map((c) => [c.claimId, c]));
      for (const ic of intentClaims) {
        const cid = ic.claimId ?? ic.claim_id;
        const matched = nextById.get(cid);
        if (!matched) {
          violations.push({ code: 'user_intent_claim_deleted', claimId: cid });
          continue;
        }
        const nextKind = matched.claimKind ?? matched.claim_kind ?? null;
        if (nextKind !== 'user_intent') {
          violations.push({ code: 'user_intent_claim_downgraded', claimId: cid, nextKind });
          continue;
        }
        if (String(matched.statement ?? '').trim() !== String(ic.statement ?? '').trim()) {
          violations.push({ code: 'user_intent_claim_modified', claimId: cid });
          continue;
        }
        const prevConds = parseJson(ic.conditions ?? ic.conditions_json, {});
        const prevParams = parseJson(ic.parameters ?? ic.parameters_json, {});
        if (stableJson(matched.conditions ?? {}) !== stableJson(prevConds) || stableJson(matched.parameters ?? {}) !== stableJson(prevParams)) {
          violations.push({ code: 'user_intent_scope_changed', claimId: cid });
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function validateSixElements(six) {
  if (!six || typeof six !== 'object' || Array.isArray(six)) {
    return { ok: false, missing: [...REQUIRED_SIX_ELEMENTS] };
  }
  const missing = REQUIRED_SIX_ELEMENTS.filter((k) => typeof six[k] !== 'string' || !six[k].trim());
  return { ok: missing.length === 0, missing };
}

function loadEntryAndClaims(indexDb, entryId) {
  const row = indexDb.prepare(`
    SELECT * FROM entries
    WHERE space = 'main' AND id = ? AND lifecycle = 'active'
    ORDER BY publication = 'published' DESC, updated_at DESC
    LIMIT 1
  `).get(entryId);
  if (!row) return { row: null, claims: [] };
  const claims = indexDb.prepare(`
    SELECT * FROM entry_claims
    WHERE space = 'main' AND entry_id = ? AND entry_version = ?
  `).all(row.id, row.version).map((c) => ({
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
  return { row, claims };
}

// F02: Load FULL original canonical frontmatter metadata (including relations, memberships, basis, historical, currentId, etc.)
// from the immutable archive blob (falling back to working-tree verified Markdown & graph_edges).
function loadCanonicalEntryForUpdate({ root, indexDb, id, version = null, host = null, runtimeDir = null }) {
  const { row, claims } = loadEntryAndClaims(indexDb, id);
  if (!row) return { row: null, claims: [], meta: null, body: '' };
  const targetVer = version || row.version;
  let rawMd = null;
  if (root && targetVer) {
    try { rawMd = readImmutableArchiveBlob(root, id, targetVer, { host, runtimeDir }); } catch {}
  }
  if (!rawMd && root) {
    try {
      const layout = resolveLayout(root, { host, runtimeDir });
      rawMd = readTextUtf8(path.join(layout.verifiedDir, `${id}.md`), null);
    } catch {}
  }
  let parsedMeta = {};
  let parsedBody = row.body ?? '';
  if (rawMd) {
    try {
      const doc = parseFrontmatterDocument(rawMd, { id });
      parsedMeta = doc?.meta && typeof doc.meta === 'object' ? { ...doc.meta } : {};
      if (typeof doc?.body === 'string') parsedBody = doc.body;
    } catch {}
  }
  // Ensure relations are preserved even if working markdown was stripped or archive missing
  let relations = Array.isArray(parsedMeta.relations) ? parsedMeta.relations : [];
  if (relations.length === 0 && indexDb) {
    try {
      const edges = indexDb.prepare(
        "SELECT rel_type, to_id, reason FROM graph_edges WHERE space = 'main' AND from_id = ? AND from_version = ?",
      ).all(row.id, row.version);
      if (edges.length > 0) {
        relations = edges.map((e) => ({
          type: e.rel_type,
          target: e.to_id,
          ...(e.reason ? { reason: e.reason } : {}),
        }));
      }
    } catch {}
  }
  const mergedMeta = {
    ...parsedMeta,
    form: parsedMeta.form ?? row.form ?? 'memory',
    type: parsedMeta.type ?? row.mem_type,
    cognitionKind: parsedMeta.cognitionKind ?? row.cognition_kind,
    knowledgeKind: parsedMeta.knowledgeKind ?? row.knowledge_kind,
    ruleKind: parsedMeta.ruleKind ?? row.rule_kind,
    strength: parsedMeta.strength ?? row.strength,
    principleScope: parsedMeta.principleScope ?? row.principle_scope,
    title: parsedMeta.title ?? row.title,
    purpose: parsedMeta.purpose ?? row.purpose ?? '',
    tags: parsedMeta.tags ?? parseJson(row.tags_json, []),
    aliases: parsedMeta.aliases ?? parseJson(row.aliases_json, []),
    applicability: parsedMeta.applicability ?? parseJson(row.applicability_json, []),
    parameters: parsedMeta.parameters ?? parseJson(row.parameters_json, {}),
    memberships: parsedMeta.memberships ?? parseJson(row.memberships_json, []),
    relations,
    basis: parsedMeta.basis ?? parseJson(row.basis_json, []),
    eventAt: parsedMeta.eventAt ?? row.event_at,
    outcome: parsedMeta.outcome ?? row.outcome,
    zone: parsedMeta.zone ?? row.zone,
    track: parsedMeta.track ?? row.track,
    projectStatus: parsedMeta.projectStatus ?? row.project_status,
    timelineModule: parsedMeta.timelineModule ?? row.timeline_module,
    ideaStatus: parsedMeta.ideaStatus ?? row.idea_status,
    privacy: parsedMeta.privacy ?? row.privacy ?? 'private',
    currentStage: parsedMeta.currentStage ?? row.current_stage,
    nextStep: parsedMeta.nextStep ?? row.next_step,
    userMaintained: Boolean(parsedMeta.userMaintained ?? row.user_maintained),
    selfKind: parsedMeta.selfKind ?? row.self_kind,
    craftKind: parsedMeta.craftKind ?? row.craft_kind,
    openQuestions: parsedMeta.openQuestions ?? parseJson(row.open_questions_json, []),
    falsifiedReason: parsedMeta.falsifiedReason ?? row.falsified_reason,
    historical: parsedMeta.historical ?? Boolean(row.historical),
    currentId: parsedMeta.currentId ?? row.current_id,
    provenance: parsedMeta.provenance ?? parseJson(row.provenance_json, {}),
  };
  return { row, claims, meta: mergedMeta, body: parsedBody };
}

function parseTagsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeEvidenceRef(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    const colonIdx = s.indexOf(':');
    if (colonIdx > 0) {
      const prefix = s.slice(0, colonIdx).toLowerCase();
      const rest = s.slice(colonIdx + 1).trim();
      if (['corpus', 'main', 'feedback', 'observation'].includes(prefix) && rest) {
        return { space: prefix === 'observation' ? 'feedback' : prefix, id: rest, version: null, raw: s };
      }
    }
    return { space: null, id: s, version: null, raw: s };
  }
  if (typeof raw === 'object') {
    const id = String(raw.id ?? raw.corpusId ?? raw.entryId ?? raw.eventId ?? '').trim();
    if (!id) return null;
    const rawSpace = raw.space ? String(raw.space).trim().toLowerCase() : null;
    const space = rawSpace === 'observation' ? 'feedback' : rawSpace;
    const version = raw.version != null && String(raw.version).trim() ? String(raw.version).trim() : null;
    return { space, id, version, raw };
  }
  return null;
}

function lookupCorpusInfo(indexDb, stateDb, root, corpusId) {
  let rec = null;
  if (indexDb) {
    try {
      rec = indexDb.prepare(
        'SELECT corpus_id, content_hash, part_rel_path, byte_offset, byte_length FROM corpus_records WHERE corpus_id = ? LIMIT 1',
      ).get(corpusId);
    } catch {}
  }
  let prog = null;
  if (stateDb) {
    try {
      prog = stateDb.prepare(
        'SELECT corpus_id, content_hash, sensitivity, tags_json FROM corpus_progress WHERE corpus_id = ? LIMIT 1',
      ).get(corpusId);
    } catch {}
  }
  if (!rec && !prog) return null;
  let text = '';
  if (root && rec?.part_rel_path) {
    try {
      const full = readCorpusRecordAt(root, rec);
      text = (full?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
    } catch {}
  }
  return {
    space: 'corpus',
    id: corpusId,
    version: rec?.content_hash ?? prog?.content_hash ?? null,
    sensitivity: prog?.sensitivity ?? null,
    tags: parseTagsJson(prog?.tags_json),
    sourcePath: rec?.part_rel_path ?? null,
    text,
  };
}

// Unified full-field dataAccess material collector shared across export_pack, settle_pack & automatic Final Learning (R2).
export function collectFinalLearningCaseMaterials(
  caseRecord,
  { indexDb = null, stateDb = null, root = null, policy = null, host = null, runtimeDir = null } = {},
) {
  if (!caseRecord) return [];
  const materials = [];
  const targetIdsRaw = parseJson(caseRecord.target_ids_json ?? caseRecord.targetIds, []);
  const allIds = targetIdsRaw.length > 0 ? targetIdsRaw : (caseRecord.id ? [caseRecord.id] : []);
  const targetPrivacies = [];

  for (const tid of allIds) {
    const { row, claims } = indexDb ? loadEntryAndClaims(indexDb, tid) : { row: null, claims: [] };
    if (row) {
      const priv = row.privacy ?? 'private';
      targetPrivacies.push(priv);
      materials.push({
        id: `target:${tid}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${row.title ?? ''}\n${row.body ?? ''}\n${JSON.stringify(claims ?? [])}`,
          privacy: priv,
          tags: parseTagsJson(row.tags_json),
          policy,
        }),
      });
    } else {
      targetPrivacies.push('private');
    }
  }

  const caseFloorPrivacy = strictestPrivacy(targetPrivacies, 'private');
  const evidenceText = String(caseRecord.evidence ?? '');
  if (evidenceText) {
    materials.push({
      id: `case:${caseRecord.review_id ?? caseRecord.escalationId ?? 'unknown'}:evidence`,
      privacyFloor: classifyLocalPrivacyFloor({
        text: evidenceText,
        privacy: caseFloorPrivacy,
        policy,
      }),
    });
  }

  const proposedOps = parseJson(caseRecord.proposed_ops_json ?? caseRecord.proposedOps, []);
  if (Array.isArray(proposedOps) && proposedOps.length > 0) {
    materials.push({
      id: `case:${caseRecord.review_id ?? caseRecord.escalationId ?? 'unknown'}:proposedOps`,
      privacyFloor: classifyLocalPrivacyFloor({
        text: JSON.stringify(proposedOps),
        privacy: caseFloorPrivacy,
        policy,
      }),
    });
  }

  const depImpact = parseJson(caseRecord.dependency_impact_json ?? caseRecord.dependencyImpact, {});
  if (depImpact && typeof depImpact === 'object' && Object.keys(depImpact).length > 0) {
    materials.push({
      id: `case:${caseRecord.review_id ?? caseRecord.escalationId ?? 'unknown'}:dependencyImpact`,
      privacyFloor: classifyLocalPrivacyFloor({
        text: JSON.stringify(depImpact),
        privacy: caseFloorPrivacy,
        policy,
      }),
    });
    const depIds = [
      ...(Array.isArray(depImpact.dependentIds) ? depImpact.dependentIds : []),
      ...(Array.isArray(depImpact.strongDependents) ? depImpact.strongDependents : []),
    ].filter((x) => typeof x === 'string' && x.trim());
    for (const did of new Set(depIds)) {
      const { row } = indexDb ? loadEntryAndClaims(indexDb, did) : { row: null };
      if (!row) continue;
      materials.push({
        id: `dep:${did}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${row.title ?? ''}\n${row.body ?? ''}`,
          privacy: row.privacy ?? 'private',
          tags: parseTagsJson(row.tags_json),
          policy,
        }),
      });
    }
  }

  const sixElements = parseJson(caseRecord.six_elements_json ?? caseRecord.sixElements, null);
  if (sixElements && typeof sixElements === 'object') {
    materials.push({
      id: `case:${caseRecord.review_id ?? caseRecord.escalationId ?? 'unknown'}:sixElements`,
      privacyFloor: classifyLocalPrivacyFloor({
        text: JSON.stringify(sixElements),
        privacy: caseFloorPrivacy,
        policy,
      }),
    });
  }

  const sources = parseJson(caseRecord.sources_json ?? caseRecord.sources, []);
  for (const s of Array.isArray(sources) ? sources : []) {
    const ref = normalizeEvidenceRef(s);
    if (!ref) continue;
    if (ref.space === 'corpus' || (!ref.space && lookupCorpusInfo(indexDb, stateDb, root, ref.id))) {
      const info = lookupCorpusInfo(indexDb, stateDb, root, ref.id);
      if (info) {
        materials.push({
          id: `source:corpus:${ref.id}`,
          privacyFloor: classifyLocalPrivacyFloor({
            text: info.text,
            privacy: policy?.privacy?.defaultCorpusPrivacy ?? 'private',
            sensitivity: info.sensitivity,
            tags: info.tags,
            sourcePath: info.sourcePath,
            policy,
          }),
        });
      }
    } else if (ref.space === 'main' && indexDb) {
      const { row } = loadEntryAndClaims(indexDb, ref.id);
      if (row) {
        materials.push({
          id: `source:main:${ref.id}`,
          privacyFloor: classifyLocalPrivacyFloor({
            text: `${row.title ?? ''}\n${row.body ?? ''}`,
            privacy: row.privacy ?? 'private',
            tags: parseTagsJson(row.tags_json),
            policy,
          }),
        });
      }
    }
  }
  void host;
  void runtimeDir;
  return materials;
}

function resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile, policy, host, runtimeDir }) {
  if (!ref?.id) return { ok: false, reason: 'empty_ref', ref };
  const trySpaces = ref.space ? [ref.space] : ['corpus', 'main', 'feedback'];
  for (const sp of trySpaces) {
    if (sp === 'corpus') {
      const info = lookupCorpusInfo(indexDb, stateDb, root, ref.id);
      if (!info) continue;
      if (ref.version && (!info.version || info.version !== ref.version)) {
        return { ok: false, reason: 'version_mismatch', space: 'corpus', id: ref.id, expectedVersion: ref.version, actualVersion: info.version };
      }
      if (recipientProfile && !isEntryAuthorizedForProfile(recipientProfile, {
        text: info.text,
        privacy: policy?.privacy?.defaultCorpusPrivacy ?? 'private',
        sensitivity: info.sensitivity,
        tags: info.tags,
        sourcePath: info.sourcePath,
      }, { policy, recipient: 'final_learning_evidence' })) {
        return { ok: false, reason: 'unauthorized_source', space: 'corpus', id: ref.id };
      }
      return { ok: true, space: 'corpus', id: ref.id, version: info.version, key: `corpus:${ref.id}${info.version ? `@${info.version}` : ''}` };
    }
    if (sp === 'main') {
      let row = null;
      if (indexDb) {
        try {
          row = indexDb.prepare(
            "SELECT id, version, title, body, privacy, tags_json FROM entries WHERE space = 'main' AND id = ? ORDER BY publication = 'published' DESC, lifecycle = 'active' DESC LIMIT 1",
          ).get(ref.id);
        } catch {}
      }
      if (row) {
        if (ref.version && row.version !== ref.version) {
          const archived = root ? readImmutableArchiveBlob(root, ref.id, ref.version, { host, runtimeDir }) : null;
          if (!archived) {
            return { ok: false, reason: 'version_mismatch', space: 'main', id: ref.id, expectedVersion: ref.version, actualVersion: row.version };
          }
          if (recipientProfile && !isEntryAuthorizedForProfile(recipientProfile, {
            text: archived,
            privacy: row.privacy ?? 'private',
            tags: parseTagsJson(row.tags_json),
          }, { policy, recipient: 'final_learning_evidence' })) {
            return { ok: false, reason: 'unauthorized_source', space: 'main', id: ref.id };
          }
          return { ok: true, space: 'main', id: ref.id, version: ref.version, key: `main:${ref.id}@${ref.version}` };
        }
        if (recipientProfile && !isEntryAuthorizedForProfile(recipientProfile, {
          text: `${row.title ?? ''}\n${row.body ?? ''}`,
          privacy: row.privacy ?? 'private',
          tags: parseTagsJson(row.tags_json),
        }, { policy, recipient: 'final_learning_evidence' })) {
          return { ok: false, reason: 'unauthorized_source', space: 'main', id: ref.id };
        }
        return { ok: true, space: 'main', id: ref.id, version: row.version, key: `main:${ref.id}@${row.version}` };
      }
      if (root && ref.version) {
        const archived = readImmutableArchiveBlob(root, ref.id, ref.version, { host, runtimeDir });
        if (archived) {
          return { ok: true, space: 'main', id: ref.id, version: ref.version, key: `main:${ref.id}@${ref.version}` };
        }
      }
    }
    if (sp === 'feedback' && indexDb) {
      let ev = null;
      try {
        ev = indexDb.prepare('SELECT event_id, id, version, evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(ref.id);
      } catch {}
      if (ev) {
        if (recipientProfile && !isEntryAuthorizedForProfile(recipientProfile, {
          text: String(ev.evidence ?? ''),
          privacy: 'private',
        }, { policy, recipient: 'final_learning_evidence' })) {
          return { ok: false, reason: 'unauthorized_source', space: 'feedback', id: ref.id };
        }
        return { ok: true, space: 'feedback', id: ref.id, version: ev.version ?? null, key: `feedback:${ref.id}` };
      }
    }
  }
  return { ok: false, reason: 'source_not_found', space: ref.space, id: ref.id, version: ref.version };
}

function verifyAdjudicationEvidence({
  op,
  adj,
  caseRow,
  existingRow,
  indexDb,
  stateDb,
  root,
  recipientProfile = null,
  policy = null,
  deliveredEvidenceKeys = null,
  host = null,
  runtimeDir = null,
}) {
  const explicitRaw = [
    ...(Array.isArray(op?.evidenceRefs) ? op.evidenceRefs : []),
    ...(Array.isArray(op?.sourceIds) ? op.sourceIds : []),
    ...(Array.isArray(op?.basis) ? op.basis : []),
    ...(Array.isArray(op?.claims) ? op.claims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
  ];
  const explicitRefs = explicitRaw.map(normalizeEvidenceRef).filter(Boolean);
  const caseSourcesRaw = parseJson(caseRow?.sources_json, []);
  const caseRefs = (Array.isArray(caseSourcesRaw) ? caseSourcesRaw : []).map(normalizeEvidenceRef).filter(Boolean);
  const caseSourceIds = new Set(caseRefs.map((r) => `${r.space ?? '*'}:${r.id}`));
  const targetBasisIds = new Set(
    parseJson(existingRow?.basis_json, [])
      .map(normalizeEvidenceRef)
      .filter(Boolean)
      .map((r) => `${r.space ?? '*'}:${r.id}`),
  );

  const targetIdsForObs = new Set([
    ...parseJson(caseRow?.target_ids_json, []),
    ...(caseRow?.id ? [caseRow.id] : []),
    ...(existingRow?.id ? [existingRow.id] : []),
  ].filter(Boolean));
  const targetObsIds = new Set();
  if (indexDb && targetIdsForObs.size > 0) {
    try {
      const ph = [...targetIdsForObs].map(() => '?').join(', ');
      const obsRows = indexDb.prepare(`SELECT event_id FROM observation_events WHERE id IN (${ph})`).all(...targetIdsForObs);
      for (const o of obsRows) if (o?.event_id) targetObsIds.add(o.event_id);
    } catch {}
  }

  const unresolvedRefs = [];
  const verifiedRefs = [];

  for (const ref of explicitRefs) {
    const res = resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile, policy, host, runtimeDir });
    if (!res.ok) {
      unresolvedRefs.push(res);
      continue;
    }
    if (deliveredEvidenceKeys instanceof Set) {
      const inCase = caseSourceIds.has(`${res.space}:${res.id}`) || caseSourceIds.has(`*:${res.id}`);
      const inTargetBasis = targetBasisIds.has(`${res.space}:${res.id}`) || targetBasisIds.has(`*:${res.id}`);
      const inTargetObs = res.space === 'feedback' && targetObsIds.has(res.id);
      const delivered = deliveredEvidenceKeys.has(res.key)
        || deliveredEvidenceKeys.has(`${res.space}:${res.id}`)
        || (res.version && deliveredEvidenceKeys.has(`${res.space}:${res.id}@${res.version}`));
      if (!inCase && !inTargetBasis && !inTargetObs && !delivered) {
        unresolvedRefs.push({ ok: false, reason: 'evidence_not_delivered', space: res.space, id: res.id, version: res.version });
        continue;
      }
    }
    verifiedRefs.push(res);
  }

  if (unresolvedRefs.length > 0) {
    return {
      ok: false,
      code: 'UNVERIFIED_ADJUDICATION_EVIDENCE',
      unresolvedRefs,
    };
  }

  if (verifiedRefs.length === 0 && Boolean(String(adj?.evidenceSummary ?? caseRow?.evidence ?? '').trim())) {
    for (const ref of caseRefs) {
      const res = resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile, policy, host, runtimeDir });
      if (res.ok) verifiedRefs.push(res);
    }
  }

  if (verifiedRefs.length === 0) {
    return {
      ok: false,
      code: 'ADJUDICATION_MISSING_EVIDENCE',
    };
  }

  return { ok: true, verifiedRefs };
}

// Unified Adjudication Settlement Path (used by automatic Final Learning, ym_final_learning_pack & Dashboard user ruling!)
export function adjudicateCases({
  root,
  stateDb,
  indexDb,
  requestId,
  runId = null,
  taskId = null,
  adjudications = [],
  operations = [],
  actor = 'final_learning',
  isUserRuling = false,
  recipientProfile = null,
  policy = null,
  deliveredEvidenceKeys = null,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const reqId = requestId || `adj-${now}-${crypto.randomBytes(4).toString('hex')}`;
  const payloadHash = sha256Canonical({ adjudications, operations, actor, isUserRuling });

  // 1. Idempotency check in learning_receipts AND tx_journal crash recovery (§6.4 / Audit #6)
  if (stateDb) {
    const existingRcpt = stateDb.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(reqId);
    if (existingRcpt) {
      if (existingRcpt.payload_hash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      return {
        ok: true,
        idempotentReplay: true,
        requestId: reqId,
        receiptId: existingRcpt.receipt_id,
        commitId: existingRcpt.commit_id,
        adjudications: parseJson(existingRcpt.results_json, []),
      };
    }

    let txRow = null;
    try {
      txRow = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(reqId);
    } catch {}
    if (txRow) {
      const plan = parseJson(txRow.plan_json, {});
      const summary = parseJson(txRow.summary_json, {});
      const storedHash = plan?.payloadHash ?? summary?.payloadHash ?? null;
      if (storedHash && storedHash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      if (txRow.phase !== 'COMMITTED') {
        try {
          recoverCommitFromJournal({ root, stateDb, requestId: reqId, expectedPayloadHash: payloadHash, host, runtimeDir, now });
          txRow = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(reqId);
        } catch {}
      }
      if (txRow?.phase === 'COMMITTED') {
        materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
        const rm = plan?.receiptMeta ?? summary?.receiptMeta ?? {};
        const recId = rm.receiptId ?? `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
        const savedResults = Array.isArray(rm.results) ? rm.results : [];
        stateDb.prepare(`
          INSERT OR IGNORE INTO learning_receipts (
            receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(recId, reqId, storedHash ?? payloadHash, rm.runId ?? runId, rm.taskId ?? taskId ?? 'final_learning', txRow.commit_id, JSON.stringify(savedResults), now);
        const recheckQueues = [];
        for (const rt of Array.isArray(rm.recheckTriggers) ? rm.recheckTriggers : []) {
          try {
            recheckQueues.push(enqueueDownstreamRecheck(stateDb, indexDb, {
              originCommitId: txRow.commit_id ?? reqId,
              ...rt,
              now,
            }));
          } catch {}
        }
        return {
          ok: true,
          idempotentReplay: true,
          recoveredFromJournal: true,
          requestId: reqId,
          receiptId: recId,
          commitId: txRow.commit_id,
          snapshotId: txRow.target_snapshot_id,
          adjudications: savedResults,
          recheckQueues,
        };
      }
    }
  }

  if (!Array.isArray(adjudications) || adjudications.length === 0) {
    return { ok: false, code: 'EMPTY_ADJUDICATIONS', message: 'adjudications must be a non-empty array.' };
  }

  const opsById = new Map();
  for (let i = 0; i < (operations ?? []).length; i++) {
    const op = operations[i];
    const key = String(op?.opId || `op-${i}`);
    opsById.set(key, { ...op, opId: key });
  }
  const usedOpIds = new Set();

  const snapshotOps = [];
  const expectedVersions = {};
  const expectedAbsentIds = [];
  const companionEvents = [];
  const summaryList = [];
  const recheckTriggers = [];
  const deviceId = getDeviceId(host);
  const nowIso = new Date(now).toISOString();

  for (const adj of adjudications) {
    const escalationId = String(adj?.escalationId ?? adj?.reviewId ?? '').trim();
    if (!escalationId) return { ok: false, code: 'MISSING_ESCALATION_ID' };

    const caseRow = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(escalationId);
    if (!caseRow) return { ok: false, code: 'CASE_NOT_FOUND', escalationId };

    if (caseRow.status === 'resolved' || caseRow.status === 'dismissed') {
      return { ok: false, code: 'CASE_ALREADY_RESOLVED', escalationId, status: caseRow.status };
    }
    if (!isUserRuling && caseRow.status === 'awaiting_user') {
      return { ok: false, code: 'AWAITING_USER_CANNOT_AUTO_CLOSE', escalationId };
    }

    // Check live target versions against frozen case existingVersions BEFORE caseVersion (more specific conflict reason!)
    const frozenVersions = {
      ...parseJson(caseRow.existing_versions_json, {}),
      ...(adj.existingVersions && typeof adj.existingVersions === 'object' ? adj.existingVersions : {}),
    };
    for (const [tid, frozenVer] of Object.entries(frozenVersions)) {
      if (!frozenVer) continue;
      const { row: liveRow } = loadEntryAndClaims(indexDb, tid);
      if (!liveRow || liveRow.version !== frozenVer) {
        return {
          ok: false,
          code: 'STALE_TARGET_VERSION',
          escalationId,
          entryId: tid,
          expectedVersion: frozenVer,
          actualVersion: liveRow?.version ?? null,
        };
      }
    }

    const liveCaseVer = Number(caseRow.case_version ?? 1);
    if (Number.isInteger(adj.caseVersion) && adj.caseVersion !== liveCaseVer) {
      return { ok: false, code: 'CASE_VERSION_CONFLICT', escalationId, expectedVersion: liveCaseVer, providedVersion: adj.caseVersion };
    }

    const outcome = String(adj.outcome ?? '').trim();
    if (!VALID_ADJUDICATION_OUTCOMES.has(outcome)) {
      return { ok: false, code: 'INVALID_ADJUDICATION_OUTCOME', escalationId, outcome };
    }
    const appliedOpIds = Array.isArray(adj.appliedOpIds) ? adj.appliedOpIds.map(String) : [];

    // Check duplicate op reuse across cases
    for (const opId of appliedOpIds) {
      if (!opsById.has(opId)) return { ok: false, code: 'UNKNOWN_ADJUDICATION_OP', escalationId, opId };
      if (usedOpIds.has(opId)) return { ok: false, code: 'DUPLICATE_ADJUDICATION_OP', escalationId, opId };
      usedOpIds.add(opId);
    }

    let nextStatus = 'resolved';
    let nextCaseVer = liveCaseVer + 1;
    let sixElements = null;
    const appliedVersions = {};

    if (outcome === 'uphold_original') {
      if (appliedOpIds.length > 0) {
        return { ok: false, code: 'UNEXPECTED_OPERATIONS_FOR_UPHOLD', escalationId };
      }
      // F02: User personally upholding original preserves ALL original metadata (including relations, memberships, basis, tags, claims)
      // while ONLY appending userMaintained protection & audit history! Final Learning does NOT add new protection.
      if (isUserRuling) {
        const targetIds = parseJson(caseRow.target_ids_json, []);
        const idsToProtect = targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []);
        for (const tid of idsToProtect) {
          const { row, claims, meta: origMeta, body: origBody } = loadCanonicalEntryForUpdate({
            root, indexDb, id: tid, host, runtimeDir,
          });
          if (!row) continue;
          const prevProv = origMeta.provenance ?? parseJson(row.provenance_json, {});
          const prevUm = prevProv?.userMaintained ?? {};
          const prevHist = Array.isArray(prevUm.history) ? prevUm.history : [];
          const meta = normalizeSingleTrackMeta({
            ...origMeta,
            userMaintained: true,
            previous: row.version,
            baseVersion: row.version,
            provenance: {
              ...prevProv,
              userMaintained: {
                markedBy: prevUm.markedBy ?? 'user_ruling',
                markedAt: prevUm.markedAt ?? nowIso,
                directiveRef: prevUm.directiveRef ?? escalationId,
                originalExpression: prevUm.originalExpression || adj.evidenceSummary || row.title,
                history: [...prevHist, { at: nowIso, actor: 'user', action: 'upheld_ruling', escalationId, prevVersion: row.version }],
              },
            },
          }, { id: tid });
          const rendered = renderCanonicalMarkdown(meta, origBody, { claims });
          snapshotOps.push({ kind: 'verified', id: tid, content: rendered.content });
          appliedVersions[tid] = rendered.version;
        }
      }
    } else if (outcome === 'escalate_to_user') {
      if (appliedOpIds.length > 0) {
        return { ok: false, code: 'UNEXPECTED_OPERATIONS_FOR_ESCALATE', escalationId };
      }
      const sixCheck = validateSixElements(adj.sixElements);
      if (!sixCheck.ok) {
        return { ok: false, code: 'MISSING_SIX_ELEMENTS', escalationId, missing: sixCheck.missing };
      }
      sixElements = adj.sixElements;
      nextStatus = 'awaiting_user';
    } else {
      // 'narrow_conditions' | 'correct_objective' -> MUST supply non-empty appliedOpIds!
      if (appliedOpIds.length === 0) {
        return { ok: false, code: 'ADJUDICATION_MISSING_OPERATIONS', escalationId, outcome };
      }
      const authorizedTargetIds = new Set([
        ...parseJson(caseRow.target_ids_json, []),
        ...(caseRow.id ? [caseRow.id] : []),
      ].filter(Boolean));
      const allowedSet = Array.isArray(adj.allowedTargetIds) && adj.allowedTargetIds.length > 0
        ? new Set([...authorizedTargetIds].filter((x) => adj.allowedTargetIds.includes(x)))
        : authorizedTargetIds;
      const caseSources = parseJson(caseRow.sources_json, []);

      for (const opId of appliedOpIds) {
        const op = opsById.get(opId);
        const tid = String(op.id ?? caseRow.id ?? '').trim();
        if (!tid) return { ok: false, code: 'MISSING_OP_TARGET_ID', escalationId, opId };

        const { row: existingRow, claims: existingClaims } = loadEntryAndClaims(indexDb, tid);

        // Anti-spoofing create: NEVER allow create to overwrite an existing entry (Audit #2)!
        if (op.action === 'create') {
          if (existingRow) {
            return {
              ok: false,
              code: 'CREATE_TARGET_ALREADY_EXISTS',
              escalationId,
              entryId: tid,
              opId,
            };
          }
          expectedAbsentIds.push(tid);
        } else {
          // Hard per-case write-scope enforcement (blocks out-of-pack & cross-case writes!)
          if (!allowedSet.has(tid)) {
            return {
              ok: false,
              code: 'OP_TARGET_OUT_OF_CASE_SCOPE',
              escalationId,
              entryId: tid,
              opId,
              authorizedTargetIds: [...allowedSet],
            };
          }
          if (!existingRow) {
            return { ok: false, code: 'TARGET_NOT_FOUND', escalationId, entryId: tid, opId };
          }
          expectedVersions[tid] = existingRow.version;
          const redLine = validateFinalLearningStructuralRedLines({
            existingRow,
            existingClaims,
            proposedOp: op,
            isUserRuling,
          });
          if (!redLine.ok) {
            return {
              ok: false,
              code: 'PROTECTED_USER_INTENT_VIOLATION',
              escalationId,
              entryId: tid,
              opId,
              violations: redLine.violations,
            };
          }
        }

        // Substantive verified-evidence gate for non-user objective corrections / narrowings (R3):
        // Resolves EVERY cited source against real corpus_records / entries / observation_events, checks version, access & case relevance!
        if (!isUserRuling && (outcome === 'correct_objective' || outcome === 'narrow_conditions')) {
          const evCheck = verifyAdjudicationEvidence({
            op,
            adj,
            caseRow,
            existingRow,
            indexDb,
            stateDb,
            root,
            recipientProfile,
            policy,
            deliveredEvidenceKeys,
            host,
            runtimeDir,
          });
          if (!evCheck.ok) {
            return {
              ok: false,
              code: evCheck.code,
              escalationId,
              entryId: tid,
              opId,
              ...(evCheck.unresolvedRefs ? { unresolvedRefs: evCheck.unresolvedRefs } : {}),
            };
          }
        }

        if (op.action === 'discard') {
          snapshotOps.push({ kind: 'delete_verified', id: tid });
          appliedVersions[tid] = null;
          continue;
        }

        const prevProv = existingRow ? parseJson(existingRow.provenance_json, {}) : {};
        const prevUm = prevProv?.userMaintained ?? null;
        const keepProtected = Boolean(isUserRuling || isUserProtectedEntry(existingRow));
        const nextUm = keepProtected
          ? {
              markedBy: prevUm?.markedBy ?? (isUserRuling ? 'user_ruling' : 'user'),
              markedAt: prevUm?.markedAt ?? nowIso,
              directiveRef: prevUm?.directiveRef ?? escalationId,
              // ALWAYS preserve immutable originalExpression verbatim!
              originalExpression: prevUm?.originalExpression || op.originalExpression || existingRow?.title || tid,
              history: [
                ...(Array.isArray(prevUm?.history) ? prevUm.history : []),
                {
                  at: nowIso,
                  actor: isUserRuling ? 'user' : actor,
                  action: outcome,
                  escalationId,
                  prevVersion: existingRow?.version ?? null,
                },
              ],
            }
          : prevUm;

        const loadedOrig = existingRow
          ? loadCanonicalEntryForUpdate({ root, indexDb, id: tid, version: existingRow.version, host, runtimeDir })
          : { meta: {}, body: '' };
        const origMeta = loadedOrig.meta ?? {};
        const nextClaims = Array.isArray(op.claims)
          ? normalizeClaims(op.claims, existingRow?.verification ?? 'pending')
          : existingClaims;
        const meta = normalizeSingleTrackMeta({
          ...origMeta,
          ...(op.form !== undefined ? { form: op.form } : {}),
          ...(op.type !== undefined ? { type: op.type } : {}),
          ...(op.cognitionKind !== undefined ? { cognitionKind: op.cognitionKind } : {}),
          ...(op.knowledgeKind !== undefined ? { knowledgeKind: op.knowledgeKind } : {}),
          ...(op.ruleKind !== undefined ? { ruleKind: op.ruleKind } : {}),
          ...(op.strength !== undefined ? { strength: op.strength } : {}),
          ...(op.principleScope !== undefined ? { principleScope: op.principleScope } : {}),
          title: op.title ?? origMeta.title ?? existingRow?.title ?? tid,
          purpose: op.purpose ?? origMeta.purpose ?? existingRow?.purpose ?? '',
          ...(op.tags !== undefined ? { tags: op.tags } : {}),
          ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
          ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
          ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
          ...(op.memberships !== undefined ? { memberships: op.memberships } : {}),
          ...(op.relations !== undefined ? { relations: op.relations } : {}),
          ...(op.basis !== undefined ? { basis: op.basis } : {}),
          ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
          ...(op.outcome !== undefined ? { outcome: op.outcome } : {}),
          ...(op.zone !== undefined ? { zone: op.zone } : {}),
          ...(op.track !== undefined ? { track: op.track } : {}),
          ...(op.projectStatus !== undefined ? { projectStatus: op.projectStatus } : {}),
          ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
          ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
          privacy: op.privacy ?? origMeta.privacy ?? existingRow?.privacy ?? 'private',
          ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
          ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
          userMaintained: keepProtected,
          ...(op.selfKind !== undefined ? { selfKind: op.selfKind } : {}),
          ...(op.craftKind !== undefined ? { craftKind: op.craftKind } : {}),
          ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
          ...(op.falsifiedReason !== undefined ? { falsifiedReason: op.falsifiedReason } : {}),
          ...(op.historical !== undefined ? { historical: op.historical } : {}),
          previous: existingRow?.version ?? null,
          baseVersion: existingRow?.version ?? null,
          provenance: {
            ...prevProv,
            ...(op.provenance ?? {}),
            ...(nextUm ? { userMaintained: nextUm } : {}),
            adjudicatedBy: isUserRuling ? 'user' : actor,
            escalationId,
            requestId: reqId,
          },
        }, { id: tid });

        const safety = validateFinalLearningContentSafety(
          op.content ?? loadedOrig.body ?? existingRow?.body ?? '',
          nextClaims,
          tid,
        );
        if (!safety.ok) return { ...safety, escalationId, opId };

        const rendered = renderCanonicalMarkdown(meta, op.content ?? loadedOrig.body ?? existingRow?.body ?? '', { claims: nextClaims });
        snapshotOps.push({ kind: 'verified', id: tid, content: rendered.content });
        snapshotOps.push({ kind: 'delete_candidate', id: tid });
        appliedVersions[tid] = rendered.version;

        if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
          recheckTriggers.push({
            sourceId: tid,
            prevVersion: existingRow?.version ?? null,
            nextVersion: rendered.version,
            affectedClaims: op.invalidatesClaims ?? [],
          });
        }
      }
    }

    const evSig = sha256Canonical({ kind: 'adjudication', escalationId, outcome, nextStatus, nextCaseVer, appliedVersions, sixElements });
    const eventId = computeEventId({ deviceId, feedbackId: escalationId, parentEventIds: [], signature: evSig, observedAt: now });
    companionEvents.push({
      schema: 'ym-ledger-event-v1',
      kind: 'adjudication',
      eventId,
      feedbackId: escalationId,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: escalationId,
      escalationId,
      id: caseRow.id ?? '',
      existingVersion: caseRow.existing_version ?? '',
      status: nextStatus,
      caseVersion: nextCaseVer,
      adjudicationOutcome: outcome,
      adjudicatedBy: isUserRuling ? 'user' : actor,
      resolution: outcome,
      resolutionReason: String(adj.evidenceSummary ?? adj.reason ?? ''),
      resolvedVersion: Object.values(appliedVersions).find(Boolean) ?? null,
      sixElements,
      resolvedAt: nextStatus === 'resolved' ? now : null,
      signature: evSig,
      observedAt: now,
    });

    summaryList.push({
      escalationId,
      outcome,
      status: nextStatus,
      caseVersion: nextCaseVer,
      appliedOpIds,
      appliedVersions,
      ...(sixElements ? { sixElements } : {}),
    });
  }

  // Reject orphan ops not referenced by any adjudication
  for (const opId of opsById.keys()) {
    if (!usedOpIds.has(opId)) {
      return { ok: false, code: 'ORPHAN_ADJUDICATION_OP', opId };
    }
  }

  const receiptId = `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
  let commitResult;
  try {
    commitResult = commitSnapshot({
      root,
      stateDb,
      requestId: reqId,
      taskId,
      txKind: 'final_learning',
      operations: snapshotOps,
      companionEvents,
      expectedVersions,
      expectedAbsentIds,
      payloadHash,
      receiptMeta: { receiptId, runId, taskId, results: summaryList, recheckTriggers },
      host,
      runtimeDir,
      now,
    });
  } catch (err) {
    if (err?.code === 'VERSION_CONFLICT' || err?.code === 'EXPECTED_ABSENT_CONFLICT' || err?.code === 'STALE_TARGET_VERSION') {
      return { ok: false, code: err.code, message: err.message, requestId: reqId };
    }
    throw err;
  }
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });

  // Persist receipt atomically
  if (stateDb) {
    stateDb.prepare(`
      INSERT OR IGNORE INTO learning_receipts (
        receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receiptId, reqId, payloadHash, runId, taskId ?? 'final_learning', commitResult?.commitId ?? null, JSON.stringify(summaryList), now);
  }

  // Trigger §6.6 downstream recheck queues for any premise-breaking adjudications
  const recheckQueues = [];
  for (const rt of recheckTriggers) {
    recheckQueues.push(enqueueDownstreamRecheck(stateDb, indexDb, {
      originCommitId: commitResult?.commitId ?? reqId,
      ...rt,
      now,
    }));
  }

  return {
    ok: true,
    requestId: reqId,
    receiptId,
    commitId: commitResult?.commitId ?? null,
    snapshotId: commitResult?.snapshotId ?? null,
    adjudications: summaryList,
    committed: snapshotOps.filter((o) => o.kind === 'verified').map((o) => o.id),
    recheckQueues,
  };
}

// ===== Unified Final Learning Pack (v0.16 §7.4, T06) =====

const FINAL_PACK_PREFIX = 'final_pack:';

function collectDeliveredKeysForCases(caseRows, indexDb) {
  const keys = new Set();
  for (const cr of caseRows) {
    for (const s of parseJson(cr.sources_json, [])) {
      const ref = normalizeEvidenceRef(s);
      if (!ref) continue;
      const sp = ref.space || 'corpus';
      keys.add(`${sp}:${ref.id}`);
      if (ref.version) keys.add(`${sp}:${ref.id}@${ref.version}`);
    }
    const targetIds = parseJson(cr.target_ids_json, []);
    const allIds = targetIds.length > 0 ? targetIds : (cr.id ? [cr.id] : []);
    for (const tid of allIds) {
      keys.add(`main:${tid}`);
      if (!indexDb) continue;
      const { row } = loadEntryAndClaims(indexDb, tid);
      if (row) {
        if (row.version) keys.add(`main:${tid}@${row.version}`);
        for (const b of parseJson(row.basis_json, [])) {
          const br = normalizeEvidenceRef(b);
          if (!br) continue;
          const bsp = br.space || 'corpus';
          keys.add(`${bsp}:${br.id}`);
          if (br.version) keys.add(`${bsp}:${br.id}@${br.version}`);
        }
      }
      try {
        const obs = indexDb.prepare('SELECT event_id FROM observation_events WHERE id = ?').all(tid);
        for (const o of obs) if (o?.event_id) keys.add(`feedback:${o.event_id}`);
      } catch {}
    }
  }
  return [...keys];
}

const RAW_CONTROL_CHAR_RE = /[\u0008\u000c]/;
const FENCED_CODE_BLOCK_RE = /(```|~~~)[\s\S]*?\1/g;

function validateFinalLearningContentSafety(content, claims = [], entryId = '') {
  const bodyStr = typeof content === 'string' ? content : '';
  if (RAW_CONTROL_CHAR_RE.test(bodyStr)) {
    return {
      ok: false,
      code: 'INVALID_LATEX_OR_CONTROL_CHAR',
      entryId,
      message: '正文包含未转义控制字符（如 \\u0008 / \\u000c），请检查 JSON 内 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等）。',
    };
  }
  const stripped = bodyStr.replace(FENCED_CODE_BLOCK_RE, '');
  const ddMatches = stripped.match(/\$\$/g);
  if (ddMatches && ddMatches.length % 2 !== 0) {
    return {
      ok: false,
      code: 'INVALID_LATEX_OR_CONTROL_CHAR',
      entryId,
      message: `正文包含未闭合的 $$ 块级公式（共 ${ddMatches.length} 个 $$），请确保成对闭合。`,
    };
  }
  for (const c of Array.isArray(claims) ? claims : []) {
    const stmt = typeof c?.statement === 'string' ? c.statement : '';
    if (RAW_CONTROL_CHAR_RE.test(stmt)) {
      return {
        ok: false,
        code: 'INVALID_LATEX_OR_CONTROL_CHAR',
        entryId,
        message: `claim (${c?.claimId ?? ''}) 包含未转义控制字符，请检查 JSON 内 LaTeX 双转义。`,
      };
    }
  }
  return { ok: true };
}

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

function groupCasesBySharedTargets(cases) {
  const n = cases.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const owner = new Map();
  for (let i = 0; i < n; i++) {
    for (const tid of cases[i].targetIds ?? []) {
      if (owner.has(tid)) union(owner.get(tid), i);
      else owner.set(tid, i);
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(cases[i]);
  }
  return [...groups.values()];
}

function markCaseNeedsRematerialize({ root, stateDb, indexDb, caseRow, staleDetails, host, runtimeDir, now }) {
  const deviceId = getDeviceId(host);
  const nextCaseVer = Number(caseRow.case_version ?? 1) + 1;
  const targetIds = parseJson(caseRow.target_ids_json, []);
  const existingVersions = parseJson(caseRow.existing_versions_json, {});
  const evidenceNote = `${caseRow.evidence ?? ''}\n[needs_rematerialize] ${JSON.stringify(staleDetails)}`.trim();
  const sig = sha256Canonical({ kind: 'escalation', escalationId: caseRow.review_id, status: 'needs_rematerialize', nextCaseVer, staleDetails });
  const eventId = computeEventId({ deviceId, feedbackId: caseRow.review_id, parentEventIds: [], signature: sig, observedAt: now });
  commitSnapshot({
    root,
    stateDb,
    requestId: `stale-case:${caseRow.review_id}:v${nextCaseVer}`,
    taskId: `stale:${caseRow.review_id}`,
    txKind: 'final_learning',
    operations: [],
    companionEvents: [{
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId,
      feedbackId: caseRow.review_id,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: caseRow.review_id,
      escalationId: caseRow.review_id,
      id: caseRow.id,
      existingVersion: caseRow.existing_version,
      targetIds: targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []),
      existingVersions,
      escalationKind: caseRow.escalation_kind ?? caseRow.flag_type ?? 'escalation',
      flagType: caseRow.flag_type ?? 'escalation',
      evidence: evidenceNote,
      direction: 'final_learning',
      sources: parseJson(caseRow.sources_json, []),
      proposedOps: parseJson(caseRow.proposed_ops_json, []),
      dependencyImpact: parseJson(caseRow.dependency_impact_json, {}),
      status: 'needs_rematerialize',
      caseVersion: nextCaseVer,
      createdAt: caseRow.created_at ?? now,
      signature: sig,
      observedAt: now,
    }],
    host,
    runtimeDir,
    now,
  });
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
}

// F05: Rematerialize a stale/needs_rematerialize case against current live entry versions and return it to pending_final.
export function rematerializeStaleCase({ root, stateDb, indexDb, escalationId, host = null, runtimeDir = null, now = Date.now() } = {}) {
  const caseRow = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(escalationId);
  if (!caseRow) return { ok: false, code: 'CASE_NOT_FOUND', escalationId };
  const targetIds = parseJson(caseRow.target_ids_json, []);
  const allIds = targetIds.length > 0 ? targetIds : (caseRow.id ? [caseRow.id] : []);
  const freshVersions = {};
  for (const tid of allIds) {
    const { row } = loadEntryAndClaims(indexDb, tid);
    if (row?.version) freshVersions[tid] = row.version;
  }
  const nextCaseVer = Number(caseRow.case_version ?? 1) + 1;
  const deviceId = getDeviceId(host);
  const sig = sha256Canonical({ kind: 'escalation', escalationId, status: 'pending_final', nextCaseVer, freshVersions });
  const eventId = computeEventId({ deviceId, feedbackId: escalationId, parentEventIds: [], signature: sig, observedAt: now });
  commitSnapshot({
    root,
    stateDb,
    requestId: `remat:${escalationId}:v${nextCaseVer}`,
    taskId: `remat:${escalationId}`,
    txKind: 'final_learning',
    operations: [],
    companionEvents: [{
      schema: 'ym-ledger-event-v1',
      kind: 'escalation',
      eventId,
      feedbackId: escalationId,
      parentEventIds: [],
      feedbackRevision: nextCaseVer,
      boundCommitId: null,
      deviceId,
      reviewId: escalationId,
      escalationId,
      id: allIds[0] ?? caseRow.id,
      existingVersion: allIds[0] ? (freshVersions[allIds[0]] ?? caseRow.existing_version) : caseRow.existing_version,
      targetIds: allIds,
      existingVersions: freshVersions,
      escalationKind: caseRow.escalation_kind ?? caseRow.flag_type ?? 'escalation',
      flagType: caseRow.flag_type ?? 'escalation',
      evidence: caseRow.evidence ?? '',
      direction: 'final_learning',
      sources: parseJson(caseRow.sources_json, []),
      proposedOps: parseJson(caseRow.proposed_ops_json, []),
      dependencyImpact: parseJson(caseRow.dependency_impact_json, {}),
      status: 'pending_final',
      caseVersion: nextCaseVer,
      createdAt: caseRow.created_at ?? now,
      signature: sig,
      observedAt: now,
    }],
    host,
    runtimeDir,
    now,
  });
  materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
  return { ok: true, escalationId, status: 'pending_final', caseVersion: nextCaseVer, existingVersions: freshVersions };
}

// F03: Controlled server-side evidence read appended directly to the pack's deliveredEvidenceKeys manifest!
export function recordPackDeliveredEvidence({
  root,
  stateDb,
  indexDb,
  packId,
  items = [],
  recipientProfile = null,
  policy = null,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const mRow = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(`${FINAL_PACK_PREFIX}${packId}`);
  const manifest = parseJson(mRow?.value_json, null);
  if (!manifest) return { ok: false, code: 'PACK_NOT_FOUND', packId };

  const keySet = new Set(Array.isArray(manifest.deliveredEvidenceKeys) ? manifest.deliveredEvidenceKeys : []);
  const results = [];
  for (const rawItem of Array.isArray(items) ? items : []) {
    const ref = normalizeEvidenceRef(rawItem);
    if (!ref) continue;
    const resolved = resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile, policy, host, runtimeDir });
    if (!resolved.ok) {
      results.push({ ok: false, ref: rawItem, reason: resolved.reason });
      continue;
    }
    let content = null;
    if (resolved.space === 'corpus') {
      const info = lookupCorpusInfo(indexDb, stateDb, root, resolved.id);
      content = info?.text ?? '';
    } else if (resolved.space === 'main') {
      const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: resolved.id, version: resolved.version, host, runtimeDir });
      content = loaded.body ?? '';
    } else if (resolved.space === 'feedback' && indexDb) {
      const ev = indexDb.prepare('SELECT evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(resolved.id);
      content = ev?.evidence ?? '';
    }
    keySet.add(`${resolved.space}:${resolved.id}`);
    if (resolved.version) keySet.add(`${resolved.space}:${resolved.id}@${resolved.version}`);
    results.push({ ok: true, space: resolved.space, id: resolved.id, version: resolved.version, key: resolved.key, content });
  }
  const updatedManifest = { ...manifest, deliveredEvidenceKeys: [...keySet], updatedAt: now };
  stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
    .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(updatedManifest), now);
  return { ok: true, packId, results, deliveredCount: results.filter((r) => r.ok).length };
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
      const inputFingerprint = sha256Canonical(atlas.entryVersions);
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
        premiseVersions: atlas.entryVersions,
        premiseAdverseObsHashes: targetAdverseObsHashes,
        targetPremises: {},
        allowedTargetIds: atlas.authorizedIds,
        deliveredEvidenceKeys: atlas.authorizedIds.flatMap((id) => [`main:${id}`, `main:${id}@${atlas.entryVersions[id]}`]),
        cases: [],
        createdAt: now,
      };
      stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(serverManifest), now);

      const authSet = new Set(atlas.authorizedIds);
      const isRestrictedProfile = Boolean(resolvedRecipient);
      const allowPrivateDeleted = !resolvedRecipient || resolvedRecipient?.dataAccess?.allowPrivate !== false;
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

export function settleFinalLearningPack({
  root,
  stateDb,
  indexDb,
  packId,
  requestId = null,
  submission,
  recipientProfile = null,
  policy = null,
  deliveredEvidenceKeys = null,
  allowPartial = false,
  isUserRuling = false,
  host = null,
  runtimeDir = null,
  now = Date.now(),
} = {}) {
  const mRow = stateDb.prepare('SELECT value_json FROM runtime_kv WHERE key = ?').get(`${FINAL_PACK_PREFIX}${packId}`);
  const manifest = parseJson(mRow?.value_json, null);
  if (!manifest) return { ok: false, code: 'PACK_NOT_FOUND', packId };

  const parsed = typeof submission === 'string' ? JSON.parse(submission) : submission;
  const reqId = requestId || `pack-settle:${packId}`;
  const settleRecipient = typeof recipientProfile === 'object' && recipientProfile !== null
    ? recipientProfile
    : (policy?.models?.finalLearning?.dataAccess
        ? { id: manifest.recipientProfileId ?? policy.models.finalLearning.profile ?? 'finalLearning', dataAccess: policy.models.finalLearning.dataAccess }
        : null);

  // F10: Range-task settlement (domain_distillation / cross_period_synthesis / relearn_audit)
  if (manifest.subtask && manifest.subtask !== 'adjudication') {
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'range pack submission must be a JSON object.' };
    }
    if (parsed.operations !== undefined && !Array.isArray(parsed.operations)) {
      return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'operations must be an array.' };
    }
    const payloadHash = sha256Canonical({ subtask: manifest.subtask, submission: parsed });
    const priorRcpt = stateDb?.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(reqId);
    if (priorRcpt) {
      if (priorRcpt.payload_hash !== payloadHash) {
        return { ok: false, code: 'REQUEST_PAYLOAD_CONFLICT', requestId: reqId };
      }
      return { ok: true, idempotentReplay: true, settled: true, packId, receiptId: priorRcpt.receipt_id, commitId: priorRcpt.commit_id, subtask: manifest.subtask };
    }
    const ops = Array.isArray(parsed.operations) ? parsed.operations : [];
    const escalations = Array.isArray(parsed.escalations) ? parsed.escalations : [];
    const outcome = String(parsed.outcome ?? ((ops.length > 0 || escalations.length > 0) ? 'applied' : 'no_change'));
    if (!['applied', 'no_change', 'insufficient_evidence'].includes(outcome)) {
      return { ok: false, code: 'INVALID_RANGE_OUTCOME', outcome };
    }
    if ((outcome === 'no_change' || outcome === 'insufficient_evidence') && (ops.length > 0 || escalations.length > 0)) {
      return {
        ok: false,
        code: 'CONTRADICTORY_RANGE_SUBMISSION',
        message: `Range submission outcome "${outcome}" cannot include non-empty operations (${ops.length}) or escalations (${escalations.length}).`,
        outcome,
        operationCount: ops.length,
      };
    }
    if (outcome === 'applied' && ops.length === 0 && escalations.length === 0) {
      return {
        ok: false,
        code: 'RANGE_APPLIED_WITHOUT_OPERATIONS',
        message: 'Range submission outcome "applied" requires at least one operation or escalation.',
        outcome,
      };
    }
    if (typeof parsed.summary === 'string' && RAW_CONTROL_CHAR_RE.test(parsed.summary)) {
      return {
        ok: false,
        code: 'INVALID_LATEX_OR_CONTROL_CHAR',
        message: 'summary 包含未转义控制字符（如 \\u0008 / \\u000c），请检查 JSON 内 LaTeX 反斜杠双转义（\\\\frac、\\\\beta 等）。',
      };
    }

    const allowedIds = new Set(manifest.allowedTargetIds ?? []);
    const targetVersions = manifest.targetVersions ?? {};
    const targetAdverseObsHashes = manifest.targetAdverseObsHashes ?? {};
    const premiseVersions = manifest.premiseVersions ?? {};
    const premiseAdverseObsHashes = manifest.premiseAdverseObsHashes ?? {};
    const frozenTargetPremises = manifest.targetPremises ?? {};

    const deliveredMainVersions = new Map();
    for (const k of [...(manifest.deliveredEvidenceKeys ?? []), ...(deliveredEvidenceKeys ?? [])]) {
      const m = typeof k === 'string' ? k.match(/^main:([^@]+)@(.+)$/) : null;
      if (m && m[1] && m[2]) deliveredMainVersions.set(m[1], m[2]);
    }
    const creatingIds = new Set(ops.filter((o) => o?.action === 'create').map((o) => String(o?.id ?? '').trim()).filter(Boolean));
    const nowIso = new Date(now).toISOString();

    const validOps = [];
    const blockedOps = [];

    const checkPremisesForOp = ({ tid, op, origMeta = null, existingClaims = [], existingVersion = null }) => {
      const seedMap = new Map();
      for (const fp of Array.isArray(frozenTargetPremises[tid]) ? frozenTargetPremises[tid] : []) {
        recordPremiseSeed(seedMap, fp?.id, fp?.relationType ?? 'depends_on', null, tid);
      }
      const liveSeeds = extractDirectPremiseRefs({
        meta: origMeta,
        claims: existingClaims,
        op,
        indexDb,
        entryId: tid,
        entryVersion: existingVersion,
      });
      for (const [sid, sinfo] of liveSeeds.entries()) {
        recordPremiseSeed(seedMap, sid, sinfo.relationType, sinfo.explicitVersion, tid);
      }
      const expanded = collectTransitivePremises(seedMap, { indexDb, root, host, runtimeDir, excludeId: tid });
      const mergedMap = new Map(expanded.map((p) => [p.id, p]));
      // Also merge frozen transitive premises of any discovered premise (blocks stale premise even if relation was stripped)
      for (const p of [...expanded]) {
        for (const fp of Array.isArray(frozenTargetPremises[p.id]) ? frozenTargetPremises[p.id] : []) {
          if (!fp?.id || fp.id === tid || mergedMap.has(fp.id)) continue;
          mergedMap.set(fp.id, { id: fp.id, relationType: fp.relationType ?? 'depends_on', explicitVersion: null, depth: (p.depth ?? 1) + (fp.depth ?? 1), viaId: p.id });
        }
      }
      const stalePremises = [];
      const opPremiseExpected = {};
      for (const p of mergedMap.values()) {
        const pid = p.id;
        if (!pid || pid === tid || creatingIds.has(pid)) continue;
        const frozenVer = p.explicitVersion ?? targetVersions[pid] ?? premiseVersions[pid] ?? deliveredMainVersions.get(pid) ?? null;
        const { row: liveP } = loadEntryAndClaims(indexDb, pid);
        if (frozenVer) {
          if (!liveP || liveP.version !== frozenVer) {
            stalePremises.push({
              id: pid,
              relationType: p.relationType,
              reason: !liveP ? 'premise_missing_or_archived' : 'premise_version_changed',
              expectedVersion: frozenVer,
              actualVersion: liveP?.version ?? null,
            });
          } else {
            const frozenObs = premiseAdverseObsHashes[pid] ?? targetAdverseObsHashes[pid];
            const liveObs = computeActiveAdverseObsHash(indexDb, pid);
            if (frozenObs !== undefined && liveObs && liveObs !== frozenObs) {
              stalePremises.push({
                id: pid,
                relationType: p.relationType,
                reason: 'premise_revoked_or_refuted',
                expectedVersion: frozenVer,
                actualVersion: liveP.version,
              });
            } else {
              opPremiseExpected[pid] = frozenVer;
            }
          }
        } else if (!liveP) {
          stalePremises.push({
            id: pid,
            relationType: p.relationType,
            reason: 'premise_not_found',
            expectedVersion: null,
            actualVersion: null,
          });
        } else {
          opPremiseExpected[pid] = liveP.version;
        }
      }
      return { stalePremises, opPremiseExpected };
    };

    const aliasUpdates = {};
    const batchDiscardIds = new Set(
      ops
        .filter((o) => o?.action === 'discard' || o?.action === 'merge_into')
        .map((o) => String(o?.action === 'merge_into' ? (o?.sourceId || o?.id || '') : (o?.id || '')).trim())
        .filter(Boolean),
    );
    const companionEvents = [];
    const redirectedIds = new Set();

    const verifyAndLoadRangeRefs = (rawRefs = [], entryId = '') => {
      const normalized = (Array.isArray(rawRefs) ? rawRefs : []).map(normalizeEvidenceRef).filter(Boolean);
      const unresolvedRefs = [];
      const resolvedRefs = [];
      const backingTexts = [];
      for (const ref of normalized) {
        const res = resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile: settleRecipient, policy, host, runtimeDir });
        if (!res.ok) {
          unresolvedRefs.push(res);
          continue;
        }
        resolvedRefs.push(res);
        if (res.space === 'corpus') {
          const info = lookupCorpusInfo(indexDb, stateDb, root, res.id);
          if (info?.text) backingTexts.push(info.text);
        } else if (res.space === 'main') {
          const loadedRef = loadCanonicalEntryForUpdate({ root, indexDb, id: res.id, version: res.version, host, runtimeDir });
          if (loadedRef.body) backingTexts.push(`${loadedRef.meta?.title ?? ''}\n${loadedRef.body}`);
        } else if (res.space === 'feedback' && indexDb) {
          try {
            const ev = indexDb.prepare('SELECT evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(res.id);
            if (ev?.evidence) backingTexts.push(String(ev.evidence));
          } catch {}
        }
      }
      if (unresolvedRefs.length > 0) {
        return { ok: false, code: 'UNVERIFIED_RANGE_EVIDENCE', entryId, unresolvedRefs };
      }
      return { ok: true, resolvedRefs, backingTexts };
    };

    let cachedSessionReadBackingTexts = null;
    const getSessionReadBackingTexts = () => {
      if (cachedSessionReadBackingTexts !== null) return cachedSessionReadBackingTexts;
      const out = [];
      const seen = new Set();
      for (const k of (Array.isArray(deliveredEvidenceKeys) ? deliveredEvidenceKeys : (deliveredEvidenceKeys instanceof Set ? [...deliveredEvidenceKeys] : []))) {
        if (out.length >= 20) break;
        const m = typeof k === 'string' ? k.match(/^(main|corpus):([^@]+)(?:@(.+))?$/) : null;
        if (!m) continue;
        const [, sp, rid, ver] = m;
        const dk = `${sp}:${rid}`;
        if (seen.has(dk)) continue;
        seen.add(dk);
        try {
          if (sp === 'main') {
            const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: rid, version: ver || undefined, host, runtimeDir });
            if (loaded?.body) out.push(`${loaded.meta?.title ?? ''}\n${loaded.body}`);
          } else if (sp === 'corpus') {
            const info = lookupCorpusInfo(indexDb, stateDb, root, rid);
            if (info?.text) out.push(info.text);
          }
        } catch {}
      }
      cachedSessionReadBackingTexts = out;
      return out;
    };

    const loadSilentBasisTexts = (rawRefs = []) => {
      const out = [];
      const seen = new Set();
      for (const raw of (Array.isArray(rawRefs) ? rawRefs : [])) {
        if (out.length >= 12) break;
        const ref = normalizeEvidenceRef(raw);
        if (!ref) continue;
        const dk = `${ref.space || 'corpus'}:${ref.id}`;
        if (seen.has(dk)) continue;
        seen.add(dk);
        try {
          const sp = ref.space || 'corpus';
          if (sp === 'corpus') {
            const info = lookupCorpusInfo(indexDb, stateDb, root, ref.id);
            if (info?.text) out.push(info.text);
          } else if (sp === 'main') {
            const loaded = loadCanonicalEntryForUpdate({ root, indexDb, id: ref.id, version: ref.version || undefined, host, runtimeDir });
            if (loaded?.body) out.push(`${loaded.meta?.title ?? ''}\n${loaded.body}`);
          } else if (sp === 'feedback' && indexDb) {
            const ev = indexDb.prepare('SELECT evidence FROM observation_events WHERE event_id = ? LIMIT 1').get(ref.id);
            if (ev?.evidence) out.push(String(ev.evidence));
          }
        } catch {}
      }
      return out;
    };

    const verifyRangeMutationQuantitativeFacts = ({
      nextBody,
      origBody,
      extraSourceTexts = [],
      parameters = {},
      existingBasis = [],
      explicitRefs = [],
      entryId = '',
    }) => {
      let explicitBacking = [];
      if (Array.isArray(explicitRefs) && explicitRefs.length > 0) {
        const refCheck = verifyAndLoadRangeRefs(explicitRefs, entryId);
        if (!refCheck.ok) return refCheck;
        explicitBacking = refCheck.backingTexts;
      }
      if (String(nextBody ?? '').trim() === String(origBody ?? '').trim()) {
        return { ok: true };
      }
      const hasExplicitBacking = explicitBacking.length > 0;
      const primarySources = hasExplicitBacking
        ? [...explicitBacking, ...loadSilentBasisTexts(existingBasis), ...getSessionReadBackingTexts()]
        : [String(origBody ?? ''), ...extraSourceTexts.filter(Boolean).map(String), ...loadSilentBasisTexts(existingBasis), ...getSessionReadBackingTexts()];
      const preservedSources = hasExplicitBacking
        ? [String(origBody ?? ''), ...extraSourceTexts.filter(Boolean).map(String)].filter((s) => s.trim().length > 0)
        : [];
      const sourceTexts = primarySources.filter((s) => s.trim().length > 0);
      if (sourceTexts.length === 0 && preservedSources.length === 0) return { ok: true };
      const fv = verifyQuantitativeFacts({
        proposedContent: nextBody,
        proposedParameters: parameters ?? {},
        sourceTexts,
        preservedSourceTexts: preservedSources,
      });
      if (fv.status === 'contradicted') {
        return { ok: false, code: 'FACT_CONTRADICTION', entryId, contradictions: fv.contradictions, message: '修订内容与引用依据存在定量事实矛盾。' };
      }
      if (fv.status === 'insufficient_evidence') {
        const realUnbacked = (fv.missingEvidence ?? []).filter((m) => (
          m.kind === 'unbacked_measurement' && !/^-?[1-9]\/[2-9]$/.test(String(m.value ?? '').trim())
        ));
        if (realUnbacked.length > 0) {
          return { ok: false, code: 'FACT_INSUFFICIENT_EVIDENCE', entryId, missingEvidence: realUnbacked, message: '修订内容包含已有正文与已读依据中未出现的定量测量值。' };
        }
      }
      return { ok: true };
    };

    const sanitizeMergedSourceBody = (rawBody) => {
      const lines = String(rawBody ?? '').trim().split('\n');
      if (lines.length > 0 && /^#\s+/.test(lines[0])) {
        lines.shift();
        while (lines.length > 0 && !lines[0].trim()) lines.shift();
      }
      let inFence = false;
      const out = lines.map((line) => {
        if (/^(```|~~~)/.test(line.trim())) {
          inFence = !inFence;
          return line;
        }
        if (!inFence && /^##\s+/.test(line)) {
          return `#${line}`;
        }
        return line;
      });
      return out.join('\n').trim();
    };

    const countNonWs = (s) => Array.from(String(s ?? '').replace(/\s+/g, '')).length;
    const enforceRangeAntiDestruction = (origBodyText, nextBodyText, opObj, entryId) => {
      const removedHeadings = Array.isArray(opObj.removedHeadings) ? [...opObj.removedHeadings] : [];
      if (opObj.action === 'patch_revise' && Array.isArray(opObj.patchOps)) {
        for (const po of opObj.patchOps) {
          if (po?.op === 'delete_section' && po?.confirmDelete === true && po?.heading) {
            removedHeadings.push(po.heading);
          }
        }
      }
      const oldCp = countNonWs(origBodyText);
      const newCp = countNonWs(nextBodyText);
      if (oldCp >= 400 && newCp < Math.floor(oldCp * 0.35)) {
        return {
          ok: false,
          code: 'SHRINKAGE_GUARD_TRIGGERED',
          entryId,
          oldLength: oldCp,
          newLength: newCp,
          message: `正文严重缩水（${oldCp} -> ${newCp} 非空白字符，超过 65% 硬上限），已拦截。`,
        };
      }
      const allowShrinkage = Boolean(opObj.allowShrink && String(opObj.shrinkReason || '').trim().length >= 6);
      const guardRes = evaluateAntiDestructionGuards(origBodyText, nextBodyText, {
        maxShrinkRatio: 0.25,
        removedHeadings,
        allowShrinkage,
      });
      if (!guardRes.ok) return { ...guardRes, entryId };
      return { ok: true };
    };

    for (const op of ops) {
      if (op?.action === 'merge_into') {
        const sourceId = String(op.sourceId || op.id || '').trim();
        const targetId = String(op.targetId || '').trim();
        if (!sourceId || !targetId || sourceId === targetId) {
          return { ok: false, code: 'MISSING_OP_TARGET_ID', message: 'merge_into 需要不同的 sourceId 和 targetId。' };
        }
        if (!allowedIds.has(sourceId) || !allowedIds.has(targetId)) {
          return { ok: false, code: 'OP_TARGET_OUT_OF_SCOPE', entryId: !allowedIds.has(sourceId) ? sourceId : targetId };
        }
        const srcLoaded = loadCanonicalEntryForUpdate({ root, indexDb, id: sourceId, version: targetVersions[sourceId], host, runtimeDir });
        const tgtLoaded = loadCanonicalEntryForUpdate({ root, indexDb, id: targetId, version: targetVersions[targetId], host, runtimeDir });
        if (!srcLoaded.row || !tgtLoaded.row) {
          return { ok: false, code: 'TARGET_NOT_FOUND', entryId: !srcLoaded.row ? sourceId : targetId };
        }
        if (!isUserRuling && isUserProtectedEntry(tgtLoaded.row)) {
          return {
            ok: false,
            code: 'PROTECTED_USER_INTENT_VIOLATION',
            entryId: targetId,
            message: '禁止通过 merge_into 直接修改 user_maintained 受保护目标条目；请通过 escalations[] 移交裁决。',
          };
        }
        if (srcLoaded.row.form === 'cognition' || isUserProtectedEntry(srcLoaded.row)) {
          return { ok: false, code: 'CANNOT_MERGE_PROTECTED_SOURCE', entryId: sourceId, message: '禁止合并 cognition 或受保护源条目。' };
        }
        const srcRed = validateFinalLearningStructuralRedLines({
          existingRow: srcLoaded.row,
          existingClaims: srcLoaded.claims,
          proposedOp: { ...op, action: 'merge_into', _mergeRole: 'source' },
          isUserRuling,
          isRangeTask: true,
        });
        if (!srcRed.ok) {
          return { ok: false, code: 'CANNOT_MERGE_PROTECTED_SOURCE', entryId: sourceId, violations: srcRed.violations };
        }
        const tgtRed = validateFinalLearningStructuralRedLines({
          existingRow: tgtLoaded.row,
          existingClaims: tgtLoaded.claims,
          proposedOp: { ...op, action: 'revise', _mergeRole: 'target' },
          isUserRuling,
          isRangeTask: true,
        });
        if (!tgtRed.ok) {
          return { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: targetId, violations: tgtRed.violations };
        }
        if (
          (op.expectedSourceVersion && String(op.expectedSourceVersion) !== srcLoaded.row.version)
          || (op.expectedTargetVersion && String(op.expectedTargetVersion) !== tgtLoaded.row.version)
          || (targetVersions[sourceId] && srcLoaded.row.version !== targetVersions[sourceId])
          || (targetVersions[targetId] && tgtLoaded.row.version !== targetVersions[targetId])
        ) {
          blockedOps.push({ entryId: targetId, code: 'STALE_TARGET_VERSION', sourceId });
          continue;
        }
        const srcTitle = String(srcLoaded.meta?.title ?? '').trim();
        let nextTargetBody;
        let mergeHasExplicitRewrite = false;
        if (Array.isArray(op.patchOps) && op.patchOps.length > 0) {
          const pr = applyMarkdownPatchOps(tgtLoaded.body, op.patchOps);
          if (!pr.ok) return { ok: false, code: 'PATCH_REVISE_FAILED', entryId: targetId, message: pr.error };
          nextTargetBody = pr.body;
          mergeHasExplicitRewrite = true;
        } else if (typeof op.content === 'string' && op.content.trim()) {
          nextTargetBody = op.content;
          mergeHasExplicitRewrite = true;
        } else {
          const cleanedSrc = sanitizeMergedSourceBody(srcLoaded.body);
          const srcHeading = srcTitle && srcTitle !== sourceId ? `${srcTitle}（${sourceId}）` : sourceId;
          nextTargetBody = `${String(tgtLoaded.body ?? '').trim()}\n\n## 合并来源：${srcHeading}\n${cleanedSrc}`.trim();
        }
        const guardM = enforceRangeAntiDestruction(tgtLoaded.body, nextTargetBody, { ...op, action: Array.isArray(op.patchOps) ? 'patch_revise' : 'revise' }, targetId);
        if (!guardM.ok) return guardM;

        const tgtClaims = Array.isArray(tgtLoaded.claims) ? tgtLoaded.claims : [];
        const srcClaims = Array.isArray(srcLoaded.claims) ? srcLoaded.claims : [];
        const mergedClaimsMap = new Map();
        for (const c of [...tgtClaims, ...srcClaims]) {
          const key = c?.claimId || sha256Canonical(c?.statement ?? '');
          if (!mergedClaimsMap.has(key)) mergedClaimsMap.set(key, c);
        }
        const nextTargetClaims = Array.isArray(op.claims)
          ? normalizeClaims(op.claims, tgtLoaded.row.verification ?? 'pending')
          : [...mergedClaimsMap.values()];
        const safetyM = validateFinalLearningContentSafety(nextTargetBody, nextTargetClaims, targetId);
        if (!safetyM.ok) return safetyM;

        if (mergeHasExplicitRewrite) {
          const mergeExplicitRefs = [
            ...(Array.isArray(op.basis) ? op.basis : []),
            ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : []),
          ];
          const mergeFactCheck = verifyRangeMutationQuantitativeFacts({
            nextBody: nextTargetBody,
            origBody: tgtLoaded.body,
            extraSourceTexts: [srcLoaded.body],
            parameters: op.parameters ?? tgtLoaded.meta?.parameters ?? {},
            existingBasis: [
              ...(Array.isArray(tgtLoaded.meta?.basis) ? tgtLoaded.meta.basis : []),
              ...(Array.isArray(srcLoaded.meta?.basis) ? srcLoaded.meta.basis : []),
            ],
            explicitRefs: mergeExplicitRefs,
            entryId: targetId,
          });
          if (!mergeFactCheck.ok) return mergeFactCheck;
        }

        const unionByJson = (a, b) => {
          const seen = new Set();
          const out = [];
          for (const it of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
            const k = sha256Canonical(it);
            if (!seen.has(k)) { seen.add(k); out.push(it); }
          }
          return out;
        };
        const mergedBasis = unionByJson(tgtLoaded.meta?.basis, srcLoaded.meta?.basis);
        const mergedTags = unionByJson(tgtLoaded.meta?.tags, srcLoaded.meta?.tags);
        const inheritedAliases = [srcTitle, sourceId].filter((x) => x && x !== tgtLoaded.meta?.title && x !== targetId);
        const mergedAliases = unionByJson(unionByJson(tgtLoaded.meta?.aliases, srcLoaded.meta?.aliases), inheritedAliases);
        const mergedRelations = unionByJson(
          [...(Array.isArray(tgtLoaded.meta?.relations) ? tgtLoaded.meta.relations : []), { type: 'supersedes', target: sourceId, reason: op.reason || 'merged duplicate' }],
          (Array.isArray(srcLoaded.meta?.relations) ? srcLoaded.meta.relations : []).filter((r) => r?.target && r.type !== 'belongs_to' && r.target !== targetId && r.target !== sourceId),
        );
        const mergedFromList = [...new Set([...(Array.isArray(tgtLoaded.meta?.provenance?.mergedFrom) ? tgtLoaded.meta.provenance.mergedFrom : []), sourceId])];
        const tgtMeta = normalizeSingleTrackMeta({
          ...tgtLoaded.meta,
          tags: mergedTags,
          aliases: mergedAliases,
          basis: mergedBasis,
          relations: mergedRelations,
          ...(op.title !== undefined ? { title: op.title } : {}),
          ...(op.purpose !== undefined ? { purpose: op.purpose } : {}),
          ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
          previous: tgtLoaded.row.version,
          baseVersion: tgtLoaded.row.version,
          provenance: { ...(tgtLoaded.meta?.provenance ?? {}), lastRefinedBy: manifest.subtask, mergedFrom: mergedFromList, requestId: reqId, refinedAt: nowIso },
        }, { id: targetId });
        const renderedTgt = renderCanonicalMarkdown(tgtMeta, nextTargetBody, { claims: nextTargetClaims });
        let srcSidecarAliases = [];
        try {
          srcSidecarAliases = readRetrievalAliases(root, { host, runtimeDir }).entries?.[sourceId] ?? [];
        } catch {}
        const inheritedSearchAliases = [
          ...srcSidecarAliases,
          ...(srcTitle && srcTitle !== tgtLoaded.meta?.title ? [srcTitle] : []),
          ...(Array.isArray(op.searchAliases) ? op.searchAliases : []),
        ].filter(Boolean);
        if (inheritedSearchAliases.length > 0) {
          aliasUpdates[targetId] = [...(aliasUpdates[targetId] ?? []), ...inheritedSearchAliases];
        }
        validOps.push({
          tid: targetId,
          snapshotOp: { kind: 'verified', id: targetId, content: renderedTgt.content },
          expectedVersions: { [targetId]: tgtLoaded.row.version, [sourceId]: srcLoaded.row.version },
          absentId: null,
          recheckTrigger: null,
        });
        validOps.push({
          tid: sourceId,
          snapshotOp: { kind: 'delete_verified', id: sourceId },
          expectedVersions: { [sourceId]: srcLoaded.row.version },
          absentId: null,
          recheckTrigger: null,
        });

        // Vault-wide reference redirect: rewrite memberships/basis/relations pointing to sourceId -> targetId
        const allActive = indexDb.prepare(
          "SELECT id, version, memberships_json, basis_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'",
        ).all();
        const edgeRefs = indexDb.prepare("SELECT DISTINCT from_id FROM graph_edges WHERE space = 'main' AND to_id = ?").all(sourceId).map((r) => r.from_id);
        const refCandidateIds = new Set(edgeRefs);
        for (const r of allActive) {
          const mems = parseJson(r.memberships_json, []);
          const bs = parseJson(r.basis_json, []);
          if (mems.some((m) => String(m?.id ?? m ?? '') === sourceId) || bs.some((b) => (b?.space || 'main') === 'main' && b?.id === sourceId)) {
            refCandidateIds.add(r.id);
          }
        }
        for (const refId of refCandidateIds) {
          if (!refId || refId === sourceId || refId === targetId || batchDiscardIds.has(refId) || redirectedIds.has(refId)) continue;
          const refLoaded = loadCanonicalEntryForUpdate({ root, indexDb, id: refId, host, runtimeDir });
          if (!refLoaded.row) continue;
          const rwMems = (Array.isArray(refLoaded.meta?.memberships) ? refLoaded.meta.memberships : []).map((m) =>
            String(m?.id ?? m ?? '') === sourceId ? (typeof m === 'object' ? { ...m, id: targetId } : targetId) : m,
          );
          const rwBasis = (Array.isArray(refLoaded.meta?.basis) ? refLoaded.meta.basis : []).map((b) =>
            b && (b.space || 'main') === 'main' && b.id === sourceId ? { ...b, id: targetId, version: renderedTgt.version } : b,
          );
          const rwRels = (Array.isArray(refLoaded.meta?.relations) ? refLoaded.meta.relations : [])
            .map((rel) => (rel && rel.target === sourceId ? { ...rel, target: targetId } : rel))
            .filter((rel) => rel && rel.target !== refId);
          const dedupRels = unionByJson(rwRels, []);
          const refMeta = normalizeSingleTrackMeta({
            ...refLoaded.meta,
            memberships: unionByJson(rwMems, []),
            basis: unionByJson(rwBasis, []),
            relations: dedupRels,
            previous: refLoaded.row.version,
            baseVersion: refLoaded.row.version,
            provenance: { ...(refLoaded.meta?.provenance ?? {}), redirectedFrom: sourceId, redirectedTo: targetId, requestId: reqId, refinedAt: nowIso },
          }, { id: refId });
          const refRendered = renderCanonicalMarkdown(refMeta, refLoaded.body, { claims: refLoaded.claims });
          redirectedIds.add(refId);
          validOps.push({
            tid: refId,
            snapshotOp: { kind: 'verified', id: refId, content: refRendered.content },
            expectedVersions: { [refId]: refLoaded.row.version },
            absentId: null,
            recheckTrigger: null,
          });
        }
        continue;
      }

      const tid = String(op?.id ?? '').trim();
      if (!tid) return { ok: false, code: 'MISSING_OP_TARGET_ID' };
      if (op.action === 'create') {
        const { row: existCheck } = loadEntryAndClaims(indexDb, tid);
        if (existCheck) return { ok: false, code: 'CREATE_TARGET_ALREADY_EXISTS', entryId: tid };
        const { stalePremises, opPremiseExpected } = checkPremisesForOp({ tid, op });
        if (stalePremises.length > 0) {
          blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
          continue;
        }
        const nextClaims = Array.isArray(op.claims) ? normalizeClaims(op.claims, 'pending') : [];
        const createBody = op.content ?? '';
        const safety = validateFinalLearningContentSafety(createBody, nextClaims, tid);
        if (!safety.ok) return safety;

        // P0-3: Verify basis & claim evidenceRefs exist AND run quantitative fact verification on create!
        const allCreateRefs = [
          ...(Array.isArray(op.basis) ? op.basis : []),
          ...nextClaims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])),
        ];
        const allowUnbackedIdea = Boolean(op.allowUnbackedIdea === true && op.zone === 'idea');
        if (allCreateRefs.length === 0 && !allowUnbackedIdea) {
          return { ok: false, code: 'CREATE_MISSING_BASIS', entryId: tid, message: '范围任务 create 必须提供至少一条真实存在的 basis 或 evidenceRefs。' };
        }
        const refCheck = verifyAndLoadRangeRefs(allCreateRefs, tid);
        if (!refCheck.ok) return refCheck;
        if (refCheck.backingTexts.length > 0) {
          const fv = verifyQuantitativeFacts({
            proposedContent: createBody,
            proposedParameters: op.parameters ?? {},
            sourceTexts: refCheck.backingTexts,
          });
          if (fv.status === 'contradicted') {
            return { ok: false, code: 'FACT_CONTRADICTION', entryId: tid, contradictions: fv.contradictions, message: '新建内容与引用依据存在定量事实矛盾。' };
          }
          if (fv.status === 'insufficient_evidence' && (fv.missingEvidence ?? []).some((m) => m.kind === 'unbacked_measurement')) {
            return { ok: false, code: 'FACT_INSUFFICIENT_EVIDENCE', entryId: tid, missingEvidence: fv.missingEvidence, message: '新建内容包含引用依据中未出现的定量测量值。' };
          }
        }

        const meta = normalizeSingleTrackMeta({
          form: op.form ?? 'memory',
          type: op.type ?? op.memType ?? 'knowledge',
          zone: op.zone ?? 'knowledge',
          ...(op.cognitionKind !== undefined ? { cognitionKind: op.cognitionKind } : {}),
          knowledgeKind: op.knowledgeKind ?? 'concept',
          title: op.title ?? tid,
          purpose: op.purpose ?? '',
          ...(op.tags !== undefined ? { tags: op.tags } : {}),
          ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
          ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
          ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
          ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
          ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
          ...(op.track !== undefined ? { track: op.track } : {}),
          ...(op.projectStatus !== undefined ? { projectStatus: op.projectStatus } : {}),
          ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
          ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
          ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
          ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
          memberships: op.memberships ?? [],
          relations: op.relations ?? [],
          basis: op.basis ?? [],
          privacy: op.privacy ?? 'private',
          provenance: { createdBy: manifest.subtask, requestId: reqId, createdAt: nowIso },
        }, { id: tid });
        const rendered = renderCanonicalMarkdown(meta, createBody, { claims: nextClaims });
        if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
          aliasUpdates[tid] = [...(aliasUpdates[tid] ?? []), ...op.searchAliases];
        }
        validOps.push({
          tid,
          snapshotOp: { kind: 'verified', id: tid, content: rendered.content },
          expectedVersions: opPremiseExpected,
          absentId: tid,
          recheckTrigger: null,
        });
        continue;
      }

      if (!allowedIds.has(tid)) return { ok: false, code: 'OP_TARGET_OUT_OF_SCOPE', entryId: tid };
      const { row: existingRow, claims: existingClaims, meta: origMeta, body: origBody } = loadCanonicalEntryForUpdate({
        root, indexDb, id: tid, version: targetVersions[tid], host, runtimeDir,
      });
      if (!existingRow) return { ok: false, code: 'TARGET_NOT_FOUND', entryId: tid };
      if (op.expectedVersion && String(op.expectedVersion) !== existingRow.version) {
        blockedOps.push({
          entryId: tid,
          code: 'STALE_TARGET_VERSION',
          expectedVersion: String(op.expectedVersion),
          actualVersion: existingRow.version,
        });
        continue;
      }
      if (targetVersions[tid] && existingRow.version !== targetVersions[tid]) {
        blockedOps.push({
          entryId: tid,
          code: 'STALE_TARGET_VERSION',
          expectedVersion: targetVersions[tid],
          actualVersion: existingRow.version,
        });
        continue;
      }
      if (targetAdverseObsHashes[tid] !== undefined) {
        const liveTargetObs = computeActiveAdverseObsHash(indexDb, tid);
        if (liveTargetObs && liveTargetObs !== targetAdverseObsHashes[tid]) {
          blockedOps.push({
            entryId: tid,
            code: 'STALE_TARGET_VERSION',
            reason: 'target_revoked_or_refuted',
            expectedVersion: targetVersions[tid] ?? existingRow.version,
            actualVersion: existingRow.version,
          });
          continue;
        }
      }
      const redLine = validateFinalLearningStructuralRedLines({ existingRow, existingClaims, proposedOp: op, isUserRuling, isRangeTask: true });
      if (!redLine.ok) {
        return { ok: false, code: 'PROTECTED_USER_INTENT_VIOLATION', entryId: tid, violations: redLine.violations };
      }
      const { stalePremises, opPremiseExpected } = checkPremisesForOp({
        tid,
        op,
        origMeta,
        existingClaims,
        existingVersion: existingRow.version,
      });
      if (stalePremises.length > 0) {
        blockedOps.push({ entryId: tid, code: 'STALE_PREMISE_VERSION', stalePremises });
        continue;
      }

      const opExpectedVersions = { ...opPremiseExpected, [tid]: existingRow.version };
      if (op.action === 'discard') {
        if (existingRow.form === 'cognition') {
          return { ok: false, code: 'COGNITION_DISCARD_FORBIDDEN', entryId: tid, message: '禁止直接 discard core/domain/project 认知卡。' };
        }
        const orphanGuard = checkOrphanedBasisOnDiscard(indexDb, tid, { batchDiscardIds });
        if (orphanGuard.blocked) {
          return {
            ok: false,
            code: 'ORPHANED_BASIS_ON_DISCARD',
            entryId: tid,
            dependents: orphanGuard.dependents,
            message: '存在存活依赖引用，禁止直接 discard；请改用 merge_into 合并并重定向引用。',
          };
        }
        validOps.push({
          tid,
          snapshotOp: { kind: 'delete_verified', id: tid },
          expectedVersions: opExpectedVersions,
          absentId: null,
          recheckTrigger: null,
        });
        continue;
      }

      if (op.action === 'link_relations') {
        const resolveRelTarget = (r) => String(r?.target ?? r?.targetId ?? r?.relationTarget ?? r?.id ?? '').trim();
        const existingRels = Array.isArray(origMeta.relations) ? origMeta.relations : [];
        const rmList = Array.isArray(op.removeRelations) ? op.removeRelations : [];
        const addList = Array.isArray(op.addRelations) ? op.addRelations : [];
        if (rmList.length === 0 && addList.length === 0) {
          return { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'link_relations 必须提供非空 addRelations 或 removeRelations。' };
        }
        const rmKeySet = new Set();
        for (const rm of rmList) {
          const rType = String(rm?.type ?? '').trim();
          const tgt = resolveRelTarget(rm);
          if (!rType || !tgt) {
            return { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'removeRelations 每项必须包含非空 type 与 target。' };
          }
          rmKeySet.add(`${rType}|${tgt}`);
        }
        let nextRels = existingRels.filter((r) => !rmKeySet.has(`${r?.type ?? ''}|${resolveRelTarget(r)}`));
        const removedCount = existingRels.length - nextRels.length;
        const seenKey = new Set(nextRels.map((r) => `${r?.type ?? ''}|${resolveRelTarget(r)}`));
        let addedCount = 0;
        for (const nr of addList) {
          const tgt = resolveRelTarget(nr);
          const rType = String(nr?.type ?? 'related_to').trim();
          if (!tgt) {
            return { ok: false, code: 'INVALID_RELATION_PAYLOAD', entryId: tid, message: 'addRelations 每项必须包含非空 target。' };
          }
          const existsTarget = creatingIds.has(tgt) || Boolean(loadEntryAndClaims(indexDb, tgt).row);
          if (!existsTarget) {
            return { ok: false, code: 'RELATION_TARGET_NOT_FOUND', entryId: tid, target: tgt, message: `relation target "${tgt}" 不存在。` };
          }
          const k = `${rType}|${tgt}`;
          if (!seenKey.has(k)) {
            seenKey.add(k);
            nextRels.push({ type: rType, target: tgt, ...(nr?.reason ? { reason: nr.reason } : {}) });
            addedCount += 1;
          }
        }
        if (removedCount === 0 && addedCount === 0) {
          return {
            ok: false,
            code: 'EMPTY_RELATION_OP',
            entryId: tid,
            message: 'link_relations 未产生任何实际关系变更（待删边不存在或待增边已存在），请核对后重试。',
          };
        }
        const meta = normalizeSingleTrackMeta({
          ...origMeta,
          relations: nextRels,
          previous: existingRow.version,
          baseVersion: existingRow.version,
          provenance: { ...(origMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
        }, { id: tid });
        const rendered = renderCanonicalMarkdown(meta, origBody, { claims: existingClaims });
        validOps.push({
          tid,
          snapshotOp: { kind: 'verified', id: tid, content: rendered.content },
          expectedVersions: opExpectedVersions,
          absentId: null,
          recheckTrigger: null,
        });
        continue;
      }

      // eventAt monotonic lock (P0-1)
      if (op.eventAt !== undefined && origMeta.eventAt && op.eventAt) {
        const oldD = String(origMeta.eventAt).slice(0, 10);
        const newD = String(op.eventAt).slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(oldD) && /^\d{4}-\d{2}-\d{2}$/.test(newD) && newD < oldD && op.allowEventAtRewind !== true) {
          return {
            ok: false,
            code: 'EVENT_AT_REWIND_BLOCKED',
            entryId: tid,
            oldEventAt: oldD,
            newEventAt: newD,
            message: `禁止将 eventAt 从 ${oldD} 回退到 ${newD}。`,
          };
        }
      }

      // Silent claims wipe guard (P0-1)
      if (existingClaims.length > 0 && Array.isArray(op.claims) && op.claims.length === 0 && !op.allowClearClaims) {
        return {
          ok: false,
          code: 'SILENT_CLAIMS_WIPE_BLOCKED',
          entryId: tid,
          message: '禁止在未显式声明 allowClearClaims 时静默清空原有 claims[]。',
        };
      }

      let nextBody = op.action === 'patch_meta' ? origBody : (op.content ?? origBody);
      if (op.action === 'patch_revise') {
        const patchOps = Array.isArray(op.patchOps) ? op.patchOps : (Array.isArray(op.patches) ? op.patches : null);
        if (!patchOps || patchOps.length === 0) {
          return { ok: false, code: 'PATCH_REVISE_FAILED', entryId: tid, message: 'patch_revise 必须提供非空 patchOps 数组。' };
        }
        const patchRes = applyMarkdownPatchOps(origBody, patchOps);
        if (!patchRes.ok) {
          return { ok: false, code: 'PATCH_REVISE_FAILED', entryId: tid, message: patchRes.error || 'patch_revise failed', details: patchRes };
        }
        nextBody = patchRes.body;
      }
      const nextClaims = Array.isArray(op.claims) ? normalizeClaims(op.claims, existingRow.verification ?? 'pending') : existingClaims;
      const safety = validateFinalLearningContentSafety(nextBody, nextClaims, tid);
      if (!safety.ok) return safety;
      if (op.action === 'revise' || op.action === 'patch_revise') {
        const guardRes = enforceRangeAntiDestruction(origBody, nextBody, op, tid);
        if (!guardRes.ok) return guardRes;
      }

      const meta = normalizeSingleTrackMeta({
        ...origMeta,
        ...(op.title !== undefined ? { title: op.title } : {}),
        ...(op.purpose !== undefined ? { purpose: op.purpose } : {}),
        ...(op.tags !== undefined ? { tags: op.tags } : {}),
        ...(op.aliases !== undefined ? { aliases: op.aliases } : {}),
        ...(op.applicability !== undefined ? { applicability: op.applicability } : {}),
        ...(op.parameters !== undefined ? { parameters: op.parameters } : {}),
        ...(op.memberships !== undefined ? { memberships: op.memberships } : {}),
        ...(op.relations !== undefined ? { relations: op.relations } : {}),
        ...(op.basis !== undefined ? { basis: op.basis } : {}),
        ...(op.openQuestions !== undefined ? { openQuestions: op.openQuestions } : {}),
        ...(op.knowledgeKind !== undefined ? { knowledgeKind: op.knowledgeKind } : {}),
        ...(op.eventAt !== undefined ? { eventAt: op.eventAt } : {}),
        ...(op.timelineModule !== undefined ? { timelineModule: op.timelineModule } : {}),
        ...(op.track !== undefined ? { track: op.track } : {}),
        ...(op.ideaStatus !== undefined ? { ideaStatus: op.ideaStatus } : {}),
        ...(op.falsifiedReason !== undefined ? { falsifiedReason: op.falsifiedReason } : {}),
        ...(op.currentStage !== undefined ? { currentStage: op.currentStage } : {}),
        ...(op.nextStep !== undefined ? { nextStep: op.nextStep } : {}),
        previous: existingRow.version,
        baseVersion: existingRow.version,
        provenance: { ...(origMeta.provenance ?? {}), lastRefinedBy: manifest.subtask, requestId: reqId, refinedAt: nowIso },
      }, { id: tid });
      const consistency = verifyRevisionStructuredConsistency({
        oldBody: origBody,
        newBody: nextBody,
        oldParameters: origMeta.parameters ?? {},
        proposedParameters: meta.parameters ?? {},
        parametersExplicitlyProvided: op.parameters !== undefined,
        oldClaims: existingClaims,
        proposedClaims: nextClaims,
        claimsExplicitlyProvided: Array.isArray(op.claims),
      });
      if (Array.isArray(consistency?.conflicts) && consistency.conflicts.length > 0) {
        return {
          ok: false,
          code: 'REVISION_STRUCTURED_INCONSISTENCY',
          entryId: tid,
          conflicts: consistency.conflicts,
          message: '正文修改后与 parameters/claims 存在数值不一致，请同步更新。',
        };
      }
      // P0-3: Verify evidence refs & quantitative facts on revise/patch_revise (even when basis is omitted!)
      const explicitUpdateRefs = [
        ...(Array.isArray(op.basis) ? op.basis : []),
        ...(Array.isArray(op.evidenceRefs) ? op.evidenceRefs : []),
        ...(Array.isArray(op.claims) ? op.claims.flatMap((c) => (Array.isArray(c?.evidenceRefs) ? c.evidenceRefs : [])) : []),
      ];
      if (op.action !== 'patch_meta') {
        const updateFactCheck = verifyRangeMutationQuantitativeFacts({
          nextBody,
          origBody,
          parameters: op.parameters ?? origMeta.parameters ?? {},
          existingBasis: Array.isArray(origMeta.basis) ? origMeta.basis : [],
          explicitRefs: explicitUpdateRefs,
          entryId: tid,
        });
        if (!updateFactCheck.ok) return updateFactCheck;
      } else if (explicitUpdateRefs.length > 0) {
        const refCheck = verifyAndLoadRangeRefs(explicitUpdateRefs, tid);
        if (!refCheck.ok) return refCheck;
      }
      const rendered = renderCanonicalMarkdown(meta, nextBody, { claims: nextClaims });
      if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
        aliasUpdates[tid] = [...(aliasUpdates[tid] ?? []), ...op.searchAliases];
      }
      const recheckTrigger = (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0))
        ? { sourceId: tid, prevVersion: existingRow.version, nextVersion: rendered.version, affectedClaims: op.invalidatesClaims ?? [] }
        : null;
      validOps.push({
        tid,
        snapshotOp: { kind: 'verified', id: tid, content: rendered.content },
        expectedVersions: opExpectedVersions,
        absentId: null,
        recheckTrigger,
      });
    }

    if (blockedOps.length > 0 && (!allowPartial || validOps.length === 0)) {
      const first = blockedOps[0];
      return {
        ok: false,
        code: first.code,
        entryId: first.entryId,
        ...(first.stalePremises ? { stalePremises: first.stalePremises } : {}),
        ...(first.expectedVersion !== undefined ? { expectedVersion: first.expectedVersion } : {}),
        ...(first.actualVersion !== undefined ? { actualVersion: first.actualVersion } : {}),
        ...(first.reason ? { reason: first.reason } : {}),
        blockedOps,
        eligibleIndependentIds: validOps.map((v) => v.tid),
      };
    }

    // Range-task escalations[] -> companion review_cases(status='pending_final')
    const deviceIdForEsc = getDeviceId(host);
    for (let ei = 0; ei < escalations.length; ei++) {
      const esc = escalations[ei];
      const tIds = Array.isArray(esc?.targetIds) ? esc.targetIds.filter(Boolean) : (esc?.id ? [esc.id] : []);
      if (tIds.length === 0) continue;
      const escId = `esc-fl-${sha256Canonical([reqId, ei, tIds]).slice(0, 14)}`;
      const existingVers = {};
      for (const etid of tIds) {
        const erow = loadEntryAndClaims(indexDb, etid).row;
        if (erow?.version) existingVers[etid] = erow.version;
      }
      const escSig = sha256Canonical({ kind: 'escalation', escId, tIds, evidence: esc.evidence ?? '' });
      const evId = computeEventId({ deviceId: deviceIdForEsc, feedbackId: escId, parentEventIds: [], signature: escSig, observedAt: now });
      companionEvents.push({
        schema: 'ym-ledger-event-v1',
        kind: 'escalation',
        eventId: evId,
        feedbackId: escId,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId: deviceIdForEsc,
        reviewId: escId,
        escalationId: escId,
        id: tIds[0],
        existingVersion: existingVers[tIds[0]] ?? null,
        targetIds: tIds,
        existingVersions: existingVers,
        escalationKind: esc.escalationKind || 'user_maintained_challenge',
        flagType: esc.escalationKind || 'user_maintained_challenge',
        evidence: String(esc.evidence || parsed.summary || 'range task escalation'),
        direction: 'final_learning',
        sources: Array.isArray(esc.sources) ? esc.sources : [],
        proposedOps: Array.isArray(esc.proposedOps) ? esc.proposedOps : [],
        dependencyImpact: {},
        status: 'pending_final',
        caseVersion: 1,
        createdAt: now,
        signature: escSig,
        observedAt: now,
      });
    }

    const snapshotOps = validOps.map((v) => v.snapshotOp);
    const expectedVersions = {};
    for (const v of validOps) Object.assign(expectedVersions, v.expectedVersions);
    const expectedAbsentIds = validOps.map((v) => v.absentId).filter(Boolean);
    const recheckTriggers = validOps.map((v) => v.recheckTrigger).filter(Boolean);

    let commitResult = null;
    if (snapshotOps.length > 0 || companionEvents.length > 0) {
      try {
        commitResult = commitSnapshot({
          root, stateDb, requestId: reqId, taskId: manifest.taskId ?? `pack:${packId}`, txKind: manifest.subtask,
          operations: snapshotOps, companionEvents, expectedVersions, expectedAbsentIds, payloadHash, host, runtimeDir, now,
        });
      } catch (err) {
        if (err?.code === 'SNAPSHOT_CONFLICT' || err?.code === 'VERSION_CONFLICT' || err?.code === 'EXPECTED_ABSENT_CONFLICT') {
          return { ok: false, code: err.code, message: err.message, conflictingIds: err.conflictingIds ?? [] };
        }
        throw err;
      }
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir, now });
      if (Object.keys(aliasUpdates).length > 0) {
        try {
          batchUpsertAliases(root, stateDb, aliasUpdates, { now, host, runtimeDir });
          refreshAliasIndex(root, stateDb, indexDb, { host, runtimeDir, now });
        } catch {}
      }
    }
    const isPartial = Boolean(allowPartial && blockedOps.length > 0);
    const finalOutcome = isPartial ? 'partial' : outcome;
    const finalStatus = isPartial ? 'partial' : 'settled';
    const committedIds = snapshotOps.map((o) => o.id);
    const receiptId = `rcpt-fl-${sha256Canonical([reqId, payloadHash]).slice(0, 16)}`;
    stateDb.prepare(`
      INSERT OR IGNORE INTO learning_receipts (receipt_id, request_id, payload_hash, run_id, task_id, commit_id, results_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receiptId, reqId, payloadHash, manifest.runId ?? null, manifest.taskId ?? `pack:${packId}`, commitResult?.commitId ?? null, JSON.stringify({ subtask: manifest.subtask, outcome: finalOutcome, summary: parsed.summary ?? '', committed: committedIds, escalationsCreated: companionEvents.length, ...(blockedOps.length ? { blockedOps } : {}) }), now);

    for (const rt of recheckTriggers) {
      try { enqueueDownstreamRecheck(stateDb, indexDb, { originCommitId: commitResult?.commitId ?? reqId, ...rt, now }); } catch {}
    }
    // P0-5: NEVER advance scope fingerprint when pack was truncated!
    if (!isPartial && manifest.subtask === 'vault_atlas_synthesis') {
      try {
        saveFinalLearningBaseline(stateDb, { entryVersions: collectActiveEntryVersionsMap(indexDb), now });
      } catch {}
    } else if (!isPartial && !manifest.truncated && (manifest.subtask === 'domain_distillation' || manifest.subtask === 'cross_period_synthesis') && (manifest.inputFingerprint || committedIds.length > 0)) {
      try {
        const fpScope = manifest.scope?.domain || manifest.scope?.project || 'global';
        const fpEpoch = DISTILLATION_SCHEMA_VERSION;
        const nextFp = committedIds.length > 0
          ? computeDistillationFingerprint(indexDb, { scope: fpScope, subtask: manifest.subtask, policyEpoch: fpEpoch })
          : manifest.inputFingerprint;
        const scopedVers = {};
        if (fpScope !== 'global') {
          const allAct = indexDb.prepare("SELECT id, version, knowledge_kind, memberships_json, tags_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'").all();
          for (const e of allAct) {
            if (entryMatchesFinalScope(e, { scope: fpScope, subtask: manifest.subtask })) {
              scopedVers[e.id] = String(e.version ?? '');
            }
          }
        }
        saveDistillationFingerprint(stateDb, {
          scope: fpScope,
          subtask: manifest.subtask,
          fingerprint: nextFp,
          ...(Object.keys(scopedVers).length > 0 ? { entryVersions: scopedVers } : {}),
          now,
        });
      } catch {}
    }
    if (!isPartial && manifest.subtask === 'relearn_audit') {
      const auditedRunId = manifest.runId || manifest.scope?.runId || null;
      if (auditedRunId) {
        try {
          stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
            .run(`relearn_audited:${auditedRunId}`, JSON.stringify({ runId: auditedRunId, packId, outcome: finalOutcome, receiptId, auditedAt: now }), now);
        } catch {}
      }
    }
    const updatedManifest = { ...manifest, status: finalStatus, settledAt: isPartial ? null : now, receiptId, commitId: commitResult?.commitId ?? null, outcome: finalOutcome, ...(blockedOps.length ? { blockedOps } : {}) };
    stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(updatedManifest), now);
    const layout = resolveLayout(root, { host, runtimeDir });
    const packPath = path.join(layout.runtimeDir, 'plans', `final-pack-${packId}.json`);
    const existingPack = readJsonSafe(packPath, null);
    if (existingPack) {
      writeJsonAtomic(packPath, { ...existingPack, status: finalStatus, ...(isPartial ? {} : { settledAt: new Date(now).toISOString() }), receiptId, commitId: commitResult?.commitId ?? null, outcome: finalOutcome, ...(blockedOps.length ? { blockedOps } : {}) });
    }
    return {
      ok: true,
      settled: !isPartial,
      ...(isPartial ? { partial: true, blockedOps } : {}),
      packId,
      subtask: manifest.subtask,
      outcome: finalOutcome,
      receiptId,
      commitId: commitResult?.commitId ?? null,
      committed: committedIds,
    };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.adjudications)) {
    return { ok: false, code: 'INVALID_PACK_SUBMISSION', message: 'submission must contain adjudications[] and operations[].' };
  }
  const operations = Array.isArray(parsed.operations) ? parsed.operations : [];

  // Re-verify dataAccess before settling when recipientProfile (or policy dataAccess) is provided
  if (settleRecipient) {
    const mats = [];
    for (const c of manifest.cases) {
      const cr = indexDb?.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(c.escalationId);
      if (cr) {
        mats.push(...collectFinalLearningCaseMaterials(cr, { indexDb, stateDb, root, policy, host, runtimeDir }));
      } else {
        for (const tid of c.targetIds) {
          const { row, claims } = loadEntryAndClaims(indexDb, tid);
          mats.push({
            id: tid,
            privacyFloor: classifyLocalPrivacyFloor({
              text: row ? `${row.title}\n${row.body ?? ''}\n${JSON.stringify(claims ?? [])}` : '',
              privacy: row?.privacy ?? 'private',
              policy,
            }),
          });
        }
      }
    }
    if (mats.length > 0) {
      assertProfileDataAccess(settleRecipient, mats, { recipient: 'final_learning_pack', policy });
    }
  }

  // Bind manifest's frozen caseVersion, existingVersions & allowedTargetIds (prevents spoofing & out-of-scope edits!)
  const manifestCaseMap = new Map(manifest.cases.map((c) => [c.escalationId, c]));
  const seenEscIds = new Set();
  const boundAdjudications = [];
  for (const adj of parsed.adjudications) {
    const escId = adj?.escalationId;
    const mc = manifestCaseMap.get(escId);
    if (!mc) {
      return { ok: false, code: 'CASE_NOT_IN_PACK_MANIFEST', escalationId: escId, packId };
    }
    if (seenEscIds.has(escId)) {
      return { ok: false, code: 'DUPLICATE_CASE_ADJUDICATION', escalationId: escId, packId };
    }
    seenEscIds.add(escId);
    boundAdjudications.push({
      ...adj,
      caseVersion: mc.caseVersion,
      existingVersions: mc.existingVersions,
      allowedTargetIds: mc.targetIds,
    });
  }

  // F04: Every case in the pack manifest MUST receive exactly one adjudication (unless allowPartial=true)!
  const missingCaseIds = manifest.cases.map((c) => c.escalationId).filter((id) => !seenEscIds.has(id));
  if (missingCaseIds.length > 0 && !allowPartial) {
    return {
      ok: false,
      code: 'INCOMPLETE_PACK_ADJUDICATIONS',
      packId,
      missingCaseIds,
      expectedCaseCount: manifest.cases.length,
      receivedCaseCount: seenEscIds.size,
    };
  }

  // F03: ALWAYS pass server-tracked deliveredEvidenceKeys (union with any live tool-loop reads) — manual & auto share one gate!
  const mergedDeliveredKeys = new Set([
    ...(Array.isArray(manifest.deliveredEvidenceKeys) ? manifest.deliveredEvidenceKeys : []),
    ...(deliveredEvidenceKeys instanceof Set || Array.isArray(deliveredEvidenceKeys) ? deliveredEvidenceKeys : []),
  ]);

  let res;
  const staleGroups = [];
  if (boundAdjudications.length > 1) {
    // F05: Group multi-case packs by shared targetIds so a stale independent group NEVER blocks unrelated valid cases!
    const adjById = new Map(boundAdjudications.map((a) => [a.escalationId, a]));
    const opsById = new Map(operations.map((o, i) => [String(o?.opId || `op-${i}`), o]));
    const caseGroups = groupCasesBySharedTargets(boundAdjudications.map((a) => ({ escalationId: a.escalationId, targetIds: a.allowedTargetIds ?? [] })));
    const settledAdjs = [];
    const committedIds = [];
    const recheckQueues = [];
    let lastReceiptId = null;
    let lastCommitId = null;
    let replayHit = false;
    for (let gIdx = 0; gIdx < caseGroups.length; gIdx++) {
      const gCases = caseGroups[gIdx];
      const gAdjs = gCases.map((c) => adjById.get(c.escalationId));
      const gOpIds = new Set(gAdjs.flatMap((a) => (Array.isArray(a.appliedOpIds) ? a.appliedOpIds.map(String) : [])));
      const gOps = [...gOpIds].map((id) => opsById.get(id)).filter(Boolean);
      const gReqId = caseGroups.length === 1 ? reqId : `${reqId}:g${gIdx}`;
      const gRes = adjudicateCases({
        root, stateDb, indexDb, requestId: gReqId, runId: manifest.runId ?? null, taskId: manifest.taskId ?? `pack:${packId}`,
        adjudications: gAdjs, operations: gOps, actor: 'final_learning_pack', isUserRuling,
        recipientProfile: settleRecipient, policy, deliveredEvidenceKeys: mergedDeliveredKeys, host, runtimeDir, now,
      });
      if (gRes.ok) {
        settledAdjs.push(...(gRes.adjudications ?? []));
        committedIds.push(...(gRes.committed ?? []));
        recheckQueues.push(...(gRes.recheckQueues ?? []));
        lastReceiptId = gRes.receiptId ?? lastReceiptId;
        lastCommitId = gRes.commitId ?? lastCommitId;
        if (gRes.idempotentReplay) replayHit = true;
      } else if (gRes.code === 'STALE_TARGET_VERSION') {
        for (const a of gAdjs) {
          const cr = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(a.escalationId);
          if (cr) {
            try { markCaseNeedsRematerialize({ root, stateDb, indexDb, caseRow: cr, staleDetails: [{ entryId: gRes.entryId, expectedVersion: gRes.expectedVersion, actualVersion: gRes.actualVersion }], host, runtimeDir, now }); } catch {}
          }
          staleGroups.push({ escalationId: a.escalationId, code: gRes.code, entryId: gRes.entryId });
        }
      } else {
        // Security/scope/red-line/evidence errors MUST immediately fail the call (only STALE_TARGET_VERSION is isolated across groups!)
        return gRes;
      }
    }
    if (settledAdjs.length === 0) {
      return { ok: false, code: 'STALE_TARGET_VERSION', staleCases: staleGroups, packId };
    }
    res = {
      ok: true,
      idempotentReplay: replayHit,
      requestId: reqId,
      receiptId: lastReceiptId,
      commitId: lastCommitId,
      adjudications: settledAdjs,
      committed: committedIds,
      recheckQueues,
    };
  } else {
    res = adjudicateCases({
      root,
      stateDb,
      indexDb,
      requestId: reqId,
      runId: manifest.runId ?? null,
      taskId: manifest.taskId ?? `pack:${packId}`,
      adjudications: boundAdjudications,
      operations,
      actor: 'final_learning_pack',
      isUserRuling,
      recipientProfile: settleRecipient,
      policy,
      deliveredEvidenceKeys: mergedDeliveredKeys,
      host,
      runtimeDir,
      now,
    });
  }

  if (!res.ok) return res;

  const isPartial = missingCaseIds.length > 0 || staleGroups.length > 0;
  const nextPackStatus = isPartial ? 'partial' : 'settled';

  // R5 + F04 + F05: Finalize server manifest & on-disk pack JSON accurately ('settled' vs 'partial')
  if (manifest.status !== nextPackStatus || !manifest.receiptId) {
    const updatedManifest = {
      ...manifest,
      status: nextPackStatus,
      settledAt: manifest.settledAt ?? now,
      receiptId: res.receiptId ?? manifest.receiptId ?? null,
      commitId: res.commitId ?? manifest.commitId ?? null,
      ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
      ...(staleGroups.length > 0 ? { staleCases: [...(manifest.staleCases ?? []), ...staleGroups] } : {}),
    };
    stateDb.prepare('INSERT OR REPLACE INTO runtime_kv(key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(`${FINAL_PACK_PREFIX}${packId}`, JSON.stringify(updatedManifest), now);
  }
  const layout = resolveLayout(root, { host, runtimeDir });
  const packPath = path.join(layout.runtimeDir, 'plans', `final-pack-${packId}.json`);
  const existingPack = readJsonSafe(packPath, null);
  if (existingPack && existingPack.status !== nextPackStatus) {
    writeJsonAtomic(packPath, {
      ...existingPack,
      status: nextPackStatus,
      settledAt: existingPack.settledAt ?? new Date(now).toISOString(),
      receiptId: res.receiptId ?? existingPack.receiptId ?? null,
      commitId: res.commitId ?? existingPack.commitId ?? null,
      ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
      ...(staleGroups.length > 0 ? { staleCases: [...(existingPack.staleCases ?? []), ...staleGroups] } : {}),
    });
  }

  return {
    ...res,
    settled: !isPartial,
    partial: isPartial,
    status: nextPackStatus,
    ...(missingCaseIds.length > 0 ? { pendingCaseIds: missingCaseIds } : {}),
    ...(staleGroups.length > 0 ? { staleCases: staleGroups } : {}),
    packId,
  };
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
