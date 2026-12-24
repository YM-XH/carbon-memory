import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { estimateTokens, resolveLayout } from '../core/constants.mjs';
import { ensureDir, writeBytesAtomic } from '../core/fs-atomic.mjs';
import { topicOverlap, topicTerms } from '../corpus/projects.mjs';

// Partition message history into indivisible atomic groups so assistant(tool_calls) + all matching tool responses are NEVER split! (Eval §1.2 & §4 P0-4.5)
export function groupAtomicTurns(messages = []) {
  const groups = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = new Set(msg.tool_calls.map((c) => c.id).filter(Boolean));
      const group = [msg];
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        const tcId = messages[j].tool_call_id;
        if (expectedIds.size > 0 && tcId && !expectedIds.has(tcId)) break;
        group.push(messages[j]);
        j++;
      }
      groups.push(group);
      i = j - 1;
    } else {
      groups.push([msg]);
    }
  }
  return groups;
}

// Slice trailing message groups atomically without ever splitting a parallel tool_calls/tool cluster!
export function takeTrailingAtomicMessages(messages = [], maxGroups = 12) {
  const groups = groupAtomicTurns(messages);
  return groups.slice(-Math.max(1, maxGroups)).flat();
}

// Strip `reasoning_content` from older user turns while preserving same-turn assistant `reasoning_content` (Eval §4 P0-4.3)
export function stripPriorTurnReasoningContent(messages = []) {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  return messages.map((m, idx) => {
    if (m?.role !== 'assistant' || idx >= lastUserIdx) return m;
    if (m.reasoning_content === undefined && m.reasoningContent === undefined) return m;
    const copy = { ...m };
    delete copy.reasoning_content;
    delete copy.reasoningContent;
    return copy;
  });
}

function tryParseJsonObj(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

const COMPACT_DROP_ERROR_CODES = new Set(['TOOL_ARGS_INVALID_JSON', 'MIXED_SUBMIT_TOOL_CALL']);

// Drop rejected submit frames, malformed/mixed tool-call retry noise, and NO_TOOL_CALL retry pairs
// before appending a settled unit's turns to the live conversation segment.
// Never drops `already_delivered` read groups so segment history stays predictable.
export function compactCommittedTurns(turns = []) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  const groups = groupAtomicTurns(turns);
  const kept = [];

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const head = group[0];

    // Drop NO_TOOL_CALL retry pair: assistant without tool_calls immediately followed by retry user prompt
    if (
      head?.role === 'assistant' &&
      (!Array.isArray(head.tool_calls) || head.tool_calls.length === 0) &&
      i + 1 < groups.length
    ) {
      const nextHead = groups[i + 1][0];
      if (nextHead?.role === 'user' && String(nextHead.content ?? '').includes('模型未调用任何工具')) {
        i++;
        continue;
      }
    }

    // Inspect atomic assistant(tool_calls) + tool replies groups
    if (head?.role === 'assistant' && Array.isArray(head.tool_calls) && head.tool_calls.length > 0 && group.length > 1) {
      const callNames = head.tool_calls.map((c) => c.function?.name ?? c.name ?? '');
      const replies = group.slice(1).filter((m) => m?.role === 'tool');
      const parsedReplies = replies.map((r) => tryParseJsonObj(r.content));

      const hasSubmit = callNames.includes('submit_learning_result');
      const isRejectedSubmit = hasSubmit && replies.some((r, idx) => {
        const isSubReply = r.name === 'submit_learning_result' || (callNames.length === 1 && hasSubmit);
        return isSubReply && parsedReplies[idx]?.ok === false;
      });
      if (isRejectedSubmit) {
        continue;
      }

      const isAllNoiseError =
        replies.length > 0 &&
        parsedReplies.every((p) => p && p.ok === false && COMPACT_DROP_ERROR_CODES.has(p.code));
      if (isAllNoiseError) {
        continue;
      }
    }

    for (const msg of group) {
      if (msg?.role === 'assistant' && (msg.reasoning_content !== undefined || msg.reasoningContent !== undefined)) {
        const copy = { ...msg };
        delete copy.reasoning_content;
        delete copy.reasoningContent;
        kept.push(copy);
      } else {
        kept.push(msg);
      }
    }
  }
  return kept;
}

// Price-driven Quality-Capped Generalized EOQ threshold calculator:
// L_EOQ = P_shared + P_rewrite_eff + sqrt(2 * (1 - alpha) * g * P_rewrite_eff / alpha), clamped by model quality ceiling L_cap.
// P_rewrite_eff includes baton rewrite + peer re-read + cold-start thinking overhead scaled by (outputRate / inputRate),
// preventing premature rollovers whose extra thinking/re-read tax exceeds cached-input savings.
export function computeDynamicPecThresholds({
  profile = null,
  maxInputTokens = 160_000,
  apecRatio = 0.55,
  pecRatio = 0.79,
  qualityCapTokens = null,
  sharedPrefixTokens = 0,
  rewriteTokens = 800,
  stepGrowthTokens = 5_000,
} = {}) {
  const provider = String(profile?.provider ?? '').toLowerCase();
  const inRate = Number(profile?.price?.inputPerMillion);
  const cachedRate = Number(profile?.price?.cachedInputPerMillion);
  const outRate = Number(profile?.price?.outputPerMillion);
  let alpha;
  if (Number.isFinite(inRate) && inRate > 0 && Number.isFinite(cachedRate) && cachedRate >= 0) {
    alpha = cachedRate / inRate;
  } else if (provider === 'deepseek') {
    alpha = 0.02;
  } else if (provider === 'gemini') {
    alpha = 0.05;
  } else {
    alpha = 0.10;
  }
  alpha = Math.max(0.005, Math.min(0.95, alpha));

  const outToInRatio = Number.isFinite(inRate) && inRate > 0 && Number.isFinite(outRate) && outRate > 0
    ? Math.max(1, Math.min(12, outRate / inRate))
    : 4;

  const pShared = Math.max(0, Number(sharedPrefixTokens) || 0);
  const rawRewrite = Math.max(400, Number(rewriteTokens) || 800);
  // Effective rollover tax in uncached-input-equivalent tokens:
  // baton rewrite + ~1 peer re-read (2,000 tok) + cold-start thinking/verification overhead (1,000 out tok * outToInRatio)
  const pRewriteEff = rawRewrite + 2_000 + Math.round(1_000 * outToInRatio);
  const g = Math.max(1_000, Math.min(25_000, Number(stepGrowthTokens) || 5_000));
  const lEoq = Math.round(pShared + pRewriteEff + Math.sqrt((2 * (1 - alpha) * g * pRewriteEff) / alpha));

  const defaultCap = provider === 'gemini' ? 96_000 : provider === 'deepseek' ? 88_000 : 64_000;
  const rawCap = Number(qualityCapTokens ?? profile?.pecQualityCapTokens ?? defaultCap);
  const qualityCap = Number.isFinite(rawCap) && rawCap > 0 ? Math.round(rawCap) : defaultCap;

  const hardRatioCap = Math.max(1, Math.floor(maxInputTokens * pecRatio));
  const pecTokens = Math.min(lEoq, qualityCap, hardRatioCap);
  const apecTokens = Math.min(
    Math.floor(maxInputTokens * apecRatio),
    Math.max(1, Math.floor(pecTokens * 0.72)),
  );

  return {
    mode: 'dynamic_eoq',
    alpha: Number(alpha.toFixed(4)),
    outToInRatio: Number(outToInRatio.toFixed(2)),
    pShared,
    pRewrite: rawRewrite,
    pRewriteEff,
    stepGrowthTokens: Math.round(g),
    lEoq,
    qualityCap,
    hardRatioCap,
    pecTokens,
    apecTokens,
    effectivePecRatio: Number((pecTokens / Math.max(1, maxInputTokens)).toFixed(4)),
    effectiveApecRatio: Number((apecTokens / Math.max(1, maxInputTokens)).toFixed(4)),
  };
}

export const DEFAULT_PROVIDER_CACHE_TTL_MS = Object.freeze({
  gemini: 5 * 60_000,
  anthropic: 5 * 60_000,
  openai: 10 * 60_000,
  deepseek: 15 * 60_000,
  default: 10 * 60_000,
});

export const DEFAULT_IDLE_ROLLOVER_MIN_TURNS_TOKENS = 4_000;

function parseNonNegFiniteNumber(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function buildSessionModelKey(profile = null) {
  if (!profile || typeof profile !== 'object') return null;
  const provider = String(profile.provider ?? '').trim().toLowerCase();
  const model = String(profile.model ?? '').trim().toLowerCase();
  if (!provider && !model) return null;
  return `${provider || 'unknown'}:${model || 'unknown'}`;
}

export function resolveSessionCacheTtlMs(profile = null, policy = null) {
  const provider = String(profile?.provider ?? '').trim().toLowerCase();
  const candidates = [
    profile?.sessionCacheTtlMs,
    policy?.learning?.sessionCacheTtlMs,
    provider ? policy?.learning?.providerCacheTtlMs?.[provider] : undefined,
    policy?.learning?.providerCacheTtlMs?.default,
    provider ? DEFAULT_PROVIDER_CACHE_TTL_MS[provider] : undefined,
    DEFAULT_PROVIDER_CACHE_TTL_MS.default,
  ];
  for (const c of candidates) {
    const parsed = parseNonNegFiniteNumber(c);
    if (parsed !== null) return parsed;
  }
  return DEFAULT_PROVIDER_CACHE_TTL_MS.default;
}

export function resolveIdleRolloverMinTurnsTokens(profile = null, policy = null) {
  const candidates = [
    profile?.sessionIdleRolloverMinTurnsTokens,
    policy?.learning?.sessionIdleRolloverMinTurnsTokens,
    DEFAULT_IDLE_ROLLOVER_MIN_TURNS_TOKENS,
  ];
  for (const c of candidates) {
    const parsed = parseNonNegFiniteNumber(c);
    if (parsed !== null) return Math.round(parsed);
  }
  return DEFAULT_IDLE_ROLLOVER_MIN_TURNS_TOKENS;
}

export function evaluateSessionCachePreRollover({
  storedTurns = [],
  storedTurnsRaw = null,
  storedModelKey = null,
  currentModelKey = null,
  lastActivityAt = null,
  profile = null,
  policy = null,
  now = Date.now(),
} = {}) {
  const prevModel = typeof storedModelKey === 'string' && storedModelKey.trim()
    ? storedModelKey.trim().toLowerCase()
    : null;
  const curModel = typeof currentModelKey === 'string' && currentModelKey.trim()
    ? currentModelKey.trim().toLowerCase()
    : buildSessionModelKey(profile);
  const ttlMs = resolveSessionCacheTtlMs(profile, policy);
  const minTurnsTokens = resolveIdleRolloverMinTurnsTokens(profile, policy);
  const lastTs = parseNonNegFiniteNumber(lastActivityAt);
  const idleMs = lastTs !== null && lastTs > 0 ? Math.max(0, now - lastTs) : null;

  if (!Array.isArray(storedTurns) || storedTurns.length === 0) {
    return {
      shouldRollover: false,
      reason: 'no_turns',
      turnsTokens: 0,
      idleMs,
      ttlMs,
      minTurnsTokens,
      previousModelKey: prevModel,
      currentModelKey: curModel,
    };
  }

  const turnsTokens = estimateTokens(
    typeof storedTurnsRaw === 'string' ? storedTurnsRaw : JSON.stringify(storedTurns),
  );

  // Model switch always takes precedence (different models never share KV cache)
  if (prevModel && curModel && prevModel !== curModel) {
    return {
      shouldRollover: true,
      reason: 'model_switched',
      turnsTokens,
      idleMs,
      ttlMs,
      minTurnsTokens,
      previousModelKey: prevModel,
      currentModelKey: curModel,
    };
  }

  // Idle TTL expiration on substantial cold turn history
  if (ttlMs > 0 && idleMs !== null && idleMs >= ttlMs && turnsTokens >= minTurnsTokens) {
    return {
      shouldRollover: true,
      reason: 'cache_ttl_expired',
      turnsTokens,
      idleMs,
      ttlMs,
      minTurnsTokens,
      previousModelKey: prevModel,
      currentModelKey: curModel,
    };
  }

  return {
    shouldRollover: false,
    reason: 'warm',
    turnsTokens,
    idleMs,
    ttlMs,
    minTurnsTokens,
    previousModelKey: prevModel,
    currentModelKey: curModel,
  };
}

// Continuous Learning Session Manager with byte-0 frozen prefix, Dynamic Generalized EOQ PEC/APEC & Brotli audit archiving (Spec §4.2.2)
export class LearningSessionManager {
  constructor({ root, stateDb, host, runtimeDir } = {}) {
    this.root = root;
    this.db = stateDb;
    this.host = host;
    this.runtimeDir = runtimeDir;
  }

  // Ensure segment has an immutable byte-0 frozen prefix locked on its first unit and preserved across PEC segment switches
  ensureSegmentFrozenPrefix(segId, candidatePrefixMessages = []) {
    if (!segId) return candidatePrefixMessages;
    const seg = this.db.prepare('SELECT frozen_prefix_json FROM conversation_segments WHERE seg_id = ?').get(segId);
    if (!seg) return candidatePrefixMessages;
    let existing = [];
    try { existing = JSON.parse(seg.frozen_prefix_json || '[]'); } catch {}
    if (Array.isArray(existing) && existing.length > 0) {
      return existing;
    }
    if (Array.isArray(candidatePrefixMessages) && candidatePrefixMessages.length > 0) {
      this.db.prepare('UPDATE conversation_segments SET frozen_prefix_json = ? WHERE seg_id = ?')
        .run(JSON.stringify(candidatePrefixMessages), segId);
      return candidatePrefixMessages;
    }
    return [];
  }

  stampSessionPrefixAccessHash(convId, accessHash, { now = Date.now() } = {}) {
    if (!convId || !accessHash) return;
    const sess = this.db.prepare('SELECT access_state_json FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!sess) return;
    let access = {};
    try { access = JSON.parse(sess.access_state_json || '{}') ?? {}; } catch {}
    if (access.prefixAccessHash === accessHash) return;
    access.prefixAccessHash = accessHash;
    this.db.prepare('UPDATE learning_sessions SET access_state_json = ?, updated_at = ? WHERE conv_id = ?')
      .run(JSON.stringify(access), now, convId);
  }

  // Collect complete continuity anchors (receipts, committed tool results, open gaps, pending drafts, open reviews) for segment rollover/PEC.
  collectSegmentAnchors(convId, segId, { turns = [], projectKey = null, indexDb = null, now = Date.now() } = {}) {
    const sourceHashSet = new Set();
    const committedMap = new Map();
    const deferredGapMap = new Map();
    const pendingDraftMap = new Map();
    const openReviewMap = new Map();

    const addCommitted = (item) => {
      if (!item?.id) return;
      const prev = committedMap.get(item.id) ?? {};
      const next = {
        id: item.id,
        action: item.action ?? prev.action ?? 'committed',
        publication: item.publication ?? prev.publication ?? 'candidate',
      };
      const ver = item.version ?? prev.version ?? null;
      if (ver) next.version = String(ver).slice(0, 16);
      const title = item.title ?? prev.title ?? null;
      if (title) next.title = String(title).slice(0, 60);
      committedMap.set(item.id, next);
    };
    const addGap = (g) => {
      const cond = String(g?.missingCondition ?? '').trim();
      if (!cond) return;
      const relId = g?.relatedEntryId ?? null;
      const key = `${relId ?? ''}:${cond}`;
      if (!deferredGapMap.has(key)) {
        deferredGapMap.set(key, {
          ...(relId ? { relatedEntryId: relId } : {}),
          missingCondition: cond.slice(0, 140),
        });
      }
    };
    const addDraft = (d) => {
      const dId = d?.draftId ?? d?.draft_id ?? null;
      if (!dId) return;
      pendingDraftMap.set(dId, {
        draftId: dId,
        ...(d.zone ? { zone: d.zone } : {}),
        ...(d.title ? { title: String(d.title).slice(0, 80) } : {}),
        ...(d.summary ? { summary: String(d.summary).slice(0, 120) } : {}),
      });
    };
    const addReview = (r) => {
      const key = r?.reviewId || `${r?.id ?? ''}:${r?.flagType ?? ''}`;
      if (!key || key === ':') return;
      openReviewMap.set(key, {
        ...(r.reviewId ? { reviewId: r.reviewId } : {}),
        ...(r.id ? { id: r.id } : {}),
        ...(r.flagType ? { flagType: r.flagType } : {}),
        ...(r.status ? { status: r.status } : {}),
      });
    };

    // 1. Committed learning_receipts linked to this conversation segment
    if (this.db && convId && segId) {
      try {
        const rows = this.db.prepare(`
          SELECT lr.results_json
          FROM learning_units lu
          JOIN learning_receipts lr ON lr.unit_id = lu.unit_id
          WHERE lu.conv_id = ? AND lu.seg_id = ?
          ORDER BY lr.created_at ASC
        `).all(convId, segId);
        for (const row of rows) {
          let results = [];
          try { results = JSON.parse(row.results_json || '[]'); } catch {}
          if (!Array.isArray(results)) continue;
          for (const tr of results) {
            if (tr?.targetVersion) sourceHashSet.add(String(tr.targetVersion));
            for (const app of tr?.applied ?? []) {
              if (!app?.id) continue;
              if (app.action === 'stage_draft') {
                addDraft({ draftId: app.id });
              } else if (app.action === 'discard_draft') {
                pendingDraftMap.delete(app.id);
              } else {
                addCommitted({
                  id: app.id,
                  action: app.action ?? 'committed',
                  publication: app.publication ?? 'candidate',
                  version: app.version ?? null,
                });
              }
            }
            for (const escId of tr?.escalationIds ?? []) {
              if (escId) addReview({ reviewId: escId, status: 'pending_final' });
            }
          }
        }
      } catch {}
    }

    // 2. Scan committed_turns_json for submit_learning_result tool calls & responses
    const opTitleById = new Map();
    for (const msg of Array.isArray(turns) ? turns : []) {
      if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fnName = tc?.function?.name ?? tc?.name;
          if (fnName !== 'submit_learning_result') continue;
          const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? '{}';
          let parsed = null;
          try { parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs; } catch {}
          if (!parsed || typeof parsed !== 'object') continue;
          for (const op of Array.isArray(parsed.operations) ? parsed.operations : []) {
            if (op?.id && op?.title) opTitleById.set(op.id, String(op.title).slice(0, 60));
          }
          for (const tr of Array.isArray(parsed.target_results) ? parsed.target_results : []) {
            if (tr?.outcome === 'insufficient_evidence' && tr?.missingCondition) {
              addGap({ relatedEntryId: tr.relatedEntryId ?? null, missingCondition: tr.missingCondition });
            }
          }
          for (const rf of Array.isArray(parsed.review_flags) ? parsed.review_flags : []) {
            addReview({ id: rf?.id ?? rf?.targetRef ?? null, flagType: rf?.flagType ?? null, status: 'open' });
          }
          for (const esc of Array.isArray(parsed.escalations) ? parsed.escalations : []) {
            const tids = Array.isArray(esc?.targetIds) ? esc.targetIds : (esc?.targetId ? [esc.targetId] : []);
            addReview({
              reviewId: esc?.escalationId ?? null,
              id: tids[0] ?? null,
              flagType: esc?.escalationKind ?? esc?.kind ?? 'major_modification',
              status: 'pending_final',
            });
          }
        }
      } else if (msg?.role === 'tool' && msg?.name === 'submit_learning_result') {
        let parsed = null;
        try { parsed = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content; } catch {}
        if (!parsed || typeof parsed !== 'object') continue;
        for (const c of Array.isArray(parsed.committed) ? parsed.committed : []) {
          if (!c?.id) continue;
          addCommitted({
            id: c.id,
            action: c.action ?? 'committed',
            publication: c.publication ?? 'candidate',
            version: c.version ?? null,
            title: c.title ?? opTitleById.get(c.id) ?? null,
          });
        }
        for (const d of Array.isArray(parsed.stagedDrafts) ? parsed.stagedDrafts : []) {
          addDraft(d);
        }
      }
    }

    const committedIds = [...committedMap.keys()];
    const hasNamedProject = Boolean(projectKey && projectKey !== 'unassigned');

    // 3. Query waiting deferred_gaps from stateDb
    if (this.db && (hasNamedProject || committedIds.length > 0)) {
      try {
        if (hasNamedProject) {
          const rows = this.db.prepare("SELECT related_entry_id, missing_condition FROM deferred_gaps WHERE status = 'waiting' AND project_key = ? LIMIT 24").all(projectKey);
          for (const r of rows) addGap({ relatedEntryId: r.related_entry_id, missingCondition: r.missing_condition });
        }
        if (committedIds.length > 0) {
          const ph = committedIds.slice(0, 60).map(() => '?').join(',');
          const rows = this.db.prepare(`SELECT related_entry_id, missing_condition FROM deferred_gaps WHERE status = 'waiting' AND related_entry_id IN (${ph}) LIMIT 24`).all(...committedIds.slice(0, 60));
          for (const r of rows) addGap({ relatedEntryId: r.related_entry_id, missingCondition: r.missing_condition });
        }
      } catch {}
    }

    // 4. Query pending session_drafts from stateDb
    if (this.db && hasNamedProject) {
      try {
        const rows = this.db.prepare("SELECT draft_id, zone, title, summary FROM session_drafts WHERE status = 'pending' AND expires_at > ? AND project_key = ? ORDER BY updated_at DESC LIMIT 16").all(now, projectKey);
        for (const r of rows) addDraft(r);
      } catch {}
    }

    // 5. Enrich committed entry metadata & fetch open/pending_final review_cases from indexDb
    if (indexDb && committedIds.length > 0) {
      const idsBatch = committedIds.slice(0, 80);
      const ph = idsBatch.map(() => '?').join(',');
      try {
        const entRows = indexDb.prepare(`
          SELECT id, title, publication, version
          FROM entries
          WHERE space = 'main' AND lifecycle = 'active' AND id IN (${ph})
          ORDER BY publication = 'published' DESC
        `).all(...idsBatch);
        for (const er of entRows) {
          const cur = committedMap.get(er.id);
          if (!cur) continue;
          if (!cur.title && er.title) cur.title = String(er.title).slice(0, 60);
          if (er.publication === 'published') cur.publication = 'published';
          if (!cur.version && er.version) cur.version = String(er.version).slice(0, 16);
        }
      } catch {}
      try {
        const revRows = indexDb.prepare(`
          SELECT review_id, id, flag_type, status
          FROM review_cases
          WHERE status IN ('open', 'pending_final') AND id IN (${ph})
          ORDER BY created_at DESC
          LIMIT 16
        `).all(...idsBatch);
        for (const rr of revRows) {
          addReview({
            reviewId: rr.review_id,
            id: rr.id,
            flagType: rr.flag_type,
            status: rr.status,
          });
        }
      } catch {}
    }

    return {
      sourceHashes: [...sourceHashSet],
      committedEntries: [...committedMap.values()],
      deferredGaps: [...deferredGapMap.values()],
      pendingDrafts: [...pendingDraftMap.values()],
      openReviews: [...openReviewMap.values()],
    };
  }

  // Shared atomic segment rollover preserving continuity anchors into bounded PEC summary
  _performSegmentRollover({
    session,
    seg,
    turns = [],
    prevSummary = null,
    frozenPrefixJson,
    accessUpdates = {},
    indexDb = null,
    now = Date.now(),
  }) {
    let access = {};
    try { access = JSON.parse(session.access_state_json || '{}') ?? {}; } catch {}
    Object.assign(access, accessUpdates);

    const unitCountRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM learning_units WHERE conv_id = ? AND seg_id = ? AND settled = 1')
      .get(session.conv_id, seg.seg_id);
    const settledUnits = Number(unitCountRow?.c ?? 0);
    const anchors = this.collectSegmentAnchors(session.conv_id, seg.seg_id, {
      turns,
      projectKey: session.project_key,
      indexDb,
      now,
    });
    const summary = this.buildBoundedSummary(turns, {
      sourceHashes: anchors.sourceHashes,
      committedEntries: anchors.committedEntries,
      deferredGaps: anchors.deferredGaps,
      pendingDrafts: anchors.pendingDrafts,
      openReviews: anchors.openReviews,
      previousSummary: prevSummary,
      unitCount: settledUnits,
    });
    const nextOrdinal = seg.ordinal + 1;
    const nextSegId = `seg-${nextOrdinal}-${crypto.randomBytes(4).toString('hex')}`;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE conversation_segments SET closed_at = ?, committed_turns_json = '[]', apec_draft_json = NULL WHERE seg_id = ?")
        .run(now, seg.seg_id);
      this.db.prepare(`
        INSERT INTO conversation_segments (
          seg_id, conv_id, ordinal, frozen_prefix_json, apec_draft_json, pec_summary_json, committed_turns_json, created_at, closed_at
        ) VALUES (?, ?, ?, ?, NULL, ?, '[]', ?, NULL)
      `).run(nextSegId, session.conv_id, nextOrdinal, frozenPrefixJson, JSON.stringify(summary), now);
      this.db.prepare('UPDATE learning_sessions SET active_seg_id = ?, access_state_json = ?, token_watermark = ?, updated_at = ? WHERE conv_id = ?')
        .run(nextSegId, JSON.stringify(access), estimateTokens(frozenPrefixJson + JSON.stringify(summary)), now, session.conv_id);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return { fromSegId: seg.seg_id, toSegId: nextSegId, segId: nextSegId, pecSummary: summary };
  }

  // Upgrade a segment whose frozen prefix protocol version is outdated while preserving history via bounded PEC summary.
  rolloverSegmentForPrefixUpgrade({ convId, newFrozenPrefix, accessScopeHash = null, modelKey = null, indexDb = null, now = Date.now() } = {}) {
    const session = this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!session) return { action: 'none', segId: null, pecSummary: null };
    const seg = this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(session.active_seg_id);
    if (!seg) return { action: 'none', segId: null, pecSummary: null };

    let turns = [];
    let prevSummary = null;
    try { turns = JSON.parse(seg.committed_turns_json || '[]'); } catch {}
    try { prevSummary = seg.pec_summary_json ? JSON.parse(seg.pec_summary_json) : null; } catch {}
    if (!Array.isArray(turns)) turns = [];

    const normalizedModelKey = typeof modelKey === 'string' && modelKey.trim()
      ? modelKey.trim().toLowerCase()
      : null;

    let access = {};
    try { access = JSON.parse(session.access_state_json || '{}') ?? {}; } catch {}
    if (accessScopeHash) access.prefixAccessHash = accessScopeHash;
    if (normalizedModelKey) access.lastModelKey = normalizedModelKey;

    const prefixJson = JSON.stringify(newFrozenPrefix);
    if (turns.length === 0 && !prevSummary) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('UPDATE conversation_segments SET frozen_prefix_json = ? WHERE seg_id = ?')
          .run(prefixJson, seg.seg_id);
        this.db.prepare('UPDATE learning_sessions SET access_state_json = ?, token_watermark = ?, updated_at = ? WHERE conv_id = ?')
          .run(JSON.stringify(access), estimateTokens(prefixJson), now, convId);
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw err;
      }
      return { action: 'prefix_updated_in_place', segId: seg.seg_id, pecSummary: null };
    }

    const rolled = this._performSegmentRollover({
      session,
      seg,
      turns,
      prevSummary,
      frozenPrefixJson: prefixJson,
      accessUpdates: {
        ...(accessScopeHash ? { prefixAccessHash: accessScopeHash } : {}),
        ...(normalizedModelKey ? { lastModelKey: normalizedModelKey } : {}),
        lastLlmAt: null,
      },
      indexDb,
      now,
    });
    return {
      action: 'prefix_upgraded_segment',
      fromSegId: rolled.fromSegId,
      toSegId: rolled.toSegId,
      segId: rolled.segId,
      pecSummary: rolled.pecSummary,
    };
  }

  // Collapse cold/cross-model segment turns into a bounded PEC baton while keeping frozen_prefix_json 100% byte-identical.
  rolloverSegmentForCacheInvalidation({ convId, reason = 'cache_ttl_expired', modelKey = null, accessScopeHash = null, indexDb = null, now = Date.now() } = {}) {
    const session = this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!session) return { action: 'none', reason, segId: null, pecSummary: null };
    const seg = this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(session.active_seg_id);
    if (!seg) return { action: 'none', reason, segId: null, pecSummary: null };

    let turns = [];
    let prevSummary = null;
    try { turns = JSON.parse(seg.committed_turns_json || '[]'); } catch {}
    try { prevSummary = seg.pec_summary_json ? JSON.parse(seg.pec_summary_json) : null; } catch {}
    if (!Array.isArray(turns)) turns = [];

    const normalizedModelKey = typeof modelKey === 'string' && modelKey.trim()
      ? modelKey.trim().toLowerCase()
      : null;

    if (turns.length === 0) {
      let access = {};
      try { access = JSON.parse(session.access_state_json || '{}') ?? {}; } catch {}
      let changed = false;
      if (accessScopeHash && access.prefixAccessHash !== accessScopeHash) {
        access.prefixAccessHash = accessScopeHash;
        changed = true;
      }
      if (normalizedModelKey && access.lastModelKey !== normalizedModelKey) {
        access.lastModelKey = normalizedModelKey;
        changed = true;
      }
      if (changed) {
        this.db.prepare('UPDATE learning_sessions SET access_state_json = ?, updated_at = ? WHERE conv_id = ?')
          .run(JSON.stringify(access), now, convId);
      }
      return { action: 'none', reason, segId: seg.seg_id, pecSummary: prevSummary };
    }

    const droppedTurnsTokens = estimateTokens(seg.committed_turns_json || '[]');
    const rolled = this._performSegmentRollover({
      session,
      seg,
      turns,
      prevSummary,
      frozenPrefixJson: seg.frozen_prefix_json,
      accessUpdates: {
        ...(accessScopeHash ? { prefixAccessHash: accessScopeHash } : {}),
        ...(normalizedModelKey ? { lastModelKey: normalizedModelKey } : {}),
        lastLlmAt: null,
        lastPreRolloverReason: reason,
        lastPreRolloverAt: now,
      },
      indexDb,
      now,
    });
    return {
      action: 'cache_pre_rolled_over',
      reason,
      fromSegId: rolled.fromSegId,
      toSegId: rolled.toSegId,
      segId: rolled.segId,
      droppedTurnsCount: turns.length,
      droppedTurnsTokens,
      pecSummary: rolled.pecSummary,
    };
  }

  // Fetch the live active conversation_segment row for a session (MUST be called before every unit creation!)
  getActiveSegment(convId) {
    if (!convId) return null;
    const sess = this.db.prepare('SELECT active_seg_id FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!sess?.active_seg_id) return null;
    return this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(sess.active_seg_id) ?? null;
  }

  // Match active session by (namespace, projectKey) + topicOverlap (or explicitConversationId / empty-topic project reuse);
  // ALWAYS open fresh session when project, mode, authorization scope, or includeMemoryContext changes!
  selectOrCreateSession({
    namespace = 'formal',
    mode = null,
    projectKey = 'unassigned',
    categoryId = null,
    topicText = '',
    includeMemoryContext = true,
    authScopeKey = 'default',
    explicitConversationId = null,
    origin = 'manual',
    frozenPrefix = [],
    now = Date.now(),
  }) {
    // targetOnly (includeMemoryContext === false) MUST ALWAYS use an isolated blank session!
    if (!includeMemoryContext) {
      return this._createSession({
        namespace: `${namespace}:targetOnly`,
        projectKey,
        categoryId,
        topics: [...topicTerms(topicText)].slice(0, 40),
        accessState: { includeMemoryContext: false, authScopeKey, ...(mode ? { mode } : {}) },
        frozenPrefix: [], // Zero @core, zero previews!
        now,
      });
    }

    const incomingTerms = topicTerms(topicText);

    // Optional explicit conversation binding (still enforces namespace, project, mode, and authScope boundaries!)
    if (typeof explicitConversationId === 'string' && explicitConversationId.trim()) {
      const explicitRow = this.db
        .prepare("SELECT * FROM learning_sessions WHERE conv_id = ? AND status = 'active'")
        .get(explicitConversationId.trim());
      if (explicitRow && explicitRow.namespace === namespace && explicitRow.project_key === projectKey) {
        let access = {};
        try { access = JSON.parse(explicitRow.access_state_json || '{}') ?? {}; } catch {}
        const modeCompatible = !mode || !access.mode || access.mode === mode;
        const autoAllowed = origin !== 'dream' || access.allowAutoLearning !== false;
        if (Boolean(access.includeMemoryContext) === Boolean(includeMemoryContext) && access.authScopeKey === authScopeKey && modeCompatible && autoAllowed) {
          const seg = this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(explicitRow.active_seg_id);
          const mergedTopics = [...new Set([...JSON.parse(explicitRow.topics_json || '[]'), ...incomingTerms])].slice(0, 80);
          const hasStoredTurns = typeof seg?.committed_turns_json === 'string' && seg.committed_turns_json.trim() !== '' && seg.committed_turns_json.trim() !== '[]';
          if (access.lastLlmAt == null && hasStoredTurns && Number(explicitRow.updated_at) > 0) {
            access.lastLlmAt = Number(explicitRow.updated_at);
            this.db.prepare('UPDATE learning_sessions SET topics_json = ?, access_state_json = ?, updated_at = ? WHERE conv_id = ?').run(
              JSON.stringify(mergedTopics), JSON.stringify(access), now, explicitRow.conv_id,
            );
          } else {
            this.db.prepare('UPDATE learning_sessions SET topics_json = ?, updated_at = ? WHERE conv_id = ?').run(
              JSON.stringify(mergedTopics), now, explicitRow.conv_id,
            );
          }
          const refreshed = this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(explicitRow.conv_id);
          return { session: refreshed, segment: seg, reused: true };
        }
      }
    }

    const candidates = this.db
      .prepare("SELECT * FROM learning_sessions WHERE namespace = ? AND project_key = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 12")
      .all(namespace, projectKey);

    let best = null;
    let bestScore = -1;

    for (const row of candidates) {
      const access = JSON.parse(row.access_state_json || '{}');
      if (Boolean(access.includeMemoryContext) !== Boolean(includeMemoryContext) || access.authScopeKey !== authScopeKey) {
        continue; // Never cross authorization/context scope boundaries!
      }
      if (mode && access.mode && access.mode !== mode) {
        continue; // Never reuse a frozen system prefix generated for a different learning mode!
      }
      if (origin === 'dream' && access.allowAutoLearning === false) {
        continue;
      }
      const existingTerms = new Set(JSON.parse(row.topics_json || '[]'));
      const sameCategory = Boolean(categoryId && row.category_id === categoryId);
      const categoryCompatible = !categoryId || !row.category_id || row.category_id === categoryId;

      if (incomingTerms.size === 0) {
        // Generic same-project continuation (no explicit topicText): reuse most recent compatible active session
        if (!categoryCompatible) continue;
        const score = sameCategory ? 0.6 : 0.4;
        if (score > bestScore) {
          best = row;
          bestScore = score;
        }
        continue;
      }

      if (existingTerms.size === 0 && categoryCompatible) {
        const score = sameCategory ? 0.55 : 0.38;
        if (score > bestScore) {
          best = row;
          bestScore = score;
        }
        continue;
      }

      const { overlap } = topicOverlap(incomingTerms, existingTerms);
      const score = overlap + (sameCategory ? 0.25 : 0);
      if (score >= 0.35 && score > bestScore) {
        best = row;
        bestScore = score;
      }
    }

    if (best) {
      const seg = this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(best.active_seg_id);
      const mergedTopics = [...new Set([...JSON.parse(best.topics_json || '[]'), ...incomingTerms])].slice(0, 80);
      const nextCat = best.category_id ?? categoryId ?? null;
      let access = {};
      try { access = JSON.parse(best.access_state_json || '{}') ?? {}; } catch {}
      const hasStoredTurns = typeof seg?.committed_turns_json === 'string' && seg.committed_turns_json.trim() !== '' && seg.committed_turns_json.trim() !== '[]';
      if (access.lastLlmAt == null && hasStoredTurns && Number(best.updated_at) > 0) {
        access.lastLlmAt = Number(best.updated_at);
        this.db.prepare('UPDATE learning_sessions SET topics_json = ?, category_id = ?, access_state_json = ?, updated_at = ? WHERE conv_id = ?').run(
          JSON.stringify(mergedTopics), nextCat, JSON.stringify(access), now, best.conv_id,
        );
      } else {
        this.db.prepare('UPDATE learning_sessions SET topics_json = ?, category_id = ?, updated_at = ? WHERE conv_id = ?').run(
          JSON.stringify(mergedTopics), nextCat, now, best.conv_id,
        );
      }
      const refreshed = this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(best.conv_id);
      return { session: refreshed, segment: seg, reused: true };
    }

    return this._createSession({
      namespace,
      projectKey,
      categoryId,
      topics: [...incomingTerms].slice(0, 80),
      accessState: { includeMemoryContext: true, authScopeKey, ...(mode ? { mode } : {}) },
      frozenPrefix,
      now,
    });
  }

  _createSession({ namespace, projectKey, categoryId, topics, accessState, frozenPrefix, now }) {
    const convId = `conv-${now}-${crypto.randomBytes(5).toString('hex')}`;
    const segId = `seg-1-${crypto.randomBytes(4).toString('hex')}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO learning_sessions (
          conv_id, namespace, project_key, category_id, active_seg_id,
          topics_json, access_state_json, token_watermark, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?)
      `).run(convId, namespace, projectKey, categoryId, segId, JSON.stringify(topics), JSON.stringify(accessState), now);

      this.db.prepare(`
        INSERT INTO conversation_segments (
          seg_id, conv_id, ordinal, frozen_prefix_json, apec_draft_json, pec_summary_json, committed_turns_json, created_at, closed_at
        ) VALUES (?, ?, 1, ?, NULL, NULL, '[]', ?, NULL)
      `).run(segId, convId, JSON.stringify(frozenPrefix), now);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return {
      session: this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(convId),
      segment: this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(segId),
      reused: false,
    };
  }

  // Build deterministic 0-LLM evidence-bounded PEC baton (NEVER independent evidence, ZERO thinkingTail, lossless multi-hop anchor accumulation!)
  buildBoundedSummary(
    turns,
    {
      sourceHashes = [],
      counterexampleRefs = [],
      committedEntries = [],
      deferredGaps = [],
      pendingDrafts = [],
      openReviews = [],
      previousSummary = null,
      unitCount = 0,
    } = {},
  ) {
    const prev = previousSummary && typeof previousSummary === 'object' ? previousSummary : null;
    const mergedSourceHashes = [...new Set([...(prev?.sourceHashes ?? []), ...sourceHashes].filter(Boolean))];
    const mergedCounterexamples = [...new Set([...(prev?.counterexampleRefs ?? []), ...counterexampleRefs].filter(Boolean))];

    // Lossless cumulative anchor map across hops (deduplicated by entry id, keeping latest committed state)
    const entryMap = new Map();
    for (const item of prev?.committedEntries ?? []) {
      if (item?.id) entryMap.set(item.id, item);
    }
    for (const item of committedEntries ?? []) {
      if (item?.id) {
        const prevItem = entryMap.get(item.id) ?? {};
        entryMap.set(item.id, {
          id: item.id,
          action: item.action ?? prevItem.action ?? 'committed',
          publication: item.publication ?? prevItem.publication ?? 'candidate',
          ...((item.version ?? prevItem.version) ? { version: String(item.version ?? prevItem.version).slice(0, 16) } : {}),
          ...((item.title ?? prevItem.title) ? { title: String(item.title ?? prevItem.title).slice(0, 60) } : {}),
        });
      }
    }

    const gapSet = new Map();
    for (const g of [...(prev?.deferredGaps ?? []), ...(deferredGaps ?? [])]) {
      const key = `${g?.relatedEntryId ?? ''}:${g?.missingCondition ?? ''}`;
      if (g?.missingCondition && !gapSet.has(key)) {
        gapSet.set(key, {
          ...(g.relatedEntryId ? { relatedEntryId: g.relatedEntryId } : {}),
          missingCondition: String(g.missingCondition).slice(0, 140),
        });
      }
    }

    const draftMap = new Map();
    for (const d of [...(prev?.pendingDrafts ?? []), ...(pendingDrafts ?? [])]) {
      const dId = d?.draftId ?? d?.draft_id;
      if (!dId) continue;
      draftMap.set(dId, {
        draftId: dId,
        ...(d.zone ? { zone: d.zone } : {}),
        ...(d.title ? { title: String(d.title).slice(0, 80) } : {}),
        ...(d.summary ? { summary: String(d.summary).slice(0, 120) } : {}),
      });
    }

    const reviewMap = new Map();
    for (const r of [...(prev?.openReviews ?? []), ...(openReviews ?? [])]) {
      const key = r?.reviewId || `${r?.id ?? ''}:${r?.flagType ?? ''}`;
      if (!key || key === ':') continue;
      reviewMap.set(key, {
        ...(r.reviewId ? { reviewId: r.reviewId } : {}),
        ...(r.id ? { id: r.id } : {}),
        ...(r.flagType ? { flagType: r.flagType } : {}),
        ...(r.status ? { status: r.status } : {}),
      });
    }

    const trailingAtomic = takeTrailingAtomicMessages(turns, 4);
    return {
      schema: 'ym-pec-summary-v2',
      isIndependentEvidence: false, // Hard boundary invariant!
      hopCount: Number(prev?.hopCount ?? 0) + 1,
      unitCount: Number(prev?.unitCount ?? 0) + Number(unitCount || 0),
      turnCount: Number(prev?.turnCount ?? 0) + turns.length,
      sourceHashes: mergedSourceHashes.slice(-64),
      counterexampleRefs: mergedCounterexamples.slice(-24),
      committedEntries: [...entryMap.values()].slice(-40),
      deferredGaps: [...gapSet.values()].slice(-24),
      pendingDrafts: [...draftMap.values()].slice(-16),
      openReviews: [...reviewMap.values()].slice(-16),
      digestPoints: trailingAtomic.map((t) => ({
        role: t.role,
        ...(Array.isArray(t.tool_calls) && t.tool_calls.length > 0
          ? { toolCallIds: t.tool_calls.map((c) => c.id), toolNames: t.tool_calls.map((c) => c.function?.name ?? c.name) }
          : {}),
        ...(t.tool_call_id ? { toolCallId: t.tool_call_id, name: t.name } : {}),
        summary: String(t.content ?? '').slice(0, 120),
      })),
      createdAt: new Date().toISOString(),
    };
  }

  // Append compacted committed turns (noise frames dropped & prior-turn reasoning_content stripped) to active conversation segment
  appendCommittedTurns(convId, newTurns = [], { now = Date.now(), modelKey = null } = {}) {
    const session = this.db.prepare('SELECT active_seg_id, access_state_json FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!session) return null;
    const seg = this.db.prepare('SELECT committed_turns_json FROM conversation_segments WHERE seg_id = ?').get(session.active_seg_id);
    if (!seg) return null;
    const existing = JSON.parse(seg.committed_turns_json || '[]');
    const cleanedNew = compactCommittedTurns(newTurns);
    const combined = [...existing, ...cleanedNew];
    this.db.prepare('UPDATE conversation_segments SET committed_turns_json = ? WHERE seg_id = ?')
      .run(JSON.stringify(combined), session.active_seg_id);
    if (cleanedNew.length > 0) {
      let access = {};
      try { access = JSON.parse(session.access_state_json || '{}') ?? {}; } catch {}
      access.lastLlmAt = now;
      const normalizedModelKey = typeof modelKey === 'string' && modelKey.trim()
        ? modelKey.trim().toLowerCase()
        : null;
      if (normalizedModelKey) access.lastModelKey = normalizedModelKey;
      this.db.prepare('UPDATE learning_sessions SET access_state_json = ?, updated_at = ? WHERE conv_id = ?')
        .run(JSON.stringify(access), now, convId);
    } else {
      this.db.prepare('UPDATE learning_sessions SET updated_at = ? WHERE conv_id = ?').run(now, convId);
    }
    return { segId: session.active_seg_id, totalTurns: combined.length };
  }

  // Evaluate APEC / PEC watermarks (Dynamic Quality-Capped Generalized EOQ when `profile` is provided, legacy ratios otherwise)
  checkAndApplyCompression({
    convId,
    profile = null,
    indexDb = null,
    maxInputTokens = 160_000,
    apecRatio = 0.55,
    pecRatio = 0.79,
    qualityCapTokens = null,
    minUnitsBeforeSwitch = 2,
    sourceHashes = [],
    counterexampleRefs = [],
    committedEntries = [],
    deferredGaps = [],
    now = Date.now(),
  }) {
    const session = this.db.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(convId);
    if (!session) return { action: 'none' };
    const seg = this.db.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(session.active_seg_id);
    if (!seg) return { action: 'none' };

    const turns = JSON.parse(seg.committed_turns_json || '[]');
    const prefix = JSON.parse(seg.frozen_prefix_json || '[]');
    const prevSummary = seg.pec_summary_json ? JSON.parse(seg.pec_summary_json) : null;
    const prefixTokens = estimateTokens(JSON.stringify(prefix));
    const turnsTokens = estimateTokens(JSON.stringify(turns));
    const totalTokens = prefixTokens + turnsTokens;
    this.db.prepare('UPDATE learning_sessions SET token_watermark = ?, updated_at = ? WHERE conv_id = ?').run(totalTokens, now, convId);

    const unitCountRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM learning_units WHERE conv_id = ? AND seg_id = ? AND settled = 1')
      .get(convId, seg.seg_id);
    const settledUnits = Number(unitCountRow?.c ?? 0);
    const ratio = totalTokens / Math.max(1, maxInputTokens);

    let pecTokens = Math.max(1, Math.floor(maxInputTokens * pecRatio));
    let apecTokens = Math.max(1, Math.floor(maxInputTokens * apecRatio));
    let thresholdInfo = { mode: 'static_ratio', pecTokens, apecTokens };

    if (profile) {
      const avgUnitGrowth = settledUnits > 0 ? Math.round(turnsTokens / settledUnits) : 5_000;
      const estimatedRewrite = prevSummary ? estimateTokens(JSON.stringify(prevSummary)) + 300 : 800;
      thresholdInfo = computeDynamicPecThresholds({
        profile,
        maxInputTokens,
        apecRatio,
        pecRatio,
        qualityCapTokens,
        sharedPrefixTokens: prefixTokens,
        rewriteTokens: estimatedRewrite,
        stepGrowthTokens: avgUnitGrowth,
      });
      pecTokens = thresholdInfo.pecTokens;
      apecTokens = thresholdInfo.apecTokens;
    }

    // Turn-1 anti-thrash guard: when using dynamic EOQ, wait until at least `minUnitsBeforeSwitch` settled units unless hitting hard ratio ceiling
    const hitHardCap = ratio >= pecRatio;
    const hitPec = totalTokens >= pecTokens && (!profile || settledUnits >= minUnitsBeforeSwitch || hitHardCap);

    // Atomic PEC switch to new conversation_segment preserving byte-0 frozen_prefix_json identically!
    if (hitPec) {
      const anchors = this.collectSegmentAnchors(convId, seg.seg_id, {
        turns,
        projectKey: session.project_key,
        indexDb,
        now,
      });
      const summary = this.buildBoundedSummary(turns, {
        sourceHashes: [...anchors.sourceHashes, ...sourceHashes],
        counterexampleRefs,
        committedEntries: [...anchors.committedEntries, ...committedEntries],
        deferredGaps: [...anchors.deferredGaps, ...deferredGaps],
        pendingDrafts: anchors.pendingDrafts,
        openReviews: anchors.openReviews,
        previousSummary: prevSummary,
        unitCount: settledUnits,
      });
      const nextOrdinal = seg.ordinal + 1;
      const nextSegId = `seg-${nextOrdinal}-${crypto.randomBytes(4).toString('hex')}`;

      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare("UPDATE conversation_segments SET closed_at = ?, committed_turns_json = '[]', apec_draft_json = NULL WHERE seg_id = ?").run(now, seg.seg_id);
        this.db.prepare(`
          INSERT INTO conversation_segments (
            seg_id, conv_id, ordinal, frozen_prefix_json, apec_draft_json, pec_summary_json, committed_turns_json, created_at, closed_at
          ) VALUES (?, ?, ?, ?, NULL, ?, '[]', ?, NULL)
        `).run(nextSegId, convId, nextOrdinal, seg.frozen_prefix_json, JSON.stringify(summary), now);
        this.db.prepare('UPDATE learning_sessions SET active_seg_id = ?, token_watermark = ?, updated_at = ? WHERE conv_id = ?')
          .run(nextSegId, estimateTokens(seg.frozen_prefix_json + JSON.stringify(summary)), now, convId);
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw err;
      }
      return { action: 'pec_switched', fromSegId: seg.seg_id, toSegId: nextSegId, ratio, totalTokens, thresholds: thresholdInfo, summary };
    }

    // Prepare APEC draft deterministically in background (0 LLM calls)
    if (totalTokens >= apecTokens && !seg.apec_draft_json) {
      const anchors = this.collectSegmentAnchors(convId, seg.seg_id, {
        turns,
        projectKey: session.project_key,
        indexDb,
        now,
      });
      const draft = this.buildBoundedSummary(turns, {
        sourceHashes: [...anchors.sourceHashes, ...sourceHashes],
        counterexampleRefs,
        committedEntries: [...anchors.committedEntries, ...committedEntries],
        deferredGaps: [...anchors.deferredGaps, ...deferredGaps],
        pendingDrafts: anchors.pendingDrafts,
        openReviews: anchors.openReviews,
        previousSummary: prevSummary,
        unitCount: settledUnits,
      });
      this.db.prepare('UPDATE conversation_segments SET apec_draft_json = ? WHERE seg_id = ?').run(JSON.stringify(draft), seg.seg_id);
      return { action: 'apec_draft_prepared', segId: seg.seg_id, ratio, totalTokens, thresholds: thresholdInfo, draft };
    }

    return { action: 'none', ratio, totalTokens, thresholds: thresholdInfo };
  }

  // Strip rejected frames & redundant embedded snapshots, then Brotli-archive committed unit to .ym-runtime/conversations/<unitId>.json.br
  compactAndArchiveUnit(unitId, rawUnitRecord) {
    const layout = resolveLayout(this.root, { host: this.host, runtimeDir: this.runtimeDir });
    ensureDir(layout.conversationsDir);
    const compacted = {
      schema: 'ym-unit-audit-v1',
      unitId,
      convId: rawUnitRecord.convId,
      segId: rawUnitRecord.segId,
      taskId: rawUnitRecord.taskId,
      mode: rawUnitRecord.mode,
      settled: true,
      // Strip rejected frames & bulky embedded snapshots; keep committed turns & provenance refs
      committedTurns: (rawUnitRecord.turns ?? []).filter((t) => !t.rejected).map((t) => ({
        role: t.role,
        summary: typeof t.content === 'string' ? t.content.slice(0, 1200) : '',
        refs: t.refs ?? [],
      })),
      finalSummary: rawUnitRecord.finalSummary ?? null,
      archivedAt: new Date().toISOString(),
    };
    const filePath = path.join(layout.conversationsDir, `${unitId}.json.br`);
    const compressed = zlib.brotliCompressSync(Buffer.from(JSON.stringify(compacted), 'utf8'), {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
    });
    writeBytesAtomic(filePath, compressed);
    return { filePath, compressedBytes: compressed.length };
  }
}
