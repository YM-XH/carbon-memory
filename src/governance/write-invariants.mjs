import { classifyLocalPrivacyFloor, strictestPrivacy } from '../core/data-access.mjs';

export function loadActiveProjectIdSet(indexDb) {
  if (!indexDb) return new Set();
  try {
    return new Set(
      indexDb.prepare(`
        SELECT id FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind = 'project'
      `).all().map((r) => String(r.id || '').toLowerCase()).filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

export function loadActiveDomainIdSet(indexDb) {
  if (!indexDb) return new Set();
  try {
    return new Set(
      indexDb.prepare(`
        SELECT id FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind = 'domain'
      `).all().map((r) => String(r.id || '').trim()).filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

export function normalizeMembershipList(mems) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(mems) ? mems : []) {
    if (!m) continue;
    if (typeof m === 'string') {
      const id = m.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ space: 'main', id });
      continue;
    }
    const id = String(m.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const space = (typeof m.space === 'string' && m.space.trim()) ? m.space.trim() : 'main';
    out.push({ space, id });
  }
  return out;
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

function refKey(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    const colonIdx = s.indexOf(':');
    if (colonIdx > 0) {
      const prefix = s.slice(0, colonIdx).toLowerCase();
      const rest = s.slice(colonIdx + 1).trim();
      if (['corpus', 'main', 'feedback', 'observation'].includes(prefix) && rest) {
        const space = prefix === 'observation' ? 'feedback' : prefix;
        const id = rest.split('@')[0].trim();
        return id ? `${space}|${id}` : null;
      }
    }
    return `|${s.split('@')[0].trim()}`;
  }
  if (typeof raw === 'object') {
    const id = String(raw.id ?? raw.corpusId ?? raw.entryId ?? raw.eventId ?? '').trim();
    if (!id) return null;
    const rawSpace = raw.space != null && String(raw.space).trim() ? String(raw.space).trim().toLowerCase() : 'main';
    const space = rawSpace === 'observation' ? 'feedback' : rawSpace;
    return `${space}|${id}`;
  }
  return null;
}

export function extractNewlyAddedRefs(prevRefs = [], nextRefs = []) {
  const prevKeys = new Set();
  for (const r of Array.isArray(prevRefs) ? prevRefs : []) {
    const k = refKey(r);
    if (k) prevKeys.add(k);
  }
  const added = [];
  for (const r of Array.isArray(nextRefs) ? nextRefs : []) {
    const k = refKey(r);
    if (k && !prevKeys.has(k)) added.push(r);
  }
  return added;
}

// Resolves privacy strictly for explicit `main` refs (bare strings without `main:` prefix
// and non-main spaces like `corpus` are skipped to prevent false escalation).
export function collectReferencedMainPrivacies(indexDb, refs = [], pendingDocs = null) {
  const out = [];
  if (!Array.isArray(refs) || refs.length === 0) return out;
  const seen = new Set();
  for (const raw of refs) {
    if (!raw) continue;
    let id = '';
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!/^main:/i.test(s)) continue;
      id = s.slice(5).split('@')[0].trim();
    } else if (typeof raw === 'object') {
      const rawSpace = raw.space != null ? String(raw.space).trim().toLowerCase() : '';
      if (rawSpace && rawSpace !== 'main') continue;
      id = String(raw.id ?? raw.entryId ?? '').trim();
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const pendingPrivacy = pendingDocs?.get?.(id)?.meta?.privacy;
    if (pendingPrivacy) {
      out.push(pendingPrivacy);
      continue;
    }
    if (!indexDb) continue;
    try {
      const row = indexDb.prepare(
        "SELECT privacy FROM entries WHERE space = 'main' AND id = ? ORDER BY publication = 'published' DESC, lifecycle = 'active' DESC LIMIT 1",
      ).get(id);
      if (row?.privacy) out.push(row.privacy);
    } catch {}
  }
  return out;
}

export function computeMonotonicEntryPrivacy({
  title = '',
  body = '',
  claims = [],
  tags = [],
  indexDb = null,
  policy = null,
  pendingDocs = null,
  existingPrivacy = null,
  sourcePrivacies = [],
  newMainRefs = [],
  requestedPrivacy = null,
  allowExplicitDowngrade = false,
  defaultPrivacy = 'private',
} = {}) {
  const newBasisPrivacies = collectReferencedMainPrivacies(indexDb, newMainRefs, pendingDocs);
  let baseStrict;
  if (allowExplicitDowngrade && requestedPrivacy != null) {
    baseStrict = strictestPrivacy([requestedPrivacy], defaultPrivacy);
  } else {
    const seedPrivacy = existingPrivacy ?? requestedPrivacy ?? defaultPrivacy;
    baseStrict = strictestPrivacy([
      existingPrivacy,
      requestedPrivacy,
      ...sourcePrivacies,
      ...newBasisPrivacies,
      seedPrivacy,
    ], defaultPrivacy);
  }
  const localFloor = classifyLocalPrivacyFloor({
    text: `${title ?? ''}\n${body ?? ''}\n${JSON.stringify(claims ?? [])}`,
    privacy: baseStrict,
    tags: Array.isArray(tags) ? tags : [],
    policy,
  });
  return strictestPrivacy([baseStrict, localFloor.privacyLevel], defaultPrivacy);
}

export function enforceKnowledgeZoneAndMemberships({
  entryId,
  meta,
  indexDb = null,
  activeProjectSet = null,
  activeDomainSet = null,
  enforceKnowledgeGuards = true,
  validateExplicitDomains = false,
  enforceNonEmptyKnowledgeDomains = false,
  hadActiveDomains = false,
  allowLegacyTopicIds = false,
  errorPrefix = '',
} = {}) {
  if (meta.zone !== 'knowledge' && meta.memType !== 'knowledge') {
    meta.knowledgeKind = null;
  }
  const projSet = activeProjectSet ?? loadActiveProjectIdSet(indexDb);
  const domSet = (validateExplicitDomains || enforceNonEmptyKnowledgeDomains)
    ? (activeDomainSet ?? loadActiveDomainIdSet(indexDb))
    : null;

  if (enforceKnowledgeGuards && meta.zone === 'knowledge' && meta.form === 'memory') {
    if (meta.memType === 'decision' || meta.memType === 'experience' || meta.timelineModule || /-timeline-\d{6,8}/i.test(entryId)) {
      return {
        ok: false,
        code: 'TIMELINE_OR_DECISION_FORBIDDEN_IN_KNOWLEDGE',
        entryId,
        expectedFields: ['zone', 'type', 'timelineModule'],
        message: `${errorPrefix}含时间轴标记或为 ${meta.memType} 类型，禁止写入 zone="knowledge"，请改写入 zone="project"。`,
      };
    }
    const badProjMem = (meta.memberships ?? []).find((m) => {
      const mid = String(m?.id ?? '');
      if (!mid || mid.startsWith('domain-')) return false;
      if (allowLegacyTopicIds && mid.startsWith('topic-')) return false;
      return projSet.has(mid.toLowerCase());
    });
    if (badProjMem) {
      return {
        ok: false,
        code: 'PROJECT_ID_IN_KNOWLEDGE_MEMBERSHIPS',
        entryId,
        expectedFields: ['zone', 'memberships'],
        message: `${errorPrefix}为 zone="knowledge" 却挂入具体项目 "${badProjMem.id}"；纯知识应挂入 "domain-*" 或改为 zone="project"。`,
      };
    }
    if (enforceNonEmptyKnowledgeDomains && hadActiveDomains && (meta.memberships ?? []).length === 0) {
      return {
        ok: false,
        code: 'INVALID_MEMBERSHIPS',
        entryId,
        expectedFields: ['memberships'],
        message: `${errorPrefix}知识条目更新或合并后的 memberships 不能为空，请保留目标领域或显式挂入有效 domain-*。`,
      };
    }
    if (meta.memType === 'knowledge' && !meta.knowledgeKind) {
      meta.knowledgeKind = 'fact';
    }
  }

  if (validateExplicitDomains && domSet && domSet.size > 0) {
    const badDomain = (meta.memberships ?? []).find((m) => m && m.id && String(m.id).startsWith('domain-') && !domSet.has(String(m.id)));
    if (badDomain) {
      return {
        ok: false,
        code: 'INVALID_MEMBERSHIPS',
        entryId,
        expectedFields: ['memberships'],
        message: `${errorPrefix}操作指定了不存在或未激活的领域 "${badDomain.id}"。`,
      };
    }
  }

  meta.relations = pruneStaleBelongsToRelations(meta.relations, meta.memberships, projSet);
  return { ok: true, meta };
}
