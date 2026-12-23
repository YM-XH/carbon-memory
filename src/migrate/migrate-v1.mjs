import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getDeviceId,
  normalizeLineEndings,
  normalizePosixRel,
  resolveLayout,
  sha256Canonical,
  sha256Text,
} from '../core/constants.mjs';
import {
  appendJsonlSynced,
  copyDirRecursive,
  ensureDir,
  readJsonSafe,
  readTextUtf8,
  statSafe,
  walkFilesRecursive,
  writeJsonAtomic,
  writeTextAtomic,
} from '../core/fs-atomic.mjs';
import { ensureDefaultConfigs, savePolicy } from '../core/policy.mjs';
import { checkIndexIntegrity, openIndexDb, openStateDb, verifyDdlCompleteness } from '../storage/sqlite-db.mjs';
import { writeRecoverySnapshot } from '../storage/recovery.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown, stripSearchAliasesFromRaw } from '../domain/markdown.mjs';
import { batchUpsertAliases } from '../domain/retrieval-aliases.mjs';
import { computeEventId, computeEvidenceKey } from '../domain/observations.mjs';
import { archiveSkillDirectory, computeSkillManifest, listActiveSkills } from '../domain/skills.mjs';
import { MANIFEST_SCHEMA, SNAPSHOT_SCHEMA, writeImmutableArchiveBlob } from '../domain/snapshot-committer.mjs';
import { materializeIndex } from '../domain/materializer.mjs';

function loadLegacyVerificationFiles(verDir) {
  if (!statSafe(verDir)?.isDirectory()) return { all: [], numeric: [] };
  const all = [];
  const numeric = [];
  // CRITICAL (Spec §5.1.1): Parse EVERY file by JSON content — NEVER filter by *.json!
  for (const name of fs.readdirSync(verDir).sort()) {
    const full = path.join(verDir, name);
    if (!statSafe(full)?.isFile()) continue;
    const raw = readTextUtf8(full, null);
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && obj.id && obj.version && obj.state) {
        const rec = {
          fileName: name,
          isExtensionless: !name.includes('.'),
          id: String(obj.id),
          version: String(obj.version),
          state: String(obj.state),
          method: obj.method ? String(obj.method) : 'legacy-portable',
          evidence: obj.evidence ? String(obj.evidence) : null,
          updatedAt: Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
        };
        all.push(rec);
        if (rec.isExtensionless) numeric.push(rec);
      }
    } catch {
      // Skip non-JSON artifacts
    }
  }
  return { all, numeric };
}

function safeMovePath(src, dst) {
  if (!statSafe(src)) return false;
  ensureDir(path.dirname(dst));
  try {
    fs.renameSync(src, dst);
    return true;
  } catch {
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      copyDirRecursive(src, dst);
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      fs.copyFileSync(src, dst);
      fs.rmSync(src, { force: true });
    }
    return true;
  }
}

export function migrateV1(root, { host, runtimeDir, now = Date.now() } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const deviceId = getDeviceId(host);

  if (!statSafe(layout.memoryDir)?.isDirectory()) {
    throw new Error(`找不到 memory/ 目录：${layout.memoryDir}`);
  }
  if (statSafe(layout.frozenLegacyDir)?.isDirectory() && statSafe(layout.manifestFile)?.isFile()) {
    throw new Error('该目录已完成 Carbon v1.0 迁移（已存在 .ym-learning.frozen-pre-v1 与 memory/manifest.json）。');
  }

  const legacyDir = layout.legacyLearningDir;
  const hasLegacyDir = Boolean(statSafe(legacyDir)?.isDirectory());

  // 1. Freeze pre-migration inventory denominator
  const verDir = path.join(layout.memoryDir, 'verification');
  const legacyVerFiles = loadLegacyVerificationFiles(verDir);
  const legacyVerJson = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'verification.json'), null) : null;
  const legacyObs = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'state', 'observations.json'), null) : null;
  const legacyFbIndex = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'state', 'feedback-index.json'), null) : null;
  const legacyConflicts = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'state', 'conflicts.json'), null) : null;
  const legacyLedger = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'usage', 'ledger-v1.json'), null) : null;
  const legacyClass = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'classification', 'classification.json'), null) : null;
  const legacyLearnIdx = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'state', 'learning-index.json'), null) : null;
  const legacyDreamPolicy = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'dreaming', 'policy.json'), null) : null;
  const legacyCalibrator = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'state', 'calibrator.json'), null) : null;
  const legacyPreReg = hasLegacyDir ? readJsonSafe(path.join(legacyDir, 'prelearning', 'registry.json'), null) : null;

  // 2. Ensure default configs (carrying over dreaming policy!) & copy providers to .ym-runtime/providers/
  ensureDefaultConfigs(root, { host, runtimeDir });
  if (legacyDreamPolicy && typeof legacyDreamPolicy === 'object') {
    savePolicy(root, {
      dreaming: {
        enabled: legacyDreamPolicy.enabled ?? true,
        profile: legacyDreamPolicy.profile ?? 'ds',
        allowRemote: legacyDreamPolicy.allowRemote ?? true,
        includeMemoryContext: legacyDreamPolicy.includeMemoryContext ?? true,
        useFeedbackTriggers: legacyDreamPolicy.useFeedbackTriggers ?? true,
        useCollectedWork: legacyDreamPolicy.useCollectedWork ?? true,
        singleStageDefault: true,
        trigger: legacyDreamPolicy.trigger ?? {},
        collection: legacyDreamPolicy.collection ?? {},
      },
    }, { host, runtimeDir });
  }
  const legacyProvidersDir = path.join(legacyDir, 'providers');
  if (statSafe(legacyProvidersDir)?.isDirectory()) {
    ensureDir(layout.providersDir);
    for (const f of fs.readdirSync(legacyProvidersDir).filter((x) => x.endsWith('.json'))) {
      fs.copyFileSync(path.join(legacyProvidersDir, f), path.join(layout.providersDir, f));
    }
  }

  // 3. Process active verified, candidate, and legacy partition files (role.md, decisions/2026/*, experience/2026/*, base.md)
  ensureDir(layout.verifiedDir);
  ensureDir(layout.candidateDir);
  ensureDir(layout.archiveDir);
  ensureDir(layout.archiveSkillsDir);
  ensureDir(layout.snapshotsDir);
  ensureDir(layout.workDir);
  ensureDir(layout.retrievalDir);
  ensureDir(layout.ledgerDir);

  const committedHeads = { verified: {}, candidate: {}, skills: {} };
  const aliasVersions = {}; // oldSha -> { id, canonicalVersion }
  const extractedAliasesMap = {};
  const migratedLegacyEntries = [];
  let strippedSearchAliasesCount = 0;

  const processMarkdownEntry = (filePath, { bucket, id, legacyKindHint = null, forceRewrite = false }) => {
    const rawOriginal = normalizeLineEndings(readTextUtf8(filePath, ''));
    const oldSha = sha256Text(rawOriginal);

    // Strip searchAliases if present
    const stripped = stripSearchAliasesFromRaw(rawOriginal);
    if (stripped.extractedAliases.length > 0) {
      extractedAliasesMap[id] = [...(extractedAliasesMap[id] ?? []), ...stripped.extractedAliases];
      strippedSearchAliasesCount++;
    }

    let finalContent = stripped.content;
    if (forceRewrite) {
      const parsed = parseFrontmatterDocument(stripped.content, { id, legacyKindHint });
      const rendered = renderCanonicalMarkdown(parsed.meta, parsed.body, { claims: parsed.claims });
      finalContent = rendered.content;
    }

    const finalSha = sha256Text(finalContent);

    // Preserve original unmodified bytes in memory/archive/<id>/<oldSha>.md if modified!
    if (oldSha !== finalSha) {
      writeImmutableArchiveBlob(root, id, rawOriginal, { host, runtimeDir });
      aliasVersions[oldSha] = { id, canonicalVersion: finalSha };
    }
    // Archive canonical content blob
    writeImmutableArchiveBlob(root, id, finalContent, { host, runtimeDir });

    // Write canonical working tree view
    const targetDir = bucket === 'verified' ? layout.verifiedDir : layout.candidateDir;
    const dstPath = path.join(targetDir, `${id}.md`);
    if (path.resolve(filePath) !== path.resolve(dstPath) || oldSha !== finalSha) {
      writeTextAtomic(dstPath, finalContent);
    }
    committedHeads[bucket][id] = finalSha;
    return { id, oldSha, finalSha };
  };

  // Verified files
  const verifiedFiles = walkFilesRecursive(layout.verifiedDir, { filter: (_, n) => n.endsWith('.md') });
  for (const f of verifiedFiles) {
    processMarkdownEntry(f, { bucket: 'verified', id: path.basename(f, '.md') });
  }

  // Candidate files
  const candidateFiles = walkFilesRecursive(layout.candidateDir, { filter: (_, n) => n.endsWith('.md') });
  for (const f of candidateFiles) {
    processMarkdownEntry(f, { bucket: 'candidate', id: path.basename(f, '.md') });
  }

  // Legacy memory/role.md -> memory/verified/role.md (single-track ruleKind='role')
  const legacyRolePath = path.join(layout.memoryDir, 'role.md');
  if (statSafe(legacyRolePath)?.isFile() && !committedHeads.verified.role) {
    const info = processMarkdownEntry(legacyRolePath, { bucket: 'verified', id: 'role', legacyKindHint: 'role', forceRewrite: true });
    migratedLegacyEntries.push({ from: 'memory/role.md', ...info });
  }

  // Legacy memory/decisions/2026/*.md -> memory/verified/<id>.md
  const legacyDecisionsDir = path.join(layout.memoryDir, 'decisions');
  for (const f of walkFilesRecursive(legacyDecisionsDir, { filter: (_, n) => n.endsWith('.md') && n.toLowerCase() !== 'readme.md' })) {
    const id = path.basename(f, '.md');
    if (!committedHeads.verified[id]) {
      const info = processMarkdownEntry(f, { bucket: 'verified', id, legacyKindHint: 'decision', forceRewrite: true });
      migratedLegacyEntries.push({ from: normalizePosixRel(root, f), ...info });
    }
  }

  // Legacy memory/experience/2026/*.md -> memory/verified/<id>.md
  const legacyExpDir = path.join(layout.memoryDir, 'experience');
  for (const f of walkFilesRecursive(legacyExpDir, { filter: (_, n) => n.endsWith('.md') && n.toLowerCase() !== 'readme.md' })) {
    const id = path.basename(f, '.md');
    if (!committedHeads.verified[id]) {
      const info = processMarkdownEntry(f, { bucket: 'verified', id, legacyKindHint: 'experience', forceRewrite: true });
      migratedLegacyEntries.push({ from: normalizePosixRel(root, f), ...info });
    }
  }

  // Legacy memory/base.md -> preserve immutable blob in memory/archive/base/<sha>.md
  const legacyBasePath = path.join(layout.memoryDir, 'base.md');
  if (statSafe(legacyBasePath)?.isFile()) {
    const baseRaw = normalizeLineEndings(readTextUtf8(legacyBasePath, ''));
    const { sha256: baseSha } = writeImmutableArchiveBlob(root, 'base', baseRaw, { host, runtimeDir });
    if (committedHeads.verified.core) {
      aliasVersions[baseSha] = { id: 'core', canonicalVersion: committedHeads.verified.core };
    }
  }

  // 4. Migrate archived multi-file skills (memory/archive/<id>/<hash>.skill/) -> memory/archive-skills/<id>/<hash>/
  const migratedArchivedSkills = [];
  if (statSafe(layout.archiveDir)?.isDirectory()) {
    for (const idEnt of fs.readdirSync(layout.archiveDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!idEnt.isDirectory()) continue;
      const subDir = path.join(layout.archiveDir, idEnt.name);
      for (const verEnt of fs.readdirSync(subDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!verEnt.isDirectory()) continue;
        const srcSkillDir = path.join(subDir, verEnt.name);
        const cleanHash = verEnt.name.replace(/\.skill$/i, '');
        const dstSkillDir = path.join(layout.archiveSkillsDir, idEnt.name, cleanHash);
        copyDirRecursive(srcSkillDir, dstSkillDir);
        const skillManifest = computeSkillManifest(dstSkillDir, idEnt.name);
        if (skillManifest) {
          writeJsonAtomic(path.join(dstSkillDir, 'manifest.json'), { ...skillManifest, legacyArchiveDir: verEnt.name });
        }
        migratedArchivedSkills.push({
          id: idEnt.name,
          version: cleanHash,
          fileCount: walkFilesRecursive(srcSkillDir).length,
        });
      }
    }
  }

  // Archive active skills in skills/ into memory/archive-skills/
  const activeSkills = listActiveSkills(root, { host, runtimeDir });
  for (const sk of activeSkills) {
    const archived = archiveSkillDirectory(root, sk.id, sk.dir, { host, runtimeDir });
    committedHeads.skills[sk.id] = archived.manifest.version;
  }

  // 5. Write initial snapshot DAG node & manifest.json
  const initCommitId = `commit-migrate-v1-${now}`;
  const initSnapshotId = `snap-migrate-v1-${now}`;
  const initSnapshot = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: initSnapshotId,
    parentSnapshotIds: ['init'],
    commitId: initCommitId,
    deviceId,
    writerEpoch: 1,
    changedHeads: committedHeads,
    createdAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(path.join(layout.snapshotsDir, `${initSnapshotId}.json`), initSnapshot);

  const manifest = {
    schema: MANIFEST_SCHEMA,
    snapshotId: initSnapshotId,
    parentSnapshotIds: ['init'],
    commitId: initCommitId,
    deviceId,
    writerEpoch: 1,
    committedHeads,
    aliasVersions,
    updatedAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(layout.manifestFile, manifest);

  // 6. Open Dual SQLite DBs (exact 25 state tables + 15 index tables)
  const stateConn = openStateDb(root, { host, runtimeDir, readOnly: false });
  const indexConn = openIndexDb(root, { host, runtimeDir, readOnly: false });
  const stateDb = stateConn.db;
  const indexDb = indexConn.db;

  try {
    // Write stripped searchAliases to memory/retrieval/aliases.json (zero Markdown hash mutation!)
    if (Object.keys(extractedAliasesMap).length > 0) {
      batchUpsertAliases(root, stateDb, extractedAliasesMap, { now, host, runtimeDir });
    }

    // 7. Convert ALL historical verification records (135 portable files incl. 15 extensionless numeric + verification.json) -> ledger events!
    // Merge deduplicated by (id, version), preferring 'verified' state if portable file explicitly verified it
    const mergedVerifications = new Map(); // `${id}:${version}` -> record
    const addVerRec = (rec, priority) => {
      const k = `${rec.id}:${rec.version}`;
      const prev = mergedVerifications.get(k);
      if (!prev || priority > prev._priority || (priority === prev._priority && rec.state === 'verified' && prev.state !== 'verified')) {
        mergedVerifications.set(k, { ...rec, _priority: priority });
      }
    };

    for (const v of Object.values(legacyVerJson?.records ?? {})) {
      if (!v?.id || !v?.version || !v?.state) continue;
      addVerRec({
        id: String(v.id),
        version: String(v.version),
        state: String(v.state),
        method: v.method ?? 'legacy-verification-json',
        evidence: v.evidence ?? null,
        updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : now,
      }, 1);
    }
    // Portable memory/verification/ files (including ALL 15 extensionless numeric files!) take priority 2
    for (const v of legacyVerFiles.all) {
      addVerRec(v, 2);
    }

    const ledgerFile = layout.deviceLedgerFile;
    const writtenEventIds = new Set();
    const emitEvent = (ev) => {
      if (writtenEventIds.has(ev.eventId)) return;
      writtenEventIds.add(ev.eventId);
      appendJsonlSynced(ledgerFile, ev);
    };

    // Helper: emit verification event for both exact version AND bridged canonicalVersion (and claimVersions if multi-claim)
    const numericVerificationReport = [];
    const emitVerEventForVersion = (id, targetVersion, rec) => {
      const sig = sha256Canonical({ kind: 'verification', id, targetVersion, state: rec.state, method: rec.method });
      const eventId = computeEventId({ deviceId, feedbackId: `ver:${id}:${targetVersion}`, parentEventIds: [], signature: sig, observedAt: rec.updatedAt });
      emitEvent({
        schema: 'ym-ledger-event-v1',
        kind: 'verification',
        eventId,
        feedbackId: `ver:${id}:${targetVersion}`,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: initCommitId,
        deviceId,
        id,
        version: targetVersion,
        claimId: '',
        claimVersion: targetVersion,
        state: rec.state,
        method: rec.method ?? 'legacy-migration',
        evidence: rec.evidence ?? null,
        signature: sig,
        observedAt: rec.updatedAt,
      });
    };

    for (const rec of mergedVerifications.values()) {
      emitVerEventForVersion(rec.id, rec.version, rec);
      const bridged = aliasVersions[rec.version];
      if (bridged && bridged.canonicalVersion !== rec.version) {
        emitVerEventForVersion(bridged.id, bridged.canonicalVersion, rec);
      }
    }

    for (const numRec of legacyVerFiles.numeric) {
      const bridged = aliasVersions[numRec.version];
      numericVerificationReport.push({
        fileName: numRec.fileName,
        id: numRec.id,
        originalVersion: numRec.version,
        canonicalVersion: bridged ? bridged.canonicalVersion : numRec.version,
        state: numRec.state,
        activeHeadMatches: committedHeads.verified[numRec.id] === (bridged ? bridged.canonicalVersion : numRec.version) ||
          committedHeads.candidate[numRec.id] === (bridged ? bridged.canonicalVersion : numRec.version),
      });
    }

    // 8. Convert legacy feedback-index.json + observations.json -> ledger events + feedback_jobs (preserving legacy_feedback_job_id!)
    const legacyJobToEventId = new Map();
    const fbItems = Object.values(legacyFbIndex?.items ?? {});
    const obsEvents = Array.isArray(legacyObs?.events) ? legacyObs.events : [];
    const obsUses = Array.isArray(legacyObs?.uses) ? legacyObs.uses : [];

    // Combine feedback-index and observations.events cleanly by legacy feedbackJobId
    const combinedFbByJobId = new Map();
    for (const item of fbItems) {
      if (item?.feedbackJobId) combinedFbByJobId.set(item.feedbackJobId, { ...item });
    }
    for (const ev of obsEvents) {
      if (ev?.feedbackJobId) {
        combinedFbByJobId.set(ev.feedbackJobId, { ...(combinedFbByJobId.get(ev.feedbackJobId) ?? {}), ...ev });
      }
    }

    const insFbJob = stateDb.prepare(`
      INSERT OR REPLACE INTO feedback_jobs (
        event_id, legacy_feedback_job_id, feedback_id, feedback_revision,
        target_id, target_version, claim_id, claim_version,
        status, outcome, attempts, next_retry_at, last_error, last_task_id, last_request_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const [legacyJobId, item] of combinedFbByJobId) {
      const id = String(item.id ?? '');
      const origVer = String(item.version ?? '');
      const bridgedVer = aliasVersions[origVer]?.canonicalVersion ?? origVer;
      const feedbackId = String(item.feedbackId ?? sha256Canonical(['legacy-fb', legacyJobId]));
      const feedbackRevision = Number.isInteger(item.feedbackRevision) && item.feedbackRevision > 0 ? item.feedbackRevision : 1;
      const observedAt = Number.isFinite(item.observed) ? item.observed : (Number.isFinite(item.createdAt) ? item.createdAt : now);
      const signature = String(item.signature ?? sha256Canonical({ verdict: item.verdict, evidence: item.evidence, scope: item.scope ?? {} }));
      const eventId = computeEventId({ deviceId, feedbackId, parentEventIds: [], signature, observedAt });
      legacyJobToEventId.set(legacyJobId, eventId);

      emitEvent({
        schema: 'ym-ledger-event-v1',
        kind: 'feedback',
        eventId,
        legacyFeedbackJobId: legacyJobId,
        feedbackId,
        parentEventIds: [],
        feedbackRevision,
        boundCommitId: null,
        deviceId,
        evidenceKey: computeEvidenceKey({ space: 'feedback', id: legacyJobId, version: String(feedbackRevision), source: item.source ?? null }),
        id,
        version: bridgedVer,
        claimId: '',
        claimVersion: bridgedVer,
        taskId: item.task ?? null,
        shortRef: item.ref ?? null,
        verdict: item.verdict ?? 'supports',
        method: item.method ?? 'work-result',
        scope: item.scope ?? {},
        parameters: {},
        evidence: item.evidence ?? '',
        source: item.source ?? null,
        adoptedFor: item.adoptedFor ?? null,
        userQuote: item.userQuote ?? null,
        signature,
        observedAt,
      });

      const allowedJobStatus = new Set(['pending', 'learned', 'no_change', 'superseded', 'retry_wait', 'unconfirmed_hold', 'blocked']);
      const status = allowedJobStatus.has(item.status) ? item.status : 'learned';
      insFbJob.run(
        eventId,
        legacyJobId,
        feedbackId,
        feedbackRevision,
        id,
        bridgedVer,
        bridgedVer,
        status,
        item.outcome ?? null,
        Number(item.attempts ?? 0),
        item.nextRetryAt ?? null,
        item.lastError ?? null,
        item.lastTaskId ?? null,
        item.lastRequestId ?? null,
        Number.isFinite(item.createdAt) ? item.createdAt : observedAt,
        Number.isFinite(item.updatedAt) ? item.updatedAt : observedAt,
      );
    }

    // Pure adoption uses -> outcome_state = 'unobserved'
    for (const u of obsUses) {
      const origVer = String(u.version ?? '');
      const bridgedVer = aliasVersions[origVer]?.canonicalVersion ?? origVer;
      const useKey = String(u.key ?? sha256Canonical([u.id, bridgedVer, u.task, u.adoptedFor]));
      const observedAt = Number.isFinite(u.observed) ? u.observed : now;
      const sig = sha256Canonical({ kind: 'use', useKey });
      const eventId = computeEventId({ deviceId, feedbackId: useKey, parentEventIds: [], signature: sig, observedAt });
      emitEvent({
        schema: 'ym-ledger-event-v1',
        kind: 'use',
        eventId,
        useKey,
        feedbackId: useKey,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId,
        id: u.id,
        version: bridgedVer,
        claimId: '',
        claimVersion: bridgedVer,
        taskId: u.task ?? '',
        shortRef: u.ref ?? null,
        adoptedFor: u.adoptedFor ?? '',
        scope: u.scope ?? {},
        outcomeState: 'unobserved',
        signature: sig,
        observedAt,
      });
    }

    // 9. Convert legacy conflicts.json -> review ledger events
    const conflictItems = Array.isArray(legacyConflicts?.conflicts) ? legacyConflicts.conflicts : [];
    for (const c of conflictItems) {
      const reviewId = String(c.conflictId ?? `rev-${crypto.randomBytes(6).toString('hex')}`);
      const createdAt = Number.isFinite(c.createdAt) ? c.createdAt : now;
      const sig = sha256Canonical({ kind: 'review', reviewId, id: c.id, reason: c.reason });
      const eventId = computeEventId({ deviceId, feedbackId: reviewId, parentEventIds: [], signature: sig, observedAt: createdAt });
      emitEvent({
        schema: 'ym-ledger-event-v1',
        kind: 'review',
        eventId,
        reviewId,
        deviceId,
        requestId: c.requestId ?? '',
        boundCommitId: null,
        taskId: c.taskId ?? null,
        id: c.id,
        existingVersion: aliasVersions[c.existingVersion]?.canonicalVersion ?? c.existingVersion ?? c.version ?? '',
        claimId: '',
        claimVersion: null,
        flagType: c.reason ?? 'outdated',
        evidence: c.evidence ?? '',
        direction: c.action ?? 'review_flag',
        sources: c.sources ?? [],
        status: c.status ?? 'open',
        resolution: c.resolution ?? null,
        resolutionReason: c.resolutionReason ?? null,
        resolvedVersion: c.resolvedVersion ?? null,
        createdAt,
        resolvedAt: c.resolvedAt ?? null,
        observedAt: createdAt,
      });
    }

    // 10. Migrate ALL ledger-v1.json usage records into usage_operations & usage_attempts (ZERO micro-dollar deviation!)
    const ledgerRecords = Array.isArray(legacyLedger)
      ? legacyLedger
      : Array.isArray(legacyLedger?.records)
        ? legacyLedger.records
        : Array.isArray(legacyLedger?.entries)
          ? legacyLedger.entries
          : [];

    let srcTotalKnownMicros = 0;
    let srcTotalReservedMicros = 0;
    let srcSettledCount = 0;
    let srcUnknownCount = 0;

    stateDb.exec('BEGIN IMMEDIATE');
    try {
      const insOp = stateDb.prepare(`
        INSERT OR REPLACE INTO usage_operations (
          operation_id, fingerprint, run_id, task_id, batch_id, origin, stage, status, recoverable_response_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `);
      const insAtt = stateDb.prepare(`
        INSERT OR REPLACE INTO usage_attempts (
          attempt_id, operation_id, attempt_no, idempotency_key, budget_key,
          profile_id, provider, model, provider_request_id,
          lifecycle_state, retry_eligibility, price_snapshot_json, cost_source,
          input_tokens, cached_input_tokens, output_tokens,
          reserved_micros, settled_micros, persisted_response_json, http_status, error_code,
          created_at, dispatched_at, settled_at, committed_at
        ) VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
      `);

      for (const r of ledgerRecords) {
        if (!r || typeof r !== 'object' || !r.id) continue;
        const opId = `legacy-${r.id}`;
        const attId = `${opId}-a1`;
        const createdMs = Number.isFinite(Date.parse(r.openedAt)) ? Date.parse(r.openedAt) : now;
        const closedMs = Number.isFinite(Date.parse(r.closedAt)) ? Date.parse(r.closedAt) : createdMs;
        const isSettled = r.status === 'settled';
        const lifecycleState = isSettled ? 'committed' : 'dispatched_unconfirmed';
        const retryElig = isSettled ? 'done' : 'forbid_resend';
        const opStatus = isSettled ? 'completed' : 'unconfirmed_hold';
        const reservedMicros = Number.isFinite(r.reservedMicros) ? Math.trunc(r.reservedMicros) : 0;
        const settledMicros = isSettled && Number.isFinite(r.costMicros) ? Math.trunc(r.costMicros) : null;

        if (isSettled) srcSettledCount++;
        else srcUnknownCount++;
        if (Number.isFinite(r.costMicros)) srcTotalKnownMicros += Math.trunc(r.costMicros);
        srcTotalReservedMicros += reservedMicros;

        const budgetKey = r.budgetKey ?? sha256Canonical([r.profileId ?? 'ds', r.provider ?? 'deepseek', r.model ?? 'deepseek-flash']);
        const fp = r.fingerprint ?? sha256Canonical([r.id, r.stage ?? 'legacy']);
        const costSource = r.usageSource === 'api' ? 'provider_usage' : (r.price ? 'calibrated_estimate' : 'unknown_price');

        insOp.run(
          opId, fp, r.runId ?? null, r.runId ?? null, r.batchId ?? null,
          r.origin ?? 'manual', r.stage ?? r.mode ?? 'formal_learning', opStatus, createdMs, closedMs,
        );
        insAtt.run(
          attId, opId, budgetKey,
          r.profileId ?? 'ds', r.provider ?? 'deepseek', r.model ?? 'deepseek-flash', r.requestId ?? null,
          lifecycleState, retryElig, JSON.stringify(r.price ?? {}), costSource,
          r.usage?.inputTokens ?? null, r.usage?.cachedInputTokens ?? null, r.usage?.outputTokens ?? null,
          reservedMicros, settledMicros, isSettled ? null : 'LEGACY_UNKNOWN_STATUS',
          createdMs, createdMs, isSettled ? closedMs : null, isSettled ? closedMs : null,
        );
      }

      // Migrate calibrator
      if (legacyCalibrator && typeof legacyCalibrator === 'object') {
        const insCal = stateDb.prepare('INSERT OR REPLACE INTO token_calibrators(calibrator_key, ema_ratio, sample_count, updated_at) VALUES (?, ?, ?, ?)');
        for (const [k, v] of Object.entries(legacyCalibrator.entries ?? legacyCalibrator)) {
          if (v && typeof v === 'object' && Number.isFinite(v.ratio ?? v.emaRatio)) {
            insCal.run(k, Number(v.ratio ?? v.emaRatio), Number(v.samples ?? v.count ?? 1), now);
          }
        }
      }

      // Migrate prelearning registry
      if (legacyPreReg?.runs && typeof legacyPreReg.runs === 'object') {
        const insPre = stateDb.prepare(`
          INSERT OR REPLACE INTO preknowledge_runs(run_id, task_id, status, source_hashes_json, created_at, retired_at, purged_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
        `);
        for (const [runId, run] of Object.entries(legacyPreReg.runs)) {
          const st = run.retiredAt ? 'retired' : 'active';
          insPre.run(runId, run.taskId ?? runId, st, JSON.stringify(run.sourceHashes ?? {}), run.createdAt ?? run.updatedAt ?? now, run.retiredAt ?? null);
        }
      }

      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }

    // 11. Materialize full index.sqlite (entries, claims, edges, observations, verification_projections, passages_fts, corpus_records, corpus_fts!)
    const matResult = materializeIndex(root, stateDb, indexDb, { includeCorpus: true, host, runtimeDir, now });

    // 12. Populate corpus_progress from corpus_records + legacy classification.json (.records) & learning-index.json (.records)
    const classItems = legacyClass?.records ?? legacyClass?.items ?? {};
    const learnItems = legacyLearnIdx?.records ?? legacyLearnIdx?.items ?? legacyLearnIdx?.corpus ?? {};
    const allCorpusRows = indexDb.prepare('SELECT corpus_id, content_hash, project_key, project_confidence FROM corpus_records').all();
    const corpusStatusCounts = {};
    stateDb.exec('BEGIN IMMEDIATE');
    try {
      const insProg = stateDb.prepare(`
        INSERT OR REPLACE INTO corpus_progress (
          corpus_id, content_hash, project_key, project_confidence,
          triage_reason, triage_rule_ver, category_id, tags_json, value_level,
          classified_hash, classified_at, learn_status, learn_outcome, learned_hash, learned_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of allCorpusRows) {
        const cl = classItems[c.corpus_id] ?? null;
        const lr = learnItems[c.corpus_id] ?? null;
        const allowedStatus = new Set(['pending', 'learned', 'no_change', 'insufficient_evidence', 'retry_wait', 'unconfirmed_hold', 'blocked', 'skipped']);
        const valLevel = cl?.value ?? cl?.valueLevel ?? null;
        const rawSt = lr?.status ?? (valLevel === 'skip' ? 'skipped' : 'pending');
        const learnStatus = allowedStatus.has(rawSt) ? rawSt : 'pending';
        corpusStatusCounts[learnStatus] = (corpusStatusCounts[learnStatus] || 0) + 1;
        const clAt = cl?.updatedAt ? Date.parse(cl.updatedAt) : (cl ? now : null);
        insProg.run(
          c.corpus_id,
          c.content_hash,
          c.project_key,
          c.project_confidence,
          cl?.skipReason ?? cl?.triageReason ?? null,
          cl?.category ?? cl?.categoryId ?? null,
          JSON.stringify(Array.isArray(cl?.tags) ? cl.tags : []),
          valLevel,
          cl ? (cl.contentHash ?? c.content_hash) : null,
          Number.isFinite(clAt) ? clAt : null,
          learnStatus,
          lr?.outcome ?? null,
          learnStatus === 'learned' || learnStatus === 'no_change' || learnStatus === 'skipped' ? (lr?.contentHash ?? c.content_hash) : null,
          Number.isFinite(lr?.learnedAt) ? lr.learnedAt : null,
          now,
        );
      }
      stateDb.exec('COMMIT');
    } catch (err) {
      try { stateDb.exec('ROLLBACK'); } catch {}
      throw err;
    }

    // 13. Full 100% Reconciliation Audit BEFORE freezing .ym-learning!
    const ddlCheck = verifyDdlCompleteness(stateDb, indexDb);
    const integrityCheck = checkIndexIntegrity(indexDb, { root, expectedSnapshotId: initSnapshotId });

    const dbLedgerAgg = stateDb.prepare(`
      SELECT
        COUNT(*) AS total_count,
        SUM(CASE WHEN lifecycle_state = 'committed' THEN 1 ELSE 0 END) AS committed_count,
        SUM(CASE WHEN lifecycle_state = 'dispatched_unconfirmed' THEN 1 ELSE 0 END) AS unconfirmed_count,
        COALESCE(SUM(settled_micros), 0) AS total_settled_micros,
        COALESCE(SUM(reserved_micros), 0) AS total_reserved_micros
      FROM usage_attempts
    `).get();

    const dbFbJobsCount = stateDb.prepare('SELECT COUNT(*) AS c FROM feedback_jobs').get().c;
    const dbFbMappedCount = stateDb.prepare('SELECT COUNT(*) AS c FROM feedback_jobs WHERE legacy_feedback_job_id IS NOT NULL').get().c;
    const dbVerProjCount = indexDb.prepare('SELECT COUNT(*) AS c FROM verification_projections').get().c;
    const dbVerVerifiedCount = indexDb.prepare("SELECT COUNT(*) AS c FROM verification_projections WHERE state = 'verified'").get().c;
    const dbCorpusCount = indexDb.prepare('SELECT COUNT(*) AS c FROM corpus_records').get().c;

    // Verify ALL 15 extensionless numeric verification files landed in verification_projections with matching state!
    let numericMatched = 0;
    for (const nr of numericVerificationReport) {
      const row = indexDb
        .prepare("SELECT state FROM verification_projections WHERE id = ? AND claim_id = '' AND claim_version = ?")
        .get(nr.id, nr.canonicalVersion);
      nr.migratedState = row?.state ?? null;
      nr.matched = row?.state === nr.state;
      if (nr.matched) numericMatched++;
    }

    const ledgerMicrosDiff = Math.abs(Number(dbLedgerAgg.total_settled_micros) - srcTotalKnownMicros);
    const ledgerCountDiff = Math.abs(Number(dbLedgerAgg.total_count) - ledgerRecords.length);

    const reconciliation = {
      schema: 'ym-migration-v1-reconciliation',
      migratedAt: new Date(now).toISOString(),
      root: layout.root,
      snapshotId: initSnapshotId,
      ddlCheck,
      integrityCheck,
      entries: {
        verifiedHeadCount: Object.keys(committedHeads.verified).length,
        candidateHeadCount: Object.keys(committedHeads.candidate).length,
        activeSkillsCount: Object.keys(committedHeads.skills).length,
        migratedLegacyEntries,
        migratedArchivedSkills,
        strippedSearchAliasesCount,
        aliasVersionsBridgedCount: Object.keys(aliasVersions).length,
      },
      verifications: {
        sourcePortableFilesTotal: legacyVerFiles.all.length,
        sourceNumericFilesCount: legacyVerFiles.numeric.length,
        numericFilesVerifiedInDb: numericMatched,
        sourceVerificationJsonCount: Object.keys(legacyVerJson?.records ?? {}).length,
        dbVerificationProjectionsTotal: dbVerProjCount,
        dbVerificationVerifiedCount: dbVerVerifiedCount,
        numericVerificationReport,
      },
      feedbackAndReviews: {
        sourceFeedbackJobsCount: combinedFbByJobId.size,
        dbFeedbackJobsCount: dbFbJobsCount,
        dbLegacyFeedbackMappedCount: dbFbMappedCount,
        sourceConflictsCount: conflictItems.length,
        dbReviewCasesCount: indexDb.prepare('SELECT COUNT(*) AS c FROM review_cases').get().c,
      },
      billingLedger: {
        sourceRequestCount: ledgerRecords.length,
        dbRequestCount: Number(dbLedgerAgg.total_count),
        sourceSettledCount: srcSettledCount,
        dbCommittedCount: Number(dbLedgerAgg.committed_count),
        sourceUnknownCount: srcUnknownCount,
        dbUnconfirmedHoldCount: Number(dbLedgerAgg.unconfirmed_count),
        sourceKnownMicros: srcTotalKnownMicros,
        dbSettledMicros: Number(dbLedgerAgg.total_settled_micros),
        sourceReservedMicros: srcTotalReservedMicros,
        dbReservedMicros: Number(dbLedgerAgg.total_reserved_micros),
        microsDeviation: ledgerMicrosDiff,
        countDeviation: ledgerCountDiff,
      },
      corpus: {
        dbCorpusUniqueRecords: dbCorpusCount,
        corpusProgressCount: stateDb.prepare('SELECT COUNT(*) AS c FROM corpus_progress').get().c,
        corpusStatusCounts,
      },
    };

    const ok =
      ddlCheck.ok &&
      integrityCheck.ok &&
      ledgerMicrosDiff === 0 &&
      ledgerCountDiff === 0 &&
      numericMatched === legacyVerFiles.numeric.length &&
      dbFbJobsCount === combinedFbByJobId.size &&
      dbFbMappedCount === combinedFbByJobId.size;

    reconciliation.ok = ok;
    if (!ok) {
      throw new Error(`迁移对账未通过（0 容忍偏差）：${JSON.stringify(reconciliation, null, 2)}`);
    }

    // Write baseline recovery snapshot & reconciliation audit file
    const recoverySnap = writeRecoverySnapshot(root, stateDb, { reason: 'migrate_v1_baseline', host, runtimeDir });
    reconciliation.recoverySnapshot = recoverySnap.filePath;
    writeJsonAtomic(path.join(layout.recoveryDir, 'migration-v1-reconciliation.json'), reconciliation);

    // 14. Non-destructive freeze: rename .ym-learning -> .ym-learning.frozen-pre-v1 (NEVER delete!)
    if (hasLegacyDir) {
      safeMovePath(legacyDir, layout.frozenLegacyDir);
    } else {
      ensureDir(layout.frozenLegacyDir);
    }
    const frozenLegacyMemDir = path.join(layout.frozenLegacyDir, 'legacy-memory-snapshot');
    for (const rel of ['verification', 'decisions', 'experience', 'base.md', 'role.md', 'committed-versions.json']) {
      const src = path.join(layout.memoryDir, rel);
      if (statSafe(src)) {
        safeMovePath(src, path.join(frozenLegacyMemDir, rel));
      }
    }
    reconciliation.frozenLegacyDir = layout.frozenLegacyDir;
    reconciliation.legacyDeleted = false; // Explicitly NEVER deleted during migrate v1!

    return reconciliation;
  } finally {
    try { stateDb.close(); } catch {}
    try { indexDb.close(); } catch {}
  }
}
