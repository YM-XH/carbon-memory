// Rule 8 (Spec §4.3.8):
// 1. orphanedBasis discard guard: reject discard if ANY surviving active entry references target via basis/memberships/relations!
// 2. Connected dependency subgraph cascade downgrade: if node A in a batch downgrades to 'candidate',
//    EVERY node B in the same batch that depends on A (via basis / memberships / relations / tempRef) MUST cascade to 'candidate'!

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function checkOrphanedBasisOnDiscard(indexDb, targetId, { batchDiscardIds = new Set() } = {}) {
  const rows = indexDb
    .prepare("SELECT id, version, publication, memberships_json, basis_json FROM entries WHERE space = 'main' AND lifecycle = 'active'")
    .all();
  const edges = indexDb
    .prepare("SELECT from_id, rel_type FROM graph_edges WHERE space = 'main' AND to_id = ?")
    .all(targetId);

  const dependents = [];
  for (const r of rows) {
    if (r.id === targetId || batchDiscardIds.has(r.id)) continue;
    const mems = parseJson(r.memberships_json, []);
    const basis = parseJson(r.basis_json, []);
    if (mems.some((m) => (m.id ?? m) === targetId)) {
      dependents.push({ id: r.id, kind: 'membership' });
    }
    if (basis.some((b) => b.space === 'main' && b.id === targetId)) {
      dependents.push({ id: r.id, kind: 'basis' });
    }
  }
  for (const e of edges) {
    if (e.from_id === targetId || batchDiscardIds.has(e.from_id) || e.rel_type === 'supersedes') continue;
    if (!dependents.some((d) => d.id === e.from_id && d.kind === `relation:${e.rel_type}`)) {
      dependents.push({ id: e.from_id, kind: `relation:${e.rel_type}` });
    }
  }

  return {
    blocked: dependents.length > 0,
    dependents,
  };
}

// Cascade candidate downgrade across connected dependency closure in a batch (Spec §4.3.8)
// batchNodes: [{ key, id, tempRef?, targetPublication: 'published'|'candidate', dependsOn: string[], holdReasons: string[] }]
export function applyDependencyClosureDowngrade(batchNodes) {
  const byIdentifier = new Map();
  for (const node of batchNodes) {
    if (node.id) byIdentifier.set(node.id, node);
    if (node.tempRef) byIdentifier.set(node.tempRef, node);
    byIdentifier.set(node.key, node);
  }

  let changed = true;
  const cascaded = [];
  while (changed) {
    changed = false;
    for (const node of batchNodes) {
      if (node.targetPublication !== 'published') continue;
      for (const depRef of node.dependsOn ?? []) {
        const depNode = byIdentifier.get(depRef);
        if (depNode && depNode.targetPublication === 'candidate') {
          node.targetPublication = 'candidate';
          node.holdReasons = [...new Set([...(node.holdReasons ?? []), `DEPENDENCY_DOWNGRADED:${depNode.id ?? depRef}`])];
          cascaded.push({ nodeId: node.id, causedBy: depNode.id ?? depRef });
          changed = true;
          break;
        }
      }
    }
  }
  return { nodes: batchNodes, cascaded };
}
