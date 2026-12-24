import path from 'node:path';
import { resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { readTextUtf8 } from '../../core/fs-atomic.mjs';
import { parseFrontmatterDocument } from '../../domain/markdown.mjs';
import { readImmutableArchiveBlob } from '../../domain/snapshot-committer.mjs';
import { isUserProtectedEntry } from '../../domain/types.mjs';
import { normalizeEvidenceRef, parseJson, PREMISE_REL_TYPES, stableJson } from './constants.mjs';

export function computeActiveAdverseObsHash(indexDb, entryId) {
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

export function recordPremiseSeed(map, id, relationType, explicitVersion = null, excludeId = null) {
  const pid = typeof id === 'string' ? id.trim() : '';
  if (!pid || pid === excludeId) return;
  const existing = map.get(pid);
  if (!existing) {
    map.set(pid, { relationType, explicitVersion: explicitVersion || null });
  } else if (!existing.explicitVersion && explicitVersion) {
    existing.explicitVersion = explicitVersion;
  }
}

export function extractDirectPremiseRefs({ meta = null, claims = [], op = null, indexDb = null, entryId = null, entryVersion = null } = {}) {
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

export function collectTransitivePremises(startSeeds, { indexDb = null, root = null, host = null, runtimeDir = null, maxDepth = 5, excludeId = null } = {}) {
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

export function pruneStaleBelongsToRelations(relations, memberships, activeProjectSet = new Set()) {
  if (!Array.isArray(relations) || relations.length === 0) return [];
  const memIdSet = new Set(
    (Array.isArray(memberships) ? memberships : [])
      .map((m) => String(m?.id ?? m ?? '').trim())
      .filter(Boolean),
  );
  return relations.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    if (r.type !== 'belongs_to') return true;
    const tgt = String(r.target ?? r.targetId ?? '').trim();
    if (!tgt) return false;
    if (memIdSet.has(tgt)) return true;
    if (tgt.startsWith('domain-') || activeProjectSet.has(tgt.toLowerCase())) {
      return false;
    }
    return true;
  });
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
  if (op.memberships !== undefined || op.claims !== undefined || op.tags !== undefined || op.aliases !== undefined || op.applicability !== undefined || op.parameters !== undefined || op.userMaintained !== undefined || op.relations !== undefined || op.basis !== undefined || op.eventAt !== undefined || op.zone !== undefined || op.type !== undefined || op.memType !== undefined || op.ruleKind !== undefined || op.craftKind !== undefined || op.outcome !== undefined) return false;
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

export function loadEntryAndClaims(indexDb, entryId) {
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
export function loadCanonicalEntryForUpdate({ root, indexDb, id, version = null, host = null, runtimeDir = null }) {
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
