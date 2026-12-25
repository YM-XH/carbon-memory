import fs from 'node:fs';
import { CARBON_VERSION, PROTOCOL_VERSION, resolveLayout } from '../../core/constants.mjs';
import { statSafe } from '../../core/fs-atomic.mjs';
import { loadPolicy } from '../../core/policy.mjs';
import { checkIndexIntegrity, probeSqliteRuntime, readVisibilityState, scanCloudConflictFiles } from '../../storage/sqlite-db.mjs';
import { recordWorkFeedback } from '../../domain/observations.mjs';
import { queryActiveWorkCheckpoints } from '../../domain/work-progress.mjs';
import { queueAliasPromotion } from '../../domain/retrieval-aliases.mjs';
import { DASHBOARD_URI } from '../../contracts/schemas.mjs';
import { loadEntryWithClaims } from './entry-loader.mjs';

// 5. memory_feedback (Spec §3.3.5)
export function handleFeedback(ctx, args = {}) {
  if (!args.ref && !(args.id && args.version)) {
    throw new Error('memory_feedback requires either ref or (id + version).');
  }
  let targetId = args.id;
  let targetVersion = args.version;
  let shortRef = args.ref ?? null;

  if (shortRef) {
    const resolved = ctx.session?.resolveRef(args.task, shortRef);
    if (!resolved) throw new Error(`Short ref '${shortRef}' not found in task '${args.task}'.`);
    targetId = resolved.id;
    targetVersion = resolved.version;
  }

  const loaded = loadEntryWithClaims(ctx.root, ctx.indexDb, null, 'main', targetId, targetVersion);
  if (!loaded) {
    throw new Error(`Target entry '${targetId}@${targetVersion}' not found.`);
  }

  return recordWorkFeedback({
    root: ctx.root,
    stateDb: ctx.stateDb,
    indexDb: ctx.indexDb,
    targetRow: {
      id: loaded.entry.id,
      version: loaded.entry.version,
      form: loaded.entry.form,
      memType: loaded.entry.memType,
      ruleKind: loaded.entry.ruleKind,
      ref: shortRef,
      claims: loaded.claims,
    },
    input: { ...args, _serverAuthority: 'user_explicit' },
    host: ctx.host,
    runtimeDir: ctx.runtimeDir,
  });
}

// 6. memory_retrieval_feedback (Spec §3.3.6 & v1.0 hygiene M2)
export function handleRetrievalFeedback(ctx, args = {}) {
  const validIssues = new Set(['irrelevant', 'missing', 'poor_excerpt', 'wrong_scope', 'stale', 'helpful']);
  if (!validIssues.has(args.issue)) {
    throw new Error(`Invalid retrieval feedback issue: '${args.issue}'`);
  }
  const cleanTask = typeof args.task === 'string' ? args.task.trim() : '';
  const cleanDetail = typeof args.detail === 'string' ? args.detail.trim() : '';
  if (!cleanTask) throw new Error('memory_retrieval_feedback requires non-empty task.');
  if (!cleanDetail) throw new Error('memory_retrieval_feedback requires non-empty detail.');

  const resolvedRef = args.ref ? ctx.session?.resolveRef(args.task, args.ref) : null;
  const entryId = (typeof args.id === 'string' && args.id.trim())
    ? args.id.trim()
    : (resolvedRef?.id ?? null);
  const now = Date.now();

  // Lightweight silent stale flag (never writes observation_events, never mutates entries, never promotes aliases)
  if (args.issue === 'stale') {
    if (!entryId) {
      const err = new Error('memory_retrieval_feedback(issue="stale") requires id or a resolvable ref.');
      err.code = 'STALE_FLAG_TARGET_REQUIRED';
      throw err;
    }
    const targetRow = ctx.indexDb
      ?.prepare("SELECT id FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1")
      .get(entryId);
    if (!targetRow) {
      const err = new Error(`Target entry '${entryId}' not found or inactive.`);
      err.code = 'STALE_FLAG_TARGET_NOT_FOUND';
      throw err;
    }
    const cleanLookupId = typeof args.lookupId === 'string' ? args.lookupId.trim() : '';
    const existing = ctx.stateDb
      .prepare("SELECT id, detail, lookup_id, created_at FROM retrieval_feedback WHERE issue = 'stale' AND status = 'open' AND entry_id = ? ORDER BY id DESC LIMIT 1")
      .get(entryId);
    if (existing) {
      const prevDetail = String(existing.detail ?? '').trim();
      if (prevDetail.includes(cleanDetail)) {
        return {
          recorded: true,
          deduplicated: true,
          id: Number(existing.id),
          entryId,
          issue: 'stale',
          status: 'open',
          queuedForAlias: false,
        };
      }
      const combined = `${prevDetail}\n---\n${cleanDetail}`;
      if (combined.length <= 2000) {
        const nextCreatedAt = Math.max(now, Number(existing.created_at ?? 0) + 1);
        ctx.stateDb.prepare(`
          UPDATE retrieval_feedback
          SET detail = ?,
              task_id = ?,
              lookup_id = CASE WHEN ? != '' THEN ? ELSE lookup_id END,
              created_at = ?
          WHERE id = ?
        `).run(combined, cleanTask, cleanLookupId, cleanLookupId, nextCreatedAt, existing.id);
        return {
          recorded: true,
          deduplicated: true,
          id: Number(existing.id),
          entryId,
          issue: 'stale',
          status: 'open',
          queuedForAlias: false,
        };
      }
    }
    const res = ctx.stateDb.prepare(`
      INSERT INTO retrieval_feedback (task_id, lookup_id, short_ref, entry_id, query_text, issue, detail, status, promoted_to_aliases, created_at)
      VALUES (?, ?, ?, ?, ?, 'stale', ?, 'open', 0, ?)
    `).run(cleanTask, cleanLookupId, args.ref ?? null, entryId, args.query ?? null, cleanDetail.slice(0, 2000), now);
    return {
      recorded: true,
      deduplicated: false,
      id: Number(res.lastInsertRowid),
      entryId,
      issue: 'stale',
      status: 'open',
      queuedForAlias: false,
    };
  }

  const cleanLookupId = typeof args.lookupId === 'string' ? args.lookupId.trim() : '';
  if (!cleanLookupId) {
    throw new Error(`memory_retrieval_feedback(issue="${args.issue}") requires non-empty lookupId.`);
  }
  const res = ctx.stateDb.prepare(`
    INSERT INTO retrieval_feedback (task_id, lookup_id, short_ref, entry_id, query_text, issue, detail, status, promoted_to_aliases, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, ?)
  `).run(cleanTask, cleanLookupId, args.ref ?? null, entryId ?? null, args.query ?? null, args.issue, cleanDetail, now);

  let queuedForAlias = false;
  if (args.issue === 'missing' && args.ref && args.query) {
    const aliasEntryId = resolvedRef?.id ?? args.ref;
    queueAliasPromotion(ctx.root, {
      entryId: aliasEntryId,
      query: args.query,
      lookupId: cleanLookupId,
      detail: cleanDetail,
      now,
      host: ctx.host,
      runtimeDir: ctx.runtimeDir,
    });
    queuedForAlias = true;
  }

  return {
    recorded: true,
    id: Number(res.lastInsertRowid),
    issue: args.issue,
    queuedForAlias,
  };
}

// 7. memory_status (Spec §3.3.7)
export function handleStatus(ctx, args = {}, { fast = false } = {}) {
  const layout = resolveLayout(ctx.root, { host: ctx.host, runtimeDir: ctx.runtimeDir });
  const policy = loadPolicy(ctx.root, { host: ctx.host, runtimeDir: ctx.runtimeDir });
  const visibility = readVisibilityState(ctx.stateDb);
  const probe = probeSqliteRuntime();
  const cacheKey = `${visibility.snapshot_id}|${visibility.indexed_snapshot_id}|${layout.runtimeDir}`;
  const nowMs = Date.now();
  let integrity;
  if (
    fast
    && ctx._fastIntegrityCache
    && ctx._fastIntegrityCache.key === cacheKey
    && (nowMs - ctx._fastIntegrityCache.at) < 30_000
  ) {
    integrity = ctx._fastIntegrityCache.result;
  } else {
    integrity = checkIndexIntegrity(ctx.indexDb, {
      root: ctx.root,
      expectedSnapshotId: visibility.indexed_snapshot_id,
      skipQuickCheck: fast,
    });
    if (fast) {
      ctx._fastIntegrityCache = { key: cacheKey, at: nowMs, result: integrity };
    }
  }

  const pendingCorpus = ctx.stateDb
    .prepare("SELECT COUNT(*) AS cnt, MIN(updated_at) AS oldest FROM corpus_progress WHERE learn_status IN ('pending', 'retry_wait')")
    .get();
  const pendingFeedback = ctx.stateDb
    .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM feedback_jobs WHERE status IN ('pending', 'retry_wait')")
    .get();
  const unconfirmedHolds = ctx.stateDb
    .prepare("SELECT COUNT(*) AS cnt FROM usage_attempts WHERE lifecycle_state = 'dispatched_unconfirmed'")
    .get();
  const openReviews = ctx.indexDb
    .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'open'")
    .get();
  const pendingFinalReviews = ctx.indexDb
    .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'pending_final'")
    .get();
  const awaitingUserReviews = ctx.indexDb
    .prepare("SELECT COUNT(*) AS cnt FROM review_cases WHERE status = 'awaiting_user'")
    .get();
  const countsByPub = ctx.indexDb
    .prepare("SELECT publication, COUNT(*) AS cnt FROM entries WHERE space = 'main' AND lifecycle = 'active' GROUP BY publication")
    .all();
  const pubMap = Object.fromEntries(countsByPub.map((r) => [r.publication, r.cnt]));
  const activeWorks = queryActiveWorkCheckpoints(ctx.stateDb);
  const quarantineItems = statSafe(layout.quarantineDir)?.isDirectory()
    ? fs.readdirSync(layout.quarantineDir)
    : [];
  const cloudScan = scanCloudConflictFiles([layout.runtimeDir, layout.memoryDir, layout.ledgerDir], layout.quarantineDir, { quarantine: false });

  const pendingTotal = (pendingCorpus?.cnt ?? 0) + (pendingFeedback?.cnt ?? 0);
  return {
    status: integrity.ok ? 'ready' : 'degraded',
    version: CARBON_VERSION,
    protocol: PROTOCOL_VERSION,
    library: ctx.root,
    state: layout.runtimeDir,
    pending: pendingTotal,
    visibility: {
      snapshotId: visibility.snapshot_id,
      commitId: visibility.commit_id,
      indexedSnapshotId: visibility.indexed_snapshot_id,
      feedbackEpoch: visibility.feedback_epoch,
      materializedFeedbackEpoch: visibility.materialized_feedback_epoch,
      policyEpoch: visibility.policy_epoch,
      aliasEpoch: visibility.alias_epoch,
      workEpoch: visibility.work_epoch,
    },
    sqlite: {
      version: probe.version,
      walResetFixed: probe.walResetFixed,
      hasFts5: probe.hasFts5,
      concurrencyMode: probe.concurrencyMode,
      indexHealthy: integrity.ok,
      integrityIssues: integrity.issues,
    },
    entries: {
      published: pubMap.published ?? 0,
      candidate: pubMap.candidate ?? 0,
    },
    queues: {
      corpusPending: pendingCorpus?.cnt ?? 0,
      corpusOldestAt: pendingCorpus?.oldest ? new Date(pendingCorpus.oldest).toISOString() : null,
      feedbackPending: pendingFeedback?.cnt ?? 0,
      feedbackOldestAt: pendingFeedback?.oldest ? new Date(pendingFeedback.oldest).toISOString() : null,
      unconfirmedHolds: unconfirmedHolds?.cnt ?? 0,
      openReviews: openReviews?.cnt ?? 0,
      pendingFinalReviews: pendingFinalReviews?.cnt ?? 0,
      awaitingUserReviews: awaitingUserReviews?.cnt ?? 0,
    },
    activeWorks,
    ...(args?._workspace ? { workspace: args._workspace } : {}),
    alerts: {
      quarantineCount: quarantineItems.length,
      syncConflictCount: cloudScan.conflicts.length,
      syncConflicts: cloudScan.conflicts.slice(0, 10),
    },
    dreaming: {
      enabled: Boolean(policy.dreaming?.enabled),
      profile: policy.dreaming?.profile ?? 'ds',
      singleStageDefault: Boolean(policy.dreaming?.singleStageDefault ?? true),
    },
    dashboard: {
      uri: DASHBOARD_URI,
    },
  };
}

// 8. ym_open_dashboard (Spec §3.3.8)
export function handleOpenDashboard(ctx, args = {}) {
  const status = ctx.handleStatus(args);
  return {
    opened: true,
    resourceUri: DASHBOARD_URI,
    summary: `YM-memory Carbon v${CARBON_VERSION} (${status.status}) · published=${status.entries.published}, candidate=${status.entries.candidate}, pending=${status.pending}, holds=${status.queues.unconfirmedHolds}`,
    cliHint: '若当前宿主不支持 MCP UI，可运行 `ym status` 或 `ym doctor` 查看本地状态。',
    status,
  };
}
