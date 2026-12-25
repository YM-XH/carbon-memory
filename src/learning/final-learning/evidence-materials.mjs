import { classifyLocalPrivacyFloor, isEntryAuthorizedForProfile, strictestPrivacy } from '../../core/data-access.mjs';
import { readCorpusRecordAt } from '../../corpus/session-window.mjs';
import { parseFrontmatterDocument } from '../../domain/markdown.mjs';
import { readImmutableArchiveBlob } from '../../domain/snapshot-committer.mjs';
import { FINAL_PACK_PREFIX, normalizeEvidenceRef, parseJson, parseTagsJson } from './constants.mjs';
import { loadCanonicalEntryForUpdate, loadEntryAndClaims } from './premises.mjs';

export function lookupCorpusInfo(indexDb, stateDb, root, corpusId) {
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

export function resolveOneEvidenceRef(ref, { indexDb, stateDb, root, recipientProfile, policy, host, runtimeDir }) {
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
          let parsed = null;
          try {
            parsed = parseFrontmatterDocument(archived, { id: ref.id });
          } catch {}
          if (recipientProfile && !isEntryAuthorizedForProfile(recipientProfile, {
            text: `${parsed?.meta?.title ?? ''}\n${parsed ? parsed.body : archived}`,
            privacy: parsed?.meta?.privacy ?? 'private',
            tags: Array.isArray(parsed?.meta?.tags) ? parsed.meta.tags : [],
          }, { policy, recipient: 'final_learning_evidence' })) {
            return { ok: false, reason: 'unauthorized_source', space: 'main', id: ref.id };
          }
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

export function verifyAdjudicationEvidence({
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

export function collectDeliveredKeysForCases(caseRows, indexDb) {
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
