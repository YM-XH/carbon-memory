'use strict';

// YM-memory 0.14 · Native Dashboard v5: TopBar, 5+1 Sidebar & Primary Views
(function (g) {
  const { STATE, triggerRender, callTool, getConversationAttachMode, isContextAttached, attachContextItem, el, svgEl, badge, icon, showToast, statusMeta, ideaMeta, trackMeta } = g.YM;

  const IDEA_TRACKS = ['research', 'tool', 'general', 'other'];

  function effectiveIdeaTrack(it) {
    if (it && typeof it.track === 'string' && it.track.trim()) return it.track.trim();
    const tags = Array.isArray(it && it.tags) ? it.tags.map((t) => String(t).toLowerCase()) : [];
    if (tags.includes('tool') || tags.includes('engineering')) return 'tool';
    if (tags.includes('research')) return 'research';
    return 'general';
  }

  function openQuickAdd(overrides) {
    const base = {
      recordKind: 'idea',
      ideaStatus: 'incubating',
      projectId: '',
      timelineModule: '推进',
      eventAt: new Date().toISOString().slice(0, 10),
      knowledgeKind: 'theory',
      domainId: (getDomains()[0] && getDomains()[0].id) || '',
      newDomainId: '',
      purpose: '',
      track: 'research',
      projectStatus: 'active',
      currentStage: '',
      nextStep: '',
      title: '',
      text: '',
    };
    STATE.quickAddDraft = Object.assign(base, overrides || {});
    STATE.quickAddOpen = true;
    triggerRender();
  }

  function activeMemories() {
    return (STATE.memories || []).filter((m) => m.lifecycle !== 'archived');
  }

  function getProjects() {
    return activeMemories()
      .filter((m) => m.form === 'cognition' && m.cognitionKind === 'project')
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function getDomains() {
    return activeMemories()
      .filter((m) => m.form === 'cognition' && m.cognitionKind === 'domain')
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function getProjectAllLinked(projectId) {
    return activeMemories().filter((m) =>
      m.form === 'memory' &&
      (m.memberships || []).some((mem) => (mem.id || mem) === projectId)
    );
  }

  function getProjectNodes(projectId) {
    return getProjectAllLinked(projectId).filter((m) => m.zone === 'project' || m.memType === 'experience');
  }

  function getProjectLinkedKnowledge(projectId) {
    return getProjectAllLinked(projectId).filter((m) => m.zone === 'knowledge');
  }

  const KNOWLEDGE_KIND_ORDER = ['concept', 'theory', 'method', 'benchmark', 'engineering', 'fact'];
  const DOMAIN_DOTS = ['var(--ym-c1)', 'var(--ym-c2)', 'var(--ym-c3)', 'var(--ym-c4)', 'var(--ym-primary)', 'var(--ym-success)'];

  function knowledgeKindLabel(k) {
    return {
      concept: '概念',
      theory: '理论',
      method: '方法',
      benchmark: '实测',
      engineering: '工程',
      fact: '文献与事实',
    }[k] || (k || '文献与事实');
  }

  function getDomainTitleMap() {
    const map = new Map();
    for (const d of getDomains()) map.set(d.id, d.title || d.id);
    return map;
  }

  function getItemDomainIds(item, domainIdSet) {
    const out = [];
    const seen = new Set();
    for (const mem of (item && item.memberships) || []) {
      const mid = (mem && (mem.id || mem)) || '';
      if (!mid || seen.has(mid)) continue;
      if (domainIdSet ? domainIdSet.has(mid) : String(mid).startsWith('domain-')) {
        seen.add(mid);
        out.push(mid);
      }
    }
    return out;
  }

  function getKnowledgeDomainGroups(knList) {
    const domains = getDomains();
    const domIdSet = new Set(domains.map((d) => d.id));
    const groups = domains.map((d) => ({
      id: d.id,
      title: d.title || d.id,
      purpose: d.purpose || '',
      node: d,
      items: [],
    }));
    const grpById = new Map(groups.map((grp) => [grp.id, grp]));
    const unassignedItems = [];
    for (const item of knList) {
      const domIds = getItemDomainIds(item, domIdSet);
      if (domIds.length === 0) {
        unassignedItems.push(item);
      } else {
        for (const did of domIds) {
          const grp = grpById.get(did);
          if (grp) grp.items.push(item);
        }
      }
    }
    groups.sort((a, b) => b.items.length - a.items.length || a.title.localeCompare(b.title));
    if (unassignedItems.length > 0) {
      groups.push({
        id: 'unassigned',
        title: '未归类',
        purpose: '尚未挂载到具体知识领域的条目',
        node: null,
        items: unassignedItems,
      });
    }
    return groups.map((grp, idx) => ({
      ...grp,
      dot: DOMAIN_DOTS[idx % DOMAIN_DOTS.length],
    }));
  }

  function renderTopBar() {
    const busy = Boolean(STATE.pulse && STATE.pulse.busy) || STATE.busy;
    const dotCls = 'ym-dot' + (STATE.error ? ' is-err' : busy ? ' is-busy' : '');
    const snap = STATE.snapshot || {};
    const pulse = STATE.pulse || {};
    const cCounts = pulse.corpusCounts || (snap.v2 && snap.v2.corpus) || {};
    const activeTask = pulse.activeTask || (snap.v2 && snap.v2.activeTask) || null;
    const budget = (snap.dreaming && snap.dreaming.budget) || {};
    const todayUsed = Number(budget.todayUsedUsd || 0);
    const todoCount = (
      (pulse.entryCounts && typeof pulse.entryCounts.candidates === 'number' ? pulse.entryCounts.candidates : ((snap.memory && snap.memory.candidates) || 0)) +
      (typeof pulse.openConflictsCount === 'number' ? pulse.openConflictsCount : ((snap.v2 && snap.v2.openConflictsCount) || 0)) +
      (typeof pulse.unconfirmedHoldsCount === 'number' ? pulse.unconfirmedHoldsCount : ((snap.carbon && snap.carbon.holds && snap.carbon.holds.length) || 0))
    );
    const unclsN = Number(cCounts.unclassified || 0);
    const readyN = Number(cCounts.readyToLearn || 0);
    const dsBalItem = (STATE.balances && Array.isArray(STATE.balances.items))
      ? STATE.balances.items.find((b) => b.provider === 'deepseek' && b.ok && b.totalBalance != null)
      : null;
    const learnLabel = activeTask
      ? ('跑 ' + (activeTask.completedCount || 0) + '/' + (activeTask.targetCount || 0))
      : ('待分 ' + unclsN + ' · 待学 ' + readyN);
    const costLabel = dsBalItem
      ? ('DS ' + (dsBalItem.currency === 'CNY' ? '¥' : '$') + dsBalItem.totalBalance + ' · 今日 $' + todayUsed.toFixed(2))
      : ('今日 $' + todayUsed.toFixed(2) + (budget.dailyLimitUsd ? (' / $' + Number(budget.dailyLimitUsd).toFixed(0)) : ''));

    let searchTimer = null;
    return el('header', { className: 'ym-topbar' }, [
      el('div', { className: 'ym-row', style: 'gap:7px;flex-wrap:nowrap' }, [
        el('button', {
          type: 'button', className: 'ym-icon-btn ym-menu-btn', title: '收起 / 展开导航侧栏',
          onClick: () => {
            if (window.innerWidth <= 780) STATE.sidebarOpen = !STATE.sidebarOpen;
            else STATE.sidebarCollapsed = !STATE.sidebarCollapsed;
            triggerRender();
          },
        }, icon('menu', 15)),
        el('div', { className: 'ym-brand' }, [
          el('span', { className: dotCls, title: STATE.error || (busy ? '运行中' : '本地运行时就绪') }),
          el('span', { className: 'ym-brand-text', textContent: 'YM-memory 0.16' }),
        ]),
      ]),
      el('div', { className: 'ym-search-wrap' }, [
        el('span', { className: 'ym-search-icon' }, icon('search', 13)),
        el('input', {
          type: 'search', className: 'ym-search-input', value: STATE.globalQuery,
          placeholder: '检索记忆、条件参数或冷层原文… (回车直搜)',
          onInput: (e) => {
            STATE.globalQuery = e.target.value;
            if (!STATE.globalQuery.trim()) { STATE.searchHits = null; triggerRender(); return; }
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(() => runGlobalSearch(STATE.globalQuery), 350);
          },
          onKeydown: (e) => { if (e.key === 'Enter') runGlobalSearch(STATE.globalQuery); },
        }),
        STATE.globalQuery ? el('button', {
          type: 'button', className: 'ym-search-clear', title: '清空检索',
          onClick: () => { STATE.globalQuery = ''; STATE.searchHits = null; triggerRender(); },
        }, '×') : null,
      ]),
      el('div', { className: 'ym-top-actions' }, [
        el('div', { className: 'ym-top-telemetry' }, [
          el('button', {
            type: 'button',
            className: 'ym-pill-btn ym-hide-md' + (activeTask ? ' is-warn' : (unclsN + readyN > 0 ? '' : ' is-ok')),
            title: '点击查看语料队列或实时学习任务',
            onClick: () => {
              STATE.mode = 'corpus';
              STATE.corpusTab = activeTask ? 'learn' : 'queue';
              STATE.searchHits = null;
              if (STATE.corpusTab === 'queue' && g.ymLoadCorpusQueue) g.ymLoadCorpusQueue();
              if (STATE.corpusTab === 'learn' && g.ymLoadLearningStatus) g.ymLoadLearningStatus();
              triggerRender();
            },
          }, [el('span', { className: 'ym-mono', textContent: learnLabel })]),
          el('button', {
            type: 'button',
            className: 'ym-pill-btn',
            title: '点击查看模型实时余额与用量明细',
            onClick: () => {
              STATE.mode = 'settings';
              STATE.settingsTab = 'usage';
              STATE.searchHits = null;
              if (g.ymLoadUsage) g.ymLoadUsage();
              if (g.ymLoadBalances) g.ymLoadBalances(false);
              triggerRender();
            },
          }, [el('span', { className: 'ym-mono', textContent: costLabel })]),
          todoCount > 0 ? el('button', {
            type: 'button',
            className: 'ym-pill-btn is-warn',
            title: '点击处理待办、冲突与审核项',
            onClick: () => {
              STATE.mode = 'todo';
              STATE.searchHits = null;
              if (g.ymLoadConflicts) g.ymLoadConflicts();
              triggerRender();
            },
          }, [el('span', { className: 'ym-mono', textContent: '待办 ' + todoCount })]) : null,
        ]),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-primary',
          onClick: () => openQuickAdd({ projectId: (getProjects()[0] && getProjects()[0].id) || '' }),
        }, [icon('plus', 13), '快记']),
        el('button', {
          type: 'button', className: 'ym-icon-btn',
          title: STATE.lastSyncedAt
            ? ('刷新数据（上次同步 ' + new Date(STATE.lastSyncedAt).toTimeString().slice(0, 8) + '）')
            : '刷新数据',
          onClick: () => g.ymRefreshAll && g.ymRefreshAll(),
        }, icon('reload', 14)),
        el('button', {
          type: 'button',
          className: 'ym-icon-btn' + (STATE.uiOutdated ? ' is-warn' : ''),
          disabled: Boolean(STATE.restarting || STATE.processExited),
          title: STATE.processExited
            ? 'MCP 进程已退出，请在宿主 MCP 设置中重启后再重开面板'
            : (STATE.uiOutdated ? '检测到新版构建：点击热重载后台引擎并准备新版面板（之后重开标签页生效）' : '热重载 MCP 后台引擎'),
          onClick: () => g.ymRestartMcp && g.ymRestartMcp('worker'),
        }, icon('power', 14)),
        el('button', {
          type: 'button', className: 'ym-icon-btn' + (STATE.mode === 'settings' ? ' is-active' : ''),
          title: '设置、用量与导出',
          onClick: () => { STATE.mode = 'settings'; STATE.sidebarOpen = false; triggerRender(); },
        }, icon('gear', 14)),
      ]),
    ]);
  }

  async function runGlobalSearch(q) {
    const query = String(q || '').trim();
    if (!query) { STATE.searchHits = null; triggerRender(); return; }
    try {
      const res = await callTool('memory_search', { query, source: 'memory', limit: 15 });
      const txt = res && res.content && res.content[0] && res.content[0].text;
      STATE.searchHits = txt ? JSON.parse(txt) : null;
      triggerRender();
    } catch (err) {
      showToast('检索失败：' + err.message);
    }
  }

  function renderSidebar() {
    const projects = getProjects();
    const byTrack = {
      research: { label: '科研与立项', list: [] },
      tool: { label: '自研工具', list: [] },
      life: { label: '教学与生活', list: [] },
    };
    for (const p of projects) {
      if (p.track === 'tool') byTrack.tool.list.push(p);
      else if (p.track === 'teaching' || p.track === 'investing' || p.track === 'life') byTrack.life.list.push(p);
      else byTrack.research.list.push(p);
    }
    const knList = activeMemories().filter((m) => m.zone === 'knowledge' && m.form === 'memory');
    const knDomainGroups = getKnowledgeDomainGroups(knList);
    const ideaList = activeMemories().filter((m) => m.zone === 'idea' || m.memType === 'idea');
    const IDEA_TRACK_DOTS = {
      research: 'var(--ym-c1)',
      tool: 'var(--ym-c2)',
      teaching: 'var(--ym-c3)',
      investing: 'var(--ym-success)',
      life: 'var(--ym-c4)',
    };
    const ideaTrackGroups = IDEA_TRACKS
      .map((tr) => ({
        id: tr,
        label: trackMeta(tr).label,
        dot: IDEA_TRACK_DOTS[tr],
        items: ideaList.filter((x) => effectiveIdeaTrack(x) === tr),
      }))
      .filter((grp) => grp.items.length > 0);
    const craftList = activeMemories().filter((m) => m.zone === 'craft' || m.form === 'skill');
    const snap = STATE.snapshot || {};
    const pulse = STATE.pulse || {};
    const todoCount = (
      (pulse.entryCounts && typeof pulse.entryCounts.candidates === 'number' ? pulse.entryCounts.candidates : ((snap.memory && snap.memory.candidates) || 0)) +
      (typeof pulse.openConflictsCount === 'number' ? pulse.openConflictsCount : ((snap.v2 && snap.v2.openConflictsCount) || 0)) +
      (typeof pulse.unconfirmedHoldsCount === 'number' ? pulse.unconfirmedHoldsCount : ((snap.carbon && snap.carbon.holds && snap.carbon.holds.length) || 0))
    );
    const corpusCount = (snap.corpus && snap.corpus.records) || 0;

    const navBtn = (active, label, count, onClick, dotColor) => el('button', {
      type: 'button',
      className: 'ym-nav-btn' + (active ? ' is-active' : ''),
      title: String(label),
      onClick: () => { onClick(); STATE.searchHits = null; STATE.sidebarOpen = false; triggerRender(); },
    }, [
      el('span', { className: 'ym-nav-label' }, [
        dotColor ? el('span', { className: 'ym-nav-dot', style: 'background:' + dotColor }) : null,
        el('span', { className: 'ym-nav-text', textContent: String(label) }),
      ]),
      count !== null && count !== undefined ? el('span', { className: 'ym-nav-count', textContent: String(count) }) : null,
    ]);

    const sec = (idx, title, hint, addSpec) => el('div', { className: 'ym-nav-sec' }, [
      el('span', { textContent: idx + ' ' + title }),
      (hint || addSpec) ? el('span', { className: 'ym-nav-sec-right' }, [
        hint ? el('span', { className: 'ym-muted', style: 'font-size:10px', textContent: hint }) : null,
        addSpec ? el('button', {
          type: 'button', className: 'ym-nav-add', title: addSpec.title,
          onClick: (e) => { e.stopPropagation(); addSpec.onClick(); },
        }, icon('plus', 11)) : null,
      ]) : null,
    ]);

    const trackNodes = [];
    for (const [, grp] of Object.entries(byTrack)) {
      if (grp.list.length === 0) continue;
      trackNodes.push(el('div', { className: 'ym-muted', style: 'padding:4px 8px 1px;font-size:10px', textContent: grp.label }));
      for (const p of grp.list) {
        const dot = p.projectStatus === 'parked' ? 'var(--ym-warning)' : p.projectStatus === 'planned' ? 'var(--ym-link)' : p.projectStatus === 'done' ? 'var(--ym-muted)' : 'var(--ym-success)';
        const cnt = getProjectNodes(p.id).length;
        trackNodes.push(navBtn(STATE.mode === 'project' && STATE.selectedId === p.id, p.title || p.id, cnt, () => {
          STATE.mode = 'project'; STATE.selectedId = p.id; STATE.moduleFilter = '全部'; STATE.projEditId = null; STATE.projEditDraft = null;
        }, dot));
      }
    }

    const activeTask = (STATE.pulse && STATE.pulse.activeTask) || (snap.v2 && snap.v2.activeTask) || null;
    const corpusBadge = activeTask
      ? ('跑 ' + (activeTask.completedCount || 0) + '/' + (activeTask.targetCount || 0))
      : corpusCount;
    const corpusDot = activeTask ? 'var(--ym-warning)' : null;
    const aside = el('aside', { className: 'ym-sidebar' }, [
      sec('①', '我', '高敏主权'),
      navBtn(STATE.mode === 'self', '关于我 · 现实与倾向', null, () => { STATE.mode = 'self'; }, 'var(--ym-primary)'),
      el('div', { className: 'ym-nav-divider' }),
      sec('②', '事务与项目', String(projects.length), {
        title: '新建科研/立项/工具项目',
        onClick: () => openQuickAdd({ recordKind: 'project_update', projectId: '', track: 'research', projectStatus: 'planned' }),
      }),
      ...trackNodes,
      el('div', { className: 'ym-nav-divider' }),
      sec('③', '知识库', String(knList.length), {
        title: '新建知识领域 (domain-*)',
        onClick: () => openQuickAdd({ recordKind: 'domain_update', newDomainId: '' }),
      }),
      navBtn(STATE.mode === 'knowledge' && STATE.knTab === 'all', '全部知识', knList.length, () => {
        STATE.mode = 'knowledge'; STATE.knTab = 'all'; STATE.knKind = 'all'; STATE.knQuery = '';
      }, 'var(--ym-primary)'),
      ...knDomainGroups.map((grp) => navBtn(STATE.mode === 'knowledge' && STATE.knTab === grp.id, grp.title, grp.items.length, () => {
        STATE.mode = 'knowledge'; STATE.knTab = grp.id; STATE.knKind = 'all'; STATE.knQuery = '';
      }, grp.dot)),
      navBtn(STATE.mode === 'knowledge' && STATE.knTab === 'graph', '5+1 知识网络图', 'SVG', () => {
        STATE.mode = 'knowledge'; STATE.knTab = 'graph'; loadGraph();
      }, 'var(--ym-primary)'),
      el('div', { className: 'ym-nav-divider' }),
      sec('④', '灵感与脑暴池', String(ideaList.length), {
        title: '记一条新灵感',
        onClick: () => openQuickAdd({ recordKind: 'idea', track: STATE.ideaTrackFilter !== 'all' ? STATE.ideaTrackFilter : 'research' }),
      }),
      navBtn(STATE.mode === 'idea' && STATE.ideaTrackFilter === 'all', '全部灵感 / 证伪碑', ideaList.length, () => {
        STATE.mode = 'idea'; STATE.ideaTrackFilter = 'all'; STATE.ideaFilter = 'all';
      }, 'var(--ym-link)'),
      ...ideaTrackGroups.map((grp) => navBtn(STATE.mode === 'idea' && STATE.ideaTrackFilter === grp.id, grp.label, grp.items.length, () => {
        STATE.mode = 'idea'; STATE.ideaTrackFilter = grp.id;
      }, grp.dot)),
      el('div', { className: 'ym-nav-divider' }),
      sec('⑤', '准则与 Skill', '骨架锁定'),
      navBtn(STATE.mode === 'craft', '准则、偏好与 Skill', craftList.length, () => { STATE.mode = 'craft'; }, 'var(--ym-c3)'),
      el('div', { className: 'ym-nav-divider is-dashed' }),
      sec('⑥', '底座 · 系统与学习', activeTask ? '运行中' : '两阶段'),
      navBtn(STATE.mode === 'corpus', '冷层语料 & 两阶段学习', corpusBadge, () => {
        STATE.mode = 'corpus';
        if (g.ymLoadLearningStatus) g.ymLoadLearningStatus();
        if (STATE.corpusTab === 'queue' && g.ymLoadCorpusQueue) g.ymLoadCorpusQueue();
      }, corpusDot),
      navBtn(STATE.mode === 'todo', '⚡ 待办、冲突与审核', todoCount, () => {
        STATE.mode = 'todo';
        if (g.ymLoadConflicts) g.ymLoadConflicts();
      }, 'var(--ym-warning)'),
      navBtn(STATE.mode === 'settings', '⚙ 设置、用量与导出', null, () => { STATE.mode = 'settings'; }, null),
    ]);

    const wrapCls = 'ym-sidebar-wrap' + (STATE.sidebarOpen ? ' is-open' : '') + (STATE.sidebarCollapsed ? ' is-collapsed' : '');
    let wrap = null;
    const resizer = el('div', {
      className: 'ym-sidebar-resizer',
      title: '拖动调整侧栏宽度，双击恢复默认',
      onPointerdown: (e) => {
        if (!wrap) return;
        e.preventDefault();
        const startX = e.clientX;
        const startW = wrap.getBoundingClientRect().width;
        resizer.classList.add('is-resizing');
        document.body.classList.add('ym-is-resizing');
        const onMove = (ev) => {
          const isNarrow = window.innerWidth <= 780;
          const maxW = Math.min(520, Math.max(260, Math.floor(window.innerWidth * (isNarrow ? 0.9 : 0.52))));
          const nextW = Math.round(Math.max(200, Math.min(maxW, startW + (ev.clientX - startX))));
          wrap.style.setProperty('--ym-sidebar-w', nextW + 'px');
          STATE.sidebarWidth = nextW;
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          resizer.classList.remove('is-resizing');
          document.body.classList.remove('ym-is-resizing');
          if (STATE.sidebarWidth) {
            try { window.localStorage && window.localStorage.setItem('ym_memory_sidebar_w', String(STATE.sidebarWidth)); } catch (_err) {}
          }
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      },
      onDblclick: () => {
        if (!wrap) return;
        STATE.sidebarWidth = null;
        wrap.style.removeProperty('--ym-sidebar-w');
        try { window.localStorage && window.localStorage.removeItem('ym_memory_sidebar_w'); } catch (_err) {}
        showToast('已恢复侧栏默认宽度');
      },
    });
    wrap = el('div', { className: wrapCls }, [aside, resizer]);
    if (STATE.sidebarWidth) {
      wrap.style.setProperty('--ym-sidebar-w', STATE.sidebarWidth + 'px');
    }
    return wrap;
  }

  function renderSearchResults() {
    const res = STATE.searchHits;
    const items = res.items || [];
    const cold = res.coldFallbackItems || [];
    return el('div', { className: 'ym-container' }, [
      el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('div', { className: 'ym-row' }, [
            el('h2', { className: 'ym-h2', textContent: '检索结果：' + STATE.globalQuery }),
            badge('recall=' + (res.recallTier || 'zero'), res.recallTier === 'strong' ? 'ok' : 'warn'),
            badge('命中 ' + items.length),
          ]),
          el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => { STATE.searchHits = null; STATE.globalQuery = ''; triggerRender(); } }, '清除检索'),
        ]),
        res.coldFallbackHint ? el('div', { className: 'ym-alert is-warn', textContent: res.coldFallbackHint }) : null,
      ]),
      ...items.map((it) => el('article', {
        className: 'ym-card is-clickable',
        onClick: () => g.ymOpenInspector && g.ymOpenInspector(it.id, it.version),
      }, [
        el('div', { className: 'ym-between' }, [
          el('div', { className: 'ym-row' }, [
            badge(it.zone || it.type || 'memory', 'primary'),
            it.knowledgeKind ? badge(knowledgeKindLabel(it.knowledgeKind), 'info') : null,
            it.timelineModule ? badge(it.timelineModule) : null,
            it.conditionMatch === 'conflict' ? badge('条件冲突', 'bad') : null,
            it.conditionMatch === 'exact' ? badge('参数精确匹配', 'ok') : null,
            it.historical ? badge('已演进旧探索', 'warn') : null,
          ]),
          el('span', { className: 'ym-mono ym-muted', textContent: it.id }),
        ]),
        g.ymRichBlock('div', it.title || it.id, 'ym-h3'),
        it.snippet ? g.ymRichBlock('div', it.snippet, 'ym-muted') : null,
      ])),
      cold.length > 0 ? el('section', { className: 'ym-card' }, [
        el('h3', { className: 'ym-h3', textContent: '冷层语料自动探测命中（corpus_fts）' }),
        ...cold.map((c) => el('div', { className: 'ym-subcard' }, [
          el('div', { className: 'ym-mono ym-muted', textContent: (c.completedAt || '').slice(0, 10) + ' · ' + (c.platform || '') + ' · ' + (c.projectName || c.projectKey || '') }),
          el('div', { style: 'margin-top:4px;font-size:12px', textContent: c.snippet || c.id }),
        ])),
      ]) : null,
    ]);
  }

  function renderSelf() {
    const selfEntries = activeMemories().filter((m) => m.zone === 'self' || (m.form === 'cognition' && m.cognitionKind === 'core'));
    const snap = STATE.snapshot || {};
    const dr = snap.dreaming || {};
    const sov = dr.sovereignProfile || '未绑定（仅工作模型直写）';
    const pendingSov = (snap.carbon && snap.carbon.pendingSovereignCount) || 0;
    return el('div', { className: 'ym-container' }, [
      el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-row' }, [
          badge('① 我 · 中心锚', 'primary'),
          badge('纯本地私有 · 绝不随公开框架发布', 'bad'),
          badge('强模型专档：' + sov, dr.sovereignProfile ? 'ok' : 'warn'),
          pendingSov > 0 ? badge('待强模型归纳：' + pendingSov, 'warn') : null,
        ]),
        el('h2', { className: 'ym-h2', textContent: '关于我 · 现实处境、未来倾向与双模型权限' }),
        el('p', { className: 'ym-muted', textContent: '高敏主权区仅允许「对话工作模型直写（快通道）」与「阶段二最强模型 API」修改；阶段一廉价快模型严禁覆盖。' }),
      ]),
      el('div', { className: 'ym-grid-2' }, selfEntries.map((entry) => el('article', {
        className: 'ym-card is-clickable',
        onClick: () => g.ymOpenInspector && g.ymOpenInspector(entry.id, entry.version),
      }, [
        el('div', { className: 'ym-between' }, [
          badge(entry.cognitionKind || entry.type || 'self', 'info'),
          el('span', { className: 'ym-mono ym-muted', textContent: entry.displayDate || '' }),
        ]),
        g.ymRichBlock('div', entry.title || entry.id, 'ym-h3'),
        g.ymRichBlock('div', entry.purpose || '点开右侧查看全文详情', 'ym-muted'),
      ]))),
    ]);
  }

  function projectActiveFocusList(proj) {
    if (!proj) return [];
    const oq = Array.isArray(proj.openQuestions)
      ? proj.openQuestions.map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    if (oq.length > 0) return oq;
    const legacy = typeof proj.nextStep === 'string' ? proj.nextStep.trim() : '';
    return legacy ? [legacy] : [];
  }

  function parseFocusLines(rawText) {
    const out = [];
    const seen = new Set();
    for (const line of String(rawText ?? '').split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*[-*•]\s+/, '').trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned.slice(0, 400));
      if (out.length >= 20) break;
    }
    return out;
  }

  function renderProject() {
    const projects = getProjects();
    const proj = projects.find((p) => p.id === STATE.selectedId) || projects[0];
    if (!proj) {
      return el('div', { className: 'ym-container' }, [el('section', { className: 'ym-card' }, '当前尚无项目认知节点，可点顶栏「+ 快记」创建。')]);
    }
    const st = statusMeta(proj.projectStatus || 'active');
    const allNodes = getProjectNodes(proj.id);
    const linkedKnowledge = getProjectLinkedKnowledge(proj.id);
    const focusList = projectActiveFocusList(proj);
    const isLegacyFocus = !(Array.isArray(proj.openQuestions) && proj.openQuestions.length > 0) && Boolean(proj.nextStep && proj.nextStep.trim());
    const modules = ['全部', ...Array.from(new Set(allNodes.map((n) => n.timelineModule).filter(Boolean)))];
    let nodes = allNodes.slice();
    if (STATE.moduleFilter !== '全部') nodes = nodes.filter((n) => n.timelineModule === STATE.moduleFilter);
    if (!STATE.showSuperseded) nodes = nodes.filter((n) => !n.historical);
    nodes.sort((a, b) => {
      const da = a.eventAt || a.displayDate || '';
      const db = b.eventAt || b.displayDate || '';
      return STATE.sortOrder === 'desc' ? db.localeCompare(da) : da.localeCompare(db);
    });

    const isEditing = STATE.projEditId === proj.id && STATE.projEditDraft;
    const draft = STATE.projEditDraft || {};

    const handoffText = [
      '【项目名片】' + proj.title + ' (' + st.label + ')',
      proj.currentStage ? '【当前基线 / 态势】' + proj.currentStage : '',
      focusList.length > 0 ? '【活跃焦点 / 待决问题】\n' + focusList.map((f) => '- ' + f).join('\n') : '',
      '【近期脉络】' + nodes.slice(0, 5).map((n) => (n.eventAt || n.displayDate || '') + ' [' + (n.timelineModule || '节点') + '] ' + n.title).join(' ← '),
    ].filter(Boolean).join('\n');

    return el('div', { className: 'ym-container' }, [
      el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('div', null, [
            el('div', { className: 'ym-row', style: 'margin-bottom:4px' }, [
              badge(proj.track || 'research'),
              badge(st.label, st.tone),
              badge(proj.privacy === 'dual' ? '双仓隔离' : '纯私有'),
              el('span', { className: 'ym-mono ym-muted', textContent: proj.id }),
            ]),
            g.ymRichBlock('h2', proj.title || proj.id, 'ym-h2'),
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn' + (isEditing ? ' ym-btn-primary' : ''),
              onClick: () => {
                if (isEditing) {
                  STATE.projEditId = null;
                  STATE.projEditDraft = null;
                } else {
                  STATE.projEditId = proj.id;
                  STATE.projEditDraft = {
                    projectStatus: proj.projectStatus || 'active',
                    track: proj.track || 'research',
                    origProjectStatus: proj.projectStatus || 'active',
                    origTrack: proj.track || 'research',
                    currentStage: proj.currentStage || '',
                    openQuestionsText: focusList.join('\n'),
                  };
                }
                triggerRender();
              },
            }, [icon('edit', 12), isEditing ? '收起编辑' : '编辑名片']),
            (() => {
              const projAttachId = 'project-handoff:' + proj.id;
              const projAttachMode = getConversationAttachMode();
              const projAttached = isContextAttached(projAttachId);
              return el('button', {
                type: 'button',
                className: 'ym-btn ym-btn-primary',
                title: projAttachMode === 'copy'
                  ? '当前为全局视图（无关联对话），点击复制项目交接卡'
                  : (projAttached ? '已附加到下一条消息上下文，点击移除' : '将项目交接卡附加到当前对话'),
                onClick: () => attachContextItem({
                  id: projAttachId,
                  label: '项目名片 · ' + (proj.title || proj.id),
                  description: proj.currentStage || proj.purpose || '',
                  text: handoffText,
                }),
              }, [
                icon(projAttachMode === 'copy' ? 'copy' : 'attach', 12),
                projAttachMode === 'copy' ? '复制交接卡' : (projAttached ? '已附加 ✓' : '附加到对话'),
              ]);
            })(),
            el('button', { type: 'button', className: 'ym-btn', onClick: () => g.ymOpenInspector && g.ymOpenInspector(proj.id, proj.version) }, '标本详情'),
          ]),
        ]),
        proj.purpose ? g.ymRichBlock('p', proj.purpose, 'ym-muted') : null,
        isEditing ? el('div', { className: 'ym-subcard', style: 'display:flex;flex-direction:column;gap:8px' }, [
          el('div', { className: 'ym-grid-2' }, [
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '项目状态' }),
              el('select', { className: 'ym-sel', value: draft.projectStatus, onChange: (e) => { draft.projectStatus = e.target.value; } }, [
                el('option', { value: 'active', textContent: '进行中 (active)' }),
                el('option', { value: 'parked', textContent: '暂缓·免催办 (parked)' }),
                el('option', { value: 'planned', textContent: '规划·拟立项 (planned)' }),
                el('option', { value: 'done', textContent: '已完成 (done)' }),
              ]),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '所属轨道' }),
              el('select', { className: 'ym-sel', value: draft.track, onChange: (e) => { draft.track = e.target.value; } }, [
                el('option', { value: 'research', textContent: '科研 (research)' }),
                el('option', { value: 'tool', textContent: '工具 (tool)' }),
                el('option', { value: 'teaching', textContent: '教学 (teaching)' }),
                el('option', { value: 'investing', textContent: '投资 (investing)' }),
                el('option', { value: 'life', textContent: '生活 (life)' }),
              ]),
            ]),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '当前基线 / 态势' }),
            el('textarea', { className: 'ym-ta', style: 'min-height:48px', value: draft.currentStage, placeholder: '概括当前已立住的成果与整体水位（非单向阶段）', onInput: (e) => { draft.currentStage = e.target.value; } }),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '活跃焦点 / 待决问题（每行一条，支持并行与螺旋回访）' }),
            el('textarea', { className: 'ym-ta', style: 'min-height:78px', value: draft.openQuestionsText, placeholder: '每行一条当前正在打磨或待决的议题…', onInput: (e) => { draft.openQuestionsText = e.target.value; } }),
          ]),
          el('div', { className: 'ym-muted', style: 'font-size:10.5px', textContent: '仅刷新基线与活跃焦点不会额外锁死整卡保护；已否决路线或长期边界请归入正文/决策节点。' }),
          el('div', { className: 'ym-row', style: 'justify-content:flex-end' }, [
            el('button', { type: 'button', className: 'ym-btn', onClick: () => { STATE.projEditId = null; STATE.projEditDraft = null; triggerRender(); } }, '取消'),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary',
              onClick: async () => {
                try {
                  const openQuestions = parseFocusLines(draft.openQuestionsText);
                  const onlyDynamicChanged = draft.projectStatus === draft.origProjectStatus && draft.track === draft.origTrack;
                  await callTool('memory_remember', {
                    action: 'update',
                    id: proj.id,
                    expectedVersion: proj.version,
                    projectStatus: draft.projectStatus,
                    track: draft.track,
                    currentStage: draft.currentStage.trim(),
                    openQuestions,
                    nextStep: '',
                    preserveProtection: onlyDynamicChanged,
                  });
                  STATE.projEditId = null;
                  STATE.projEditDraft = null;
                  showToast('已更新项目名片并留不可变快照');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) {
                  showToast('保存失败：' + err.message);
                }
              },
            }, '保存名片'),
          ]),
        ]) : el('div', { className: 'ym-grid-2' }, [
          el('div', { className: 'ym-subcard' }, [
            el('div', { className: 'ym-muted', style: 'font-size:10.5px', textContent: '当前基线 / 态势' }),
            g.ymRichBlock('div', proj.currentStage || '—'),
          ]),
          el('div', { className: 'ym-subcard' }, [
            el('div', { className: 'ym-muted', style: 'font-size:10.5px', textContent: '活跃焦点 / 待决问题' + (focusList.length > 1 ? ' (' + focusList.length + ')' : isLegacyFocus ? ' · 兼容旧字段' : '') }),
            focusList.length > 0
              ? el('ul', { className: 'ym-focus-list' }, focusList.map((item) => g.ymRichBlock('li', item)))
              : el('div', { className: 'ym-muted', textContent: '—' }),
          ]),
        ]),
        linkedKnowledge.length > 0 ? el('div', { className: 'ym-row', style: 'padding-top:4px;border-top:1px solid var(--ym-card-border)' }, [
          el('span', { className: 'ym-muted', style: 'font-size:11px', textContent: '关联纯知识：' }),
          ...linkedKnowledge.map((kn) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: () => g.ymOpenInspector && g.ymOpenInspector(kn.id, kn.version),
          }, [knowledgeKindLabel(kn.knowledgeKind) + ' · ' + (kn.title || kn.id).slice(0, 22)])),
        ]) : null,
      ]),
      el('div', { className: 'ym-tabs' }, [
        el('button', { type: 'button', className: 'ym-tab' + (STATE.projTab === 'timeline' ? ' is-active' : ''), onClick: () => { STATE.projTab = 'timeline'; triggerRender(); } }, '发展时间轴 (' + allNodes.length + ')'),
        el('button', { type: 'button', className: 'ym-tab' + (STATE.projTab === 'handoff' ? ' is-active' : ''), onClick: () => { STATE.projTab = 'handoff'; triggerRender(); } }, 'AI 秒接续摘要'),
      ]),
      STATE.projTab === 'handoff'
        ? el('section', { className: 'ym-card' }, [
            el('pre', { className: 'ym-code-block', style: 'white-space:pre-wrap', textContent: handoffText }),
          ])
        : el('div', { style: 'display:flex;flex-direction:column;gap:10px' }, [
            el('div', { className: 'ym-card ym-between', style: 'padding:9px 12px;flex-direction:row' }, [
              el('div', { className: 'ym-row' }, modules.map((m) => el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.moduleFilter === m ? ' ym-btn-primary' : ''),
                onClick: () => { STATE.moduleFilter = m; triggerRender(); }, textContent: m,
              }))),
              el('div', { className: 'ym-row' }, [
                el('label', { className: 'ym-row', style: 'font-size:11px;cursor:pointer' }, [
                  el('input', { type: 'checkbox', checked: STATE.showSuperseded, onChange: (e) => { STATE.showSuperseded = e.target.checked; triggerRender(); } }),
                  '显示已演进旧节点',
                ]),
                el('button', {
                  type: 'button', className: 'ym-btn ym-btn-sm',
                  onClick: () => { STATE.sortOrder = STATE.sortOrder === 'desc' ? 'asc' : 'desc'; triggerRender(); },
                  textContent: STATE.sortOrder === 'desc' ? '最新优先 ↓' : '时间正序 ↑',
                }),
              ]),
            ]),
            el('div', { className: 'ym-timeline' }, nodes.map((n) => el('article', {
              className: 'ym-card is-clickable ym-tl-node' + (n.historical ? ' is-sup' : ''),
              onClick: () => g.ymOpenInspector && g.ymOpenInspector(n.id, n.version),
            }, [
              el('span', { className: 'ym-tl-dot' }),
              el('div', { className: 'ym-between' }, [
                el('div', { className: 'ym-row' }, [
                  el('span', { className: 'ym-mono', style: 'font-weight:600;font-size:11.5px', textContent: n.eventAt || n.displayDate || '' }),
                  n.timelineModule ? badge(n.timelineModule) : null,
                  n.historical ? badge('已演进·历史', 'warn') : badge(n.verification === 'verified' ? '已验证' : '当前有效', 'ok'),
                ]),
                el('span', { className: 'ym-muted', style: 'color:var(--ym-link)', textContent: '标本详情 →' }),
              ]),
              g.ymRichBlock('div', n.title || n.id, 'ym-h3' + (n.historical ? ' ym-strike' : '')),
              n.purpose ? g.ymRichBlock('div', n.purpose, 'ym-muted') : null,
            ]))),
          ]),
    ]);
  }

  async function loadGraph(opts) {
    try {
      const payload = Object.assign({ includeContextTypes: true, limit: 120 }, opts || {});
      const res = await callTool('ym_dashboard_graph', payload);
      STATE.graphData = (res && res._meta && res._meta.graph) || (res && res.graph) || null;
      triggerRender();
    } catch (err) {
      showToast('图谱加载失败：' + err.message);
    }
  }
  g.ymLoadGraph = loadGraph;

  function graphZoneColor(zone, cogKind) {
    if (cogKind === 'core' || zone === 'self') return 'var(--ym-primary)';
    if (cogKind === 'project' || zone === 'project') return 'var(--ym-success)';
    if (zone === 'idea') return 'var(--ym-link)';
    if (zone === 'craft') return 'var(--ym-warning)';
    return 'var(--ym-c2)';
  }

  function graphZoneLabel(zone, cogKind) {
    if (cogKind === 'core') return '核心';
    if (cogKind === 'domain') return '领域';
    if (cogKind === 'project') return '项目';
    return { self: '我', project: '项目', knowledge: '知识', idea: '灵感', craft: '准则' }[zone] || '知识';
  }

  function shortLabel(text, maxLen) {
    const s = String(text || '');
    return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
  }

  function fitSvgLabel(text, maxPx, fontSize) {
    const s = String(text || '');
    if (!s || maxPx <= 0) return '';
    const charWidth = (ch) => {
      const code = ch.charCodeAt(0);
      if (code > 0x2e7f) return fontSize * 0.96;
      if (/[A-ZMW@#%&]/.test(ch)) return fontSize * 0.62;
      return fontSize * 0.54;
    };
    let width = 0;
    for (let i = 0; i < s.length; i++) {
      const cw = charWidth(s[i]);
      if (width + cw > maxPx) {
        let cut = i;
        while (cut > 0 && width + fontSize * 0.82 > maxPx) {
          cut--;
          width -= charWidth(s[cut]);
        }
        return s.slice(0, Math.max(1, cut)) + '…';
      }
      width += cw;
    }
    return s;
  }

  function bezierPath(x1, y1, x2, y2) {
    const dx = Math.abs(x2 - x1);
    const bend = Math.max(46, Math.min(130, dx * 0.45));
    const cx1 = x1 <= x2 ? x1 + bend : x1 - bend;
    const cx2 = x1 <= x2 ? x2 - bend : x2 + bend;
    return 'M ' + x1 + ' ' + y1 + ' C ' + cx1 + ' ' + y1 + ', ' + cx2 + ' ' + y2 + ', ' + x2 + ' ' + y2;
  }

  function createPillNode(n, cx, cy, w, h, strokeColor, subText, onClick, isEmph) {
    const grp = svgEl('g', { className: 'ym-graph-node', 'data-id': n.id });
    const fullTitle = (n.title || n.id) + (subText ? '\n' + subText : '');
    grp.appendChild(svgEl('title', {}, fullTitle));
    grp.appendChild(svgEl('rect', {
      x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: isEmph ? 10 : 8,
      fill: 'var(--ym-card)', stroke: strokeColor, 'stroke-width': isEmph ? 2.4 : 1.5,
    }));
    grp.appendChild(svgEl('rect', {
      x: cx - w / 2, y: cy - h / 2 + 5, width: 4.5, height: h - 10, rx: 2, fill: strokeColor,
    }));
    const titleSize = isEmph ? 13.5 : 12.5;
    const labelY = subText ? cy - 4 : cy + 5;
    grp.appendChild(svgEl('text', {
      x: cx - w / 2 + 14, y: labelY, 'font-size': titleSize,
      'font-weight': isEmph ? '600' : '500', fill: 'var(--ym-fg)',
    }, fitSvgLabel(n.title || n.id, w - 26, titleSize)));
    if (subText) {
      grp.appendChild(svgEl('text', {
        x: cx - w / 2 + 14, y: cy + 14, 'font-size': 11, fill: 'var(--ym-muted)',
      }, fitSvgLabel(subText, w - 24, 11)));
    }
    grp.addEventListener('click', onClick);
    return grp;
  }

  function wireHover(svg, nodeEls, edgeEls, statusTextEl, baseStatusText, nodeMap, relList) {
    const adjByNode = new Map();
    const reasonsByNode = new Map();
    for (const e of relList) {
      if (!adjByNode.has(e.from)) adjByNode.set(e.from, new Set());
      if (!adjByNode.has(e.to)) adjByNode.set(e.to, new Set());
      adjByNode.get(e.from).add(e.to);
      adjByNode.get(e.to).add(e.from);
      if (e.reason && e.reason !== 'membership' && e.reason !== '5+1 backbone') {
        if (!reasonsByNode.has(e.from)) reasonsByNode.set(e.from, e.reason);
        if (!reasonsByNode.has(e.to)) reasonsByNode.set(e.to, e.reason);
      }
    }
    const clearHover = () => {
      svg.classList.remove('has-hover');
      for (const elNode of nodeEls) elNode.classList.remove('is-hi');
      for (const elEdge of edgeEls) elEdge.classList.remove('is-hi');
      statusTextEl.textContent = baseStatusText;
    };
    for (const elNode of nodeEls) {
      const id = elNode.getAttribute('data-id');
      elNode.addEventListener('mouseenter', () => {
        const nbrs = adjByNode.get(id) || new Set();
        svg.classList.add('has-hover');
        for (const other of nodeEls) {
          const oid = other.getAttribute('data-id');
          other.classList.toggle('is-hi', oid === id || nbrs.has(oid));
        }
        for (const elEdge of edgeEls) {
          const ef = elEdge.getAttribute('data-from');
          const et = elEdge.getAttribute('data-to');
          elEdge.classList.toggle('is-hi', ef === id || et === id);
        }
        const meta = nodeMap.get(id);
        const r = reasonsByNode.get(id);
        if (meta) {
          statusTextEl.textContent = '[' + graphZoneLabel(meta.zone, meta.cognitionKind) + '] '
            + (meta.title || meta.id) + ' · 度数 ' + (meta.degree || 0)
            + (r ? ' · 关联：' + shortLabel(r, 48) : '');
        }
      });
      elNode.addEventListener('mouseleave', clearHover);
    }
  }

  function renderKnowledge() {
    const knList = activeMemories().filter((m) => m.zone === 'knowledge' && m.form === 'memory');
    const domainGroups = getKnowledgeDomainGroups(knList);
    const domainTitleMap = getDomainTitleMap();
    const domIdSet = new Set(domainTitleMap.keys());

    if (STATE.knTab !== 'graph' && STATE.knTab !== 'all' && !domainGroups.some((grp) => grp.id === STATE.knTab)) {
      STATE.knTab = 'all';
    }

    const subBar = el('div', { className: 'ym-tabs' }, [
      el('button', {
        type: 'button',
        className: 'ym-tab' + (STATE.knTab === 'all' ? ' is-active' : ''),
        onClick: () => { STATE.knTab = 'all'; STATE.knKind = 'all'; triggerRender(); },
        textContent: '全部知识 (' + knList.length + ')',
      }),
      ...domainGroups.map((grp) => el('button', {
        type: 'button',
        className: 'ym-tab' + (STATE.knTab === grp.id ? ' is-active' : ''),
        onClick: () => { STATE.knTab = grp.id; STATE.knKind = 'all'; triggerRender(); },
        textContent: grp.title + ' (' + grp.items.length + ')',
      })),
      el('button', {
        type: 'button',
        className: 'ym-tab' + (STATE.knTab === 'graph' ? ' is-active' : ''),
        onClick: () => {
          STATE.knTab = 'graph';
          if (STATE.graphMode === 'focus' && STATE.graphCenterId) {
            loadGraph({ centerId: STATE.graphCenterId, depth: 1 });
          } else {
            loadGraph({ limit: 120 });
          }
          triggerRender();
        },
        textContent: '5+1 知识网络图 (SVG)',
      }),
    ]);

    if (STATE.knTab === 'graph') {
      const gData = STATE.graphData;
      const mode = STATE.graphMode || 'overview';
      const relFilter = STATE.graphRelFilter || 'all';
      const queryLower = String(STATE.graphQuery || '').trim().toLowerCase();

      const focusBack = () => {
        STATE.graphMode = 'overview';
        STATE.graphCenterId = '';
        loadGraph({ limit: 120 });
      };
      const focusNode = (id) => {
        STATE.graphMode = 'focus';
        STATE.graphCenterId = id;
        loadGraph({ centerId: id, depth: 1, limit: 120 });
      };

      const gNodesRaw = (gData && Array.isArray(gData.nodes)) ? gData.nodes : [];
      const gEdgesRaw = (gData && Array.isArray(gData.edges)) ? gData.edges : [];
      const nodeMap = new Map(gNodesRaw.map((n) => [n.id, n]));
      const filteredEdges = gEdgesRaw.filter((e) => {
        if (relFilter === 'semantic') return e.type !== 'belongs_to';
        if (relFilter === 'contradicts') return e.type === 'contradicts';
        return true;
      });
      const matchingNodes = queryLower
        ? gNodesRaw.filter((n) => ((n.id || '') + ' ' + (n.title || '') + ' ' + (n.zone || '')).toLowerCase().includes(queryLower)).slice(0, 10)
        : [];

      const controlBar = el('div', { className: 'ym-row', style: 'justify-content:space-between;gap:8px;flex-wrap:wrap' }, [
        el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap' }, [
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (mode === 'overview' ? ' ym-btn-primary' : ''),
            onClick: focusBack, textContent: '全局 5+1 骨架',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (mode === 'knowledge' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.graphMode = 'knowledge'; STATE.graphCenterId = ''; loadGraph({ limit: 120 }); },
            textContent: '纯知识语义图',
          }),
          mode === 'focus' ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', onClick: focusBack, textContent: '← 返回骨架',
          }) : null,
          mode === 'focus' && STATE.graphCenterId && nodeMap.has(STATE.graphCenterId) ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
            onClick: () => {
              const cn = nodeMap.get(STATE.graphCenterId);
              if (g.ymOpenInspector && cn) g.ymOpenInspector(cn.id, cn.version);
            },
            textContent: '打开标本详情',
          }) : null,
        ]),
        el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap' }, [
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (relFilter === 'all' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.graphRelFilter = 'all'; triggerRender(); }, textContent: '全部关系',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (relFilter === 'semantic' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.graphRelFilter = 'semantic'; triggerRender(); }, textContent: '仅语义关联',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (relFilter === 'contradicts' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.graphRelFilter = 'contradicts'; triggerRender(); }, textContent: '冲突',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', title: '缩小',
            onClick: () => {
              const cur = STATE.graphZoom === 'fit' ? 1 : (Number(STATE.graphZoom) || 1);
              STATE.graphZoom = Math.max(0.7, Math.round((cur - 0.15) * 100) / 100);
              triggerRender();
            },
            textContent: '−',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', title: '重置为 100%',
            onClick: () => { STATE.graphZoom = 1; triggerRender(); },
            textContent: STATE.graphZoom === 'fit' ? '适配' : Math.round((Number(STATE.graphZoom) || 1) * 100) + '%',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', title: '放大',
            onClick: () => {
              const cur = STATE.graphZoom === 'fit' ? 1 : (Number(STATE.graphZoom) || 1);
              STATE.graphZoom = Math.min(1.8, Math.round((cur + 0.15) * 100) / 100);
              triggerRender();
            },
            textContent: '+',
          }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.graphZoom === 'fit' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.graphZoom = STATE.graphZoom === 'fit' ? 1 : 'fit'; triggerRender(); },
            textContent: '适配宽度',
          }),
          el('input', {
            type: 'search', className: 'ym-inp ym-graph-search', value: STATE.graphQuery || '',
            placeholder: '搜节点聚焦…',
            onInput: (e) => { STATE.graphQuery = e.target.value; triggerRender(); },
          }),
        ]),
      ]);

      const searchChipRow = matchingNodes.length > 0 ? el('div', { className: 'ym-row', style: 'gap:5px;flex-wrap:wrap' }, [
        el('span', { className: 'ym-muted', style: 'font-size:11px', textContent: '快速聚焦：' }),
        ...matchingNodes.map((mn) => el('button', {
          type: 'button', className: 'ym-btn ym-btn-sm',
          onClick: () => {
            if (mn.form === 'cognition') focusNode(mn.id);
            else if (g.ymOpenInspector) g.ymOpenInspector(mn.id, mn.version);
          },
          textContent: graphZoneLabel(mn.zone, mn.cognitionKind) + ' · ' + shortLabel(mn.title || mn.id, 18),
        })),
      ]) : null;

      let svgW = 1120;
      const statusTextEl = el('span', { textContent: '加载图谱中…' });
      let svg = svgEl('svg', { viewBox: '0 0 ' + svgW + ' 520', className: 'ym-graph-svg', role: 'img', 'aria-label': '5+1 知识网络图' });

      if (gData && gNodesRaw.length > 0) {
        const edgeLayer = svgEl('g', {});
        const nodeLayer = svgEl('g', {});
        const renderedNodeEls = [];
        const renderedEdgeEls = [];
        const renderedEdgesData = [];
        const pos = new Map();

        const drawEdge = (e, x1, y1, x2, y2, isBackbone, labelText) => {
          const isAlert = e.type === 'contradicts';
          const p = svgEl('path', {
            className: 'ym-graph-edge',
            'data-from': e.from,
            'data-to': e.to,
            d: bezierPath(x1, y1, x2, y2),
            stroke: isAlert ? 'var(--ym-error)' : (isBackbone ? 'var(--ym-border)' : 'var(--ym-c2)'),
            'stroke-width': isAlert ? 2.2 : (isBackbone ? 1.1 : 1.6),
            'stroke-dasharray': isAlert ? '4 3' : '',
            opacity: isBackbone ? 0.55 : 0.85,
          });
          edgeLayer.appendChild(p);
          renderedEdgeEls.push(p);
          renderedEdgesData.push(e);
          if (labelText) {
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2 - 4;
            edgeLayer.appendChild(svgEl('text', {
              x: mx, y: my, 'text-anchor': 'middle', 'font-size': 10.5, fill: 'var(--ym-muted)',
            }, labelText));
          }
        };

        const addNode = (n, x, y, w, h, subText, isEmph, clickFn) => {
          const sc = graphZoneColor(n.zone, n.cognitionKind);
          const grp = createPillNode(n, x, y, w, h, sc, subText, clickFn, isEmph);
          nodeLayer.appendChild(grp);
          renderedNodeEls.push(grp);
          pos.set(n.id, { x, y, w, h });
        };

        let viewH = 520;
        let baseStatus = '';

        if (mode === 'overview') {
          const domains = gNodesRaw.filter((n) => n.form === 'cognition' && n.cognitionKind === 'domain').sort((a, b) => a.id.localeCompare(b.id));
          const selfNodes = gNodesRaw.filter((n) => n.zone === 'self' && n.cognitionKind !== 'core').slice(0, 4);
          const leftList = domains.concat(selfNodes);
          const coreNode = gNodesRaw.find((n) => n.cognitionKind === 'core') || null;
          const projects = gNodesRaw.filter((n) => n.form === 'cognition' && n.cognitionKind === 'project').sort((a, b) => (b.childrenCount || 0) - (a.childrenCount || 0) || a.id.localeCompare(b.id));
          const bridges = gNodesRaw
            .filter((n) => n.zone === 'knowledge' && n.form === 'memory')
            .sort((a, b) => (b.degree || 0) - (a.degree || 0) || a.id.localeCompare(b.id))
            .slice(0, 6);
          const centerCount = (coreNode ? 1 : 0) + bridges.length;
          const maxRows = Math.max(leftList.length, centerCount, projects.length, 3);
          svgW = 1120;
          viewH = Math.max(520, maxRows * 74 + 100);

          svg = svgEl('svg', { viewBox: '0 0 ' + svgW + ' ' + viewH, className: 'ym-graph-svg', role: 'img', 'aria-label': '全局 5+1 骨架图' });
          svg.appendChild(svgEl('text', { x: 190, y: 28, 'text-anchor': 'middle', 'font-size': 12.5, fill: 'var(--ym-muted)', 'font-weight': '600' }, '知识领域与我'));
          svg.appendChild(svgEl('text', { x: 560, y: 28, 'text-anchor': 'middle', 'font-size': 12.5, fill: 'var(--ym-muted)', 'font-weight': '600' }, '核心入口与高频桥接知识'));
          svg.appendChild(svgEl('text', { x: 930, y: 28, 'text-anchor': 'middle', 'font-size': 12.5, fill: 'var(--ym-muted)', 'font-weight': '600' }, '项目节点（点击下钻）'));

          const placeCol = (list, colX, w, h, startY) => {
            const avail = viewH - startY - 34;
            const step = list.length > 1 ? Math.max(64, Math.min(88, avail / list.length)) : 0;
            const offsetY = startY + (list.length > 1 ? (avail - step * (list.length - 1)) / 2 : avail / 2);
            return list.map((item, i) => ({ item, x: colX, y: offsetY + i * step, w, h }));
          };

          for (const pl of placeCol(leftList, 190, 296, 54, 54)) {
            const sub = pl.item.cognitionKind === 'domain' ? ('领域 · ' + (pl.item.childrenCount || 0) + ' 条 · 点击下钻') : ('我 · ' + (pl.item.degree || 0) + ' 关联');
            addNode(pl.item, pl.x, pl.y, pl.w, pl.h, sub, pl.item.cognitionKind === 'domain', () => {
              if (pl.item.form === 'cognition') focusNode(pl.item.id);
              else if (g.ymOpenInspector) g.ymOpenInspector(pl.item.id, pl.item.version);
            });
          }
          if (coreNode) {
            addNode(coreNode, 560, 84, 296, 60, '核心认知 · ' + (coreNode.degree || 0) + ' 条骨架连边', true, () => focusNode(coreNode.id));
          }
          const bridgeStartY = coreNode ? 156 : 58;
          for (const pl of placeCol(bridges, 560, 296, 50, bridgeStartY)) {
            addNode(pl.item, pl.x, pl.y, pl.w, pl.h, knowledgeKindLabel(pl.item.knowledgeKind) + ' · 度数 ' + (pl.item.degree || 0), false, () => g.ymOpenInspector && g.ymOpenInspector(pl.item.id, pl.item.version));
          }
          for (const pl of placeCol(projects, 930, 296, 54, 54)) {
            addNode(pl.item, pl.x, pl.y, pl.w, pl.h, '项目 · ' + (pl.item.childrenCount || 0) + ' 节点 · 点击下钻', true, () => focusNode(pl.item.id));
          }

          for (const e of filteredEdges) {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) continue;
            const ax = a.x < b.x ? a.x + a.w / 2 : (a.x > b.x ? a.x - a.w / 2 : a.x);
            const bx = a.x < b.x ? b.x - b.w / 2 : (a.x > b.x ? b.x + b.w / 2 : b.x);
            drawEdge(e, ax, a.y, bx, b.y, e.type === 'belongs_to', '');
          }
          if (relFilter !== 'contradicts' && Array.isArray(gData.topicLinks)) {
            for (const tl of gData.topicLinks.slice(0, 12)) {
              const a = pos.get(tl.from);
              const b = pos.get(tl.to);
              if (!a || !b) continue;
              const synEdge = { from: tl.from, to: tl.to, type: tl.contradictsCount > 0 ? 'contradicts' : 'related_to', reason: '跨项目语义关联 ' + tl.count + ' 条' };
              drawEdge(synEdge, a.x - a.w / 2, a.y, b.x - b.w / 2, b.y, false, tl.count + '×');
            }
          }
          baseStatus = '全局 5+1 骨架：显示 ' + renderedNodeEls.length + ' / ' + gNodesRaw.length + ' 节点，' + renderedEdgeEls.length + ' 条连边（悬停高亮，点击领域/项目下钻）';
        } else if (mode === 'knowledge') {
          const domains = gNodesRaw.filter((n) => n.form === 'cognition' && n.cognitionKind === 'domain').sort((a, b) => a.id.localeCompare(b.id));
          const allKn = gNodesRaw.filter((n) => n.zone === 'knowledge' && n.form === 'memory').sort((a, b) => (b.degree || 0) - (a.degree || 0) || a.id.localeCompare(b.id));
          const lanes = domains.map((d) => ({ header: d, items: [] }));
          const laneMap = new Map(lanes.map((l) => [l.header.id, l]));
          const unassignedLane = { header: null, items: [] };
          for (const k of allKn) {
            const dId = (k.memberships || []).find((mid) => laneMap.has(mid));
            if (dId) laneMap.get(dId).items.push(k);
            else unassignedLane.items.push(k);
          }
          if (unassignedLane.items.length > 0) lanes.push(unassignedLane);
          const laneCount = Math.max(1, lanes.length);
          const colW = Math.max(304, Math.floor((1120 - 48) / laneCount));
          svgW = Math.max(1120, laneCount * colW + 48);
          const nodeW = Math.max(256, Math.min(316, colW - 26));
          const maxLaneLen = Math.max(1, ...lanes.map((l) => l.items.length));
          viewH = Math.max(520, maxLaneLen * 60 + 132);

          svg = svgEl('svg', { viewBox: '0 0 ' + svgW + ' ' + viewH, className: 'ym-graph-svg', role: 'img', 'aria-label': '纯知识语义图' });
          lanes.forEach((lane, li) => {
            const cx = 24 + colW * li + colW / 2;
            if (lane.header) {
              addNode(lane.header, cx, 50, nodeW, 52, '领域 · ' + lane.items.length + ' 条知识', true, () => focusNode(lane.header.id));
            } else {
              svg.appendChild(svgEl('text', { x: cx, y: 54, 'text-anchor': 'middle', 'font-size': 12.5, fill: 'var(--ym-muted)', 'font-weight': '600' }, '未归域知识 (' + lane.items.length + ')'));
            }
            lane.items.forEach((kn, ki) => {
              const ky = 116 + ki * 58;
              addNode(kn, cx, ky, nodeW, 48, knowledgeKindLabel(kn.knowledgeKind) + ' · ' + (kn.degree || 0) + ' 关联', false, () => g.ymOpenInspector && g.ymOpenInspector(kn.id, kn.version));
            });
          });

          for (const e of filteredEdges) {
            if (e.type === 'belongs_to' && relFilter === 'all') continue;
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) continue;
            const ax = a.x < b.x ? a.x + a.w / 2 : (a.x > b.x ? a.x - a.w / 2 : a.x + a.w / 2);
            const bx = a.x < b.x ? b.x - b.w / 2 : (a.x > b.x ? b.x + b.w / 2 : b.x + b.w / 2);
            drawEdge(e, ax, a.y, bx, b.y, e.type === 'belongs_to', '');
          }
          baseStatus = '纯知识语义图：' + allKn.length + ' 条知识跨 ' + domains.length + ' 个领域，' + renderedEdgeEls.length + ' 条语义边（点击节点打开详情）';
        } else {
          // focus mode: centered target + two wings
          const centerNode = nodeMap.get(STATE.graphCenterId) || gNodesRaw[0];
          const neighborIds = new Set();
          for (const e of filteredEdges) {
            if (e.from === centerNode.id) neighborIds.add(e.to);
            if (e.to === centerNode.id) neighborIds.add(e.from);
          }
          const neighbors = [...neighborIds]
            .map((id) => nodeMap.get(id))
            .filter(Boolean)
            .sort((a, b) => (a.zone || '').localeCompare(b.zone || '') || (b.degree || 0) - (a.degree || 0) || a.id.localeCompare(b.id));
          const leftNbrs = neighbors.filter((_, i) => i % 2 === 0);
          const rightNbrs = neighbors.filter((_, i) => i % 2 === 1);
          const maxWing = Math.max(leftNbrs.length, rightNbrs.length, 2);
          svgW = 1120;
          viewH = Math.max(520, maxWing * 60 + 108);

          svg = svgEl('svg', { viewBox: '0 0 ' + svgW + ' ' + viewH, className: 'ym-graph-svg', role: 'img', 'aria-label': '局部子图聚焦' });
          addNode(centerNode, 560, viewH / 2, 296, 64, graphZoneLabel(centerNode.zone, centerNode.cognitionKind) + ' · ' + neighbors.length + ' 个直连邻居', true, () => g.ymOpenInspector && g.ymOpenInspector(centerNode.id, centerNode.version));

          const placeWing = (list, colX) => {
            const avail = viewH - 68;
            const step = list.length > 1 ? Math.max(54, Math.min(72, avail / list.length)) : 0;
            const startY = 34 + (list.length > 1 ? (avail - step * (list.length - 1)) / 2 : avail / 2);
            list.forEach((n, i) => {
              const sub = graphZoneLabel(n.zone, n.cognitionKind) + (n.timelineModule ? ' · ' + n.timelineModule : (n.knowledgeKind ? ' · ' + knowledgeKindLabel(n.knowledgeKind) : ''));
              addNode(n, colX, startY + i * step, 304, 48, sub, n.form === 'cognition', () => {
                if (n.form === 'cognition') focusNode(n.id);
                else if (g.ymOpenInspector) g.ymOpenInspector(n.id, n.version);
              });
            });
          };
          placeWing(leftNbrs, 192);
          placeWing(rightNbrs, 928);

          for (const e of filteredEdges) {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) continue;
            const ax = a.x < b.x ? a.x + a.w / 2 : (a.x > b.x ? a.x - a.w / 2 : a.x);
            const bx = a.x < b.x ? b.x - b.w / 2 : (a.x > b.x ? b.x + b.w / 2 : b.x);
            drawEdge(e, ax, a.y, bx, b.y, e.type === 'belongs_to', '');
          }
          baseStatus = '聚焦「' + shortLabel(centerNode.title || centerNode.id, 24) + '」：' + neighbors.length + ' 个邻居，' + renderedEdgeEls.length + ' 条边';
        }

        svg.appendChild(edgeLayer);
        svg.appendChild(nodeLayer);
        statusTextEl.textContent = baseStatus;
        wireHover(svg, renderedNodeEls, renderedEdgeEls, statusTextEl, baseStatus, nodeMap, renderedEdgesData);
      }

      const z = STATE.graphZoom === 'fit' ? 'fit' : (Number(STATE.graphZoom) || 1);
      if (z === 'fit') {
        svg.setAttribute('style', 'width:100%;min-width:0;height:auto');
      } else if (z === 1) {
        svg.setAttribute('style', 'width:100%;min-width:' + svgW + 'px;height:auto');
      } else {
        const pxW = Math.round(svgW * z);
        svg.setAttribute('style', 'width:' + pxW + 'px;min-width:' + pxW + 'px;height:auto');
      }

      return el('div', { className: 'ym-container is-graph-wide' }, [
        subBar,
        el('section', { className: 'ym-card ym-graph-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h2', { className: 'ym-h2', textContent: '5+1 知识网络关系图' }),
            el('div', { className: 'ym-row' }, [
              badge('我/核心', 'primary'),
              badge('项目', 'ok'),
              badge('知识/领域', 'info'),
              badge('准则', 'warn'),
              badge('红虚线 = 冲突', 'bad'),
            ]),
          ]),
          controlBar,
          searchChipRow,
          el('div', { className: 'ym-graph-wrap' }, [
            el('div', { className: 'ym-graph-canvas' }, svg),
            el('div', { className: 'ym-graph-status' }, [
              statusTextEl,
              el('span', { textContent: '实线 = 语义关联 · 淡线 = 归属骨架' }),
            ]),
          ]),
        ]),
      ]);
    }

    const activeDomain = STATE.knTab === 'all' ? null : (domainGroups.find((grp) => grp.id === STATE.knTab) || null);
    const baseItems = activeDomain ? activeDomain.items : knList;
    const kindCounts = {};
    for (const item of baseItems) {
      const kd = item.knowledgeKind || 'fact';
      kindCounts[kd] = (kindCounts[kd] || 0) + 1;
    }
    const subKinds = KNOWLEDGE_KIND_ORDER.filter((kd) => kindCounts[kd] > 0);
    for (const kd of Object.keys(kindCounts)) {
      if (!subKinds.includes(kd)) subKinds.push(kd);
    }
    if (STATE.knKind !== 'all' && !subKinds.includes(STATE.knKind)) STATE.knKind = 'all';

    const queryRaw = String(STATE.knQuery || '');
    const queryLower = queryRaw.trim().toLowerCase();
    const kindRank = (kd) => {
      const idx = KNOWLEDGE_KIND_ORDER.indexOf(kd || 'fact');
      return idx >= 0 ? idx : 99;
    };
    const filtered = baseItems.filter((k) => {
      if (STATE.knKind !== 'all' && (k.knowledgeKind || 'fact') !== STATE.knKind) return false;
      if (queryLower) {
        const hay = ((k.title || '') + ' ' + (k.id || '') + ' ' + (k.purpose || '') + ' ' + ((k.tags || []).join(' '))).toLowerCase();
        if (!hay.includes(queryLower)) return false;
      }
      return true;
    }).sort((a, b) => kindRank(a.knowledgeKind) - kindRank(b.knowledgeKind) || (a.title || a.id).localeCompare(b.title || b.id));

    const renderKnCard = (k) => {
      const itemDomIds = getItemDomainIds(k, domIdSet);
      return el('article', {
        className: 'ym-card is-clickable',
        onClick: () => g.ymOpenInspector && g.ymOpenInspector(k.id, k.version),
      }, [
        el('div', { className: 'ym-between' }, [
          el('div', { className: 'ym-row', style: 'gap:4px;flex-wrap:wrap' }, [
            badge(knowledgeKindLabel(k.knowledgeKind), 'info'),
            ...itemDomIds.map((did) => el('button', {
              type: 'button',
              className: 'ym-badge',
              style: 'cursor:pointer;border:none;font:inherit',
              title: '切换到该知识分类',
              onClick: (e) => {
                e.stopPropagation();
                STATE.knTab = did;
                STATE.knKind = 'all';
                triggerRender();
              },
              textContent: domainTitleMap.get(did) || did,
            })),
          ]),
          badge(k.verification === 'verified' ? '已验证' : '当前有效', k.verification === 'verified' ? 'ok' : ''),
        ]),
        g.ymRichBlock('div', k.title || k.id, 'ym-h3'),
        k.purpose ? g.ymRichBlock('div', k.purpose, 'ym-muted') : null,
      ]);
    };

    let listBody;
    if (filtered.length === 0) {
      listBody = el('section', { className: 'ym-card' }, el('span', { className: 'ym-muted', textContent: '当前筛选条件下暂无匹配知识条目。' }));
    } else if (STATE.knGroupByKind) {
      const sections = [];
      for (const kd of subKinds) {
        const items = filtered.filter((k) => (k.knowledgeKind || 'fact') === kd);
        if (items.length === 0) continue;
        sections.push(el('section', { style: 'display:flex;flex-direction:column;gap:6px' }, [
          el('div', { className: 'ym-row' }, [
            el('h3', { className: 'ym-h3', textContent: knowledgeKindLabel(kd) }),
            badge(items.length + ' 条', 'info'),
          ]),
          el('div', { className: 'ym-grid-2' }, items.map(renderKnCard)),
        ]));
      }
      listBody = el('div', { style: 'display:flex;flex-direction:column;gap:12px' }, sections);
    } else {
      listBody = el('div', { className: 'ym-grid-2' }, filtered.map(renderKnCard));
    }

    return el('div', { className: 'ym-container' }, [
      subBar,
      el('section', { className: 'ym-card', style: 'padding:11px 14px;gap:8px' }, [
        el('div', { className: 'ym-between', style: 'flex-wrap:wrap;gap:6px' }, [
          el('div', { className: 'ym-row' }, [
            el('h2', { className: 'ym-h2', textContent: activeDomain ? activeDomain.title : '全部知识' }),
            badge(String(filtered.length) + ' / ' + baseItems.length + ' 条', 'primary'),
          ]),
          el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap' }, [
            activeDomain && activeDomain.node ? el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm',
              onClick: () => g.ymOpenInspector && g.ymOpenInspector(activeDomain.node.id, activeDomain.node.version),
              textContent: '领域说明',
            }) : null,
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
              onClick: () => openQuickAdd({
                recordKind: 'knowledge_update',
                domainId: activeDomain && activeDomain.node ? activeDomain.id : ((getDomains()[0] && getDomains()[0].id) || ''),
              }),
            }, [icon('plus', 11), '记知识']),
          ]),
        ]),
        el('p', {
          className: 'ym-muted',
          style: 'margin:0',
          textContent: activeDomain
            ? (activeDomain.purpose || '当前知识分类下的活跃条目')
            : '按知识分类（domain-*）动态组织，支持页内快搜、按性质筛选/分组与多分类双挂。',
        }),
        el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap;align-items:center' }, [
          el('input', {
            id: 'ym-kn-search',
            type: 'search',
            className: 'ym-inp',
            style: 'flex:1;min-width:180px;max-width:340px;height:28px',
            value: queryRaw,
            placeholder: '页内筛选标题、ID、摘要或标签…',
            onInput: (e) => { STATE.knQuery = e.target.value; triggerRender(); },
          }),
          queryRaw ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: () => { STATE.knQuery = ''; triggerRender(); },
            textContent: '清空',
          }) : null,
          el('button', {
            type: 'button',
            className: 'ym-btn ym-btn-sm' + (STATE.knGroupByKind ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.knGroupByKind = !STATE.knGroupByKind; triggerRender(); },
            textContent: STATE.knGroupByKind ? '平铺显示' : '按性质分组',
          }),
        ]),
        subKinds.length > 1 ? el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap' }, [
          el('span', { className: 'ym-muted', style: 'font-size:11px', textContent: '性质：' }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.knKind === 'all' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.knKind = 'all'; triggerRender(); },
            textContent: '全部 (' + baseItems.length + ')',
          }),
          ...subKinds.map((kd) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.knKind === kd ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.knKind = kd; triggerRender(); },
            textContent: knowledgeKindLabel(kd) + ' (' + kindCounts[kd] + ')',
          })),
        ]) : null,
      ]),
      listBody,
    ]);
  }

  function renderIdeas() {
    const all = activeMemories().filter((m) => m.zone === 'idea' || m.memType === 'idea');
    const trackCounts = { all: all.length, research: 0, tool: 0, teaching: 0, investing: 0, life: 0 };
    for (const x of all) {
      const tr = effectiveIdeaTrack(x);
      trackCounts[tr] = (trackCounts[tr] || 0) + 1;
    }
    const list = all.filter((x) => {
      const trOk = STATE.ideaTrackFilter === 'all' || effectiveIdeaTrack(x) === STATE.ideaTrackFilter;
      const stOk = STATE.ideaFilter === 'all' || (x.ideaStatus || 'incubating') === STATE.ideaFilter;
      return trOk && stOk;
    });
    return el('div', { className: 'ym-container' }, [
      el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h2', { className: 'ym-h2', textContent: '④ 灵感与脑暴孵化池' }),
          el('div', { className: 'ym-row' }, [
            badge('免验证 · 零审批直入', 'ok'),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
              onClick: () => openQuickAdd({ recordKind: 'idea', track: STATE.ideaTrackFilter !== 'all' ? STATE.ideaTrackFilter : 'research' }),
            }, [icon('plus', 11), '记灵感']),
          ]),
        ]),
        el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:wrap' }, [
          el('span', { className: 'ym-muted', style: 'font-size:11px', textContent: '分类：' }),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.ideaTrackFilter === 'all' ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.ideaTrackFilter = 'all'; triggerRender(); },
            textContent: '全部 (' + trackCounts.all + ')',
          }),
          ...IDEA_TRACKS.map((tr) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm' + (STATE.ideaTrackFilter === tr ? ' ym-btn-primary' : ''),
            onClick: () => { STATE.ideaTrackFilter = tr; triggerRender(); },
            textContent: trackMeta(tr).label + ' (' + (trackCounts[tr] || 0) + ')',
          })),
        ]),
        el('div', { className: 'ym-tabs' }, [['all', '全部'], ['incubating', '孵化中'], ['promoted', '已转立项'], ['falsified', '已证伪'], ['parked', '暂缓']].map(([k, lbl]) => el('button', {
          type: 'button', className: 'ym-tab' + (STATE.ideaFilter === k ? ' is-active' : ''),
          onClick: () => { STATE.ideaFilter = k; triggerRender(); }, textContent: lbl,
        }))),
      ]),
      list.length === 0 ? el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-muted', textContent: '当前「分类 × 状态」下暂无灵感，点击右上角「+ 记灵感」可直接添加。' }),
      ]) : el('div', { className: 'ym-grid-2' }, list.map((it) => {
        const tr = effectiveIdeaTrack(it);
        const tm = trackMeta(tr);
        const im = ideaMeta(it.ideaStatus || 'incubating');
        const trSel = el('select', {
          className: 'ym-sel',
          style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
          value: tr,
          title: '调整灵感分类',
          onClick: (e) => e.stopPropagation(),
          onChange: async (e) => {
            e.stopPropagation();
            try {
              await callTool('memory_remember', { action: 'update', id: it.id, expectedVersion: it.version, track: e.target.value });
              showToast('已更新灵感分类');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) {
              showToast('更新失败：' + err.message);
            }
          },
        }, IDEA_TRACKS.map((k) => el('option', { value: k, textContent: trackMeta(k).label })));
        const sel = el('select', {
          className: 'ym-sel',
          style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
          value: it.ideaStatus || 'incubating',
          title: '调整灵感状态',
          onClick: (e) => e.stopPropagation(),
          onChange: async (e) => {
            e.stopPropagation();
            try {
              await callTool('memory_remember', { action: 'update', id: it.id, expectedVersion: it.version, ideaStatus: e.target.value });
              showToast('已更新灵感状态');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) {
              showToast('更新失败：' + err.message);
            }
          },
        }, [
          el('option', { value: 'incubating', textContent: '孵化中' }),
          el('option', { value: 'promoted', textContent: '已转立项' }),
          el('option', { value: 'falsified', textContent: '已证伪' }),
          el('option', { value: 'parked', textContent: '暂缓' }),
        ]);
        return el('article', {
          className: 'ym-card is-clickable',
          onClick: () => g.ymOpenInspector && g.ymOpenInspector(it.id, it.version),
        }, [
          el('div', { className: 'ym-between' }, [
            el('div', { className: 'ym-row' }, [
              el('span', { className: 'ym-mono ym-muted', textContent: it.eventAt || it.displayDate || '' }),
              badge(tm.label, tm.tone),
              badge(im.label, im.tone),
            ]),
            el('div', { className: 'ym-row', style: 'gap:4px' }, [trSel, sel]),
          ]),
          g.ymRichBlock('div', it.title || it.id, 'ym-h3'),
          it.purpose ? g.ymRichBlock('div', it.purpose, 'ym-muted') : null,
        ]);
      })),
    ]);
  }

  function renderCraft() {
    const SKILL_TRACK_META = {
      research: { label: '科研与学术', tone: 'primary' },
      tool: { label: '工程与设计', tone: 'info' },
      system: { label: '系统内置', tone: '' },
      general: { label: '通用技能', tone: 'ok' },
    };
    const skillTrackOf = (s) => {
      const k = String(s.track || '').trim().toLowerCase();
      return SKILL_TRACK_META[k] ? k : 'general';
    };
    const skillTrackOrder = ['research', 'tool', 'general', 'system'];
    const all = activeMemories().filter((m) => m.zone === 'craft' || m.form === 'skill');
    const rules = all.filter((c) => c.form !== 'skill');
    const skills = all.filter((c) => c.form === 'skill');
    const skillGroups = skillTrackOrder
      .map((k) => ({ key: k, meta: SKILL_TRACK_META[k], items: skills.filter((s) => skillTrackOf(s) === k) }))
      .filter((grp) => grp.items.length > 0);
    const activeSkillFilter = STATE.skillTrackFilter || 'all';
    const visibleGroups = activeSkillFilter === 'all'
      ? skillGroups
      : skillGroups.filter((grp) => grp.key === activeSkillFilter);

    const renderCard = (c) => {
      const isSkill = c.form === 'skill';
      const stKey = isSkill ? skillTrackOf(c) : null;
      const stMeta = isSkill ? SKILL_TRACK_META[stKey] : null;
      return el('article', {
        className: 'ym-card is-clickable',
        onClick: () => g.ymOpenInspector && g.ymOpenInspector(c.id, c.version),
      }, [
        el('div', { className: 'ym-between' }, [
          el('div', { className: 'ym-row', style: 'gap:4px;flex-wrap:wrap' }, [
            badge(isSkill ? (stMeta.label) : (c.ruleKind === 'role' ? '角色' : '准则手册'), isSkill ? stMeta.tone : 'warn'),
            isSkill && c.skillFileCount ? badge(c.skillFileCount + ' 文件') : null,
            c.userMaintained ? badge('受保护', 'info') : null,
          ]),
          c.sessionInjection ? badge('会话注入', 'ok') : null,
        ]),
        g.ymRichBlock('div', c.title || c.id, 'ym-h3'),
        c.purpose ? g.ymRichBlock('div', c.purpose, 'ym-muted') : null,
      ]);
    };
    return el('div', { className: 'ym-container' }, [
      el('section', { className: 'ym-card' }, [
        el('h2', { className: 'ym-h2', textContent: '⑤ 准则、偏好与 Skill' }),
        el('p', { className: 'ym-muted', textContent: '高敏准则手册与可执行 Skill 分组展示，Skill 按「科研与学术 / 工程与设计 / 系统内置」分类管理。' }),
      ]),
      rules.length > 0 ? el('section', { style: 'display:flex;flex-direction:column;gap:8px' }, [
        el('div', { className: 'ym-row' }, [el('h3', { className: 'ym-h3', textContent: '核心准则手册' }), badge(rules.length + ' 项', 'primary')]),
        el('div', { className: 'ym-grid-2' }, rules.map(renderCard)),
      ]) : null,
      skills.length > 0 ? el('section', { style: 'display:flex;flex-direction:column;gap:10px;margin-top:6px' }, [
        el('div', { className: 'ym-between', style: 'flex-wrap:wrap;gap:6px' }, [
          el('div', { className: 'ym-row' }, [el('h3', { className: 'ym-h3', textContent: '可执行 Skill' }), badge(skills.length + ' 个', 'info')]),
          el('div', { className: 'ym-row', style: 'gap:4px;flex-wrap:wrap' }, [
            el('button', {
              type: 'button',
              className: 'ym-btn ym-btn-sm' + (activeSkillFilter === 'all' ? ' ym-btn-primary' : ''),
              onClick: () => { STATE.skillTrackFilter = 'all'; triggerRender(); },
              textContent: '全部 (' + skills.length + ')',
            }),
            ...skillGroups.map((grp) => el('button', {
              type: 'button',
              className: 'ym-btn ym-btn-sm' + (activeSkillFilter === grp.key ? ' ym-btn-primary' : ''),
              onClick: () => { STATE.skillTrackFilter = grp.key; triggerRender(); },
              textContent: grp.meta.label + ' (' + grp.items.length + ')',
            })),
          ]),
        ]),
        ...visibleGroups.map((grp) => el('div', { style: 'display:flex;flex-direction:column;gap:6px' }, [
          el('div', { className: 'ym-row' }, [
            el('span', { className: 'ym-muted', style: 'font-size:12px;font-weight:600', textContent: grp.meta.label }),
            badge(grp.items.length + ' 个', grp.meta.tone),
          ]),
          el('div', { className: 'ym-grid-2' }, grp.items.map(renderCard)),
        ])),
      ]) : null,
    ]);
  }

  function renderQuickAddModal() {
    if (!STATE.quickAddOpen) return null;
    if (!STATE.quickAddDraft) {
      STATE.quickAddDraft = {
        recordKind: 'idea',
        ideaStatus: 'incubating',
        projectId: (getProjects()[0] && getProjects()[0].id) || '',
        timelineModule: '推进',
        eventAt: new Date().toISOString().slice(0, 10),
        knowledgeKind: 'theory',
        domainId: (getDomains()[0] && getDomains()[0].id) || '',
        track: 'research',
        projectStatus: 'active',
        currentStage: '',
        openQuestionsText: '',
        title: '',
        text: '',
      };
    }
    const d = STATE.quickAddDraft;
    const projects = getProjects();
    const domains = getDomains();

    const extraFields = [];
    if (d.recordKind === 'idea') {
      extraFields.push(el('div', { className: 'ym-grid-3' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '灵感分类 (track)' }),
          el('select', { className: 'ym-sel', value: d.track || 'research', onChange: (e) => { d.track = e.target.value; } },
            IDEA_TRACKS.map((k) => el('option', { value: k, textContent: trackMeta(k).label + ' (' + k + ')' }))),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '灵感状态' }),
          el('select', { className: 'ym-sel', value: d.ideaStatus, onChange: (e) => { d.ideaStatus = e.target.value; } }, [
            el('option', { value: 'incubating', textContent: '孵化中 (incubating)' }),
            el('option', { value: 'promoted', textContent: '已转立项 (promoted)' }),
            el('option', { value: 'falsified', textContent: '已证伪 (falsified)' }),
            el('option', { value: 'parked', textContent: '暂缓 (parked)' }),
          ]),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '关联项目（可选）' }),
          el('select', { className: 'ym-sel', value: d.projectId, onChange: (e) => { d.projectId = e.target.value; } }, [
            el('option', { value: '', textContent: '不关联项目' }),
            ...projects.map((p) => el('option', { value: p.id, textContent: p.id + ' · ' + p.title })),
          ]),
        ]),
      ]));
    } else if (d.recordKind === 'domain_update') {
      extraFields.push(el('div', { className: 'ym-grid-2' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '领域 ID (domain-*)' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.newDomainId || '', placeholder: 'domain-quant-finance', onInput: (e) => { d.newDomainId = e.target.value; } }),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '一句话适用范围' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.purpose || '', placeholder: '该领域涵盖的主题边界与知识范围', onInput: (e) => { d.purpose = e.target.value; } }),
        ]),
      ]));
    } else if (d.recordKind === 'timeline_node') {
      extraFields.push(el('label', { className: 'ym-field' }, [
        el('span', { textContent: '所属项目' }),
        el('select', { className: 'ym-sel', value: d.projectId, onChange: (e) => { d.projectId = e.target.value; } },
          projects.map((p) => el('option', { value: p.id, textContent: p.id + ' · ' + p.title }))),
      ]));
      extraFields.push(el('div', { className: 'ym-grid-2' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '时间轴模块' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.timelineModule, placeholder: '理论/算法/实验/论文/架构/工程', onInput: (e) => { d.timelineModule = e.target.value; } }),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '日期 (eventAt)' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.eventAt, placeholder: 'YYYY-MM-DD', onInput: (e) => { d.eventAt = e.target.value; } }),
        ]),
      ]));
    } else if (d.recordKind === 'knowledge_update') {
      extraFields.push(el('div', { className: 'ym-grid-2' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '知识类型 (knowledgeKind)' }),
          el('select', { className: 'ym-sel', value: d.knowledgeKind, onChange: (e) => { d.knowledgeKind = e.target.value; } }, [
            el('option', { value: 'theory', textContent: '理论 (theory)' }),
            el('option', { value: 'method', textContent: '方法 (method)' }),
            el('option', { value: 'concept', textContent: '概念 (concept)' }),
            el('option', { value: 'benchmark', textContent: '实测 (benchmark)' }),
            el('option', { value: 'engineering', textContent: '工程 (engineering)' }),
            el('option', { value: 'fact', textContent: '文献与事实 (fact)' }),
          ]),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '所属领域（可选）' }),
          el('select', { className: 'ym-sel', value: d.domainId, onChange: (e) => { d.domainId = e.target.value; } }, [
            el('option', { value: '', textContent: '暂不挂域' }),
            ...domains.map((dm) => el('option', { value: dm.id, textContent: dm.title || dm.id })),
          ]),
        ]),
      ]));
    } else if (d.recordKind === 'project_update') {
      extraFields.push(el('div', { className: 'ym-grid-2' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '新项目 ID (kebab-case)' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.projectId, placeholder: 'my-new-project', onInput: (e) => { d.projectId = e.target.value; } }),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '轨道 (track)' }),
          el('select', { className: 'ym-sel', value: d.track, onChange: (e) => { d.track = e.target.value; } }, [
            el('option', { value: 'research', textContent: '科研与算法 (research)' }),
            el('option', { value: 'tool', textContent: '工具与工程 (tool)' }),
            el('option', { value: 'general', textContent: '通用 (general)' }),
            el('option', { value: 'other', textContent: '其他 (other)' }),
          ]),
        ]),
      ]));
      extraFields.push(el('div', { className: 'ym-grid-2' }, [
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '状态' }),
          el('select', { className: 'ym-sel', value: d.projectStatus, onChange: (e) => { d.projectStatus = e.target.value; } }, [
            el('option', { value: 'active', textContent: '进行中 (active)' }),
            el('option', { value: 'parked', textContent: '暂缓 (parked)' }),
            el('option', { value: 'planned', textContent: '拟立项 (planned)' }),
            el('option', { value: 'done', textContent: '已完成 (done)' }),
          ]),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '当前基线 / 态势' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.currentStage, placeholder: '例：核心问题建模与初版实验框架已立住', onInput: (e) => { d.currentStage = e.target.value; } }),
        ]),
      ]));
      extraFields.push(el('label', { className: 'ym-field' }, [
        el('span', { textContent: '活跃焦点 / 待决问题（每行一条，可选）' }),
        el('textarea', { className: 'ym-ta', style: 'min-height:60px', value: d.openQuestionsText, placeholder: '例：梳理文献确立对照基准\n对齐核心记号与假设边界', onInput: (e) => { d.openQuestionsText = e.target.value; } }),
      ]));
    } else if (d.recordKind === 'self_update') {
      extraFields.push(el('div', { className: 'ym-alert is-warn', textContent: '高敏纯私有写入：绝不随公开框架发布，且自动保留不可变快照。' }));
    }

    return el('div', { className: 'ym-modal-backdrop' }, [
      el('div', { className: 'ym-modal' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '直写快通道（memory_remember · 自动留快照）' }),
          el('button', { type: 'button', className: 'ym-icon-btn', onClick: () => { STATE.quickAddOpen = false; triggerRender(); } }, icon('close', 14)),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '写入类型' }),
          el('select', {
            className: 'ym-sel', value: d.recordKind,
            onChange: (e) => {
              d.recordKind = e.target.value;
              if (d.recordKind === 'project_update' && projects.some((p) => p.id === d.projectId)) d.projectId = '';
              if (d.recordKind === 'timeline_node' && !d.projectId && projects[0]) d.projectId = projects[0].id;
              triggerRender();
            },
          }, [
            el('option', { value: 'idea', textContent: '④ 灵感脑暴 (idea · 免验证)' }),
            el('option', { value: 'timeline_node', textContent: '② 项目时间节点 (timeline_node)' }),
            el('option', { value: 'knowledge_update', textContent: '③ 纯条件知识 (knowledge_update)' }),
            el('option', { value: 'domain_update', textContent: '③ 新建/更新知识领域 (domain_update)' }),
            el('option', { value: 'project_update', textContent: '② 新建/更新项目名片 (project_update)' }),
            el('option', { value: 'self_update', textContent: '① 高敏主权更新 (self_update)' }),
          ]),
        ]),
        ...extraFields,
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '标题（直奔结论，<=32 字）' }),
          el('input', { type: 'text', className: 'ym-inp', value: d.title, placeholder: '例：完成基线对照与阈值锁定', onInput: (e) => { d.title = e.target.value; } }),
        ]),
        el('label', { className: 'ym-field' }, [
          el('span', { textContent: '正文（支持 Markdown 与 $...$ 公式）' }),
          el('textarea', { className: 'ym-ta', value: d.text, placeholder: '记录结论、公式、条件与原始数字…', onInput: (e) => { d.text = e.target.value; } }),
        ]),
        el('div', { className: 'ym-row', style: 'justify-content:flex-end' }, [
          el('button', { type: 'button', className: 'ym-btn', onClick: () => { STATE.quickAddOpen = false; triggerRender(); } }, '取消'),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-primary',
            onClick: async () => {
              if (!d.title.trim()) { showToast('请填写标题'); return; }
              const payload = {
                action: 'create',
                title: d.title.trim(),
                text: d.text.trim() || d.title.trim(),
                userDirective: '面板快捷创建',
              };
              if (d.recordKind === 'idea') {
                payload.form = 'memory';
                payload.type = 'idea';
                payload.zone = 'idea';
                payload.ideaStatus = d.ideaStatus;
                payload.track = d.track || 'research';
                if (d.projectId) payload.memberships = [{ space: 'main', id: d.projectId }];
              } else if (d.recordKind === 'domain_update') {
                const rawDomId = (d.newDomainId || '').trim();
                if (rawDomId) payload.id = rawDomId.startsWith('domain-') ? rawDomId : ('domain-' + rawDomId);
                payload.form = 'cognition';
                payload.cognitionKind = 'domain';
                payload.zone = 'knowledge';
                payload.purpose = (d.purpose || '').trim();
                payload.text = d.text.trim() || payload.purpose || d.title.trim();
              } else if (d.recordKind === 'timeline_node') {
                if (!d.projectId) { showToast('请选择所属项目'); return; }
                payload.form = 'memory';
                payload.type = 'experience';
                payload.zone = 'project';
                payload.memberships = [{ space: 'main', id: d.projectId }];
                payload.timelineModule = d.timelineModule.trim() || '推进';
                if (d.eventAt.trim()) payload.eventAt = d.eventAt.trim();
              } else if (d.recordKind === 'knowledge_update') {
                payload.form = 'memory';
                payload.type = 'knowledge';
                payload.zone = 'knowledge';
                payload.knowledgeKind = d.knowledgeKind;
                if (d.domainId) payload.memberships = [{ space: 'main', id: d.domainId }];
              } else if (d.recordKind === 'project_update') {
                if (!d.projectId.trim()) { showToast('请填写项目 ID'); return; }
                payload.id = d.projectId.trim();
                payload.form = 'cognition';
                payload.cognitionKind = 'project';
                payload.zone = 'project';
                payload.track = d.track;
                payload.projectStatus = d.projectStatus;
                payload.currentStage = d.currentStage.trim();
                const oq = parseFocusLines(d.openQuestionsText);
                if (oq.length > 0) payload.openQuestions = oq;
              } else if (d.recordKind === 'self_update') {
                payload.form = 'memory';
                payload.type = 'preference';
                payload.zone = 'self';
                payload.selfKind = 'user_stated_fact';
                payload.privacy = 'private';
              }
              try {
                await callTool('memory_remember', payload);
                STATE.quickAddOpen = false;
                STATE.quickAddDraft = null;
                showToast('已直写正式库并留快照');
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) {
                showToast('写入失败：' + err.message);
              }
            },
          }, '直接写入'),
        ]),
      ]),
    ]);
  }

  g.ymViews = {
    renderTopBar,
    renderSidebar,
    renderSearchResults,
    renderSelf,
    renderProject,
    renderKnowledge,
    renderIdeas,
    renderCraft,
    renderQuickAddModal,
  };
})(typeof window !== 'undefined' ? window : globalThis);
