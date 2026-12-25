import fs from 'node:fs';
import path from 'node:path';
import {
  assertProfileDataAccess,
  classifyLocalPrivacyFloor,
  isEntryAuthorizedForProfile,
} from '../../core/data-access.mjs';
import { statSafe } from '../../core/fs-atomic.mjs';

export function loadCorpusUserMessagesFromDisk(root, indexDb, corpusId) {
  const row = indexDb?.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(corpusId);
  if (!row) return [];
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return [];
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    const rec = JSON.parse(buf.toString('utf8').trim());
    return (rec.messages ?? [])
      .filter((m) => m.role === 'user' && (m.kind === 'text' || !m.kind) && typeof m.content === 'string')
      .map((m) => ({ content: m.content, turnKind: row.turn_kind ?? 'dialogue' }));
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

// v0.15 G1: Hydrate backing corpus text & userMessages whenever a prelearning fragment (`pre:*`) is read
export function hydratePreknowledgeBackingEvidence(root, indexDb, unit, ref, space, id, version) {
  if (!String(space || '').startsWith('pre:') || !indexDb || !ref) return;
  try {
    const pRow = indexDb.prepare('SELECT basis_json FROM entries WHERE space = ? AND id = ? AND version = ? LIMIT 1')
      .get(space, id, version);
    const basisList = pRow?.basis_json ? JSON.parse(pRow.basis_json) : [];
    const extraTexts = [];
    const prevAll = unit.deliveredTexts.get(ref) ?? '';
    for (const b of basisList) {
      if (b?.space !== 'corpus' || !b?.id) continue;
      const uMsgs = loadCorpusUserMessagesFromDisk(root, indexDb, b.id);
      for (const um of uMsgs) {
        if (!unit.deliveredUserMessages.some((x) => x.ref === ref && x.text === um.content)) {
          unit.deliveredUserMessages.push({ ref, text: um.content, turnKind: um.turnKind });
        }
      }
      const cRow = indexDb.prepare('SELECT part_rel_path, byte_offset, byte_length FROM corpus_records WHERE corpus_id = ?').get(b.id);
      if (cRow && statSafe(path.join(root, cRow.part_rel_path))?.isFile()) {
        const fd = fs.openSync(path.join(root, cRow.part_rel_path), 'r');
        try {
          const buf = Buffer.alloc(cRow.byte_length);
          fs.readSync(fd, buf, 0, cRow.byte_length, cRow.byte_offset);
          const rec = JSON.parse(buf.toString('utf8').trim());
          const cText = (rec.messages ?? []).map((m) => `[${m.role}] ${m.content ?? ''}`).join('\n');
          if (cText && !prevAll.includes(cText) && !extraTexts.includes(cText)) {
            extraTexts.push(cText);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    if (extraTexts.length > 0) {
      unit.deliveredTexts.set(ref, prevAll ? `${prevAll}\n${extraTexts.join('\n')}` : extraTexts.join('\n'));
    }
  } catch {}
}

export function buildMaterialCheckItem({ id, text = '', privacy = null, sensitivity = null, tags = [], policy = null }) {
  return {
    id,
    privacyFloor: classifyLocalPrivacyFloor({
      text,
      privacy,
      sensitivity,
      tags,
      policy,
    }),
  };
}

export function collectTargetAccessMaterials(unit, { policy = null } = {}) {
  const mats = [];
  for (const t of unit.boundTargets ?? []) {
    const winText = t.sessionWindow?.formattedView ?? '';
    const fullText = [t.text ?? '', winText].filter(Boolean).join('\n');
    mats.push(buildMaterialCheckItem({
      id: `${t.space}:${t.id}`,
      text: fullText,
      privacy: t.privacy ?? (t.space === 'corpus' ? null : 'private'),
      sensitivity: t.sensitivity ?? null,
      tags: t.tags ?? [],
      policy,
    }));
  }
  return mats;
}

export function collectInitialOutboundMaterials(unit, { pecSummary = null, policy = null } = {}) {
  const mats = [...collectTargetAccessMaterials(unit, { policy })];
  for (const p of unit.peers ?? []) {
    mats.push(buildMaterialCheckItem({
      id: `peer:${p.id}`,
      text: `${p.title ?? ''}\n${p.purpose ?? ''}`,
      privacy: p.privacy ?? 'private',
      tags: p.tags ?? [],
      policy,
    }));
  }
  for (const pk of unit.preknowledgePacks ?? []) {
    mats.push(buildMaterialCheckItem({
      id: `pre:${pk.id}`,
      text: `${pk.title ?? ''}`,
      privacy: pk.privacy ?? 'private',
      policy,
    }));
  }
  if (pecSummary) {
    mats.push(buildMaterialCheckItem({
      id: 'pec_summary',
      text: JSON.stringify(pecSummary),
      privacy: 'framework',
      policy,
    }));
  }
  return mats;
}

export function checkItemDataAccess(profile, item, { policy = null, recipient = 'learner' } = {}) {
  try {
    assertProfileDataAccess(profile, [item], { recipient, policy });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  }
}

export function lookupEntryPrivacy(indexDb, id, space = 'main') {
  if (!indexDb || !id) return { privacy: 'private', tags: [] };
  try {
    const row = indexDb.prepare(
      "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
    ).get(space, id);
    if (!row) return { privacy: 'private', tags: [] };
    let tags = [];
    try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
    return { privacy: row.privacy ?? 'private', tags: Array.isArray(tags) ? tags : [] };
  } catch {
    return { privacy: 'private', tags: [] };
  }
}

export function filterCatalogByProfile(res, indexDb, profile, { policy = null, recipient = 'learner' } = {}) {
  if (!profile || !res || typeof res !== 'object') return res;
  const out = { ...res };
  for (const key of ['domains', 'projects', 'entries', 'items', 'recent', 'nodes', 'skills', 'rules']) {
    if (!Array.isArray(out[key])) continue;
    out[key] = out[key].filter((it) => {
      if (!it || typeof it !== 'object') return true;
      const meta = (it.privacy && Array.isArray(it.tags))
        ? { privacy: it.privacy, tags: it.tags }
        : (it.id ? lookupEntryPrivacy(indexDb, it.id, it.space || 'main') : { privacy: it.privacy ?? 'framework', tags: it.tags ?? [] });
      return isEntryAuthorizedForProfile(profile, {
        text: `${it.title ?? ''}\n${it.purpose ?? ''}\n${it.snippet ?? ''}`,
        privacy: meta.privacy,
        tags: meta.tags,
      }, { policy, recipient });
    });
  }
  return out;
}

export function filterSearchResultForProfile(
  rawSrch,
  { indexDb, profile, policy = null, recipient = 'learner', outboundMaterials = null } = {},
) {
  if (!profile || !rawSrch || typeof rawSrch !== 'object') return rawSrch;
  let omittedUnauthorized = 0;

  const authorizeItem = (it, defaultSpace = 'main') => {
    if (!it || typeof it !== 'object') return false;
    const space = it.space ?? defaultSpace;
    let privacy;
    let tags = [];
    let text;
    if (space === 'corpus') {
      privacy = policy?.privacy?.defaultCorpusPrivacy ?? 'private';
      tags = [];
      text = `${it.title ?? ''}\n${it.snippet ?? ''}\n${it.projectName ?? ''}`;
    } else {
      const meta = (it.privacy && Array.isArray(it.tags))
        ? { privacy: it.privacy, tags: it.tags }
        : (it.id ? lookupEntryPrivacy(indexDb, it.id, space) : { privacy: it.privacy ?? 'private', tags: [] });
      privacy = meta.privacy;
      tags = meta.tags;
      text = `${it.title ?? ''}\n${it.snippet ?? ''}`;
    }
    const mat = buildMaterialCheckItem({
      id: `search:${space}:${it.id ?? ''}`,
      text,
      privacy,
      sensitivity: it.sensitivity ?? null,
      tags,
      policy,
    });
    const chk = checkItemDataAccess(profile, mat, { policy, recipient });
    if (!chk.ok) {
      omittedUnauthorized += 1;
      return false;
    }
    outboundMaterials?.push(mat);
    return true;
  };

  const filterList = (list, defaultSpace = 'main') =>
    Array.isArray(list) ? list.filter((it) => authorizeItem(it, defaultSpace)) : undefined;

  const filterLayers = (layers, allowedItems, allowedHistorical) => {
    if (!layers || typeof layers !== 'object') return layers;
    const allowedItemIds = new Set((allowedItems ?? []).map((x) => x.id));
    const allowedHistIds = new Set((allowedHistorical ?? []).map((x) => x.id));
    const combinedHistIds = new Set([...allowedHistIds, ...(allowedItems ?? []).filter((x) => x.historical).map((x) => x.id)]);
    return {
      ...layers,
      formalIds: Array.isArray(layers.formalIds) ? layers.formalIds.filter((id) => allowedItemIds.has(id)) : [],
      ideaIds: Array.isArray(layers.ideaIds) ? layers.ideaIds.filter((id) => allowedItemIds.has(id)) : [],
      historicalIds: Array.isArray(layers.historicalIds) ? layers.historicalIds.filter((id) => combinedHistIds.has(id)) : [],
    };
  };

  const out = { ...rawSrch };
  if (Array.isArray(rawSrch.items)) out.items = filterList(rawSrch.items, 'main');
  if (Array.isArray(rawSrch.historicalItems)) {
    const filteredHist = filterList(rawSrch.historicalItems, 'main');
    if (filteredHist.length > 0) out.historicalItems = filteredHist;
    else delete out.historicalItems;
  }
  if (Array.isArray(rawSrch.candidates)) {
    const filteredCands = filterList(rawSrch.candidates, 'main');
    if (filteredCands.length > 0) out.candidates = filteredCands;
    else delete out.candidates;
  }
  if (Array.isArray(rawSrch.corpusItems)) {
    const filteredCorpus = filterList(rawSrch.corpusItems, 'corpus');
    if (filteredCorpus.length > 0) out.corpusItems = filteredCorpus;
    else delete out.corpusItems;
  }
  if (Array.isArray(rawSrch.coldFallbackItems)) {
    const filteredCold = filterList(rawSrch.coldFallbackItems, 'corpus');
    if (filteredCold.length > 0) {
      out.coldFallbackItems = filteredCold;
    } else {
      delete out.coldFallbackItems;
      delete out.coldFallbackHint;
    }
  }
  if (rawSrch.layers) {
    out.layers = filterLayers(rawSrch.layers, out.items, out.historicalItems);
  }
  if (rawSrch.results && typeof rawSrch.results === 'object' && !Array.isArray(rawSrch.results)) {
    const nextResults = {};
    for (const [k, group] of Object.entries(rawSrch.results)) {
      if (!group || typeof group !== 'object') {
        nextResults[k] = group;
        continue;
      }
      const gOut = { ...group };
      if (Array.isArray(group.items)) gOut.items = filterList(group.items, 'main');
      if (Array.isArray(group.historicalItems)) {
        const gHist = filterList(group.historicalItems, 'main');
        if (gHist.length > 0) gOut.historicalItems = gHist;
        else delete gOut.historicalItems;
      }
      nextResults[k] = gOut;
    }
    out.results = nextResults;
  }
  if (Array.isArray(rawSrch.merged)) {
    out.merged = rawSrch.merged.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const mOut = { ...m };
      if (Array.isArray(m.items)) mOut.items = filterList(m.items, 'main');
      if (Array.isArray(m.historicalItems)) {
        const mHist = filterList(m.historicalItems, 'main');
        if (mHist.length > 0) mOut.historicalItems = mHist;
        else delete mOut.historicalItems;
      }
      return mOut;
    });
  }
  if (omittedUnauthorized > 0) {
    out.omittedUnauthorized = (Number(rawSrch.omittedUnauthorized) || 0) + omittedUnauthorized;
  }
  return out;
}
