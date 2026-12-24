import { isUserProtectedEntry } from '../../domain/types.mjs';
import { FINAL_OR_STAGE2_TX_KINDS, isProjectDynamicSurfaceOnlyRevise, parseJson } from './helpers.mjs';

// Dual Escalation Thresholds & Read/Write Dependency Grouping (v0.16 §6.2, T05, T13)
// Threshold 1: user_maintained_challenge (mutating or superseding a user-protected entry; read-only citations NEVER trigger)
// Threshold 2: major_modification (explicit flag OR breaking premise with strong dependents; NEVER triggered purely by citation count!)
export function evaluateDualEscalationThresholds({
  indexDb = null,
  operations = [],
  existingRowsById = new Map(),
  txKind = 'formal_learning',
  writeSpace = 'main',
} = {}) {
  const ops = Array.isArray(operations) ? operations : [];
  if (
    writeSpace !== 'main' ||
    FINAL_OR_STAGE2_TX_KINDS.has(txKind) ||
    txKind === 'remember' ||
    txKind === 'remember_direct' ||
    ops.length === 0
  ) {
    return { ok: true, independentOps: ops, escalationGroups: [] };
  }

  const findStrongDependents = (entryId) => {
    if (!indexDb || !entryId) return [];
    const deps = new Set();
    try {
      const edges = indexDb.prepare(`
        SELECT from_id FROM graph_edges
        WHERE space = 'main' AND to_id = ? AND rel_type IN ('depends_on', 'supported_by', 'extends')
      `).all(entryId);
      for (const e of edges) {
        if (e.from_id && e.from_id !== entryId) deps.add(e.from_id);
      }
    } catch {}
    try {
      const rows = indexDb.prepare(`
        SELECT id, basis_json FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      `).all();
      for (const r of rows) {
        if (r.id === entryId) continue;
        const basis = parseJson(r.basis_json, []);
        if (Array.isArray(basis) && basis.some((b) => (b?.space || 'main') === 'main' && b?.id === entryId)) {
          deps.add(r.id);
        }
      }
    } catch {}
    return [...deps].sort();
  };

  // Pre-evaluate per-op escalation triggers
  const triggerByIdx = new Map();
  const idByIdx = new Map();
  const tempRefToIdx = new Map();

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || op.action === 'alias_backfill' || op.action === 'reinforce' || op.action === 'stage_draft') continue;
    if (op.action === 'discard' && !op.targetRef && !op.id && (op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))) continue;
    const entryId = op.id ?? existingRowsById.get(i)?.id ?? null;
    if (entryId) idByIdx.set(i, entryId);
    if (op.tempRef) tempRefToIdx.set(String(op.tempRef), i);
    if (op.opId) tempRefToIdx.set(String(op.opId), i);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || op.action === 'alias_backfill' || op.action === 'reinforce' || op.action === 'stage_draft') continue;
    if (op.action === 'discard' && !op.targetRef && !op.id && (op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))) continue;
    const entryId = idByIdx.get(i);
    const existingRow = existingRowsById.get(i) ?? (entryId && indexDb
      ? indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(entryId)
      : null);

    const reasons = [];
    const targetIds = new Set();
    let strongDependents = [];

    // Threshold 1: user_maintained_challenge
    if (
      existingRow &&
      isUserProtectedEntry(existingRow) &&
      (op.action === 'revise' || op.action === 'patch_revise' || op.action === 'discard') &&
      !isProjectDynamicSurfaceOnlyRevise(op, existingRow)
    ) {
      reasons.push('user_maintained_challenge');
      targetIds.add(existingRow.id);
    }
    if (Array.isArray(op.relations) && indexDb) {
      for (const rel of op.relations) {
        if (rel?.type !== 'supersedes' && rel?.type !== 'contradicts') continue;
        const tId = rel.target ?? rel.targetId;
        if (!tId) continue;
        const tRow = indexDb.prepare("SELECT id, user_maintained FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(tId);
        if (tRow && isUserProtectedEntry(tRow)) {
          if (!reasons.includes('user_maintained_challenge')) reasons.push('user_maintained_challenge');
          targetIds.add(tRow.id);
        }
      }
    }

    // Threshold 2: major_modification (NEVER purely by citation count!)
    const isBreakingSignal = Boolean(
      op.breaksPremise ||
      op.reversesConclusion ||
      (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0) ||
      op.action === 'discard',
    );
    const isExplicitMajor = Boolean(op.majorModification === true || op.changesCoreDirection === true);

    if (entryId && existingRow && (isExplicitMajor || isBreakingSignal)) {
      strongDependents = findStrongDependents(entryId);
      // Reject unilateral "no major impact" waiver when breaking >= 1 strong dependent without impactAnalysis!
      if (op.majorModification === false && isBreakingSignal && strongDependents.length >= 1 && !String(op.impactAnalysis ?? '').trim()) {
        return {
          ok: false,
          code: 'IMPACT_ANALYSIS_REQUIRED',
          index: i,
          id: entryId,
          dependents: strongDependents,
          message: `operations[${i}] (${entryId}) 声明 majorModification=false，但破坏了强依赖对象 [${strongDependents.join(', ')}]；必须提供 impactAnalysis 或移交最终学习。`,
        };
      }
      if (isExplicitMajor || (isBreakingSignal && strongDependents.length >= 1)) {
        reasons.push('major_modification');
        targetIds.add(entryId);
      }
    }

    if (reasons.length > 0) {
      triggerByIdx.set(i, { reasons, targetIds: [...targetIds], strongDependents });
    }
  }

  if (triggerByIdx.size === 0) {
    return { ok: true, independentOps: ops, escalationGroups: [] };
  }

  // Union-Find connected components across read/write dependencies & shared supersede targets!
  const parent = ops.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const supersedeOwners = new Map();
  const opByEntryId = new Map();
  for (let i = 0; i < ops.length; i++) {
    const eid = idByIdx.get(i);
    if (eid) opByEntryId.set(eid, i);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op) continue;
    const refs = [
      ...(Array.isArray(op.dependsOnOpIds) ? op.dependsOnOpIds : []),
      ...(Array.isArray(op.memberships) ? op.memberships.map((m) => m?.ref ?? m?.id ?? m) : []),
      ...(Array.isArray(op.relations) ? op.relations.map((r) => r?.targetRef ?? r?.target ?? r?.targetId) : []),
      ...(Array.isArray(op.basis) ? op.basis.filter((b) => (b?.space || 'main') === 'main').map((b) => b?.id) : []),
    ].filter(Boolean);

    for (const r of refs) {
      const key = String(r);
      if (tempRefToIdx.has(key)) union(i, tempRefToIdx.get(key));
      else if (opByEntryId.has(key)) union(i, opByEntryId.get(key));
    }
    if (Array.isArray(op.relations)) {
      for (const rel of op.relations) {
        if (rel?.type === 'supersedes' && (rel.target || rel.targetId)) {
          const tId = String(rel.target ?? rel.targetId);
          if (supersedeOwners.has(tId)) union(i, supersedeOwners.get(tId));
          else supersedeOwners.set(tId, i);
        }
      }
    }
  }

  const comps = new Map();
  for (let i = 0; i < ops.length; i++) {
    const root = find(i);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(i);
  }

  const independentOps = [];
  const escalationGroups = [];
  for (const idxs of comps.values()) {
    const triggered = idxs.filter((idx) => triggerByIdx.has(idx));
    if (triggered.length === 0) {
      for (const idx of idxs) independentOps.push(ops[idx]);
      continue;
    }
    const reasonSet = new Set();
    const targetIdSet = new Set();
    const depSet = new Set();
    const sourceIdSet = new Set();
    const groupOps = [];
    for (const idx of idxs) {
      const op = ops[idx];
      groupOps.push(op);
      const tId = idByIdx.get(idx);
      if (tId) targetIdSet.add(tId);
      for (const s of op?.sourceIds ?? []) sourceIdSet.add(s);
      const trig = triggerByIdx.get(idx);
      if (trig) {
        for (const r of trig.reasons) reasonSet.add(r);
        for (const ti of trig.targetIds) targetIdSet.add(ti);
        for (const d of trig.strongDependents) depSet.add(d);
      }
    }
    const reasons = [...reasonSet];
    escalationGroups.push({
      escalationKind: reasons.includes('user_maintained_challenge') ? 'user_maintained_challenge' : reasons[0],
      reasons,
      targetIds: [...targetIdSet],
      sourceIds: [...sourceIdSet],
      strongDependents: [...depSet],
      proposedOps: groupOps,
      impactSummary: `Auto-escalated (${reasons.join('+')}) affecting [${[...targetIdSet].join(', ')}]${depSet.size ? `; strong dependents: [${[...depSet].join(', ')}]` : ''}.`,
    });
  }

  return { ok: true, independentOps, escalationGroups };
}
