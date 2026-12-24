'use strict';

// YM-memory 0.14 · Core Bridge, Safe DOM/SVG Builders & Reactive Store
(function (g) {
  if (typeof g.__YM_TEARDOWN__ === 'function') {
    try { g.__YM_TEARDOWN__(); } catch (_err) {}
  }
  g.__YM_TEARDOWN__ = null;

  let nextRpcId = Math.max(1, Number(g.__YM_NEXT_RPC_ID__ || 1));
  const pending = new Map();
  let renderFn = null;

  function registerRender(fn) { renderFn = fn; }
  function triggerRender() { if (typeof renderFn === 'function') renderFn(); }

  function rpcRequest(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextRpcId++;
      g.__YM_NEXT_RPC_ID__ = nextRpcId;
      pending.set(id, { resolve, reject });
      try {
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params: params || {} }, '*');
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('RPC timeout: ' + method));
        }
      }, Number(timeoutMs) > 0 ? Number(timeoutMs) : 60000);
    });
  }

  function onHostMessage(event) {
    const msg = event && event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === 'ping' && msg.id !== undefined) {
      try { window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*'); } catch (_e) {}
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed' && msg.params && typeof msg.params === 'object') {
      STATE.hostContext = Object.assign({}, STATE.hostContext || {}, msg.params);
      if (g.__YM_HOST_HANDSHAKE__ && typeof g.__YM_HOST_HANDSHAKE__ === 'object') {
        g.__YM_HOST_HANDSHAKE__.hostContext = STATE.hostContext;
      }
      triggerRender();
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  }
  window.addEventListener('message', onHostMessage);

  function disposeCore() {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', onHostMessage);
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    for (const p of pending.values()) {
      try { p.reject(new Error('UI hot-swapped')); } catch (_e) {}
    }
    pending.clear();
  }

  async function callTool(name, args) {
    const res = await rpcRequest('tools/call', { name, arguments: args || {} });
    if (res && res.isError) {
      const txt = (res.content && res.content[0] && res.content[0].text) || '工具调用失败';
      throw new Error(txt);
    }
    return res || {};
  }

  function showCopyModal(title, text) {
    const host = document.getElementById('confirm-modal');
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    host.hidden = false;
    const ta = el('textarea', {
      className: 'ym-ta ym-mono',
      style: 'min-height:140px',
      readonly: true,
      value: String(text || ''),
    });
    host.appendChild(el('div', { className: 'ym-modal' }, [
      el('h3', { className: 'ym-h3', textContent: title || '手动复制内容' }),
      el('p', { className: 'ym-muted', textContent: '当前容器限制自动写入剪贴板，请按 Ctrl+C 复制以下内容。' }),
      ta,
      el('div', { className: 'ym-row', style: 'justify-content:flex-end' }, [
        el('button', { type: 'button', className: 'ym-btn ym-btn-primary', onClick: () => { host.hidden = true; } }, '关闭'),
      ]),
    ]));
    setTimeout(() => {
      try { ta.focus(); ta.select(); } catch (_e) {}
    }, 0);
  }

  async function copyText(text, okMsg, modalTitle) {
    const str = String(text || '');
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(str);
        copied = true;
      }
    } catch (_err) {}
    if (!copied && typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        if (typeof ta.focus === 'function') ta.focus();
        if (typeof ta.select === 'function') ta.select();
        copied = Boolean(document.execCommand('copy'));
      } catch (_err2) {
        copied = false;
      } finally {
        if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
      }
    }
    if (copied) {
      showToast(okMsg || '已复制到剪贴板');
      return true;
    }
    showCopyModal(modalTitle || '手动复制内容', str);
    return false;
  }

  async function initHostBridge() {
    if (g.__YM_HOST_HANDSHAKE__ && g.__YM_HOST_HANDSHAKE__.initialized) {
      STATE.hostInitialized = true;
      STATE.hostCapabilities = g.__YM_HOST_HANDSHAKE__.hostCapabilities || {};
      STATE.hostContext = g.__YM_HOST_HANDSHAKE__.hostContext || null;
      STATE.hostInfo = g.__YM_HOST_HANDSHAKE__.hostInfo || null;
      return g.__YM_HOST_HANDSHAKE__;
    }
    if (typeof window === 'undefined' || !window.parent || window.parent === window) return null;
    try {
      const res = await rpcRequest('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'ym-memory-dashboard', version: CLIENT_UI_BUILD_ID },
        appCapabilities: {},
      }, 4000);
      if (res && typeof res === 'object') {
        STATE.hostInitialized = true;
        STATE.hostCapabilities = res.hostCapabilities || {};
        STATE.hostContext = res.hostContext || null;
        STATE.hostInfo = res.hostInfo || null;
        g.__YM_HOST_HANDSHAKE__ = {
          initialized: true,
          hostCapabilities: STATE.hostCapabilities,
          hostContext: STATE.hostContext,
          hostInfo: STATE.hostInfo,
        };
        try {
          window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
        } catch (_e) {}
        triggerRender();
        return res;
      }
    } catch (_err) {
      STATE.hostInitialized = false;
    }
    return null;
  }

  function getConversationAttachMode() {
    if (STATE.hostInitialized && STATE.hostCapabilities) {
      if (STATE.hostCapabilities.updateModelContext) return 'context';
      if (STATE.hostCapabilities.message) return 'message';
      return 'copy';
    }
    return 'auto';
  }

  function isContextAttached(id) {
    return Boolean(id && (STATE.attachedContext || []).some((x) => x.id === id));
  }

  async function attachContextItem(item) {
    const id = String((item && item.id) || '').trim();
    const label = String((item && item.label) || id || 'YM-memory');
    const description = String((item && item.description) || '');
    const text = String((item && item.text) || '');
    const mode = getConversationAttachMode();
    if (mode === 'copy') {
      await copyText(text, '当前为全局视图，已复制引用内容（在对话侧栏打开面板可直接附加）', '复制记忆引用');
      return { mode: 'copy', attached: false };
    }
    if (mode === 'context' || mode === 'auto') {
      const wasAttached = Boolean(id && isContextAttached(id));
      const curList = Array.isArray(STATE.attachedContext) ? STATE.attachedContext : [];
      let nextList;
      if (mode === 'context' && wasAttached) {
        nextList = curList.filter((x) => x.id !== id);
      } else {
        const entry = { id: id || ('item-' + Date.now()), label, description, text };
        nextList = curList.some((x) => x.id === entry.id)
          ? curList.map((x) => (x.id === entry.id ? entry : x))
          : [...curList, entry];
      }
      const content = nextList.map((it) => {
        const agyUi = { label: it.label };
        if (it.description) agyUi.description = it.description;
        if (nextList.length >= 2) agyUi.group = { label: 'YM-memory (' + nextList.length + ')' };
        return { type: 'text', text: it.text, _meta: { 'com.google.antigravity/ui': agyUi } };
      });
      try {
        const res = await rpcRequest('ui/update-model-context', { content });
        if (!res || !res.isError) {
          STATE.attachedContext = nextList;
          g.__YM_ATTACHED_CONTEXT__ = nextList;
          showToast(wasAttached && mode === 'context' ? '已从当前对话上下文移除' : '已附加到当前对话上下文（下一条消息生效）');
          triggerRender();
          return { mode: 'context', attached: !(wasAttached && mode === 'context') };
        }
      } catch (_err) {
        // Fall through to message or copy fallback
      }
      if (mode !== 'auto' && !(STATE.hostCapabilities && STATE.hostCapabilities.message)) {
        await copyText(text, '当前视图不支持直附对话，已复制引用内容', '复制记忆引用');
        return { mode: 'copy', attached: false };
      }
    }
    if (mode === 'message' || mode === 'auto' || (STATE.hostCapabilities && STATE.hostCapabilities.message)) {
      try {
        const res = await rpcRequest('ui/message', { role: 'user', content: [{ type: 'text', text }] });
        if (!res || !res.isError) {
          showToast('已发送到当前对话');
          return { mode: 'message', ok: true };
        }
      } catch (_err) {}
    }
    await copyText(text, '当前视图不支持直附对话，已复制引用内容', '复制记忆引用');
    return { mode: 'copy', attached: false };
  }

  async function sendHostMessage(text, meta) {
    return attachContextItem({
      id: (meta && meta.id) || '',
      label: (meta && meta.label) || 'YM-memory',
      description: (meta && meta.description) || '',
      text: String(text || ''),
    });
  }

  function fileUriToNativePath(uri) {
    const raw = String(uri || '').trim();
    const winMatch = /^file:\/\/\/([A-Za-z]:\/.*)$/i.exec(raw);
    if (winMatch) {
      let p = winMatch[1];
      try { p = decodeURIComponent(p); } catch (_e) {}
      return p.replace(/\//g, '\\');
    }
    const posixMatch = /^file:\/\/(.*)$/i.exec(raw);
    if (posixMatch) {
      let p = posixMatch[1];
      try { p = decodeURIComponent(p); } catch (_e) {}
      return p;
    }
    return raw;
  }

  async function openHostFile(fileUri, nativePath) {
    const uri = String(fileUri || '').trim();
    const pathStr = String(nativePath || fileUriToNativePath(uri)).trim();
    try {
      const res = await rpcRequest('com.google.antigravity/toggle-aux-pane', { tabType: 'fileView', uri });
      if (!res || !res.isError) {
        showToast('已在侧栏打开文件');
        return true;
      }
      await copyText(pathStr, '当前视图无法直开本地文件，已复制路径：' + pathStr, '复制本地文件路径');
      return false;
    } catch (err) {
      const msg = String((err && err.message) || err || '');
      if (/(-32601|not found|unsupported)/i.test(msg)) {
        try {
          const res2 = await rpcRequest('ui/open-link', { url: uri });
          if (!res2 || !res2.isError) return true;
        } catch (_e2) {}
      }
    }
    await copyText(pathStr, '无法自动打开本地文件，已复制路径：' + pathStr, '复制本地文件路径');
    return false;
  }

  async function openHostLink(uri) {
    const str = String(uri || '').trim();
    if (/^file:/i.test(str)) return openHostFile(str);
    try {
      const res = await rpcRequest('ui/open-link', { url: str });
      if (res && res.isError) throw new Error('host rejected link');
      return true;
    } catch (_err) {
      await copyText(str, '宿主未打开外部链接，已复制网址', '复制链接');
      return false;
    }
  }

  async function httpRestartFallback() {
    if (typeof location === 'undefined' || (location.protocol !== 'http:' && location.protocol !== 'https:')) {
      return false;
    }
    try {
      const url = new URL('restart', location.href);
      const resp = await fetch(url.toString(), { method: 'POST' });
      return resp.ok;
    } catch (_err) {
      return false;
    }
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      let deferredValue;
      let hasDeferredValue = false;
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = String(v);
        else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open' || k === 'hidden') node[k] = Boolean(v);
        else if (k === 'value') { deferredValue = String(v); hasDeferredValue = true; }
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
      if (children !== undefined && children !== null) {
        const list = Array.isArray(children) ? children : [children];
        for (const ch of list) {
          if (ch === null || ch === undefined || ch === false) continue;
          if (typeof ch === 'string' || typeof ch === 'number') node.appendChild(document.createTextNode(String(ch)));
          else node.appendChild(ch);
        }
      }
      if (hasDeferredValue) node.value = deferredValue;
      return node;
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const ch of list) {
        if (ch === null || ch === undefined || ch === false) continue;
        if (typeof ch === 'string' || typeof ch === 'number') node.appendChild(document.createTextNode(String(ch)));
        else node.appendChild(ch);
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        node.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const ch of list) {
        if (ch === null || ch === undefined || ch === false) continue;
        if (typeof ch === 'string' || typeof ch === 'number') node.textContent = String(ch);
        else node.appendChild(ch);
      }
    }
    return node;
  }

  function badge(text, tone) {
    return el('span', { className: 'ym-badge' + (tone ? ' is-' + tone : ''), textContent: text });
  }

  const ICON_PATHS = {
    search: ['M11 11l3 3', 'M7 12a5 5 0 1 0 0-10a5 5 0 0 0 0 10z'],
    plus: ['M8 3v10', 'M3 8h10'],
    gear: ['M8 5.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z', 'M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1'],
    reload: ['M13.5 8a5.5 5.5 0 1 1-1.5-3.8', 'M13.5 2.5v2.7h-2.7'],
    power: ['M8 2v4.5', 'M4.6 4.1a5.25 5.25 0 1 0 6.8 0'],
    close: ['M4 4l8 8', 'M12 4l-8 8'],
    menu: ['M2.5 4h11', 'M2.5 8h11', 'M2.5 12h11'],
    attach: ['M10.5 2.5l3 3-7 7H3.5v-3l7-7z', 'M2.5 14h11'],
    edit: ['M3 13l1-3.5L10.5 3l2.5 2.5L6.5 12 3 13z'],
    copy: ['M5.5 5.5h7v7.5h-7z', 'M3.5 10.5V3.5h6.5'],
    alert: ['M8 2.2L14 13H2L8 2.2z', 'M8 6.5v3', 'M8 11.3h.01'],
  };

  function icon(name, size) {
    const s = size || 14;
    const svg = svgEl('svg', {
      width: s, height: s, viewBox: '0 0 16 16', fill: 'none',
      stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    for (const d of (ICON_PATHS[name] || ICON_PATHS.alert)) svg.appendChild(svgEl('path', { d }));
    return svg;
  }

  let toastTimer = null;
  function showToast(msg) {
    STATE.toast = String(msg || '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { STATE.toast = ''; triggerRender(); }, 2800);
    triggerRender();
  }

  function showConfirm(title, message, onConfirm) {
    const host = document.getElementById('confirm-modal');
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    host.hidden = false;
    host.appendChild(el('div', { className: 'ym-modal' }, [
      el('h3', { className: 'ym-h3', textContent: title }),
      el('p', { className: 'ym-muted', textContent: message }),
      el('div', { className: 'ym-row', style: 'justify-content:flex-end' }, [
        el('button', { type: 'button', className: 'ym-btn', onClick: () => { host.hidden = true; } }, '取消'),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-primary',
          onClick: async () => { host.hidden = true; await onConfirm(); },
        }, '确认'),
      ]),
    ]));
  }

  const CLIENT_UI_BUILD_ID = '{{UI_BUILD_ID}}';

  let savedSidebarW = null;
  try {
    const raw = window.localStorage && window.localStorage.getItem('ym_memory_sidebar_w');
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 200 && n <= 520) savedSidebarW = Math.round(n);
  } catch (_err) {}

  const STATE = {
    connected: false,
    busy: false,
    error: '',
    toast: '',
    hostInitialized: false,
    hostCapabilities: null,
    hostContext: null,
    hostInfo: null,
    attachedContext: [],
    inspectorEdit: null,
    uiOutdated: false,
    uiCacheReady: false,
    uiLiveSwapBlocked: false,
    restarting: false,
    processExited: false,
    diskUiBuildId: '',
    updateInfo: null,
    updateChecking: false,
    updateApplying: false,
    updateBannerDismissedVer: '',
    updateConfigDraft: null,
    lastDataRevision: '',
    lastTodayOpsCount: null,
    lastSyncedAt: 0,
    sidebarOpen: false,
    sidebarCollapsed: false,
    sidebarWidth: savedSidebarW,
    mode: 'self', // self | project | knowledge | idea | craft | corpus | todo | settings
    selectedId: '',
    projTab: 'timeline', // timeline | handoff
    projEditId: null,
    projEditDraft: null,
    moduleFilter: '全部',
    showSuperseded: false,
    sortOrder: 'desc',
    knTab: 'all', // all | domain-* | unassigned | graph
    knDomain: 'all',
    knKind: 'all',
    knQuery: '',
    knGroupByKind: false,
    graphMode: 'overview', // overview | knowledge | focus
    graphCenterId: '',
    graphRelFilter: 'all', // all | semantic | contradicts
    graphHoverId: '',
    graphQuery: '',
    graphZoom: 1, // number (0.7..1.8) or 'fit'
    ideaFilter: 'all',
    ideaTrackFilter: 'all',
    skillTrackFilter: 'all',
    corpusTab: 'cold', // cold | learn | dream
    settingsTab: 'models', // models | dreaming | usage | export
    globalQuery: '',
    searchHits: null,
    coldHits: null,
    quickAddOpen: false,
    quickAddDraft: null,
    inspector: null,
    inspectorDetail: null,
    snapshot: null,
    pulse: null,
    memories: [],
    graphData: null,
    corpusList: [],
    corpusQueue: null,
    corpusDetail: null,
    corpusFilter: { status: 'all', projectKey: '', query: '' },
    conflictsList: [],
    learnPreview: null,
    learningStatus: null,
    scheduleStatus: null,
    settings: null,
    selectedProfileId: '',
    profileDraft: null,
    profileTestMsg: '',
    usagePeriod: '7d',
    usageScope: 'all',
    usageReport: null,
    usageSelectedDay: null,
    balances: null,
    balancesLoading: false,
    balanceEditDrafts: {},
    webImport: { format: 'auto', filePath: '', rawText: '', query: '', targetProjectId: '', autoTriage: true, preview: null, selectedIds: [], result: null, error: '', loading: false },
    heatMetric: 'requests',
    exportResult: null,
    manualForm: { profile: 'ds', mode: 'formal_learning', project: '', count: '6', all: false },
    runtime: null,
  };

  if (g.__YM_HOST_HANDSHAKE__ && g.__YM_HOST_HANDSHAKE__.initialized) {
    STATE.hostInitialized = true;
    STATE.hostCapabilities = g.__YM_HOST_HANDSHAKE__.hostCapabilities || {};
    STATE.hostContext = g.__YM_HOST_HANDSHAKE__.hostContext || null;
    STATE.hostInfo = g.__YM_HOST_HANDSHAKE__.hostInfo || null;
  }
  if (Array.isArray(g.__YM_ATTACHED_CONTEXT__)) {
    STATE.attachedContext = g.__YM_ATTACHED_CONTEXT__;
  }

  if (g.__YM_HOT_STATE__ && typeof g.__YM_HOT_STATE__ === 'object') {
    const hs = g.__YM_HOT_STATE__;
    const keepKeys = [
      'mode', 'selectedId', 'projTab', 'moduleFilter', 'showSuperseded', 'sortOrder',
      'knTab', 'knDomain', 'knKind', 'knQuery', 'knGroupByKind', 'graphMode', 'graphCenterId', 'graphRelFilter',
      'graphQuery', 'graphZoom', 'ideaFilter', 'ideaTrackFilter', 'skillTrackFilter',
      'corpusTab', 'settingsTab', 'sidebarCollapsed', 'sidebarWidth', 'inspector',
    ];
    for (const k of keepKeys) {
      if (Object.prototype.hasOwnProperty.call(hs, k) && hs[k] !== undefined) {
        STATE[k] = hs[k];
      }
    }
    try { delete g.__YM_HOT_STATE__; } catch (_e) { g.__YM_HOT_STATE__ = null; }
  }

  function statusMeta(st) {
    return {
      active: { label: '进行中', tone: 'ok' },
      parked: { label: '暂缓·免催办', tone: 'warn' },
      planned: { label: '规划·拟立项', tone: 'info' },
      done: { label: '已完成', tone: '' },
    }[st] || { label: st || '进行中', tone: 'ok' };
  }

  function ideaMeta(st) {
    return {
      incubating: { label: '孵化中', tone: 'info' },
      promoted: { label: '已转立项', tone: 'ok' },
      falsified: { label: '已证伪·留教训', tone: 'bad' },
      parked: { label: '暂缓', tone: 'warn' },
    }[st] || { label: st || '孵化中', tone: 'info' };
  }

  function trackMeta(tr) {
    return {
      research: { label: '科研与算法', tone: 'info' },
      tool: { label: '工具与工程', tone: 'primary' },
      general: { label: '通用', tone: '' },
      other: { label: '其他', tone: '' },
    }[tr] || { label: tr || '通用', tone: '' };
  }

  g.YM = {
    CLIENT_UI_BUILD_ID,
    STATE,
    registerRender,
    triggerRender,
    disposeCore,
    rpcRequest,
    callTool,
    initHostBridge,
    getConversationAttachMode,
    isContextAttached,
    attachContextItem,
    copyText,
    openHostFile,
    fileUriToNativePath,
    sendHostMessage,
    openHostLink,
    httpRestartFallback,
    el,
    svgEl,
    badge,
    icon,
    showToast,
    showConfirm,
    statusMeta,
    ideaMeta,
    trackMeta,
  };
})(typeof window !== 'undefined' ? window : globalThis);
