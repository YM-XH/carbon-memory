import { resolveLayout } from '../core/constants.mjs';
import { readJsonSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';

export const ALIASES_SCHEMA = 'ym-retrieval-aliases-v1';

export function readRetrievalAliases(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  const doc = readJsonSafe(layout.aliasesFile, null);
  if (!doc || doc.schema !== ALIASES_SCHEMA || typeof doc.entries !== 'object') {
    return {
      schema: ALIASES_SCHEMA,
      aliasEpoch: 0,
      updatedAt: new Date().toISOString(),
      entries: {},
      pendingPromotions: [],
    };
  }
  return {
    ...doc,
    entries: doc.entries || {},
    pendingPromotions: Array.isArray(doc.pendingPromotions) ? doc.pendingPromotions : [],
  };
}

function cleanPhrases(phrases) {
  const seen = new Set();
  const out = [];
  for (const p of phrases ?? []) {
    const s = String(p ?? '').trim();
    if (!s || s.length > 160) continue;
    const key = s.normalize('NFKC').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

// Upsert sidecar search aliases for an entryId — NEVER touches Markdown files or version SHA-256!
export function upsertEntryAliases(root, stateDb, entryId, phrases, { replace = false, now = Date.now(), host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const doc = readRetrievalAliases(root, { host, runtimeDir });
  const existing = Array.isArray(doc.entries[entryId]) ? doc.entries[entryId] : [];
  const merged = cleanPhrases(replace ? phrases : [...existing, ...phrases]);
  const changed = JSON.stringify(existing) !== JSON.stringify(merged);
  if (changed) {
    if (merged.length > 0) doc.entries[entryId] = merged;
    else delete doc.entries[entryId];
    doc.aliasEpoch = (Number(doc.aliasEpoch) || 0) + 1;
    doc.updatedAt = new Date(now).toISOString();
    writeJsonAtomic(layout.aliasesFile, doc);
    if (stateDb) {
      stateDb.prepare('UPDATE visibility_state SET alias_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(
        doc.aliasEpoch,
        now,
      );
    }
  }
  return { changed, aliasEpoch: doc.aliasEpoch, aliases: merged };
}

export function batchUpsertAliases(root, stateDb, entryAliasMap, { now = Date.now(), host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const doc = readRetrievalAliases(root, { host, runtimeDir });
  let changedCount = 0;
  for (const [entryId, phrases] of Object.entries(entryAliasMap ?? {})) {
    const existing = Array.isArray(doc.entries[entryId]) ? doc.entries[entryId] : [];
    const merged = cleanPhrases([...existing, ...(phrases ?? [])]);
    if (JSON.stringify(existing) !== JSON.stringify(merged)) {
      if (merged.length > 0) doc.entries[entryId] = merged;
      else delete doc.entries[entryId];
      changedCount++;
    }
  }
  if (changedCount > 0) {
    doc.aliasEpoch = (Number(doc.aliasEpoch) || 0) + 1;
    doc.updatedAt = new Date(now).toISOString();
    writeJsonAtomic(layout.aliasesFile, doc);
    if (stateDb) {
      stateDb.prepare('UPDATE visibility_state SET alias_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(
        doc.aliasEpoch,
        now,
      );
    }
  }
  return { changedCount, aliasEpoch: doc.aliasEpoch, doc };
}

export function queueAliasPromotion(root, { entryId, query, lookupId, detail, now = Date.now(), host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const doc = readRetrievalAliases(root, { host, runtimeDir });
  doc.pendingPromotions.push({
    entryId,
    query: String(query ?? '').trim(),
    lookupId: lookupId ?? null,
    detail: String(detail ?? '').trim(),
    queuedAt: new Date(now).toISOString(),
  });
  doc.updatedAt = new Date(now).toISOString();
  writeJsonAtomic(layout.aliasesFile, doc);
  return doc.pendingPromotions.length;
}
