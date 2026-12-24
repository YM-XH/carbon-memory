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

// 6. memory_retrieval_feedback (Spec §3.3.6)
export function handleRetrievalFeedback(ctx, args = {}) {
  const validIssues = new Set(['irrelevant', 'missing', 'poor_excerpt', 'wrong_scope', 'stale', 'helpful']);
  if (!validIssues.has(args.issue)) {
    throw new Error(`Invalid retrieval feedback issue: '${args.issue}'`);
  }
  const now = Date.now();
  const res = ctx.stateDb.prepare(`
    INSERT INTO retrieval_feedback (task_id, lookup_id, short_ref, query_text, issue, detail, promoted_to_aliases, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(args.task, args.lookupId, args.ref ?? null, args.query ?? null, args.issue, args.detail, now);

  let queuedForAlias = false;
  if (args.issue === 'missing' && args.ref && args.query) {
    const resolved = ctx.session?.resolveRef(args.task, args.ref);
    const entryId = resolved?.id ?? args.ref;
    queueAliasPromotion(ctx.root, {
      entryId,
      query: args.query,
      lookupId: args.lookupId,
      detail: args.detail,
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
