'use strict';

// YM-memory 0.14 · Dashboard v5 Boot, Build-ID Drift Detection, Live Pulse, In-Place Hot-Swap & Root Render
(function (g) {
  const { CLIENT_UI_BUILD_ID, STATE, registerRender, triggerRender, disposeCore, callTool, initHostBridge, httpRestartFallback, el, showToast, showConfirm } = g.YM;
  const BUILD_ID_RE = /^[a-f0-9]{12}$/i;
  const PULSE_BUSY_MS = 4000;
  const PULSE_IDLE_MS = 8000;
  const FOCUS_COOLDOWN_MS = 2500;
  let pulseTimer = null;
  let focusDebounceTimer = null;
  let pulseInFlight = false;
  let refreshInFlight = false;
  let liveSwapping = false;
  let triedAutoSwapBuildId = '';
  let lastFocusCheckMs = 0;
  let refreshSeq = 0;
  let disposed = false;

  function captureHotState() {
    return {
      mode: STATE.mode,
      selectedId: STATE.selectedId,
      projTab: STATE.projTab,
      moduleFilter: STATE.moduleFilter,
      showSuperseded: STATE.showSuperseded,
      sortOrder: STATE.sortOrder,
      knTab: STATE.knTab,
      knDomain: STATE.knDomain,
      knKind: STATE.knKind,
      knQuery: STATE.knQuery,
      knGroupByKind: STATE.knGroupByKind,
      graphMode: STATE.graphMode,
      graphCenterId: STATE.graphCenterId,
      graphRelFilter: STATE.graphRelFilter,
      graphQuery: STATE.graphQuery,
      graphZoom: STATE.graphZoom,
      ideaFilter: STATE.ideaFilter,
      ideaTrackFilter: STATE.ideaTrackFilter,
      skillTrackFilter: STATE.skillTrackFilter,
      corpusTab: STATE.corpusTab,
      settingsTab: STATE.settingsTab,
      sidebarCollapsed: STATE.sidebarCollapsed,
      sidebarWidth: STATE.sidebarWidth,
      inspector: STATE.inspector ? { id: STATE.inspector.id, version: STATE.inspector.version || null } : null,
    };
  }

  function isUserEditingForm() {
    return Boolean(
      STATE.quickAddOpen ||
      STATE.projEditId ||
      STATE.inspectorEdit ||
      STATE.profileDraft ||
      (STATE.webImport && STATE.webImport.loading)
    );
  }

  function checkBuildDrift(runtimeInfo) {
    const diskId = runtimeInfo && runtimeInfo.diskUiBuildId ? String(runtimeInfo.diskUiBuildId) : '';
    if (diskId) STATE.diskUiBuildId = diskId;
    if (BUILD_ID_RE.test(CLIENT_UI_BUILD_ID) && BUILD_ID_RE.test(diskId) && diskId !== CLIENT_UI_BUILD_ID) {
      STATE.uiOutdated = true;
    } else if (BUILD_ID_RE.test(CLIENT_UI_BUILD_ID) && BUILD_ID_RE.test(diskId) && diskId === CLIENT_UI_BUILD_ID) {
      STATE.uiOutdated = false;
      STATE.uiCacheReady = false;
    }
  }

  function renderUpdateBanner() {
    if (STATE.processExited) {
      return el('div', { className: 'ym-update-banner', role: 'alert' }, [
        el('span', { textContent: 'MCP 进程已安全退出。请在宿主 MCP Servers 设置中重启 ym-memory，然后关闭并重开本面板。' }),
      ]);
    }
    if (STATE.uiOutdated) {
      const msg = STATE.uiLiveSwapBlocked
        ? ('新版面板（' + STATE.diskUiBuildId + '）已热加载到服务端缓存；当前宿主限制原地脚本更新，请关闭并重开本面板标签切换（数据已保持最新）。')
        : ('检测到新版面板（' + STATE.diskUiBuildId + '）已就绪，点击即可原地热更新，无需关闭标签或重启 MCP。');
      return el('div', { className: 'ym-update-banner', role: 'alert' }, [
        el('span', { textContent: msg }),
        el('div', { className: 'ym-row' }, [
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
            disabled: Boolean(STATE.restarting),
            onClick: () => restartMcp('worker'),
          }, STATE.restarting ? '热更新中…' : (STATE.uiLiveSwapBlocked ? '重新加载后台引擎' : '立即热更新界面')),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm ym-btn-danger',
            disabled: Boolean(STATE.restarting),
            onClick: () => showConfirm(
              '退出 MCP 进程',
              '注意：Antigravity 不会自动拉起已退出的 MCP 进程，退出后需在宿主 MCP Servers 设置中手动重启。仅在更新主线程协议时才需要此操作，确认退出？',
              () => restartMcp('process'),
            ),
          }, '退出 MCP 进程'),
        ]),
      ]);
    }
    const upd = STATE.updateInfo;
    if (upd && upd.hasUpdate && upd.latestVersion && STATE.updateBannerDismissedVer !== upd.latestVersion) {
      const canAuto = Boolean(upd.canAutoUpdate);
      return el('div', { className: 'ym-update-banner', role: 'status' }, [
        el('span', {
          textContent: '发现新版本 v' + upd.latestVersion + '（当前 v' + (upd.currentVersion || '') + '）' + (canAuto ? '：点击即可安全无损自动更新，保留全部记忆与配置。' : '：当前为本地开发仓，请手动拉取更新。'),
        }),
        el('div', { className: 'ym-row' }, [
          canAuto ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
            disabled: Boolean(STATE.updateApplying),
            onClick: () => showConfirm(
              '更新插件至 v' + upd.latestVersion,
              '将从官方 GitHub 仓（' + (upd.repo || 'YM-XH/carbon-memory') + '）下载代码包并仅覆盖白名单代码文件，绝不触碰 memory/、corpus/、config/ 与 .ym-runtime/。确认立即更新并热重载？',
              () => g.ymApplyPluginUpdate && g.ymApplyPluginUpdate(),
            ),
          }, STATE.updateApplying ? '更新中…' : '立即自动更新') : null,
          upd.releaseUrl ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: () => g.YM.openHostLink && g.YM.openHostLink(upd.releaseUrl),
          }, '查看 Release ↗') : null,
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: () => { STATE.updateBannerDismissedVer = upd.latestVersion; triggerRender(); },
          }, '暂不提示'),
        ]),
      ]);
    }
    return null;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    let restoreKnSearch = null;
    if (typeof document !== 'undefined' && document.activeElement && document.activeElement.id === 'ym-kn-search') {
      restoreKnSearch = {
        start: document.activeElement.selectionStart,
        end: document.activeElement.selectionEnd,
      };
    }
    while (root.firstChild) root.removeChild(root.firstChild);

    let mainView;
    if (STATE.searchHits) mainView = g.ymViews.renderSearchResults();
    else if (STATE.mode === 'self') mainView = g.ymViews.renderSelf();
    else if (STATE.mode === 'project') mainView = g.ymViews.renderProject();
    else if (STATE.mode === 'knowledge') mainView = g.ymViews.renderKnowledge();
    else if (STATE.mode === 'idea') mainView = g.ymViews.renderIdeas();
    else if (STATE.mode === 'craft') mainView = g.ymViews.renderCraft();
    else if (STATE.mode === 'corpus') mainView = g.ymSystemViews.renderCorpus();
    else if (STATE.mode === 'todo') mainView = g.ymSystemViews.renderTodo();
    else mainView = g.ymSystemViews.renderSettings();

    root.appendChild(g.ymViews.renderTopBar());
    const banner = renderUpdateBanner();
    if (banner) root.appendChild(banner);
    root.appendChild(el('div', { className: 'ym-body' }, [
      el('div', {
        className: 'ym-sidebar-backdrop' + (STATE.sidebarOpen ? ' is-open' : ''),
        onClick: () => { STATE.sidebarOpen = false; triggerRender(); },
      }),
      g.ymViews.renderSidebar(),
      el('main', { className: 'ym-main' }, mainView),
      g.ymRenderInspector(),
    ]));

    if (STATE.toast) root.appendChild(el('div', { className: 'ym-toast', role: 'status', textContent: STATE.toast }));
    const modal = g.ymViews.renderQuickAddModal();
    if (modal) root.appendChild(modal);

    if (restoreKnSearch && typeof document !== 'undefined') {
      const nextInp = document.getElementById('ym-kn-search');
      if (nextInp && typeof nextInp.focus === 'function') {
        nextInp.focus();
        if (typeof nextInp.setSelectionRange === 'function' && typeof restoreKnSearch.start === 'number') {
          try { nextInp.setSelectionRange(restoreKnSearch.start, restoreKnSearch.end); } catch (_e) {}
        }
      }
    }
  }

  async function loadUsage() {
    try {
      const res = await callTool('ym_usage_report', { period: STATE.usagePeriod });
      STATE.usageReport = (res && res._meta && res._meta.usage) || (res && res.usage) || null;
      triggerRender();
    } catch (_err) {}
  }

  async function loadConflicts() {
    try {
      const res = await callTool('ym_v2_conflicts', { action: 'list', status: 'open' });
      STATE.conflictsList = (res && res._meta && res._meta.conflicts) || (res && res.conflicts) || [];
      triggerRender();
    } catch (_err) {}
  }

  async function loadSchedule() {
    try {
      const res = await callTool('ym_dreaming_schedule', { action: 'status' });
      STATE.scheduleStatus = (res && res._meta && res._meta.schedule) || (res && res.schedule) || null;
      triggerRender();
    } catch (_err) {}
  }

  async function loadLearningStatus() {
    try {
      const res = await callTool('ym_learning_status', {});
      STATE.learningStatus = (res && res._meta && res._meta.learning) || (res && res.learning) || null;
      triggerRender();
    } catch (_err) {}
  }

  async function loadCorpusQueue() {
    try {
      const f = STATE.corpusFilter || {};
      const args = { status: f.status || 'all', limit: 30, offset: 0 };
      if (f.projectKey) args.projectKey = f.projectKey;
      if (f.query && f.query.trim()) args.query = f.query.trim();
      const res = await callTool('ym_v2_corpus', args);
      STATE.corpusQueue = (res && res._meta && res._meta.corpus) || (res && res.corpus) || null;
      triggerRender();
    } catch (err) {
      showToast('读取语料队列失败：' + err.message);
    }
  }

  async function openCorpusDetail(corpusId) {
    try {
      const res = await callTool('ym_v2_corpus', { corpusId });
      STATE.corpusDetail = (res && res._meta && res._meta.corpusDetail) || (res && res.corpusDetail) || null;
      triggerRender();
    } catch (err) {
      showToast('读取语料原文失败：' + err.message);
    }
  }

  async function checkPluginUpdate(force) {
    if (STATE.updateChecking) return;
    STATE.updateChecking = true;
    triggerRender();
    try {
      const res = await callTool('ym_plugin_update', { action: 'check', force: Boolean(force) });
      const upd = (res && res._meta && res._meta.update) || (res && res.update) || null;
      if (upd) {
        STATE.updateInfo = upd;
        STATE.updateConfigDraft = null;
      }
      if (force && upd) {
        showToast(upd.hasUpdate ? ('发现新版本 v' + upd.latestVersion) : (upd.ok ? ('已是最新版本 v' + upd.currentVersion) : ('检查失败：' + (upd.error || '网络异常'))));
      }
    } catch (err) {
      if (force) showToast('检查更新失败：' + err.message);
    } finally {
      STATE.updateChecking = false;
      triggerRender();
    }
  }

  async function applyPluginUpdate() {
    if (STATE.updateApplying) return;
    STATE.updateApplying = true;
    triggerRender();
    try {
      const res = await callTool('ym_plugin_update', { action: 'apply', confirmed: true });
      const meta = (res && res._meta) || res || {};
      const out = meta.updateResult || meta;
      if (meta.update) STATE.updateInfo = meta.update;
      if (out && out.updated) {
        showToast('已更新至 v' + out.toVersion + '，正在热重载后台引擎…');
        STATE.updateApplying = false;
        triggerRender();
        await restartMcp('worker');
        return;
      }
      showToast(out && out.skipped ? ('已跳过自动更新：' + (out.reason || '')) : ((out && out.error) || '未执行更新'));
    } catch (err) {
      showToast('自动更新失败：' + err.message);
    } finally {
      STATE.updateApplying = false;
      triggerRender();
    }
  }

  async function loadBalances(force) {
    try {
      STATE.balancesLoading = true;
      triggerRender();
      const res = await callTool('ym_provider_balance', { action: 'query', force: Boolean(force) });
      STATE.balances = (res && res._meta && res._meta.balances) || (res && res.balances) || null;
    } catch (err) {
      if (force) showToast('查询余额失败：' + err.message);
    } finally {
      STATE.balancesLoading = false;
      triggerRender();
    }
  }

  async function refreshAll(opts) {
    const silent = Boolean(opts && opts.silent);
    const reason = (opts && opts.reason) || 'manual';
    if (silent && refreshInFlight) return;
    const seq = ++refreshSeq;
    refreshInFlight = true;
    const prevMemVersions = new Map((STATE.memories || []).map((m) => [m.id, m.version]));
    const prevTodayOps = STATE.lastTodayOpsCount;
    try {
      if (!silent) {
        STATE.busy = true;
        STATE.error = '';
        triggerRender();
      }
      // Phase 1: Fastest critical-path payload -> paint immediately!
      const [snapRes, memRes] = await Promise.all([
        callTool('ym_dashboard_snapshot', {}),
        callTool('ym_dashboard_memories', { type: 'all', limit: 500, offset: 0 }),
      ]);
      if (disposed || seq !== refreshSeq) return;
      STATE.snapshot = (snapRes && snapRes._meta && snapRes._meta.snapshot) || null;
      if (STATE.snapshot && STATE.snapshot.system && STATE.snapshot.system.update) {
        STATE.updateInfo = STATE.snapshot.system.update;
      }
      STATE.runtime = (snapRes && snapRes._meta && snapRes._meta.runtime) || null;
      if (STATE.snapshot && STATE.snapshot.dataRevision) {
        STATE.lastDataRevision = String(STATE.snapshot.dataRevision);
      }
      if (STATE.snapshot && typeof STATE.snapshot.todayOpsCount === 'number') {
        STATE.lastTodayOpsCount = STATE.snapshot.todayOpsCount;
      }
      STATE.lastSyncedAt = Date.now();
      checkBuildDrift(STATE.runtime);
      const memObj = (memRes && memRes._meta && memRes._meta.memories) || null;
      const firstItems = (memObj && memObj.items) || [];
      STATE.memories = firstItems.slice();
      const ensureValidSelectedProject = () => {
        const projects = STATE.memories.filter((m) => m.lifecycle !== 'archived' && m.form === 'cognition' && m.cognitionKind === 'project');
        if (!STATE.selectedId || !projects.some((p) => p.id === STATE.selectedId)) {
          if (projects.length > 0) STATE.selectedId = projects[0].id;
        }
      };
      if (!memObj || !memObj.hasMore) ensureValidSelectedProject();
      else if (!STATE.selectedId) {
        const firstProj = STATE.memories.find((m) => m.form === 'cognition' && m.cognitionKind === 'project');
        if (firstProj) STATE.selectedId = firstProj.id;
      }
      STATE.connected = true;
      if (!silent) STATE.busy = false;
      triggerRender();

      // Phase 1b: Hydrate any remaining memory pages non-blocking so counts & sidebar are complete
      if (memObj && memObj.hasMore && memObj.nextOffset !== null) {
        (async () => {
          const seen = new Set(firstItems.map((it) => `${it.publication || 'published'}:${it.id}:${it.version || ''}`));
          const acc = firstItems.slice();
          let offset = memObj.nextOffset;
          const maxPages = 50;
          for (let page = 1; page < maxPages && offset !== null && offset !== undefined; page++) {
            if (disposed || seq !== refreshSeq) return;
            const nextRes = await callTool('ym_dashboard_memories', { type: 'all', limit: 500, offset });
            if (disposed || seq !== refreshSeq) return;
            const nextObj = (nextRes && nextRes._meta && nextRes._meta.memories) || null;
            const nextItems = (nextObj && nextObj.items) || [];
            if (nextItems.length === 0) break;
            for (const it of nextItems) {
              const key = `${it.publication || 'published'}:${it.id}:${it.version || ''}`;
              if (!seen.has(key)) {
                seen.add(key);
                acc.push(it);
              }
            }
            STATE.memories = acc.slice();
            ensureValidSelectedProject();
            triggerRender();
            if (!nextObj || !nextObj.hasMore || nextObj.nextOffset === null || nextObj.nextOffset <= offset) break;
            offset = nextObj.nextOffset;
          }
        })().catch(() => {});
      }

      // Phase 2: Non-blocking background hydration (settings, live balances & active tab details)
      if (!silent || !STATE.settings) {
        callTool('ym_settings_read', {}).then((setRes) => {
          if (disposed || seq !== refreshSeq) return;
          STATE.settings = (setRes && setRes._meta && setRes._meta.settings) || null;
          const profiles = (STATE.settings && STATE.settings.profiles) || [];
          if (profiles.length > 0) {
            if (!STATE.selectedProfileId || !profiles.some((p) => p.config && p.config.id === STATE.selectedProfileId)) {
              STATE.selectedProfileId = profiles[0].config.id;
            }
            if (!STATE.manualForm.profile || !profiles.some((p) => p.config && p.config.id === STATE.manualForm.profile)) {
              STATE.manualForm.profile = (STATE.snapshot && STATE.snapshot.profile) || profiles[0].config.id;
            }
          }
          triggerRender();
        }).catch(() => {});
      }

      const opsChanged = prevTodayOps === null || (STATE.lastTodayOpsCount !== null && STATE.lastTodayOpsCount !== prevTodayOps);
      if (!silent || opsChanged) loadBalances(false);
      if (!silent && STATE.updateInfo && STATE.updateInfo.enabled && !STATE.updateInfo.cacheFresh) {
        checkPluginUpdate(false);
      }
      if (STATE.mode === 'settings' && STATE.settingsTab === 'usage') loadUsage();
      if (STATE.mode === 'settings' && STATE.settingsTab === 'dreaming') loadSchedule();
      if (STATE.mode === 'todo') loadConflicts();
      if (STATE.mode === 'corpus') {
        loadLearningStatus();
        if (STATE.corpusTab === 'queue') loadCorpusQueue();
      }
      if (STATE.mode === 'knowledge' && STATE.knTab === 'graph' && g.ymLoadGraph) {
        g.ymLoadGraph();
      }
      if (STATE.inspector && STATE.inspector.id && g.ymOpenInspector) {
        const curItem = STATE.memories.find((m) => m.id === STATE.inspector.id);
        const prevVer = prevMemVersions.get(STATE.inspector.id);
        if (reason === 'hot_swap' || (curItem && prevVer && curItem.version !== prevVer)) {
          g.ymOpenInspector(STATE.inspector.id, STATE.inspector.version || null, { silent: true });
        }
      }
    } catch (err) {
      if (!silent) STATE.error = err.message || '连接本地运行时失败';
    } finally {
      if (seq === refreshSeq) refreshInFlight = false;
      if (!silent) {
        STATE.busy = false;
        triggerRender();
      }
    }
  }

  async function applyLiveUiSwap(opts) {
    const auto = Boolean(opts && opts.auto);
    if (liveSwapping || disposed || STATE.processExited) return false;
    if (auto && STATE.diskUiBuildId && STATE.diskUiBuildId === triedAutoSwapBuildId) return false;
    liveSwapping = true;
    if (auto && STATE.diskUiBuildId) triedAutoSwapBuildId = STATE.diskUiBuildId;
    try {
      if (STATE.runtime && STATE.runtime.workerOutdated) {
        try {
          const rRes = await callTool('ym_mcp_restart', { scope: 'worker', confirmed: true });
          const rMeta = (rRes && rRes._meta) || {};
          if (rMeta.runtime) {
            STATE.runtime = rMeta.runtime;
            checkBuildDrift(rMeta.runtime);
          }
        } catch (_e) {}
      }
      const res = await callTool('ym_dashboard_snapshot', { mode: 'ui_bundle' });
      const bundle = (res && res._meta && res._meta.uiBundle) || (res && res.uiBundle) || null;
      if (res && res._meta && res._meta.runtime) {
        STATE.runtime = res._meta.runtime;
        checkBuildDrift(res._meta.runtime);
      }
      if (!bundle || !bundle.ok || !bundle.appJs || !BUILD_ID_RE.test(bundle.uiBuildId || '')) {
        STATE.uiCacheReady = true;
        return false;
      }
      if (bundle.uiBuildId === CLIENT_UI_BUILD_ID) {
        STATE.uiOutdated = false;
        STATE.uiCacheReady = false;
        await refreshAll({ silent: true, reason: 'already_latest' });
        return true;
      }
      if (typeof document === 'undefined' || !document.body) {
        STATE.uiCacheReady = true;
        return false;
      }
      const oldScript = document.getElementById('ym-app');
      const styleEl = document.getElementById('ym-styles') || document.querySelector('style');
      const prevCss = styleEl ? styleEl.textContent : '';
      g.__YM_HOT_STATE__ = captureHotState();
      g.__YM_HOT_SWAPPED_FROM__ = CLIENT_UI_BUILD_ID;
      if (styleEl && bundle.stylesCss) styleEl.textContent = bundle.stylesCss;
      const nextScript = document.createElement('script');
      if (oldScript && oldScript.nonce) nextScript.nonce = oldScript.nonce;
      nextScript.textContent = bundle.appJs;
      document.body.appendChild(nextScript);
      const swapped = Boolean(g.YM && g.YM.CLIENT_UI_BUILD_ID === bundle.uiBuildId);
      if (swapped) {
        if (oldScript && oldScript !== nextScript && oldScript.parentNode) {
          oldScript.parentNode.removeChild(oldScript);
        }
        nextScript.id = 'ym-app';
        return true;
      }
      if (nextScript.parentNode) nextScript.parentNode.removeChild(nextScript);
      if (styleEl) styleEl.textContent = prevCss;
      try { delete g.__YM_HOT_STATE__; } catch (_e) { g.__YM_HOT_STATE__ = null; }
      try { delete g.__YM_HOT_SWAPPED_FROM__; } catch (_e) { g.__YM_HOT_SWAPPED_FROM__ = null; }
      STATE.uiLiveSwapBlocked = true;
      STATE.uiCacheReady = true;
      await refreshAll({ silent: true, reason: 'swap_blocked' });
      return false;
    } catch (_err) {
      try { delete g.__YM_HOT_STATE__; } catch (_e) { g.__YM_HOT_STATE__ = null; }
      try { delete g.__YM_HOT_SWAPPED_FROM__; } catch (_e) { g.__YM_HOT_SWAPPED_FROM__ = null; }
      STATE.uiCacheReady = true;
      return false;
    } finally {
      liveSwapping = false;
    }
  }

  async function restartMcp(scope) {
    if (STATE.restarting || STATE.processExited) return;
    const effectiveScope = scope || 'worker';
    STATE.restarting = true;
    triggerRender();
    try {
      const res = await callTool('ym_mcp_restart', { scope: effectiveScope, confirmed: true });
      const meta = (res && res._meta) || {};
      if (effectiveScope === 'process') {
        if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
        STATE.processExited = true;
        STATE.restarting = false;
        showToast('MCP 进程已安全退出，请在宿主重启 MCP 后重开面板');
        triggerRender();
        return;
      }
      if (meta.runtime) STATE.runtime = meta.runtime;
      checkBuildDrift(meta.runtime || meta);
      if (STATE.uiOutdated && !STATE.uiLiveSwapBlocked) {
        const swapped = await applyLiveUiSwap({ auto: false });
        if (swapped) return;
      }
      if (STATE.uiOutdated) {
        STATE.uiCacheReady = true;
        showToast('新版面板（' + STATE.diskUiBuildId + '）已就绪：当前宿主限制原地更新，重开标签即可生效');
        await refreshAll({ silent: true, reason: 'worker_reload' });
      } else {
        STATE.uiCacheReady = false;
        showToast('后台引擎已热重载');
        setTimeout(() => { if (!disposed) refreshAll({ silent: false, reason: 'worker_reload' }); }, 350);
      }
    } catch (err) {
      const isHttp = typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:');
      if (isHttp) {
        const ok = await httpRestartFallback();
        showToast(ok ? '已通过 HTTP 触发重启' : ('重启失败：' + (err && err.message ? err.message : '请手动重载宿主')));
      } else {
        showToast('重启失败：' + (err && err.message ? err.message : '与 MCP 连接异常，请重开面板'));
      }
    } finally {
      if (!disposed && !STATE.processExited) {
        STATE.restarting = false;
        triggerRender();
      }
    }
  }

  function scheduleNextPulse() {
    if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
    if (disposed || STATE.processExited) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const active = Boolean(STATE.pulse && STATE.pulse.busy) || STATE.busy;
    const delay = active ? PULSE_BUSY_MS : PULSE_IDLE_MS;
    pulseTimer = setTimeout(() => {
      pulseTimer = null;
      runPulseCheck();
    }, delay);
  }

  async function runPulseCheck() {
    if (disposed || STATE.processExited || pulseInFlight || liveSwapping) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pulseInFlight = true;
    try {
      const prev = STATE.pulse || {};
      const prevTask = prev.activeTask || {};
      const res = await callTool('ym_dashboard_snapshot', { mode: 'pulse' });
      if (disposed) return;
      const next = (res && res._meta && res._meta.pulse) || null;
      STATE.pulse = next;
      let driftChanged = false;
      if (res && res._meta && res._meta.runtime) {
        STATE.runtime = res._meta.runtime;
        const wasOut = STATE.uiOutdated;
        checkBuildDrift(res._meta.runtime);
        driftChanged = STATE.uiOutdated !== wasOut;
      }
      if (
        STATE.uiOutdated &&
        !STATE.uiLiveSwapBlocked &&
        !STATE.restarting &&
        !isUserEditingForm() &&
        STATE.diskUiBuildId &&
        STATE.diskUiBuildId !== triedAutoSwapBuildId
      ) {
        const swapped = await applyLiveUiSwap({ auto: true });
        if (swapped) return;
      }
      if (next) {
        const nextTask = next.activeTask || {};
        const revChanged = Boolean(next.dataRevision && STATE.lastDataRevision && next.dataRevision !== STATE.lastDataRevision);
        const taskJustFinished = Boolean(prev.busy && !next.busy);
        if (revChanged) {
          if (taskJustFinished) showToast('后台任务已完成，面板数据已自动同步');
          refreshAll({ silent: true, reason: taskJustFinished ? 'task_done' : 'pulse' });
        } else {
          const changed =
            driftChanged ||
            prev.busy !== next.busy ||
            prevTask.taskId !== nextTask.taskId ||
            prevTask.completedCount !== nextTask.completedCount ||
            prevTask.status !== nextTask.status ||
            prev.openConflictsCount !== next.openConflictsCount ||
            prev.unconfirmedHoldsCount !== next.unconfirmedHoldsCount ||
            (prev.corpusCounts && next.corpusCounts && (
              prev.corpusCounts.readyToLearn !== next.corpusCounts.readyToLearn ||
              prev.corpusCounts.unclassified !== next.corpusCounts.unclassified
            ));
          if (changed) triggerRender();
        }
      } else if (driftChanged) {
        triggerRender();
      }
    } catch (_err) {
      // Transient poll errors retry on next scheduled pulse
    } finally {
      pulseInFlight = false;
      scheduleNextPulse();
    }
  }

  function onVisibilityChange() {
    if (disposed || STATE.processExited) return;
    if (typeof document !== 'undefined' && document.hidden) {
      if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
      return;
    }
    const nowMs = Date.now();
    if (nowMs - lastFocusCheckMs >= FOCUS_COOLDOWN_MS) {
      lastFocusCheckMs = nowMs;
      runPulseCheck();
    } else {
      scheduleNextPulse();
    }
  }

  function onWindowFocus() {
    if (disposed || STATE.processExited) return;
    if (focusDebounceTimer) clearTimeout(focusDebounceTimer);
    focusDebounceTimer = setTimeout(() => {
      focusDebounceTimer = null;
      const nowMs = Date.now();
      if (nowMs - lastFocusCheckMs >= FOCUS_COOLDOWN_MS) {
        lastFocusCheckMs = nowMs;
        runPulseCheck();
      }
    }, 500);
  }

  g.__YM_TEARDOWN__ = () => {
    disposed = true;
    if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
    if (focusDebounceTimer) { clearTimeout(focusDebounceTimer); focusDebounceTimer = null; }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', onWindowFocus);
    }
    if (typeof disposeCore === 'function') disposeCore();
  };

  registerRender(render);
  g.ymRefreshAll = refreshAll;
  g.ymLoadUsage = loadUsage;
  g.ymLoadBalances = loadBalances;
  g.ymLoadConflicts = loadConflicts;
  g.ymLoadSchedule = loadSchedule;
  g.ymLoadLearningStatus = loadLearningStatus;
  g.ymLoadCorpusQueue = loadCorpusQueue;
  g.ymOpenCorpusDetail = openCorpusDetail;
  g.ymCheckPluginUpdate = checkPluginUpdate;
  g.ymApplyPluginUpdate = applyPluginUpdate;
  g.ymRestartMcp = restartMcp;

  const swappedFrom = g.__YM_HOT_SWAPPED_FROM__ || '';
  if (swappedFrom) {
    try { delete g.__YM_HOT_SWAPPED_FROM__; } catch (_e) { g.__YM_HOT_SWAPPED_FROM__ = null; }
  }

  render();
  if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onWindowFocus);
    }
    if (swappedFrom) {
      showToast('面板已自动热更新至 ' + CLIENT_UI_BUILD_ID);
      if (STATE.inspector && STATE.inspector.id && g.ymOpenInspector) {
        g.ymOpenInspector(STATE.inspector.id, STATE.inspector.version || null, { silent: false });
      }
      initHostBridge();
      refreshAll({ silent: true, reason: 'hot_swap' }).then(() => scheduleNextPulse());
    } else {
      initHostBridge();
      refreshAll().then(() => scheduleNextPulse());
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
