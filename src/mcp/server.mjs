import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { CARBON_VERSION, MCP_PROTOCOL_VERSION, PROTOCOL_VERSION, resolveLayout } from '../core/constants.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { openIndexDb, openStateDb, probeSqliteRuntime } from '../storage/sqlite-db.mjs';
import { DASHBOARD_MIME, DASHBOARD_URI, listToolsForMcpMode } from '../contracts/schemas.mjs';
import { WorkHandlers, PENDING_SESSION_OPS } from './work-handlers.mjs';
import { DashboardHandlers, getDashboardBuildInfo, getDashboardHtml, refreshDashboardHtmlFromDisk } from './dashboard-handlers.mjs';
import { dispatchWorkTool } from './control-worker.mjs';
import { resolveWorkspaceProject } from '../platform/workspace-mounts.mjs';

const LEVEL_RANK = { located: 1, metadata: 2, partial_body: 3, full_body: 4 };

// Collect EVERY ref-bearing node across catalog/search/read responses for atomic worker binding
function collectRefBindings(toolName, payload) {
  const uniqueTargets = new Map();
  const objectSlots = [];

  const register = (obj, defaultSpace = 'main', deliveredLevel = 'located') => {
    if (!obj || typeof obj !== 'object' || !obj.id || !obj.version) return;
    const space = obj.space ?? defaultSpace;
    const key = `${space}\0${obj.id}\0${obj.version}`;
    const prev = uniqueTargets.get(key);
    const bodyTotal = typeof obj.range?.total === 'number' ? obj.range.total : null;
    if (!prev) {
      uniqueTargets.set(key, { space, id: obj.id, version: obj.version, deliveredLevel, bodyTotal });
    } else {
      if ((LEVEL_RANK[deliveredLevel] ?? 0) > (LEVEL_RANK[prev.deliveredLevel] ?? 0)) {
        prev.deliveredLevel = deliveredLevel;
      }
      if (bodyTotal != null && prev.bodyTotal == null) prev.bodyTotal = bodyTotal;
    }
    objectSlots.push({ obj, key });
  };

  if (Array.isArray(payload?.items)) {
    for (const it of payload.items) {
      if (!it || typeof it !== 'object') continue;
      const lvl = toolName === 'memory_read'
        ? (it.section === 'task_context' || it.section === 'provenance' || it.section === 'updates' || it.section === 'history'
          ? 'metadata'
          : (it.truncated ? 'partial_body' : 'full_body'))
        : 'located';
      register(it, it.space ?? 'main', lvl);
      if (it.section === 'task_context') {
        for (const sub of it.activeDecisions ?? []) register(sub, 'main', 'located');
        for (const sub of it.verifiedKeyClaims ?? []) register(sub, 'main', 'located');
        for (const sub of it.knownFailuresAndPitfalls ?? []) register(sub, 'main', 'located');
        for (const sub of it.nextReadRefs ?? []) register(sub, 'main', 'located');
      }
    }
  }
  if (Array.isArray(payload?.corpusItems)) {
    for (const c of payload.corpusItems) register(c, 'corpus', 'located');
  }
  if (Array.isArray(payload?.coldFallbackItems)) {
    for (const c of payload.coldFallbackItems) register(c, 'corpus', 'located');
  }
  if (Array.isArray(payload?.candidates)) {
    for (const c of payload.candidates) register(c, c?.space ?? 'main', 'located');
  }
  if (payload?.results && typeof payload.results === 'object') {
    for (const res of Object.values(payload.results)) {
      for (const it of res?.items ?? []) register(it, it?.space ?? 'main', 'located');
    }
  }
  if (Array.isArray(payload?.merged)) {
    for (const m of payload.merged) {
      for (const it of m?.items ?? []) register(it, it?.space ?? 'main', 'located');
    }
  }
  if (Array.isArray(payload?.sections)) {
    for (const sec of payload.sections) {
      for (const ch of sec?.children ?? []) register(ch, ch?.space ?? 'main', 'located');
    }
  }

  const keys = [...uniqueTargets.keys()];
  const targets = keys.map((k) => uniqueTargets.get(k));
  return { keys, targets, objectSlots };
}

const WORKER_ROUTED_WORK_TOOLS = new Set([
  'memory_remember',
  'memory_feedback',
  'memory_retrieval_feedback',
  'memory_status',
  'ym_open_dashboard',
]);

// Main-thread RPC bridge to background control-worker (strictly isolates all writes & fs scans)
class WorkerBridge {
  constructor({ workerEntryUrl, root, host, runtimeDir, entryPath = null }) {
    this.pending = new Map();
    this.nextId = 1;
    this.threadId = null;
    this.uiBuildId = null;
    this.startedAt = Date.now();
    this.readyPromise = new Promise((resolve, reject) => {
      this.worker = new Worker(workerEntryUrl, {
        workerData: { role: 'control-worker', root, host, runtimeDir, entryPath },
      });
      this.threadId = this.worker.threadId ?? null;
      this.worker.on('message', (msg) => {
        if (msg?.ready) {
          this.threadId = msg.threadId ?? this.worker.threadId ?? this.threadId;
          this.startedAt = msg.startedAt ?? Date.now();
          this.uiBuildId = msg.uiBuildId ?? null;
          resolve();
          return;
        }
        const entry = this.pending.get(msg?.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(Object.assign(new Error(msg.error?.message || 'Worker error'), { code: msg.error?.code }));
      });
      this.worker.on('error', (err) => {
        reject(err);
        for (const entry of this.pending.values()) entry.reject(err);
        this.pending.clear();
      });
      this.worker.on('exit', (code) => {
        if (this.stopping) return;
        const err = Object.assign(new Error(`Control worker exited unexpectedly (code=${code}).`), { code: 'WORKER_EXITED' });
        reject(err);
        for (const entry of this.pending.values()) entry.reject(err);
        this.pending.clear();
      });
    });
  }

  async call(action, payload = {}) {
    await this.readyPromise;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, action, ...payload });
    });
  }

  async shutdown() {
    this.stopping = true;
    try {
      await Promise.race([
        this.call('shutdown'),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
    } catch {}
    try { await this.worker.terminate(); } catch {}
  }
}

export function readBundleFileStamp(entryPath) {
  if (!entryPath) return null;
  const st = statSafe(entryPath);
  if (!st?.isFile()) return null;
  return { mtimeMs: Math.trunc(st.mtimeMs), size: st.size };
}

export function shouldAutoReloadWorker({
  loadedStamp = null,
  diskStamp = null,
  loadedUiBuildId = null,
  diskUiBuildId = null,
  busy = false,
  pendingCount = 0,
  now = Date.now(),
  minQuietMs = 1500,
} = {}) {
  if (busy || pendingCount > 0) return false;
  if (diskUiBuildId && loadedUiBuildId && diskUiBuildId !== loadedUiBuildId) {
    return true;
  }
  if (
    loadedStamp &&
    diskStamp &&
    (diskStamp.mtimeMs !== loadedStamp.mtimeMs || diskStamp.size !== loadedStamp.size)
  ) {
    return (now - diskStamp.mtimeMs) >= Math.max(0, Number(minQuietMs) || 0);
  }
  return false;
}

export async function startMcpServer({
  root,
  mode = 'default', // 'default' | 'dashboard-only' | 'settings-only'
  workerEntryUrl = null,
  useWorkerThread = true,
  bundleCheckIntervalMs = 30_000,
  host,
  runtimeDir,
  input = process.stdin,
  output = process.stdout,
  onExit = (code) => process.exit(code),
} = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const probe = probeSqliteRuntime();
  const tools = listToolsForMcpMode(mode);
  const toolNames = new Set(tools.map((t) => t.name));
  const entryPath = workerEntryUrl ? (() => { try { return fileURLToPath(workerEntryUrl); } catch { return null; } })() : null;
  const serverStartedAt = Date.now();
  const processBootUiBuildId = typeof globalThis !== 'undefined' ? (globalThis.__YM_CARBON_UI_BUILD_ID__ || null) : null;
  let workerGeneration = 1;
  let workerStartedAt = serverStartedAt;
  let shuttingDown = false;
  let rl = null;
  const subscribedResources = new Set();
  let workerReloadPromise = null;
  let lastAutoReloadedBuildId = null;
  let loadedBundleStamp = null;
  let bundleWatchTimer = null;

  // Ensure DB files exist first via a quick open/close or worker init
  let bridge = null;
  let stateConn = null;
  let indexConn = null;
  let readWorkHandlers = null;
  let inlineDashboardHandlers = null;

  const canUseConcurrentWorker = Boolean(useWorkerThread && workerEntryUrl && probe.walResetFixed);
  const openRuntimeBackend = async () => {
    if (canUseConcurrentWorker) {
      // Worker owns ALL write connections; main thread ONLY opens read-only connections!
      loadedBundleStamp = readBundleFileStamp(entryPath);
      bridge = new WorkerBridge({ workerEntryUrl, root: layout.root, host, runtimeDir, entryPath });
      await bridge.readyPromise;
      workerStartedAt = bridge.startedAt ?? Date.now();
      stateConn = openStateDb(layout.root, { host, runtimeDir, readOnly: true });
      stateConn.db._isReadOnly = true;
      indexConn = openIndexDb(layout.root, { host, runtimeDir, readOnly: true });
      indexConn.db._isReadOnly = true;
      readWorkHandlers = new WorkHandlers({
        root: layout.root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        writerBridge: bridge,
        host,
        runtimeDir,
      });
      inlineDashboardHandlers = null;
    } else {
      // Fallback for single_connection_serial (old SQLite) or in-process unit test mode
      bridge = null;
      workerStartedAt = Date.now();
      stateConn = openStateDb(layout.root, { host, runtimeDir, readOnly: false });
      indexConn = openIndexDb(layout.root, { host, runtimeDir, readOnly: false });
      readWorkHandlers = new WorkHandlers({
        root: layout.root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        host,
        runtimeDir,
      });
      inlineDashboardHandlers = new DashboardHandlers({
        root: layout.root,
        stateDb: stateConn.db,
        indexDb: indexConn.db,
        workHandlers: readWorkHandlers,
        host,
        runtimeDir,
        entryPath,
      });
    }
  };

  const closeRuntimeBackend = async () => {
    if (bridge) {
      const prev = bridge;
      bridge = null;
      await prev.shutdown();
    }
    try { stateConn?.db?.close(); } catch {}
    try { indexConn?.db?.close(); } catch {}
    stateConn = null;
    indexConn = null;
  };

  const getRuntimeInfo = () => {
    const buildInfo = getDashboardBuildInfo(layout.root, entryPath);
    const workerUiBuildId = bridge?.uiBuildId ?? null;
    const diskBundleStamp = readBundleFileStamp(entryPath);
    const uiOutdated = Boolean(buildInfo.diskUiBuildId && workerUiBuildId && buildInfo.diskUiBuildId !== workerUiBuildId);
    const bundleOutdated = Boolean(
      loadedBundleStamp &&
      diskBundleStamp &&
      (diskBundleStamp.mtimeMs !== loadedBundleStamp.mtimeMs || diskBundleStamp.size !== loadedBundleStamp.size),
    );
    return {
      pid: process.pid,
      node: process.version,
      version: CARBON_VERSION,
      mode,
      serverStartedAt,
      workerGeneration,
      workerThreadId: bridge?.threadId ?? null,
      workerStartedAt,
      hasWorkerThread: Boolean(bridge),
      supportsMcpRestart: true,
      supportsWorkerReload: true,
      supportsProcessExit: true,
      supportsLiveUiSwap: true,
      loadedUiBuildId: buildInfo.loadedUiBuildId,
      diskUiBuildId: buildInfo.diskUiBuildId,
      workerUiBuildId,
      bundleOutdated,
      workerOutdated: uiOutdated || bundleOutdated,
      processBootUiBuildId,
    };
  };

  await openRuntimeBackend();

  const stopBundleWatchTimer = () => {
    if (bundleWatchTimer) {
      clearInterval(bundleWatchTimer);
      bundleWatchTimer = null;
    }
  };
  let checkingBundle = false;
  const maybeAutoReloadOnBundleChange = async () => {
    if (checkingBundle || !canUseConcurrentWorker || !bridge || !entryPath || shuttingDown || workerReloadPromise || bridge.pending.size > 0) {
      return;
    }
    const diskStamp = readBundleFileStamp(entryPath);
    const changed = shouldAutoReloadWorker({
      loadedStamp: loadedBundleStamp,
      diskStamp,
      busy: false,
      pendingCount: bridge.pending.size,
    });
    if (!changed) return;
    checkingBundle = true;
    try {
      const idleRes = await bridge.call('is_idle');
      if (idleRes?.busy || shuttingDown || workerReloadPromise || !bridge || bridge.pending.size > 0) {
        return;
      }
      await reloadWorkerSafe('auto_bundle_change');
    } catch {
      // Never crash MCP server during background bundle reload probe
    } finally {
      checkingBundle = false;
    }
  };
  if (canUseConcurrentWorker && entryPath && Number(bundleCheckIntervalMs) > 0) {
    bundleWatchTimer = setInterval(maybeAutoReloadOnBundleChange, Number(bundleCheckIntervalMs));
    bundleWatchTimer.unref?.();
  }

  const send = (obj) => {
    output.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  };

  // Bidirectional MCP `roots/list` workspace project resolution (only when client advertises capabilities.roots)
  let clientSupportsRoots = false;
  let serverReqSeq = 0;
  const pendingClientResponses = new Map();
  let activeWorkspace = null;
  let rootsRefreshPromise = null;

  const refreshClientRoots = () => {
    if (!clientSupportsRoots || shuttingDown) return null;
    const reqId = `ym-srv-roots-${++serverReqSeq}`;
    let resolveWait;
    const p = new Promise((resolve) => { resolveWait = resolve; });
    const finalize = (val) => {
      if (rootsRefreshPromise === p) rootsRefreshPromise = null;
      resolveWait(val);
    };
    const cleanupTimer = setTimeout(() => {
      if (pendingClientResponses.delete(reqId)) finalize(null);
    }, 5000);
    cleanupTimer.unref?.();
    pendingClientResponses.set(reqId, (resMsg) => {
      clearTimeout(cleanupTimer);
      try {
        const roots = Array.isArray(resMsg?.result?.roots) ? resMsg.result.roots : [];
        const uris = roots.map((r) => r?.uri).filter((u) => typeof u === 'string' && u.trim());
        activeWorkspace = indexConn?.db
          ? resolveWorkspaceProject(layout.root, indexConn.db, uris, { host, runtimeDir })
          : null;
      } catch {
        activeWorkspace = null;
      }
      finalize(activeWorkspace);
    });
    rootsRefreshPromise = p;
    send({ id: reqId, method: 'roots/list', params: {} });
    return p;
  };

  const waitForInflightRoots = async (maxWaitMs = 250) => {
    const inflight = rootsRefreshPromise;
    if (!inflight) return;
    let timer = null;
    try {
      await Promise.race([
        inflight,
        new Promise((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const reloadWorkerSafe = async (reason = 'manual') => {
    if (workerReloadPromise) return workerReloadPromise;
    if (reason === 'manual') lastAutoReloadedBuildId = null;
    workerReloadPromise = (async () => {
      const previousGeneration = workerGeneration;
      const previousThreadId = bridge?.threadId ?? null;
      await closeRuntimeBackend();
      await openRuntimeBackend();
      if (clientSupportsRoots) refreshClientRoots();
      const uiReload = refreshDashboardHtmlFromDisk(layout.root, entryPath);
      workerGeneration += 1;
      const rtInfo = getRuntimeInfo();
      const needsProcessRestart = Boolean(
        rtInfo.diskUiBuildId && processBootUiBuildId && rtInfo.diskUiBuildId !== processBootUiBuildId,
      );
      if (subscribedResources.has(DASHBOARD_URI) || reason === 'manual') {
        send({
          method: 'notifications/resources/updated',
          params: { uri: DASHBOARD_URI },
        });
      }
      return { previousGeneration, previousThreadId, uiReload, rtInfo, needsProcessRestart };
    })();
    try {
      return await workerReloadPromise;
    } finally {
      workerReloadPromise = null;
    }
  };

  const WORKSPACE_AWARE_TOOLS = new Set([
    'memory_catalog',
    'memory_search',
    'memory_read',
    'memory_remember',
    'memory_status',
    'ym_open_dashboard',
  ]);

  const handleMessage = async (req) => {
    if (!req || typeof req !== 'object') return;
    // Handle client JSON-RPC responses to server-initiated requests (e.g. roots/list)
    if (req.method === undefined && req.id !== undefined && pendingClientResponses.has(req.id)) {
      const cb = pendingClientResponses.get(req.id);
      pendingClientResponses.delete(req.id);
      cb(req);
      return;
    }

    const { id, method, params } = req;
    if (method === 'notifications/cancelled') return;
    if (method === 'notifications/initialized') {
      refreshClientRoots();
      return;
    }
    if (method === 'notifications/roots/list_changed') {
      refreshClientRoots();
      return;
    }

    try {
      if (method === 'initialize') {
        clientSupportsRoots = Boolean(params?.capabilities?.roots);
        send({
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              ...(mode === 'settings-only'
                ? { experimental: { 'openai/settings': {
                    readTool: 'ym_plugin_settings_read',
                    updateTool: 'ym_plugin_settings_update',
                  } } }
                : { resources: { subscribe: true, listChanged: true } }),
            },
            serverInfo: {
              name: 'ym-memory',
              version: CARBON_VERSION,
            },
            instructions: `${PROTOCOL_VERSION}。以本次 tools/list 输入定义为准。按需自主查阅：浏览目录与图关系用 memory_catalog；检索用 memory_search（支持参数语义匹配与 source="corpus"，遇 conditionMatch="conflict" 或 canApply=false 不得直接套用）；精确阅读与项目接续用 memory_read（支持 section="task_context"、claim 与 provenance/history）。写入边界：memory_remember（action: create|update|deactivate|release_protection）与 memory_feedback 仅在用户明确要求维护或纠错记忆时按指定范围即时执行；日常工作积累由后台增量学习自动吸收，无需主动记账或维护 work_progress。检索偏差或发现记忆过时时可用 memory_retrieval_feedback（issue="stale" 支持直接传 id 静默举旗，不改正式库）。`,
          },
        });
        return;
      }

      if (method === 'ping') {
        send({ id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        send({ id, result: { tools } });
        return;
      }

      if (method === 'resources/templates/list') {
        send({ id, result: { resourceTemplates: [] } });
        return;
      }

      if (method === 'resources/list') {
        const resources = mode === 'settings-only'
          ? []
          : [{ uri: DASHBOARD_URI, name: 'YM-memory Dashboard', title: 'YM-memory 管理面板', mimeType: DASHBOARD_MIME }];
        send({ id, result: { resources } });
        return;
      }

      if (mode === 'settings-only' && method.startsWith('resources/')) {
        send({ id, error: { code: -32601, message: 'Settings server has no dashboard resources' } });
        return;
      }

      if (method === 'resources/subscribe') {
        const uri = params?.uri;
        if (uri !== DASHBOARD_URI) {
          send({ id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } });
          return;
        }
        subscribedResources.add(uri);
        send({ id, result: {} });
        return;
      }

      if (method === 'resources/unsubscribe') {
        if (params?.uri) subscribedResources.delete(params.uri);
        send({ id, result: {} });
        return;
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== DASHBOARD_URI) {
          send({ id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } });
          return;
        }
        const html = getDashboardHtml(layout.root, { entryPath });
        send({
          id,
          result: {
            contents: [{
              uri: DASHBOARD_URI,
              mimeType: DASHBOARD_MIME,
              text: html,
              _meta: {
                ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } },
                'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' },
              },
            }],
          },
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const rawToolArgs = params?.arguments ?? {};
        if (WORKSPACE_AWARE_TOOLS.has(toolName) && rootsRefreshPromise) {
          await waitForInflightRoots(250);
        }
        const toolArgs = activeWorkspace && WORKSPACE_AWARE_TOOLS.has(toolName)
          ? {
              ...rawToolArgs,
              _workspaceProjectId: activeWorkspace.projectId,
              _workspaceRoot: activeWorkspace.workspacePath,
              _workspace: activeWorkspace,
            }
          : rawToolArgs;
        if (!toolNames.has(toolName)) {
          send({
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: `Tool '${toolName}' not available in mode '${mode}'.` }) }],
              _meta: { error: `未知工具：${toolName}` },
            },
          });
          return;
        }

        let payload;
        const isDashboardTool = toolName.startsWith('ym_') && toolName !== 'ym_open_dashboard';
        const isPluginSettings = toolName === 'ym_plugin_settings_read' || toolName === 'ym_plugin_settings_update';
        if (toolName === 'ym_mcp_restart') {
          const scope = toolArgs?.scope === 'process' ? 'process' : 'worker';
          if (scope === 'process') {
            if (toolArgs?.confirmed !== true) {
              throw Object.assign(new Error('彻底退出 MCP 进程需要显式确认（confirmed=true）。'), { code: 'CONFIRMATION_REQUIRED' });
            }
            shuttingDown = true;
            stopBundleWatchTimer();
            const meta = {
              ok: true,
              restarted: true,
              scope: 'process',
              exiting: true,
              runtime: getRuntimeInfo(),
              restartedAt: Date.now(),
              message: 'MCP 进程正在安全退出，等待宿主重新拉起最新程序。',
            };
            send({
              id,
              result: {
                content: [{ type: 'text', text: meta.message }],
                _meta: meta,
              },
            });
            setTimeout(async () => {
              try { rl?.close(); } catch {}
              await closeRuntimeBackend();
              try { onExit(0); } catch {}
            }, 120);
            return;
          }

          // scope === 'worker': hot-reload background control-worker, reopen SQLite handles & refresh dashboard HTML cache
          const { previousGeneration, previousThreadId, uiReload, rtInfo, needsProcessRestart } = await reloadWorkerSafe('manual');
          const meta = {
            ok: true,
            restarted: true,
            scope: 'worker',
            previousGeneration,
            previousThreadId,
            dashboardReloaded: uiReload.reloaded,
            dashboardSource: uiReload.source,
            loadedUiBuildId: rtInfo.loadedUiBuildId,
            diskUiBuildId: rtInfo.diskUiBuildId,
            needsProcessRestart,
            runtime: rtInfo,
            restartedAt: Date.now(),
            message: needsProcessRestart
              ? `后台引擎与面板缓存已热更新至 ${rtInfo.diskUiBuildId}（实例 #${previousGeneration} → #${workerGeneration}）；若宿主允许将自动原地刷新面板界面。`
              : `后台引擎已热重载（实例 #${previousGeneration} → #${workerGeneration}）。`,
          };
          send({
            id,
            result: {
              content: [{ type: 'text', text: meta.message }],
              _meta: meta,
            },
          });
          return;
        }
        if (isDashboardTool) {
          if (workerReloadPromise) await workerReloadPromise;
          payload = bridge
            ? await bridge.call('dashboard_tool', { tool: toolName, args: toolArgs })
            : await inlineDashboardHandlers.handleTool(toolName, toolArgs);
          if (toolName === 'ym_dashboard_snapshot' && payload) {
            if (payload.snapshot || payload.pulse) {
              const buildInfo = getDashboardBuildInfo(layout.root, entryPath);
              if (buildInfo.diskUiBuildId && buildInfo.loadedUiBuildId && buildInfo.diskUiBuildId !== buildInfo.loadedUiBuildId) {
                refreshDashboardHtmlFromDisk(layout.root, entryPath);
              }
              const diskBundleStampPulse = readBundleFileStamp(entryPath);
              const bundleChangedPulse = Boolean(
                loadedBundleStamp &&
                diskBundleStampPulse &&
                (diskBundleStampPulse.mtimeMs !== loadedBundleStamp.mtimeMs || diskBundleStampPulse.size !== loadedBundleStamp.size),
              );
              const uiChangedPulse = Boolean(
                buildInfo.diskUiBuildId &&
                bridge?.uiBuildId &&
                buildInfo.diskUiBuildId !== bridge.uiBuildId &&
                buildInfo.diskUiBuildId !== lastAutoReloadedBuildId,
              );
              if (
                toolArgs?.mode === 'pulse' &&
                canUseConcurrentWorker &&
                bridge &&
                !workerReloadPromise &&
                (uiChangedPulse || bundleChangedPulse) &&
                shouldAutoReloadWorker({
                  loadedStamp: loadedBundleStamp,
                  diskStamp: diskBundleStampPulse,
                  loadedUiBuildId: bridge.uiBuildId,
                  diskUiBuildId: buildInfo.diskUiBuildId,
                  busy: Boolean(payload?.pulse?.busy),
                  pendingCount: bridge.pending.size,
                })
              ) {
                if (uiChangedPulse) lastAutoReloadedBuildId = buildInfo.diskUiBuildId;
                await reloadWorkerSafe(bundleChangedPulse ? 'auto_bundle_change' : 'auto_idle');
              }
              payload.runtime = getRuntimeInfo();
            } else if (payload.uiBundle) {
              payload.runtime = getRuntimeInfo();
            }
          }
          if (isPluginSettings) {
            send({ id, result: { content: [], structuredContent: payload } });
          } else {
            send({
              id,
              result: {
                content: [{ type: 'text', text: toolName === 'ym_dashboard_snapshot' ? '本地状态已刷新。' : '本地面板操作已处理。' }],
                _meta: payload,
              },
            });
          }
          return;
        } else if (WORKER_ROUTED_WORK_TOOLS.has(toolName)) {
          // Writes, filesystem scans & FTS integrity-check ALWAYS route through control-worker when concurrent WAL worker is active
          if (workerReloadPromise) await workerReloadPromise;
          payload = bridge
            ? await bridge.call('work_tool', { tool: toolName, args: toolArgs })
            : dispatchWorkTool(readWorkHandlers, toolName, toolArgs);
        } else if (bridge && (toolName === 'memory_catalog' || toolName === 'memory_search' || toolName === 'memory_read')) {
          // Pure read-only fast path on main thread's read-only index.sqlite + Read-Bracket!
          payload = dispatchWorkTool(readWorkHandlers, toolName, toolArgs);
          // Persist ALL short refs (items, corpusItems, grouped results/merged, catalog children, task_context sublists),
          // delivery ranges, and pagination cursors in one atomic control-worker RPC!
          if (payload?.task) {
            const { keys, targets, objectSlots } = collectRefBindings(toolName, payload);
            const pendingOps = payload[PENDING_SESSION_OPS] ?? { deliveryRanges: [], pendingCursors: [] };
            if (targets.length > 0 || pendingOps.deliveryRanges.length > 0 || pendingOps.pendingCursors.length > 0) {
              if (workerReloadPromise) await workerReloadPromise;
              const synced = await bridge.call('sync_read_session', {
                args: {
                  taskId: payload.task,
                  conditions: toolArgs.conditions ?? {},
                  targets,
                  deliveryRanges: pendingOps.deliveryRanges,
                  pendingCursors: pendingOps.pendingCursors,
                },
              });
              const refByKey = new Map();
              keys.forEach((k, idx) => {
                if (synced.refs?.[idx]) refByKey.set(k, synced.refs[idx]);
              });
              for (const slot of objectSlots) {
                const boundRef = refByKey.get(slot.key);
                if (boundRef) slot.obj.ref = boundRef;
              }
              for (const cur of synced.cursors ?? []) {
                if (payload.items?.[cur.itemIndex] && cur.cursor) {
                  payload.items[cur.itemIndex].nextCursor = cur.cursor;
                }
              }
            }
          }
        } else {
          payload = dispatchWorkTool(readWorkHandlers, toolName, toolArgs);
        }

        send({
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            ...(toolName === 'ym_open_dashboard' ? { _meta: { ui: { resourceUri: DASHBOARD_URI } } } : {}),
          },
        });
        return;
      }

      if (id !== undefined) {
        send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      if (id !== undefined) {
        const errMsg = err?.message ?? String(err);
        const errCode = err?.code ?? 'TOOL_ERROR';
        send({
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ error: errMsg, code: errCode }) }],
            _meta: { error: errMsg, code: errCode },
          },
        });
      }
    }
  };

  rl = readline.createInterface({ input, crlfDelay: Infinity });
  const queue = [];
  let running = false;

  const drain = async () => {
    if (running) return;
    running = true;
    while (queue.length > 0 && !shuttingDown) {
      const line = queue.shift();
      if (!line.trim()) continue;
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      await handleMessage(req);
    }
    running = false;
  };

  rl.on('line', (line) => {
    if (shuttingDown) return;
    if (line.trim()) {
      try {
        const parsed = JSON.parse(line);
        // Dispatch client responses to server-initiated requests (e.g. roots/list) immediately out-of-band to prevent queue deadlock!
        if (parsed && typeof parsed === 'object' && parsed.method === undefined && parsed.id !== undefined && pendingClientResponses.has(parsed.id)) {
          const cb = pendingClientResponses.get(parsed.id);
          pendingClientResponses.delete(parsed.id);
          cb(parsed);
          return;
        }
      } catch {}
    }
    queue.push(line);
    drain();
  });

  await new Promise((resolve) => {
    rl.on('close', async () => {
      // Wait for queued requests to finish before closing handles
      while (running || (!shuttingDown && queue.length > 0)) {
        await new Promise((r) => setTimeout(r, 10));
      }
      if (!shuttingDown) {
        stopBundleWatchTimer();
        await closeRuntimeBackend();
      }
      resolve();
    });
  });
}
