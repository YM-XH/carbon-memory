import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDeviceId, normalizeLineEndings, resolveLayout, sha256Text } from '../core/constants.mjs';
import { copyDirRecursive, ensureDir, readJsonSafe, readTextUtf8, statSafe, writeJsonAtomic, writeTextAtomic } from '../core/fs-atomic.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { appendLedgerEvent, computeEventId } from './observations.mjs';
import { archiveSkillDirectory } from './skills.mjs';
import { appendRecoveryJournal, writeRecoverySnapshot } from '../storage/recovery.mjs';
import { LeaseManager } from '../storage/leases.mjs';
import { assertWriterVersionCompatible } from '../storage/sqlite-db.mjs';

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
function syncSleepMs(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function withSnapshotCommitLock(root, stateDb, { host, runtimeDir, timeoutMs = 5000, staleMs = 60_000, writerEpoch = 1 }, fn) {
  const layout = resolveLayout(root, { host, runtimeDir });
  ensureDir(layout.runtimeDir);
  const lockDir = path.join(layout.runtimeDir, '.snapshot-commit.lock');
  const leaseMgr = stateDb ? new LeaseManager(stateDb, { deviceId: getDeviceId(host), writerEpoch }) : null;
  const deadline = Date.now() + timeoutMs;
  let dirAcquired = false;
  let leaseObj = null;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      dirAcquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const st = statSafe(lockDir);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Snapshot commit lock timeout; retry later.'), { code: 'SNAPSHOT_LOCK_TIMEOUT' });
      }
      syncSleepMs(15);
      continue;
    }

    if (leaseMgr) {
      const acq = leaseMgr.acquire('snapshot_commit', { ttlMs: staleMs });
      if (!acq.acquired) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
        dirAcquired = false;
        if (acq.reason === 'stale_writer_epoch') {
          throw Object.assign(new Error('Writer epoch stale while acquiring snapshot_commit lease.'), { code: 'STALE_WRITER_EPOCH' });
        }
        if (Date.now() >= deadline) {
          throw Object.assign(new Error('Snapshot commit lease timeout; retry later.'), { code: 'SNAPSHOT_LOCK_TIMEOUT' });
        }
        syncSleepMs(15);
        continue;
      }
      leaseObj = acq;
    }
    break;
  }

  try {
    return fn();
  } finally {
    if (leaseMgr && leaseObj) {
      try { leaseMgr.release('snapshot_commit', leaseObj.ownerId); } catch {}
    }
    if (dirAcquired) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function projectChangedHeadsFromArchive(root, changedHeads, { host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const ch = changedHeads ?? {};
  for (const [id, sha] of Object.entries(ch.verified ?? {})) {
    const dst = path.join(layout.verifiedDir, `${id}.md`);
    if (sha === null) {
      fs.rmSync(dst, { force: true });
    } else {
      const blob = readImmutableArchiveBlob(root, id, sha, { host, runtimeDir });
      if (blob === null) {
        throw new Error(`Missing immutable archive blob for verified ${id}@${sha} during working tree replay.`);
      }
      writeTextAtomic(dst, blob, { allowInPlaceFallback: true });
      const readBack = readTextUtf8(dst, null);
      if (readBack === null || sha256Text(readBack) !== sha) {
        throw new Error(`Working tree projection verification failed for verified ${id}@${sha}`);
      }
    }
  }
  for (const [id, sha] of Object.entries(ch.candidate ?? {})) {
    const dst = path.join(layout.candidateDir, `${id}.md`);
    if (sha === null) {
      fs.rmSync(dst, { force: true });
    } else {
      const blob = readImmutableArchiveBlob(root, id, sha, { host, runtimeDir });
      if (blob === null) {
        throw new Error(`Missing immutable archive blob for candidate ${id}@${sha} during working tree replay.`);
      }
      writeTextAtomic(dst, blob, { allowInPlaceFallback: true });
      const readBack = readTextUtf8(dst, null);
      if (readBack === null || sha256Text(readBack) !== sha) {
        throw new Error(`Working tree projection verification failed for candidate ${id}@${sha}`);
      }
    }
  }
  for (const [id, ver] of Object.entries(ch.skills ?? {})) {
    if (!ver) continue;
    const archivedDir = path.join(layout.archiveSkillsDir, id, ver);
    const dst = path.join(layout.skillsDir, id);
    if (statSafe(archivedDir)?.isDirectory()) {
      copyDirRecursive(archivedDir, dst);
    }
  }
}

export const MANIFEST_SCHEMA = 'ym-manifest-v1';
export const SNAPSHOT_SCHEMA = 'ym-snapshot-v1';

export function readManifest(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  const doc = readJsonSafe(layout.manifestFile, null);
  if (!doc || doc.schema !== MANIFEST_SCHEMA) {
    return {
      schema: MANIFEST_SCHEMA,
      snapshotId: 'init',
      parentSnapshotIds: [],
      commitId: 'init',
      deviceId: getDeviceId(opts.host),
      writerEpoch: 1,
      committedHeads: { verified: {}, candidate: {}, skills: {} },
      aliasVersions: {},
      updatedAt: new Date(0).toISOString(),
    };
  }
  return {
    ...doc,
    committedHeads: {
      verified: doc.committedHeads?.verified ?? {},
      candidate: doc.committedHeads?.candidate ?? {},
      skills: doc.committedHeads?.skills ?? {},
    },
    aliasVersions: doc.aliasVersions ?? {},
  };
}

export function readSnapshotNode(root, snapshotId, opts = {}) {
  if (!snapshotId || snapshotId === 'init') return null;
  const layout = resolveLayout(root, opts);
  return readJsonSafe(path.join(layout.snapshotsDir, `${snapshotId}.json`), null);
}

// Compute full ancestor set of snapshotId by walking memory/snapshots/<id>.json
export function collectSnapshotAncestors(root, snapshotId, opts = {}) {
  const ancestors = new Set();
  const commitIds = new Set();
  if (!snapshotId || snapshotId === 'init') {
    ancestors.add('init');
    commitIds.add('init');
    return { ancestors, commitIds, nodes: new Map() };
  }
  const nodes = new Map();
  const queue = [snapshotId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || ancestors.has(cur)) continue;
    ancestors.add(cur);
    if (cur === 'init') {
      commitIds.add('init');
      continue;
    }
    const node = readSnapshotNode(root, cur, opts);
    if (!node) continue;
    nodes.set(cur, node);
    if (node.commitId) commitIds.add(node.commitId);
    for (const p of node.parentSnapshotIds ?? []) {
      if (!ancestors.has(p)) queue.push(p);
    }
  }
  return { ancestors, commitIds, nodes };
}

export function isSnapshotAncestor(root, candidateAncestorId, descendantId, opts = {}) {
  if (candidateAncestorId === descendantId) return true;
  if (candidateAncestorId === 'init') return true;
  const { ancestors } = collectSnapshotAncestors(root, descendantId, opts);
  return ancestors.has(candidateAncestorId);
}

// Compute union of changedHeads along all paths from targetSnapshotId back to baseSnapshotId (Spec §1.4.3 multi-hop V1 -> V2 -> V3)
export function collectChangedHeadsBetween(root, baseSnapshotId, targetSnapshotId, opts = {}) {
  if (!targetSnapshotId || targetSnapshotId === baseSnapshotId) {
    return { reachable: true, changedVerified: new Set(), changedCandidate: new Set(), changedSkills: new Set(), hops: 0 };
  }
  const changedVerified = new Set();
  const changedCandidate = new Set();
  const changedSkills = new Set();
  const visited = new Set();
  let reachable = false;
  let hops = 0;

  const queue = [targetSnapshotId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || visited.has(cur)) continue;
    if (cur === baseSnapshotId) {
      reachable = true;
      continue;
    }
    visited.add(cur);
    const node = readSnapshotNode(root, cur, opts);
    if (!node) continue;
    hops++;
    const ch = node.changedHeads ?? {};
    for (const id of Object.keys(ch.verified ?? {})) changedVerified.add(id);
    for (const id of Object.keys(ch.candidate ?? {})) changedCandidate.add(id);
    for (const id of Object.keys(ch.skills ?? {})) changedSkills.add(id);
    for (const p of node.parentSnapshotIds ?? []) {
      if (p === baseSnapshotId) reachable = true;
      else if (!visited.has(p)) queue.push(p);
    }
  }
  return { reachable, changedVerified, changedCandidate, changedSkills, hops };
}

export function writeImmutableArchiveBlob(root, id, content, opts = {}) {
  const layout = resolveLayout(root, opts);
  const normalized = normalizeLineEndings(content);
  const sha = sha256Text(normalized);
  const blobPath = path.join(layout.archiveDir, id, `${sha}.md`);
  if (!statSafe(blobPath)?.isFile()) {
    writeTextAtomic(blobPath, normalized);
  }
  // Read back and verify SHA-256 integrity (Phase 1.3 requirement)
  const readBack = readTextUtf8(blobPath, null);
  if (readBack === null || sha256Text(readBack) !== sha) {
    throw new Error(`Archive blob SHA-256 verification failed for ${id}@${sha}`);
  }
  return { sha256: sha, blobPath };
}

export function readImmutableArchiveBlob(root, id, sha256, opts = {}) {
  const layout = resolveLayout(root, opts);
  const blobPath = path.join(layout.archiveDir, id, `${sha256}.md`);
  return readTextUtf8(blobPath, null);
}

// Two-phase atomic snapshot switch (Spec §1.4 & Phase 1.3):
// PREPARED -> BLOBS_WRITTEN -> SNAPSHOT_SWITCHED -> COMMITTED
export function commitSnapshot({
  root,
  stateDb,
  requestId,
  taskId = null,
  txKind = 'formal_learning',
  operations = [], // [{ kind: 'verified'|'candidate'|'skill'|'delete_verified'|'delete_candidate', id, content?, skillSrcDir?, aliasVersions? }]
  companionEvents = [], // ledger events bound to this commitId
  parentSnapshotIds = null, // explicit override for merge snapshots e.g. [V4A, V4B]
  expectedParentSnapshotId = null, // optional optimistic concurrency parent check
  expectedVersions = null, // optional per-id expected current SHA-256 check
  expectedAbsentIds = [], // optional IDs asserted to NOT exist yet
  payloadHash = null, // optional SHA-256 of normalized logical payload for conflict guard
  receiptMeta = null, // optional durable receipt metadata stored in snapshot node + summary
  beforeCommitValidate = null, // optional pre-commit validation hook executed under snapshot lock BEFORE any write
  host,
  runtimeDir,
  now = Date.now(),
}) {
  const policy = loadPolicy(root, { host, runtimeDir });
  assertWriterVersionCompatible(null, stateDb);
  return withSnapshotCommitLock(
    root,
    stateDb,
    { host, runtimeDir, writerEpoch: policy.writerEpoch ?? 1 },
    () => _commitSnapshotLocked({
      root,
      stateDb,
      requestId,
      taskId,
      txKind,
      operations,
      companionEvents,
      parentSnapshotIds,
      expectedParentSnapshotId,
      expectedVersions,
      expectedAbsentIds,
      payloadHash,
      receiptMeta,
      beforeCommitValidate,
      host,
      runtimeDir,
      now,
      policy,
    }),
  );
}

function parseJsonSafe(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function recoverCommitFromJournal({ root, stateDb, requestId, expectedPayloadHash = null, host, runtimeDir, now = Date.now() }) {
  const policy = loadPolicy(root, { host, runtimeDir });
  return withSnapshotCommitLock(
    root,
    stateDb,
    { host, runtimeDir, writerEpoch: policy.writerEpoch ?? 1 },
    () => {
      const existing = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
      if (!existing) return { found: false, requestId };
      const currentManifest = readManifest(root, { host, runtimeDir });
      return _reconcileExistingTxRow({
        root, stateDb, existing, currentManifest,
        txKind: existing.tx_kind, payloadHash: expectedPayloadHash, host, runtimeDir, now,
      });
    },
  );
}

function _reconcileExistingTxRow({ root, stateDb, existing, currentManifest, txKind, payloadHash, host, runtimeDir, now }) {
  const planObj = parseJsonSafe(existing.plan_json, null);
  const sumObj = parseJsonSafe(existing.summary_json, null);
  const snapNode = existing.target_snapshot_id
    ? readSnapshotNode(root, existing.target_snapshot_id, { host, runtimeDir })
    : null;
  const storedPayloadHash = sumObj?.payloadHash ?? planObj?.payloadHash ?? snapNode?.payloadHash ?? null;
  const storedReceiptMeta = sumObj?.receiptMeta ?? planObj?.receiptMeta ?? snapNode?.receiptMeta ?? null;

  if (payloadHash && storedPayloadHash && payloadHash !== storedPayloadHash) {
    throw Object.assign(
      new Error(`REQUEST_PAYLOAD_CONFLICT: requestId '${existing.request_id}' reused with different payload hash.`),
      { code: 'REQUEST_PAYLOAD_CONFLICT', requestId: existing.request_id, storedPayloadHash, payloadHash },
    );
  }

  if (existing.phase === 'COMMITTED') {
    return {
      found: true,
      idempotentReplay: true,
      commitId: existing.commit_id,
      snapshotId: existing.target_snapshot_id,
      payloadHash: storedPayloadHash,
      receiptMeta: storedReceiptMeta,
      summary: sumObj ?? {},
    };
  }

  // Case A: targetSnapshotId === currentManifest.snapshotId (EVEN if phase is still BLOBS_WRITTEN or PREPARED!)
  if (currentManifest.snapshotId === existing.target_snapshot_id) {
    if (!snapNode) {
      throw Object.assign(
        new Error(`RECOVERY_EVIDENCE_INCONSISTENT: missing snapshot node ${existing.target_snapshot_id} for current manifest.`),
        { code: 'RECOVERY_EVIDENCE_INCONSISTENT', requestId: existing.request_id, targetSnapshotId: existing.target_snapshot_id },
      );
    }
    projectChangedHeadsFromArchive(root, snapNode.changedHeads, { host, runtimeDir });
    const summary = {
      commitId: existing.commit_id,
      snapshotId: existing.target_snapshot_id,
      requestId: existing.request_id,
      parentSnapshotIds: snapNode.parentSnapshotIds ?? [],
      changedHeads: snapNode.changedHeads ?? { verified: {}, candidate: {}, skills: {} },
      ...(storedPayloadHash ? { payloadHash: storedPayloadHash } : {}),
      ...(storedReceiptMeta ? { receiptMeta: storedReceiptMeta } : {}),
    };
    stateDb.exec('BEGIN IMMEDIATE');
    try {
      stateDb.prepare("UPDATE tx_journal SET phase = 'COMMITTED', plan_json = NULL, summary_json = ?, committed_at = ? WHERE request_id = ?")
        .run(JSON.stringify(summary), now, existing.request_id);
      stateDb.prepare('UPDATE visibility_state SET snapshot_id = ?, commit_id = ?, updated_at = ? WHERE singleton_id = 1')
        .run(existing.target_snapshot_id, existing.commit_id, now);
      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
    writeRecoverySnapshot(root, stateDb, { reason: `recover_commit:${txKind}`, host, runtimeDir });
    return {
      found: true,
      idempotentReplay: true,
      recoveredWorkingTree: true,
      recoveredFrom: existing.phase,
      commitId: existing.commit_id,
      snapshotId: existing.target_snapshot_id,
      payloadHash: storedPayloadHash,
      receiptMeta: storedReceiptMeta,
      summary,
    };
  }

  // Case B: targetSnapshotId is already an ANCESTOR of currentManifest.snapshotId (published earlier, later commits followed!)
  if (existing.target_snapshot_id && isSnapshotAncestor(root, existing.target_snapshot_id, currentManifest.snapshotId, { host, runtimeDir })) {
    const summary = {
      commitId: existing.commit_id,
      snapshotId: existing.target_snapshot_id,
      requestId: existing.request_id,
      parentSnapshotIds: snapNode?.parentSnapshotIds ?? [],
      changedHeads: snapNode?.changedHeads ?? { verified: {}, candidate: {}, skills: {} },
      ...(storedPayloadHash ? { payloadHash: storedPayloadHash } : {}),
      ...(storedReceiptMeta ? { receiptMeta: storedReceiptMeta } : {}),
    };
    // NEVER rewind manifest.json or visibility_state! Only finalize tx_journal row.
    stateDb.prepare("UPDATE tx_journal SET phase = 'COMMITTED', plan_json = NULL, summary_json = ?, committed_at = ? WHERE request_id = ?")
      .run(JSON.stringify(summary), now, existing.request_id);
    // Ensure working tree reflects currentManifest heads (never ancestor heads!)
    projectChangedHeadsFromArchive(root, currentManifest.committedHeads, { host, runtimeDir });
    return {
      found: true,
      idempotentReplay: true,
      recoveredFrom: 'ancestor_committed',
      commitId: existing.commit_id,
      snapshotId: existing.target_snapshot_id,
      currentSnapshotId: currentManifest.snapshotId,
      payloadHash: storedPayloadHash,
      receiptMeta: storedReceiptMeta,
      summary,
    };
  }

  // Case C: Not current and not ancestor -> ambiguous if SNAPSHOT_SWITCHED or snapshot node already exists on disk!
  if (existing.phase === 'SNAPSHOT_SWITCHED') {
    throw Object.assign(
      new Error(`RECOVERY_STATE_AMBIGUOUS: requestId '${existing.request_id}' is SNAPSHOT_SWITCHED (${existing.target_snapshot_id}) but not on current manifest chain (${currentManifest.snapshotId}).`),
      { code: 'RECOVERY_STATE_AMBIGUOUS', requestId: existing.request_id, targetSnapshotId: existing.target_snapshot_id, currentSnapshotId: currentManifest.snapshotId },
    );
  }

  // Provably never published (PREPARED/BLOBS_WRITTEN/ABORTED and not in current chain)
  return { found: true, retryableUnpublished: true, existing };
}

function _commitSnapshotLocked({
  root,
  stateDb,
  requestId,
  taskId,
  txKind,
  operations,
  companionEvents,
  parentSnapshotIds,
  expectedParentSnapshotId,
  expectedVersions,
  expectedAbsentIds = [],
  payloadHash = null,
  receiptMeta = null,
  beforeCommitValidate = null,
  host,
  runtimeDir,
  now,
  policy,
}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const deviceId = getDeviceId(host);
  const currentManifest = readManifest(root, { host, runtimeDir });
  const baseSnapshotId = currentManifest.snapshotId;

  // Writer epoch guard (Spec §1.4.1)
  if ((currentManifest.writerEpoch ?? 1) > (policy.writerEpoch ?? 1)) {
    throw Object.assign(
      new Error(`Writer epoch stale: local policy writerEpoch=${policy.writerEpoch} < manifest writerEpoch=${currentManifest.writerEpoch}`),
      { code: 'STALE_WRITER_EPOCH' },
    );
  }

  // Idempotency & 4-state crash recovery check BEFORE deleting any tx_journal row (Spec v0.16 §6.4 / R3 / T04)!
  if (stateDb) {
    const existing = stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
    if (existing) {
      const rec = _reconcileExistingTxRow({ root, stateDb, existing, currentManifest, txKind, payloadHash, host, runtimeDir, now });
      if (!rec.retryableUnpublished) return rec;
      stateDb.prepare('DELETE FROM tx_journal WHERE request_id = ?').run(requestId);
    }
  }

  // Concurrent parent-snapshot / per-object expectedVersion conflict check (P0 #3)
  if (expectedParentSnapshotId && expectedParentSnapshotId !== baseSnapshotId) {
    const diff = collectChangedHeadsBetween(root, expectedParentSnapshotId, baseSnapshotId, { host, runtimeDir });
    const touchedIds = new Set(operations.map((o) => o.id).filter(Boolean));
    const conflictingIds = [];
    if (!diff.reachable) {
      throw Object.assign(
        new Error(`Snapshot parent diverged: expected ${expectedParentSnapshotId}, current ${baseSnapshotId}.`),
        { code: 'SNAPSHOT_CONFLICT', expectedParentSnapshotId, currentSnapshotId: baseSnapshotId },
      );
    }
    for (const tid of touchedIds) {
      if (diff.changedVerified.has(tid) || diff.changedCandidate.has(tid) || diff.changedSkills.has(tid)) {
        conflictingIds.push(tid);
      }
    }
    if (conflictingIds.length > 0) {
      throw Object.assign(
        new Error(`Concurrent commit conflict on [${conflictingIds.join(', ')}] (expected parent ${expectedParentSnapshotId}, current ${baseSnapshotId}).`),
        { code: 'SNAPSHOT_CONFLICT', conflictingIds, expectedParentSnapshotId, currentSnapshotId: baseSnapshotId },
      );
    }
  }
  if (expectedVersions && typeof expectedVersions === 'object') {
    for (const [id, expectedSha] of Object.entries(expectedVersions)) {
      const actualSha = currentManifest.committedHeads.verified[id] ?? currentManifest.committedHeads.candidate[id] ?? null;
      if (actualSha !== expectedSha) {
        throw Object.assign(
          new Error(`Expected version mismatch for '${id}': expected ${expectedSha}, actual ${actualSha}.`),
          { code: 'SNAPSHOT_CONFLICT', conflictingIds: [id], expectedParentSnapshotId, currentSnapshotId: baseSnapshotId },
        );
      }
    }
  }

  if (Array.isArray(expectedAbsentIds) && expectedAbsentIds.length > 0) {
    for (const absentId of expectedAbsentIds) {
      if (currentManifest.committedHeads.verified[absentId] || currentManifest.committedHeads.candidate[absentId]) {
        throw Object.assign(
          new Error(`ENTRY_ALREADY_EXISTS: expected '${absentId}' to be absent before commit.`),
          { code: 'ENTRY_ALREADY_EXISTS', conflictingIds: [absentId], currentSnapshotId: baseSnapshotId },
        );
      }
    }
  }

  // Execute caller-provided pre-commit guard under snapshot commit lock BEFORE writing tx_journal, blobs, snapshots, or manifest!
  if (typeof beforeCommitValidate === 'function') {
    const vRes = beforeCommitValidate({ root, stateDb, currentManifest, baseSnapshotId, operations, companionEvents });
    if (vRes && vRes.ok === false) {
      throw Object.assign(
        new Error(vRes.message || vRes.code || 'PRE_COMMIT_VALIDATION_FAILED'),
        { code: vRes.code || 'PRE_COMMIT_VALIDATION_FAILED', validationResult: vRes },
      );
    }
  }

  const commitId = `commit-${now}-${crypto.randomBytes(6).toString('hex')}`;
  const targetSnapshotId = `snap-${now}-${crypto.randomBytes(6).toString('hex')}`;
  const parents = Array.isArray(parentSnapshotIds) && parentSnapshotIds.length > 0
    ? parentSnapshotIds
    : [currentManifest.snapshotId];

  // Phase 1: PREPARED
  const planPayload = {
    ops: operations.map((o) => ({ kind: o.kind, id: o.id })),
    ...(payloadHash ? { payloadHash } : {}),
    ...(receiptMeta ? { receiptMeta } : {}),
  };
  if (stateDb) {
    stateDb.prepare(`
      INSERT INTO tx_journal (
        commit_id, request_id, task_id, tx_kind, phase,
        parent_snapshot_id, target_snapshot_id, plan_json, summary_json, prepared_at, committed_at
      ) VALUES (?, ?, ?, ?, 'PREPARED', ?, ?, ?, NULL, ?, NULL)
    `).run(commitId, requestId, taskId, txKind, parents[0] ?? 'init', targetSnapshotId, JSON.stringify(planPayload), now);
  }
  appendRecoveryJournal(root, { type: 'tx_prepared', commitId, requestId, targetSnapshotId }, { host, runtimeDir });

  // Phase 2: BLOBS_WRITTEN (write all immutable blobs + verify hashes + write snapshot DAG node)
  const nextHeads = {
    verified: { ...currentManifest.committedHeads.verified },
    candidate: { ...currentManifest.committedHeads.candidate },
    skills: { ...currentManifest.committedHeads.skills },
  };
  const nextAliasVersions = { ...currentManifest.aliasVersions };
  const changedHeads = { verified: {}, candidate: {}, skills: {} };
  const writtenContents = [];

  for (const op of operations) {
    if (op.kind === 'verified' || op.kind === 'candidate') {
      const { sha256 } = writeImmutableArchiveBlob(root, op.id, op.content, { host, runtimeDir });
      nextHeads[op.kind][op.id] = sha256;
      changedHeads[op.kind][op.id] = sha256;
      if (op.aliasVersions) {
        for (const oldSha of op.aliasVersions) {
          nextAliasVersions[oldSha] = { id: op.id, canonicalVersion: sha256 };
        }
      }
      writtenContents.push({ kind: op.kind, id: op.id, sha256, content: normalizeLineEndings(op.content) });
    } else if (op.kind === 'delete_verified') {
      delete nextHeads.verified[op.id];
      changedHeads.verified[op.id] = null;
      writtenContents.push({ kind: 'delete_verified', id: op.id });
    } else if (op.kind === 'delete_candidate') {
      delete nextHeads.candidate[op.id];
      changedHeads.candidate[op.id] = null;
      writtenContents.push({ kind: 'delete_candidate', id: op.id });
    } else if (op.kind === 'skill') {
      const { manifest: skillManifest } = archiveSkillDirectory(root, op.id, op.skillSrcDir, { host, runtimeDir });
      nextHeads.skills[op.id] = skillManifest.version;
      changedHeads.skills[op.id] = skillManifest.version;
      writtenContents.push({ kind: 'skill', id: op.id, sha256: skillManifest.version, skillSrcDir: op.skillSrcDir });
    } else if (op.kind === 'delete_skill') {
      delete nextHeads.skills[op.id];
      changedHeads.skills[op.id] = null;
      writtenContents.push({ kind: 'delete_skill', id: op.id });
    }
  }

  const snapshotNode = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: targetSnapshotId,
    parentSnapshotIds: parents,
    commitId,
    requestId,
    deviceId,
    writerEpoch: policy.writerEpoch ?? 1,
    changedHeads,
    ...(payloadHash ? { payloadHash } : {}),
    ...(receiptMeta ? { receiptMeta } : {}),
    createdAt: new Date(now).toISOString(),
  };
  ensureDir(layout.snapshotsDir);
  writeJsonAtomic(path.join(layout.snapshotsDir, `${targetSnapshotId}.json`), snapshotNode);

  // Append commit-bound companion events (only active if snapshot ancestors include commitId)
  for (const rawEv of companionEvents) {
    const ev = {
      ...rawEv,
      boundCommitId: commitId,
      deviceId: rawEv.deviceId ?? deviceId,
      observedAt: rawEv.observedAt ?? now,
    };
    if (!ev.eventId) {
      ev.eventId = computeEventId({
        deviceId: ev.deviceId,
        feedbackId: ev.feedbackId ?? ev.id ?? commitId,
        parentEventIds: ev.parentEventIds ?? [],
        signature: ev.signature ?? sha256Text(JSON.stringify(ev)),
        observedAt: ev.observedAt,
      });
    }
    appendLedgerEvent(root, ev, { host, runtimeDir });
  }

  if (stateDb) {
    stateDb.prepare("UPDATE tx_journal SET phase = 'BLOBS_WRITTEN' WHERE commit_id = ?").run(commitId);
  }

  // Belt-and-suspenders CAS check right before manifest swap: never overwrite an out-of-band concurrent commit!
  const preSwapManifest = readManifest(root, { host, runtimeDir });
  if (preSwapManifest.snapshotId !== baseSnapshotId) {
    if (stateDb) {
      stateDb.prepare("UPDATE tx_journal SET phase = 'ABORTED' WHERE commit_id = ?").run(commitId);
    }
    throw Object.assign(
      new Error(`Snapshot changed concurrently before swap: expected ${baseSnapshotId}, observed ${preSwapManifest.snapshotId}.`),
      { code: 'SNAPSHOT_CONFLICT', expectedParentSnapshotId: baseSnapshotId, currentSnapshotId: preSwapManifest.snapshotId },
    );
  }

  // Phase 3: SNAPSHOT_SWITCHED (atomic rename manifest.json + visibility_state)
  const nextManifest = {
    schema: MANIFEST_SCHEMA,
    snapshotId: targetSnapshotId,
    parentSnapshotIds: parents,
    commitId,
    deviceId,
    writerEpoch: policy.writerEpoch ?? 1,
    committedHeads: nextHeads,
    aliasVersions: nextAliasVersions,
    updatedAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(layout.manifestFile, nextManifest);

  if (stateDb) {
    stateDb.exec('BEGIN IMMEDIATE');
    try {
      stateDb.prepare(`
        UPDATE visibility_state
        SET snapshot_id = ?, commit_id = ?, updated_at = ?
        WHERE singleton_id = 1
      `).run(targetSnapshotId, commitId, now);
      stateDb.prepare("UPDATE tx_journal SET phase = 'SNAPSHOT_SWITCHED' WHERE commit_id = ?").run(commitId);
      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  // Project human-readable working tree views (memory/verified, memory/candidate, skills)
  for (const item of writtenContents) {
    if (item.kind === 'verified') {
      writeTextAtomic(path.join(layout.verifiedDir, `${item.id}.md`), item.content, { allowInPlaceFallback: true });
    } else if (item.kind === 'candidate') {
      writeTextAtomic(path.join(layout.candidateDir, `${item.id}.md`), item.content, { allowInPlaceFallback: true });
    } else if (item.kind === 'delete_verified') {
      fs.rmSync(path.join(layout.verifiedDir, `${item.id}.md`), { force: true });
    } else if (item.kind === 'delete_candidate') {
      fs.rmSync(path.join(layout.candidateDir, `${item.id}.md`), { force: true });
    } else if (item.kind === 'skill') {
      const dst = path.join(layout.skillsDir, item.id);
      if (path.resolve(item.skillSrcDir) !== path.resolve(dst)) {
        copyDirRecursive(item.skillSrcDir, dst);
      }
    } else if (item.kind === 'delete_skill') {
      const src = path.join(layout.skillsDir, item.id);
      if (statSafe(src)?.isDirectory()) {
        const archivedRoot = path.join(layout.runtimeDir, 'archived-skills');
        const dst = path.join(archivedRoot, `${item.id}-${now}`);
        ensureDir(archivedRoot);
        copyDirRecursive(src, dst);
        fs.rmSync(src, { recursive: true, force: true });
      }
    }
  }

  // Phase 4: COMMITTED
  const summary = {
    commitId,
    snapshotId: targetSnapshotId,
    requestId,
    parentSnapshotIds: parents,
    changedHeads,
    ...(payloadHash ? { payloadHash } : {}),
    ...(receiptMeta ? { receiptMeta } : {}),
  };
  if (stateDb) {
    stateDb.prepare(`
      UPDATE tx_journal
      SET phase = 'COMMITTED', plan_json = NULL, summary_json = ?, committed_at = ?
      WHERE commit_id = ?
    `).run(JSON.stringify(summary), now, commitId);
    writeRecoverySnapshot(root, stateDb, { reason: `commit:${txKind}`, host, runtimeDir });
  }
  appendRecoveryJournal(root, { type: 'tx_committed', commitId, snapshotId: targetSnapshotId }, { host, runtimeDir });

  return {
    idempotentReplay: false,
    commitId,
    snapshotId: targetSnapshotId,
    manifest: nextManifest,
    snapshotNode,
    summary,
  };
}

// Multi-machine snapshot DAG reconciliation (Spec §1.4.1 & Phase 1.3):
// Only fast-forward if localSnapshotId ∈ ancestors(remoteSnapshotId); otherwise detect true fork!
export function reconcileSnapshotDag({ root, stateDb, indexDb, localSnapshotId, remoteSnapshotId, remoteHeads = null, host, runtimeDir, now = Date.now() }) {
  if (localSnapshotId === remoteSnapshotId) {
    return { status: 'up_to_date', snapshotId: localSnapshotId };
  }
  if (isSnapshotAncestor(root, localSnapshotId, remoteSnapshotId, { host, runtimeDir })) {
    return { status: 'fast_forward', from: localSnapshotId, to: remoteSnapshotId };
  }
  if (isSnapshotAncestor(root, remoteSnapshotId, localSnapshotId, { host, runtimeDir })) {
    return { status: 'local_ahead', local: localSnapshotId, remote: remoteSnapshotId };
  }
  // True fork! Neither is an ancestor of the other (e.g. V4A vs V4B sharing V3)
  const localAnc = collectSnapshotAncestors(root, localSnapshotId, { host, runtimeDir });
  const remoteAnc = collectSnapshotAncestors(root, remoteSnapshotId, { host, runtimeDir });
  const commonAncestors = [...localAnc.ancestors].filter((a) => remoteAnc.ancestors.has(a));
  const localNode = readSnapshotNode(root, localSnapshotId, { host, runtimeDir });
  const remoteNode = readSnapshotNode(root, remoteSnapshotId, { host, runtimeDir });

  // Identify diverging IDs and create version_conflict review_cases
  const conflictIds = new Set([
    ...Object.keys(localNode?.changedHeads?.verified ?? {}),
    ...Object.keys(remoteNode?.changedHeads?.verified ?? {}),
    ...Object.keys(localNode?.changedHeads?.candidate ?? {}),
    ...Object.keys(remoteNode?.changedHeads?.candidate ?? {}),
  ]);
  const createdCases = [];
  if (indexDb) {
    const ins = indexDb.prepare(`
      INSERT OR IGNORE INTO review_cases (
        review_id, device_id, request_id, bound_commit_id, task_id,
        id, existing_version, claim_id, claim_version, flag_type,
        evidence, direction, sources_json, status, created_at
      ) VALUES (?, ?, ?, NULL, NULL, ?, ?, '', NULL, 'version_conflict', ?, 'fork_merge_required', ?, 'open', ?)
    `);
    for (const id of conflictIds) {
      const reviewId = `fork-${localSnapshotId.slice(0, 12)}-${remoteSnapshotId.slice(0, 12)}-${id}`;
      const localVer = localNode?.changedHeads?.verified?.[id] ?? localNode?.changedHeads?.candidate?.[id] ?? '';
      const remoteVer = remoteNode?.changedHeads?.verified?.[id] ?? remoteNode?.changedHeads?.candidate?.[id] ?? '';
      ins.run(
        reviewId,
        getDeviceId(host),
        `reconcile-${now}`,
        id,
        localVer,
        `Multi-machine snapshot fork detected between ${localSnapshotId} and ${remoteSnapshotId} (common ancestors: ${commonAncestors.join(', ')})`,
        JSON.stringify({ localSnapshotId, remoteSnapshotId, localVersion: localVer, remoteVersion: remoteVer, commonAncestors }),
        now,
      );
      createdCases.push({ reviewId, id, localVersion: localVer, remoteVersion: remoteVer });
    }
  }
  return {
    status: 'fork_detected',
    localSnapshotId,
    remoteSnapshotId,
    commonAncestors,
    conflictIds: [...conflictIds],
    reviewCases: createdCases,
  };
}
