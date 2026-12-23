import fs from 'node:fs';
import path from 'node:path';
import { statSafe } from '../core/fs-atomic.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor } from '../core/data-access.mjs';

export function readCorpusRecordAt(root, row) {
  if (!row?.part_rel_path || !Number.isInteger(row.byte_length) || row.byte_length <= 0) return null;
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return null;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset ?? 0);
    return JSON.parse(buf.toString('utf8').trim());
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export function formatCorpusRecordText(record) {
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  return messages.map((m, i) => `[${i}] ${m.role}(${m.kind || 'text'}): ${m.content}`).join('\n\n');
}

function getOccurredAt(row, record) {
  if (record?.time?.completedAt) return String(record.time.completedAt).slice(0, 10);
  if (row?.completed_at) {
    try { return new Date(row.completed_at).toISOString().slice(0, 10); } catch {}
  }
  return null;
}

function computePrivacyFloor(record, row, policy) {
  const fullText = (record?.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
  return classifyLocalPrivacyFloor({
    text: fullText,
    privacy: record?.privacy ?? null,
    sensitivity: record?.sensitivity ?? null,
    tags: record?.tags ?? [],
    sourcePath: row?.part_rel_path ?? record?.source?.originalFile ?? null,
    policy,
  });
}

function sortRecordsStably(entries) {
  return [...entries].sort((a, b) => {
    const seqA = Number.isInteger(a.record?.source?.turnSeq) ? a.record.source.turnSeq : null;
    const seqB = Number.isInteger(b.record?.source?.turnSeq) ? b.record.source.turnSeq : null;
    if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
    const timeDiff = (a.row.completed_at ?? 0) - (b.row.completed_at ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return (a.row.record_id ?? 0) - (b.row.record_id ?? 0);
  });
}

function isDescendantOf(candidate, targetTurnId, byTurnId) {
  const visited = new Set();
  let cur = candidate;
  while (cur) {
    const tid = cur.record?.source?.turnId;
    if (!tid || visited.has(tid)) return false;
    visited.add(tid);
    const parentId = cur.record?.source?.parentTurnId;
    if (!parentId) return false;
    if (parentId === targetTurnId) return true;
    cur = byTurnId.get(parentId) ?? null;
  }
  return false;
}

// Continuous Session Window Resolver (v0.16 M3 §5.1, T08, T11)
// Strictly isolates same (platform, session_id) and branch lineage, enforces per-turn dataAccess,
// and keeps target text/codepoints strictly separated from neighbors.
export function loadCorpusSessionWindow(
  root,
  indexDb,
  corpusId,
  {
    beforeTurns = 2,
    afterTurns = 1,
    maxContextChars = 4000,
    excludeCorpusIds = null,
    includeTarget = true,
    profile = null,
    policy = null,
    recipient = 'session_window',
  } = {},
) {
  if (!root || !indexDb || !corpusId) return null;
  const targetRow = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(corpusId);
  if (!targetRow) return null;

  // Uses idx_corpus_session_time(platform, session_id, completed_at, record_id)
  const sessionRows = indexDb.prepare(`
    SELECT * FROM corpus_records
    WHERE platform = ? AND session_id = ?
    ORDER BY completed_at ASC, record_id ASC
  `).all(targetRow.platform, targetRow.session_id);

  const targetIdx = sessionRows.findIndex((r) => r.corpus_id === corpusId);
  if (targetIdx < 0) return null;

  const sliceStart = Math.max(0, targetIdx - 40);
  const sliceEnd = Math.min(sessionRows.length, targetIdx + 41);
  const loaded = [];
  for (let i = sliceStart; i < sliceEnd; i++) {
    const row = sessionRows[i];
    const record = readCorpusRecordAt(root, row);
    if (!record) continue;
    loaded.push({ row, record });
  }

  const ordered = sortRecordsStably(loaded);
  const targetEntry = ordered.find((e) => e.row.corpus_id === corpusId);
  if (!targetEntry) return null;

  const targetFloor = computePrivacyFloor(targetEntry.record, targetEntry.row, policy);
  if (profile) {
    assertProfileDataAccess(profile, [{ id: targetEntry.row.corpus_id, privacyFloor: targetFloor }], {
      recipient,
      policy,
    });
  }

  const targetTurnId = targetEntry.record?.source?.turnId ?? null;
  const targetParentId = targetEntry.record?.source?.parentTurnId ?? null;
  const targetBranchId = targetEntry.record?.source?.branchId ?? null;
  const hasExplicitBranching = Boolean(targetParentId || targetBranchId);

  const byTurnId = new Map();
  for (const e of ordered) {
    const tid = e.record?.source?.turnId;
    if (tid) byTurnId.set(tid, e);
  }

  let beforeCandidates = [];
  let afterCandidates = [];

  if (hasExplicitBranching) {
    if (targetParentId) {
      // Walk strict ancestor chain backwards with cycle guard
      const visited = new Set([targetTurnId]);
      let curParent = targetParentId;
      while (curParent && !visited.has(curParent)) {
        visited.add(curParent);
        const parentEntry = byTurnId.get(curParent);
        if (!parentEntry) break;
        const pBranch = parentEntry.record?.source?.branchId ?? null;
        if (targetBranchId && pBranch && pBranch !== targetBranchId) {
          curParent = parentEntry.record?.source?.parentTurnId ?? null;
          continue;
        }
        beforeCandidates.push(parentEntry);
        curParent = parentEntry.record?.source?.parentTurnId ?? null;
      }
      // Keep chronological order (oldest -> nearest predecessor)
      beforeCandidates.reverse();
    } else {
      const tPos = ordered.findIndex((e) => e.row.corpus_id === corpusId);
      beforeCandidates = ordered.slice(0, tPos).filter((e) => {
        const b = e.record?.source?.branchId ?? null;
        return !(targetBranchId && b && b !== targetBranchId);
      });
    }

    // Descendants ONLY: turns whose parentTurnId chain passes through targetTurnId, or matching non-null branchId
    const tPos = ordered.findIndex((e) => e.row.corpus_id === corpusId);
    const hasAnyParentLinks = ordered.some((e) => Boolean(e.record?.source?.parentTurnId));
    afterCandidates = ordered.slice(tPos + 1).filter((e) => {
      const b = e.record?.source?.branchId ?? null;
      if (targetBranchId && b && b !== targetBranchId) return false;
      if (targetTurnId && hasAnyParentLinks) {
        return isDescendantOf(e, targetTurnId, byTurnId);
      }
      return Boolean(targetBranchId && b === targetBranchId);
    });
  } else {
    const tPos = ordered.findIndex((e) => e.row.corpus_id === corpusId);
    beforeCandidates = ordered.slice(0, tPos).filter((e) => {
      const b = e.record?.source?.branchId ?? null;
      return !b;
    });
    afterCandidates = ordered.slice(tPos + 1).filter((e) => {
      const b = e.record?.source?.branchId ?? null;
      return !b;
    });
  }

  const excludeSet = excludeCorpusIds
    ? (excludeCorpusIds instanceof Set ? excludeCorpusIds : new Set(excludeCorpusIds))
    : null;

  const rawWantedBefore = beforeTurns > 0 ? beforeCandidates.slice(-beforeTurns) : [];
  const omittedEarlier = (beforeCandidates.length > rawWantedBefore.length
    ? beforeCandidates.slice(0, beforeCandidates.length - rawWantedBefore.length)
    : []).filter((e) => !excludeSet?.has(e.row.corpus_id));
  const rawWantedAfter = afterTurns > 0 ? afterCandidates.slice(0, afterTurns) : [];
  const omittedLater = (afterCandidates.length > rawWantedAfter.length
    ? afterCandidates.slice(afterTurns)
    : []).filter((e) => !excludeSet?.has(e.row.corpus_id));

  const wantedBefore = rawWantedBefore
    .map((entry, idx) => ({ entry, offset: -(rawWantedBefore.length - idx) }))
    .filter((item) => !excludeSet?.has(item.entry.row.corpus_id));
  const wantedAfter = rawWantedAfter
    .map((entry, idx) => ({ entry, offset: idx + 1 }))
    .filter((item) => !excludeSet?.has(item.entry.row.corpus_id));

  const omittedNeighbors = [];
  const continuationRefs = [];
  const checkNeighbor = (entry, relation, offset) => {
    const floor = computePrivacyFloor(entry.record, entry.row, policy);
    if (profile) {
      try {
        assertProfileDataAccess(profile, [{ id: entry.row.corpus_id, privacyFloor: floor }], {
          recipient,
          policy,
        });
      } catch (err) {
        if (err?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
          omittedNeighbors.push({
            corpusId: entry.row.corpus_id,
            relation,
            offset,
            reason: 'DATA_ACCESS_NOT_AUTHORIZED',
            restrictedCategories: err.restrictedCategories ?? [],
          });
          return null;
        }
        throw err;
      }
    }
    const text = formatCorpusRecordText(entry.record);
    return {
      corpusId: entry.row.corpus_id,
      version: entry.row.content_hash,
      turnId: entry.record?.source?.turnId ?? null,
      branchId: entry.record?.source?.branchId ?? null,
      occurredAt: getOccurredAt(entry.row, entry.record),
      turnKind: entry.row.turn_kind ?? 'dialogue',
      relation,
      offset,
      text,
      knownAtTargetTime: relation === 'before',
    };
  };

  // Prioritize immediate predecessor (-1), then -2.., then +1.. under maxContextChars budget
  let remainingBudget = Math.max(0, Number(maxContextChars) || 4000);
  let truncatedBefore = omittedEarlier.length > 0;
  let truncatedAfter = omittedLater.length > 0;

  for (const oe of omittedEarlier.slice(-2)) {
    continuationRefs.push({
      space: 'corpus',
      id: oe.row.corpus_id,
      version: oe.row.content_hash,
      relation: 'before',
      occurredAt: getOccurredAt(oe.row, oe.record),
    });
  }

  const resolvedBeforeRev = [];
  for (let i = wantedBefore.length - 1; i >= 0; i--) {
    const { entry, offset } = wantedBefore[i];
    const n = checkNeighbor(entry, 'before', offset);
    if (!n) continue;
    if (remainingBudget <= 0) {
      truncatedBefore = true;
      continuationRefs.push({ space: 'corpus', id: n.corpusId, version: n.version, relation: 'before', offset, occurredAt: n.occurredAt });
      continue;
    }
    if (n.text.length > remainingBudget) {
      n.text = n.text.slice(0, remainingBudget);
      n.truncated = true;
      truncatedBefore = true;
      remainingBudget = 0;
      continuationRefs.push({ space: 'corpus', id: n.corpusId, version: n.version, relation: 'before', offset, occurredAt: n.occurredAt });
    } else {
      remainingBudget -= n.text.length;
    }
    resolvedBeforeRev.push(n);
  }
  const contextBefore = resolvedBeforeRev.reverse();

  const contextAfter = [];
  for (let i = 0; i < wantedAfter.length; i++) {
    const { entry, offset } = wantedAfter[i];
    const n = checkNeighbor(entry, 'after', offset);
    if (!n) continue;
    if (remainingBudget <= 0) {
      truncatedAfter = true;
      continuationRefs.push({ space: 'corpus', id: n.corpusId, version: n.version, relation: 'after', offset, occurredAt: n.occurredAt });
      continue;
    }
    if (n.text.length > remainingBudget) {
      n.text = n.text.slice(0, remainingBudget);
      n.truncated = true;
      truncatedAfter = true;
      remainingBudget = 0;
      continuationRefs.push({ space: 'corpus', id: n.corpusId, version: n.version, relation: 'after', offset, occurredAt: n.occurredAt });
    } else {
      remainingBudget -= n.text.length;
    }
    contextAfter.push(n);
  }

  for (const ol of omittedLater.slice(0, 2)) {
    continuationRefs.push({
      space: 'corpus',
      id: ol.row.corpus_id,
      version: ol.row.content_hash,
      relation: 'after',
      occurredAt: getOccurredAt(ol.row, ol.record),
    });
  }

  const targetText = formatCorpusRecordText(targetEntry.record);
  const targetOccurredAt = getOccurredAt(targetEntry.row, targetEntry.record);
  const target = {
    corpusId: targetEntry.row.corpus_id,
    version: targetEntry.row.content_hash,
    platform: targetEntry.row.platform,
    sessionId: targetEntry.row.session_id,
    turnId: targetTurnId,
    branchId: targetBranchId,
    turnKind: targetEntry.row.turn_kind ?? 'dialogue',
    occurredAt: targetOccurredAt,
    text: targetText,
  };

  if (!includeTarget && contextBefore.length === 0 && contextAfter.length === 0 && omittedNeighbors.length === 0) {
    return null;
  }

  const parts = [];
  for (const b of contextBefore) {
    parts.push(`[CONTEXT_BEFORE ${b.offset} | corpusId=${b.corpusId} | occurredAt=${b.occurredAt || 'unknown'}]\n${b.text}${b.truncated ? '\n[...TRUNCATED...]' : ''}`);
  }
  for (const om of omittedNeighbors.filter((o) => o.relation === 'before')) {
    parts.push(`[CONTEXT_BEFORE ${om.offset} | corpusId=${om.corpusId} | OMITTED:DATA_ACCESS_NOT_AUTHORIZED]`);
  }
  if (includeTarget) {
    parts.push(`[TARGET | corpusId=${target.corpusId} | occurredAt=${target.occurredAt || 'unknown'}]\n${target.text}`);
  }
  for (const a of contextAfter) {
    parts.push(`[CONTEXT_AFTER +${a.offset} | corpusId=${a.corpusId} | occurredAt=${a.occurredAt || 'unknown'} | LATER_TURN_NOT_KNOWN_AT_TARGET_TIME]\n${a.text}${a.truncated ? '\n[...TRUNCATED...]' : ''}`);
  }
  for (const om of omittedNeighbors.filter((o) => o.relation === 'after')) {
    parts.push(`[CONTEXT_AFTER +${om.offset} | corpusId=${om.corpusId} | OMITTED:DATA_ACCESS_NOT_AUTHORIZED]`);
  }

  return {
    target,
    contextBefore,
    contextAfter,
    omittedNeighbors,
    truncatedBefore,
    truncatedAfter,
    continuationRefs,
    formattedView: parts.join('\n\n'),
  };
}
