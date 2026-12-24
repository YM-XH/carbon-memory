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
