import crypto from 'node:crypto';
import { sha256Canonical } from '../core/constants.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from './markdown.mjs';
import { commitSnapshot, readImmutableArchiveBlob, readManifest } from './snapshot-committer.mjs';
import { materializeIndex } from './materializer.mjs';

const STRUCTURED_ROLLBACK_FIELDS = [
  'title', 'purpose', 'zone', 'track', 'projectStatus', 'timelineModule', 'ideaStatus',
  'privacy', 'currentStage', 'nextStep', 'eventAt', 'outcome', 'knowledgeKind',
  'ruleKind', 'strength', 'principleScope', 'selfKind', 'craftKind', 'openQuestions',
  'falsifiedReason', 'tags', 'aliases', 'applicability', 'parameters', 'memberships',
  'relations', 'userMaintained', 'historical',
];

function splitParagraphs(body = '') {
  const norm = String(body ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!norm) return [];
  return norm.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
}

function stableJson(val) {
  return JSON.stringify(val ?? null);
}

function computeParagraphMerge(prevBody, nextBody, curBody) {
  const prevPs = splitParagraphs(prevBody);
  const nextPs = splitParagraphs(nextBody);
  const curPs = splitParagraphs(curBody);

  // Align paragraphs by index when count matches cleanly, else check simple append/prefix
  const maxLen = Math.max(prevPs.length, nextPs.length, curPs.length);
  const merged = [];
  const conflicts = [];

  for (let i = 0; i < maxLen; i++) {
    const p = prevPs[i] ?? null;
    const n = nextPs[i] ?? null;
    const c = curPs[i] ?? null;

    if (p === n) {
      // Op did not touch this paragraph -> keep current
      if (c !== null) merged.push(c);
    } else if (c === n) {
      // Later edits did not touch this paragraph -> revert cleanly to prev
      if (p !== null) merged.push(p);
    } else {
      // Same paragraph modified both by target op AND later edit -> explicit conflict!
      conflicts.push({
        area: 'body_paragraph',
        paragraphIndex: i,
        beforeOp: p,
        afterOp: n,
        current: c,
        reason: '同一正文段落已被后续修改改动，需用户确认合并方式。',
      });
      if (c !== null) merged.push(c);
    }
  }

  return { mergedBody: merged.join('\n\n'), conflicts };
}

function computeClaimMerge(prevClaims = [], nextClaims = [], curClaims = []) {
  const mapOf = (arr) => new Map((arr ?? []).map((c) => [c.claimId, c]));
  const pMap = mapOf(prevClaims);
  const nMap = mapOf(nextClaims);
  const cMap = mapOf(curClaims);
  const allIds = [...new Set([...pMap.keys(), ...nMap.keys(), ...cMap.keys()])];
  const merged = [];
  const conflicts = [];

  for (const cid of allIds) {
    const p = pMap.get(cid) ?? null;
    const n = nMap.get(cid) ?? null;
    const c = cMap.get(cid) ?? null;
    const pJson = stableJson(p ? { ...p, claimVersion: undefined } : null);
    const nJson = stableJson(n ? { ...n, claimVersion: undefined } : null);
    const cJson = stableJson(c ? { ...c, claimVersion: undefined } : null);

    if (pJson === nJson) {
      if (c) merged.push(c);
    } else if (cJson === nJson) {
      if (p) merged.push(p);
    } else {
      conflicts.push({
        area: 'claim',
        claimId: cid,
        beforeOp: p,
        afterOp: n,
        current: c,
        reason: `结论 '${cid}' 在目标操作后又被修改，需用户确认。`,
      });
      if (c) merged.push(c);
    }
  }
  return { mergedClaims: merged, conflicts };
}

// Selective non-overwriting rollback for a maintenance_audits operation (Spec v0.16 §4.2.5 / T19).
export function rollbackMaintenanceOp({
  root,
  stateDb,
  indexDb = null,
  opId,
  actor = 'user',
  reason = '用户按操作号回退维护变更',
  host,
  runtimeDir,
  now = Date.now(),
}) {
  if (!opId || typeof opId !== 'string') {
    throw new Error('rollbackMaintenanceOp requires opId.');
  }
  const audit = stateDb.prepare('SELECT * FROM maintenance_audits WHERE op_id = ?').get(opId);
  if (!audit) {
    throw new Error(`找不到维护操作记录：${opId}`);
  }
  const entryId = audit.entry_id;
  const manifest = readManifest(root, { host, runtimeDir });
  const curSha = manifest.committedHeads?.verified?.[entryId] ?? null;

  // Case 1: Entry was created by this op (prev_version is null)
  if (!audit.prev_version) {
    if (!curSha) {
      return { ok: true, opId, entryId, status: 'already_absent', snapshotId: manifest.snapshotId };
    }
    if (curSha !== audit.next_version) {
      return {
        ok: false,
        opId,
        entryId,
        status: 'conflict',
        conflicts: [{
          area: 'entry_lifecycle',
          beforeOp: null,
          afterOp: audit.next_version,
          current: curSha,
          reason: '新建条目后续又被修订，需用户确认是否归档整条记忆。',
        }],
      };
    }
    const commit = commitSnapshot({
      root,
      stateDb,
      requestId: `rollback-op-${opId}-${now}-${crypto.randomBytes(3).toString('hex')}`,
      txKind: 'manual_rollback',
      operations: [{ kind: 'delete_verified', id: entryId }],
      host,
      runtimeDir,
    });
    if (indexDb) {
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
    }
    stateDb.prepare("UPDATE maintenance_audits SET audit_detail = ?, updated_at = ? WHERE op_id = ?")
      .run(`rolled_back:${commit.snapshotId}`, now, opId);
    return { ok: true, opId, entryId, status: 'rolled_back_deleted', snapshotId: commit.snapshotId };
  }

  const prevRaw = readImmutableArchiveBlob(root, entryId, audit.prev_version, { host, runtimeDir });
  const nextRaw = audit.next_version ? readImmutableArchiveBlob(root, entryId, audit.next_version, { host, runtimeDir }) : null;
  if (!prevRaw) {
    throw new Error(`回退失败：缺失历史归档版本 ${entryId}@${audit.prev_version}`);
  }
  if (!curSha) {
    return {
      ok: false,
      opId,
      entryId,
      status: 'conflict',
      conflicts: [{
        area: 'entry_lifecycle',
        beforeOp: audit.prev_version,
        afterOp: audit.next_version,
        current: null,
        reason: '条目当前已被归档删除，需用户确认是否恢复历史版本。',
      }],
    };
  }

  // Case 2: No subsequent edits -> exact restore of prev_version content (new version appended for full auditability)
  if (curSha === audit.next_version) {
    const prevDoc = parseFrontmatterDocument(prevRaw, { id: entryId });
    const nextMeta = {
      ...prevDoc.meta,
      previousVersion: curSha,
      baseVersion: curSha,
      provenance: {
        ...(prevDoc.meta.provenance ?? {}),
        lastRollbackOpId: opId,
        lastRollbackAt: new Date(now).toISOString(),
        lastRollbackActor: actor,
        lastRollbackReason: reason,
      },
    };
    const rendered = renderCanonicalMarkdown(nextMeta, prevDoc.body ?? '', { claims: prevDoc.claims });
    const commit = commitSnapshot({
      root,
      stateDb,
      requestId: `rollback-op-${opId}-${now}-${crypto.randomBytes(3).toString('hex')}`,
      txKind: 'manual_rollback',
      operations: [{ kind: 'verified', id: entryId, content: rendered.content }],
      host,
      runtimeDir,
    });
    if (indexDb) {
      materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
    }
    stateDb.prepare("UPDATE maintenance_audits SET audit_detail = ?, updated_at = ? WHERE op_id = ?")
      .run(`rolled_back_exact:${commit.snapshotId}`, now, opId);
    return {
      ok: true,
      opId,
      entryId,
      status: 'rolled_back_exact',
      prevVersion: curSha,
      nextVersion: rendered.version,
      snapshotId: commit.snapshotId,
    };
  }

  // Case 3: Subsequent edits exist -> selective non-overwriting rollback
  const curRaw = readImmutableArchiveBlob(root, entryId, curSha, { host, runtimeDir });
  if (!curRaw || !nextRaw) {
    throw new Error(`回退失败：缺失当前或操作后版本归档（${entryId}）。`);
  }
  const prevDoc = parseFrontmatterDocument(prevRaw, { id: entryId });
  const nextDoc = parseFrontmatterDocument(nextRaw, { id: entryId });
  const curDoc = parseFrontmatterDocument(curRaw, { id: entryId });

  const conflicts = [];
  const mergedMeta = { ...curDoc.meta };

  for (const field of STRUCTURED_ROLLBACK_FIELDS) {
    const pVal = prevDoc.meta[field] ?? null;
    const nVal = nextDoc.meta[field] ?? null;
    const cVal = curDoc.meta[field] ?? null;
    const pJson = stableJson(pVal);
    const nJson = stableJson(nVal);
    const cJson = stableJson(cVal);
    if (pJson === nJson) continue;
    if (cJson === nJson) {
      mergedMeta[field] = pVal;
    } else {
      conflicts.push({
        area: 'frontmatter',
        field,
        beforeOp: pVal,
        afterOp: nVal,
        current: cVal,
        reason: `字段 '${field}' 在目标操作后又被独立修改，需用户确认。`,
      });
    }
  }

  const { mergedClaims, conflicts: claimConflicts } = computeClaimMerge(prevDoc.claims, nextDoc.claims, curDoc.claims);
  const { mergedBody, conflicts: bodyConflicts } = computeParagraphMerge(prevDoc.body, nextDoc.body, curDoc.body);
  conflicts.push(...claimConflicts, ...bodyConflicts);

  if (conflicts.length > 0) {
    return {
      ok: false,
      opId,
      entryId,
      status: 'conflict',
      currentVersion: curSha,
      conflicts,
      previewHash: sha256Canonical({ opId, curSha, conflicts }).slice(0, 16),
    };
  }

  mergedMeta.previousVersion = curSha;
  mergedMeta.baseVersion = curSha;
  mergedMeta.provenance = {
    ...(curDoc.meta.provenance ?? {}),
    lastRollbackOpId: opId,
    lastRollbackAt: new Date(now).toISOString(),
    lastRollbackActor: actor,
    lastRollbackReason: reason,
  };
  const rendered = renderCanonicalMarkdown(mergedMeta, mergedBody, { claims: mergedClaims });
  const commit = commitSnapshot({
    root,
    stateDb,
    requestId: `rollback-op-${opId}-${now}-${crypto.randomBytes(3).toString('hex')}`,
    txKind: 'manual_rollback',
    operations: [{ kind: 'verified', id: entryId, content: rendered.content }],
    host,
    runtimeDir,
  });
  if (indexDb) {
    materializeIndex(root, stateDb, indexDb, { includeCorpus: false, host, runtimeDir });
  }
  stateDb.prepare("UPDATE maintenance_audits SET audit_detail = ?, updated_at = ? WHERE op_id = ?")
    .run(`rolled_back_selective:${commit.snapshotId}`, now, opId);

  return {
    ok: true,
    opId,
    entryId,
    status: 'rolled_back_selective',
    prevVersion: curSha,
    nextVersion: rendered.version,
    snapshotId: commit.snapshotId,
    preservedSubsequentEdits: true,
  };
}
