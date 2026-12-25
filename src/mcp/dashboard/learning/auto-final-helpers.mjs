import { classifyLocalPrivacyFloor, isEntryAuthorizedForProfile } from '../../../core/data-access.mjs';
import { collectFinalLearningCaseMaterials } from '../../../learning/final-learning.mjs';
import { filterSearchResultForProfile } from '../../../learning/learner/access-filter.mjs';
import { parseJsonSafe, sanitizeError } from '../shared.mjs';

export function isFullBodyRangeCovered(intervals, total) {
  if (!Number.isFinite(total) || total < 0 || !Array.isArray(intervals) || intervals.length === 0) return false;
  if (total === 0) return intervals.some(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s <= 0 && e >= 0);
  const valid = intervals
    .filter((iv) => Array.isArray(iv) && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0])
    .map(([s, e]) => [Math.max(0, s), Math.min(total, e)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (valid.length === 0) return false;
  let [curStart, curEnd] = valid[0];
  if (curStart > 0) return false;
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      break;
    }
  }
  return curStart <= 0 && curEnd >= total;
}

export function collectFinalLearningDataAccessMaterials({
  subtask,
  pack,
  manifest,
  indexDb,
  stateDb,
  root,
  effPolicy,
  host,
  runtimeDir,
}) {
  const dataAccessMaterials = [];
  if (subtask === 'adjudication') {
    for (const c of pack.cases) {
      const cr = indexDb.prepare('SELECT * FROM review_cases WHERE review_id = ?').get(c.escalationId);
      if (cr) {
        dataAccessMaterials.push(...collectFinalLearningCaseMaterials(cr, { indexDb, stateDb, root, policy: effPolicy, host, runtimeDir }));
      }
    }
  } else if (subtask === 'vault_atlas_synthesis') {
    const authIds = Array.isArray(manifest?.allowedTargetIds) ? manifest.allowedTargetIds : [];
    const sampleRows = [];
    for (const id of authIds.slice(0, 40)) {
      try {
        const r = indexDb.prepare("SELECT id, title, purpose, privacy, tags_json FROM entries WHERE space='main' AND id=? LIMIT 1").get(id);
        if (r) sampleRows.push(r);
      } catch {}
    }
    if (sampleRows.length > 0) {
      for (const r of sampleRows) {
        dataAccessMaterials.push({
          id: `atlas:${r.id}`,
          privacyFloor: classifyLocalPrivacyFloor({
            text: `${r.title ?? ''}\n${r.purpose ?? ''}`,
            privacy: r.privacy ?? 'private',
            tags: parseJsonSafe(r.tags_json, []),
            policy: effPolicy,
          }),
        });
      }
    } else {
      dataAccessMaterials.push({
        id: `atlas:${pack.packId}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: pack.frozenAtlasText ?? '',
          privacy: 'private',
          policy: effPolicy,
        }),
      });
    }
    for (const sf of pack.dynamicPayload?.anomalies?.staleFlags ?? []) {
      if (!sf?.entryId) continue;
      dataAccessMaterials.push({
        id: `stale_flag:${sf.entryId}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${sf.title ?? ''}\n${sf.latestDetail ?? ''}`,
          privacy: effPolicy?.privacy?.defaultCorpusPrivacy ?? 'private',
          policy: effPolicy,
        }),
      });
    }
  } else {
    for (const t of pack.scopeTargets ?? []) {
      dataAccessMaterials.push({
        id: `scope:${t.id}`,
        privacyFloor: classifyLocalPrivacyFloor({
          text: `${t.title ?? ''}\n${t.body ?? ''}\n${JSON.stringify(t.claims ?? [])}`,
          privacy: indexDb.prepare("SELECT privacy FROM entries WHERE space='main' AND id=? LIMIT 1").get(t.id)?.privacy ?? 'private',
          policy: effPolicy,
        }),
      });
    }
  }
  return dataAccessMaterials;
}

export function executeFinalLearningReadOnlyTool({
  tc,
  wh,
  flTaskId,
  indexDb,
  profile,
  effPolicy,
  subtask,
  maxReadEntries,
  readEntryIdsSeen,
  dataAccessMaterials,
  deliveredEvidenceKeys,
  deliveredBodyRanges = null,
}) {
  const tcName = tc.function?.name ?? tc.name;
  const rawTcArgs = tc.function?.arguments ?? tc.arguments ?? {};
  const args = typeof rawTcArgs === 'string' ? parseJsonSafe(rawTcArgs, {}) : (rawTcArgs ?? {});
  let resultObj;
  try {
    const lookupFlPriv = (space, id) => {
      if (!indexDb || !id || space === 'corpus') {
        return { privacy: effPolicy?.privacy?.defaultCorpusPrivacy ?? 'private', tags: [] };
      }
      try {
        const r = indexDb.prepare(
          "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
        ).get(space || 'main', id);
        if (!r) return { privacy: 'private', tags: [] };
        let parsedTags = [];
        try { parsedTags = JSON.parse(r.tags_json || '[]'); } catch {}
        return { privacy: r.privacy ?? 'private', tags: Array.isArray(parsedTags) ? parsedTags : [] };
      } catch {
        return { privacy: 'private', tags: [] };
      }
    };
    if (tcName === 'memory_catalog') {
      const rawCat = wh.handleCatalog({ ...(args ?? {}), task: flTaskId, maxTokens: 1600 });
      const safeCat = { ...rawCat };
      for (const key of ['domains', 'projects', 'entries', 'items', 'recent']) {
        if (!Array.isArray(safeCat[key])) continue;
        safeCat[key] = safeCat[key].filter((it) => {
          const meta = (it?.privacy && Array.isArray(it?.tags))
            ? { privacy: it.privacy, tags: it.tags }
            : lookupFlPriv(it?.space || 'main', it?.id);
          return isEntryAuthorizedForProfile(profile, {
            text: `${it?.title ?? ''}\n${it?.purpose ?? ''}`,
            privacy: meta.privacy,
            tags: meta.tags,
          }, { policy: effPolicy, recipient: 'final_learning' });
        });
      }
      resultObj = safeCat;
    } else if (tcName === 'memory_search') {
      const rawSrch = wh.handleSearch({ ...(args ?? {}), task: flTaskId, maxTokens: 1600, _searchProfile: 'learning' });
      resultObj = filterSearchResultForProfile(rawSrch, {
        indexDb,
        profile,
        policy: effPolicy,
        recipient: 'final_learning',
        outboundMaterials: dataAccessMaterials,
      });
    } else if (tcName === 'memory_read') {
      const reqItems = Array.isArray(args?.items) ? args.items : [];
      if (subtask === 'vault_atlas_synthesis' && readEntryIdsSeen.size >= maxReadEntries) {
        resultObj = { ok: false, code: 'MAX_READ_ENTRIES_EXCEEDED', message: `已达到单次全库整理深读上限（${maxReadEntries} 条），请基于已读内容立即收敛返回严格 JSON。`, items: [] };
      } else {
        const readBudgetTokens = Math.min(32000, Math.max(8000, reqItems.length * 8000));
        const rawRead = wh.handleRead({ ...(args ?? {}), task: flTaskId, maxTokens: readBudgetTokens });
        const safeItems = [];
        for (const it of rawRead?.items ?? []) {
          if (it?.error) {
            safeItems.push(it);
            continue;
          }
          if (subtask === 'vault_atlas_synthesis' && it?.id) {
            readEntryIdsSeen.add(it.id);
          }
          const priv = it?.privacy ?? (it?.space === 'corpus' ? (effPolicy?.privacy?.defaultCorpusPrivacy ?? 'private') : 'private');
          const authOk = isEntryAuthorizedForProfile(profile, {
            text: `${it?.title ?? ''}\n${typeof it?.content === 'string' ? it.content : ''}`,
            privacy: priv,
            sensitivity: it?.sensitivity ?? null,
            tags: Array.isArray(it?.tags) ? it.tags : [],
          }, { policy: effPolicy, recipient: 'final_learning' });
          if (!authOk) {
            safeItems.push({ ref: it.ref, space: it.space, id: it.id, error: 'DATA_ACCESS_NOT_AUTHORIZED' });
            continue;
          }
          dataAccessMaterials.push({
            id: `${it.space ?? 'main'}:${it.id}`,
            privacyFloor: classifyLocalPrivacyFloor({
              text: `${it?.title ?? ''}\n${typeof it?.content === 'string' ? it.content : ''}`,
              privacy: priv,
              sensitivity: it?.sensitivity ?? null,
              tags: Array.isArray(it?.tags) ? it.tags : [],
              policy: effPolicy,
            }),
          });
          if (it.space && it.id) {
            deliveredEvidenceKeys.add(`${it.space}:${it.id}`);
            if (it.version) deliveredEvidenceKeys.add(`${it.space}:${it.id}@${it.version}`);
            if (
              it.space === 'main' &&
              it.version &&
              (!it.section || it.section === 'body') &&
              (!it.part || it.part === 'body') &&
              it.range &&
              Number.isFinite(it.range.start) &&
              Number.isFinite(it.range.end) &&
              Number.isFinite(it.range.total)
            ) {
              const rangeKey = `main:${it.id}@${it.version}`;
              if (deliveredBodyRanges instanceof Map) {
                const prev = deliveredBodyRanges.get(rangeKey) ?? { total: it.range.total, intervals: [] };
                prev.total = it.range.total;
                prev.intervals.push([it.range.start, it.range.end]);
                deliveredBodyRanges.set(rangeKey, prev);
                if (isFullBodyRangeCovered(prev.intervals, prev.total)) {
                  deliveredEvidenceKeys.add(`full_body:${rangeKey}`);
                }
              } else if (isFullBodyRangeCovered([[it.range.start, it.range.end]], it.range.total)) {
                deliveredEvidenceKeys.add(`full_body:${rangeKey}`);
              }
            }
          }
          if (it.section !== 'task_context') {
            const compactItem = { ...it };
            delete compactItem.claimMatches;
            delete compactItem.parallelConditions;
            if (it.space === 'main' && it.id && indexDb) {
              try {
                const er = indexDb.prepare("SELECT memberships_json FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(it.id);
                const parsedMems = parseJsonSafe(er?.memberships_json, []);
                compactItem.memberships = Array.isArray(parsedMems) ? parsedMems.map((m) => String(m?.id ?? m ?? '')).filter(Boolean) : [];
              } catch {}
              try {
                const relRows = indexDb.prepare("SELECT rel_type AS type, to_id AS target FROM graph_edges WHERE space = 'main' AND from_id = ? ORDER BY rel_type ASC, to_id ASC LIMIT 30").all(it.id);
                compactItem.relations = relRows.map((r) => ({ type: r.type, target: r.target }));
              } catch {}
            }
            safeItems.push(compactItem);
          } else {
            safeItems.push(it);
          }
        }
        resultObj = { ...rawRead, items: safeItems, ...(reqItems.length ? { readBudgetUsed: `${readEntryIdsSeen.size}/${maxReadEntries}` } : {}) };
      }
    } else {
      resultObj = { ok: false, code: 'TOOL_NOT_ALLOWED_IN_FINAL_LEARNING', tool: tcName };
    }
  } catch (err) {
    resultObj = { ok: false, code: 'TOOL_ERROR', message: sanitizeError(err) };
  }
  return {
    role: 'tool',
    tool_call_id: tc.id,
    name: tcName,
    content: JSON.stringify(resultObj),
  };
}
