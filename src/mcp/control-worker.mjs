import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { resolveLayout } from '../core/constants.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { assertWriterVersionCompatible, openIndexDb, openStateDb, readVisibilityState } from '../storage/sqlite-db.mjs';
import { readManifest } from '../domain/snapshot-committer.mjs';
import { readRetrievalAliases } from '../domain/retrieval-aliases.mjs';
import { materializeIndex, refreshAliasIndex } from '../domain/materializer.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { readLastCollectionState } from '../corpus/source-resolver.mjs';
import { evaluateDreamingSchedule, readLastDreamCheck, writeLastDreamCheck } from '../learning/dreaming.mjs';
import { getIdleMillisecondsAsync } from '../platform/win-powershell.mjs';
import { maybeBackgroundAutoUpdate } from '../platform/updater.mjs';
import { runAutoCollection } from './dashboard/corpus-actions.mjs';
import { launchDreamingCycle } from './dashboard/learning-actions.mjs';
import { getDashCtx } from './dashboard/shared.mjs';
import { WorkHandlers } from './work-handlers.mjs';
import { DashboardHandlers } from './dashboard-handlers.mjs';

export function runControlWorker({ root, host, runtimeDir, entryPath } = workerData ?? {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const resolvedEntryPath = entryPath || (() => {
    try {
      const selfPath = fileURLToPath(import.meta.url);
      return path.basename(selfPath) === 'ym-memory.mjs' ? selfPath : null;
    } catch {
      return null;
    }
  })();
  const workerUiBuildId = typeof globalThis !== 'undefined' ? (globalThis.__YM_CARBON_UI_BUILD_ID__ || null) : null;
  const stateConn = openStateDb(root, { host, runtimeDir, readOnly: false });
  const indexConn = openIndexDb(root, { host, runtimeDir, readOnly: false });
  assertWriterVersionCompatible(indexConn.db, stateConn.db);
  const workHandlers = new WorkHandlers({
    root,
    stateDb: stateConn.db,
    indexDb: indexConn.db,
    host,
    runtimeDir,
  });
  const dashboardHandlers = new DashboardHandlers({
    root,
    stateDb: stateConn.db,
    indexDb: indexConn.db,
    workHandlers,
    host,
    runtimeDir,
    entryPath: resolvedEntryPath,
  });

  // Catch up index if lagging on startup (including fresh host DB when manifest.json already has a snapshot!)
  let lastEnsureSyncMs = 0;
  let syncingNow = false;
  const ensureSynced = ({ force = false } = {}) => {
    const nowMs = Date.now();
    if (syncingNow || (!force && nowMs - lastEnsureSyncMs < 1000)) return;
    syncingNow = true;
    lastEnsureSyncMs = nowMs;
    try {
      const vis = readVisibilityState(stateConn.db);
      const manifest = readManifest(root, { host, runtimeDir });
      const targetSnap = manifest?.snapshotId && manifest.snapshotId !== 'init' ? manifest.snapshotId : vis.snapshot_id;
      const needsFullSync =
        (targetSnap && targetSnap !== 'init' && (vis.indexed_snapshot_id !== targetSnap || vis.snapshot_id !== targetSnap)) ||
        vis.indexed_snapshot_id !== vis.snapshot_id ||
        vis.materialized_feedback_epoch < vis.feedback_epoch;
      if (needsFullSync) {
        const corpusCount = indexConn.db.prepare('SELECT COUNT(*) AS c FROM corpus_records').get()?.c ?? 0;
        materializeIndex(root, stateConn.db, indexConn.db, { includeCorpus: corpusCount === 0, host, runtimeDir });
      } else {
        const aliasDoc = readRetrievalAliases(root, { host, runtimeDir });
        if ((aliasDoc?.aliasEpoch ?? 0) > (vis.alias_epoch ?? 0)) {
          refreshAliasIndex(root, stateConn.db, indexConn.db, { host, runtimeDir });
        }
      }
    } catch {
      // Never crash worker on background sync check
    } finally {
      syncingNow = false;
    }
  };
  ensureSynced({ force: true });

  // Lightweight fs.watch on manifest.json & aliases.json (strictly confined to control-worker, never MCP main thread!)
  const watchers = [];
  let debounceTimer = null;
  const scheduleSync = (aliasOnly = false) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        if (aliasOnly) refreshAliasIndex(root, stateConn.db, indexConn.db, { host, runtimeDir });
        else materializeIndex(root, stateConn.db, indexConn.db, { includeCorpus: false, host, runtimeDir });
      } catch {}
    }, 300);
  };

  for (const [dir, aliasOnly] of [[layout.memoryDir, false], [layout.retrievalDir, true]]) {
    if (statSafe(dir)?.isDirectory()) {
      try {
        const w = fs.watch(dir, { persistent: false }, (_evt, filename) => {
          if (!filename) return;
          if (!aliasOnly && filename === 'manifest.json') scheduleSync(false);
          if (aliasOnly && filename === 'aliases.json') scheduleSync(true);
        });
        watchers.push(w);
      } catch {}
    }
  }

  // Periodic background patrol (index sync + incremental local corpus collection + autonomous Dreaming)
  let bgCollecting = false;
  const maybeCollectLocal = () => {
    if (bgCollecting || process.env.YM_MEMORY_DISABLE_BG_COLLECT === '1') return;
    try {
      const policy = loadPolicy(root, { host, runtimeDir });
      if (policy.learning?.paused || policy.dreaming?.collection?.enabled === false) return;
      const intervalMs = Math.max(1, Number(policy.dreaming?.collection?.checkMinutes ?? 15)) * 60_000;
      const last = readLastCollectionState(root, { host, runtimeDir });
      if (last?.ranAtMs && Date.now() - Number(last.ranAtMs) < intervalMs) return;
      bgCollecting = true;
      runAutoCollection({
        root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        onlyRecordedOrConfigured: true,
        host,
        runtimeDir,
      }).catch(() => {}).finally(() => {
        bgCollecting = false;
      });
    } catch {
      bgCollecting = false;
    }
  };

  let bgDreaming = false;
  const maybeRunDreaming = () => {
    if (bgDreaming || process.env.YM_MEMORY_DISABLE_BG_DREAMING === '1') return;
    try {
      const policy = loadPolicy(root, { host, runtimeDir });
      if (!policy.dreaming?.enabled || policy.dreaming?.allowRemote === false || policy.learning?.paused) return;
      const now = Date.now();
      const preEval = evaluateDreamingSchedule({
        root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        idleMs: null,
        now,
        host,
        runtimeDir,
      });
      if (!preEval.shouldRun) {
        const prevCheck = readLastDreamCheck(stateConn.db);
        const stale = !prevCheck?.checkedAt || now - Number(prevCheck.checkedAt) >= 5 * 60_000;
        const rawNext = preEval.nextEligibleAt ?? preEval.nextScheduledAt ?? null;
        const nextCheckAt = rawNext && rawNext > now ? rawNext : null;
        if (stale || prevCheck?.reason !== preEval.reason) {
          writeLastDreamCheck(stateConn.db, {
            checkedAt: now,
            source: 'worker',
            reason: preEval.reason,
            trigger: preEval.trigger ?? null,
            policyEpoch: policy.policyEpoch ?? 1,
            nextCheckAt,
            status: 'waiting',
          }, { now });
        }
        return;
      }

      const requiredIdleMs = Math.max(0, Number(policy.dreaming?.trigger?.idleMinutes ?? 20)) * 60_000;
      if (requiredIdleMs > 0) {
        const prevCheck = readLastDreamCheck(stateConn.db);
        if (
          prevCheck?.reason === 'not_idle' &&
          prevCheck?.policyEpoch === (policy.policyEpoch ?? 1) &&
          Number(prevCheck?.nextCheckAt) > now
        ) {
          return;
        }
      }

      bgDreaming = true;
      (async () => {
        try {
          let idleMs = 999_999_999;
          if (requiredIdleMs > 0 && process.platform === 'win32') {
            idleMs = await getIdleMillisecondsAsync();
            if (idleMs !== null && idleMs < requiredIdleMs) {
              const checkNow = Date.now();
              writeLastDreamCheck(stateConn.db, {
                checkedAt: checkNow,
                source: 'worker',
                reason: 'not_idle',
                trigger: preEval.trigger ?? null,
                policyEpoch: policy.policyEpoch ?? 1,
                idleMs,
                requiredIdleMs,
                nextCheckAt: checkNow + Math.max(60_000, requiredIdleMs - idleMs),
                status: 'waiting',
              }, { now: checkNow });
              return;
            }
          }
          await launchDreamingCycle({
            root,
            stateDb: stateConn.db,
            indexDb: indexConn.db,
            idleMs,
            wait: true,
            forceRun: false,
            source: 'worker',
            autoCollect: 'recorded',
            host,
            runtimeDir,
          });
        } catch {
          // Never crash control-worker on background Dreaming errors
        } finally {
          bgDreaming = false;
        }
      })();
    } catch {
      bgDreaming = false;
    }
  };

  let bgUpdating = false;
  const maybeCheckUpdates = () => {
    if (bgUpdating || process.env.YM_MEMORY_DISABLE_UPDATE_CHECK === '1') return;
    try {
      const ctx = getDashCtx(root);
      const hasRunningTask = [...(ctx?.learningTasks?.values?.() ?? [])].some((t) => t && t.status === 'running');
      const isBusy = Boolean(syncingNow || bgCollecting || bgDreaming || hasRunningTask || (ctx?.activeDrain && !ctx.activeDrain.done));
      if (isBusy) return;
      const policy = loadPolicy(root, { host, runtimeDir });
      if (policy.updates?.enabled === false) return;
      bgUpdating = true;
      maybeBackgroundAutoUpdate({ root, policy, runtimeDir, host, isBusy: false })
        .catch(() => {})
        .finally(() => { bgUpdating = false; });
    } catch {
      bgUpdating = false;
    }
  };

  const initialCollectTimer = setTimeout(maybeCollectLocal, 30_000);
  initialCollectTimer.unref?.();

  const initialDreamTimer = setTimeout(maybeRunDreaming, 45_000);
  initialDreamTimer.unref?.();

  const initialUpdateTimer = setTimeout(maybeCheckUpdates, 20_000);
  initialUpdateTimer.unref?.();

  const patrolTimer = setInterval(() => {
    ensureSynced();
    maybeCollectLocal();
    maybeRunDreaming();
    maybeCheckUpdates();
  }, 60_000);
  patrolTimer.unref?.();

  const handleRequest = async (msg) => {
    const { id, action, tool, args } = msg ?? {};
    try {
      let result;
      if (action === 'shutdown') {
        clearTimeout(initialCollectTimer);
        clearTimeout(initialDreamTimer);
        clearTimeout(initialUpdateTimer);
        clearInterval(patrolTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        for (const w of watchers) try { w.close(); } catch {}
        stateConn.db.close();
        indexConn.db.close();
        parentPort?.postMessage({ id, ok: true, result: { stopped: true } });
        process.exit(0);
      } else if (action === 'work_tool') {
        result = dispatchWorkTool(workHandlers, tool, args);
      } else if (action === 'dashboard_tool') {
        if ((tool === 'ym_dashboard_snapshot' && args?.mode !== 'ui_bundle') || tool === 'ym_dashboard_memories') {
          ensureSynced();
        }
        result = await dashboardHandlers.handleTool(tool, args);
      } else if (action === 'bind_refs') {
        const taskId = args.taskId;
        workHandlers.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
        const refs = (args.targets ?? []).map((t) =>
          workHandlers.session.bindRef(taskId, {
            space: t.space ?? 'main',
            id: t.id,
            version: t.version,
            deliveredLevel: t.deliveredLevel ?? 'located',
          }),
        );
        result = { taskId, refs };
      } else if (action === 'sync_read_session') {
        const taskId = args.taskId;
        const targets = Array.isArray(args.targets) ? args.targets : [];
        const deliveryRanges = Array.isArray(args.deliveryRanges) ? args.deliveryRanges : [];
        const pendingCursors = Array.isArray(args.pendingCursors) ? args.pendingCursors : [];

        // Bind all unique targets, record delivery ranges, and create cursors atomically
        workHandlers.session.ensureTask(taskId, { mode: 'work', conditions: args.conditions ?? {} });
        const refs = [];
        const refByKey = new Map();
        for (const t of targets) {
          const space = t.space ?? 'main';
          const shortRef = workHandlers.session.bindRef(taskId, {
            space,
            id: t.id,
            version: t.version,
            deliveredLevel: t.deliveredLevel ?? 'located',
            bodyTotal: t.bodyTotal ?? null,
          });
          refs.push(shortRef);
          refByKey.set(`${space}\0${t.id}\0${t.version}`, shortRef);
        }
        for (const dr of deliveryRanges) {
          const shortRef = dr.shortRef || refByKey.get(`${dr.space ?? 'main'}\0${dr.id}\0${dr.version}`);
          if (shortRef) {
            workHandlers.session.recordDeliveryRange(taskId, shortRef, dr.partName ?? 'body', dr.start, dr.end, dr.total);
          }
        }
        const cursors = pendingCursors.map((c) => ({
          itemIndex: c.itemIndex,
          cursor: workHandlers.session.createCursor(taskId, c.toolName ?? 'memory_read', c.snapshotId, c.payload),
        }));
        result = { taskId, refs, cursors };
      } else if (action === 'is_idle') {
        const ctx = getDashCtx(root);
        const hasRunningTask = [...(ctx?.learningTasks?.values?.() ?? [])].some((t) => t && t.status === 'running');
        const hasActiveDrain = Boolean(ctx?.activeDrain && !ctx.activeDrain.done);
        const busy = Boolean(syncingNow || bgCollecting || bgDreaming || bgUpdating || hasRunningTask || hasActiveDrain);
        result = { busy, syncingNow, bgCollecting, bgDreaming, bgUpdating, hasRunningTask, hasActiveDrain };
      } else if (action === 'materialize') {
        result = materializeIndex(root, stateConn.db, indexConn.db, { includeCorpus: Boolean(args?.includeCorpus), host, runtimeDir });
      } else {
        throw new Error(`Unknown control-worker action: ${action}`);
      }
      parentPort?.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort?.postMessage({
        id,
        ok: false,
        error: { message: err?.message ?? String(err), code: err?.code ?? 'WORKER_ERROR' },
      });
    }
  };

  parentPort?.on('message', handleRequest);
  parentPort?.postMessage({ ready: true, threadId, startedAt: Date.now(), uiBuildId: workerUiBuildId });
}

export function dispatchWorkTool(workHandlers, tool, args) {
  switch (tool) {
    case 'memory_catalog': return workHandlers.handleCatalog(args);
    case 'memory_search': return workHandlers.handleSearch(args);
    case 'memory_read': return workHandlers.handleRead(args);
    case 'memory_remember': return workHandlers.handleRemember(args);
    case 'memory_feedback': return workHandlers.handleFeedback(args);
    case 'memory_retrieval_feedback': return workHandlers.handleRetrievalFeedback(args);
    case 'memory_status': return workHandlers.handleStatus(args);
    case 'ym_open_dashboard': return workHandlers.handleOpenDashboard(args);
    default: throw new Error(`Unknown work tool: ${tool}`);
  }
}
