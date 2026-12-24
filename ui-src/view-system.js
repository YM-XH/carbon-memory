'use strict';

// YM-memory 0.15 · Native Dashboard v5: Cold Corpus, Four-Stage 8-Mode Learning, Todo/Conflicts/HoldBuckets, Settings, Usage & Public Export
(function (g) {
  const { STATE, triggerRender, callTool, el, badge, showToast, showConfirm } = g.YM;

  function buildProfileDraft(profileId) {
    const profiles = (STATE.settings && STATE.settings.profiles) || [];
    const hit = profiles.find((p) => p.config && p.config.id === profileId);
    if (!hit || profileId === '__new__') {
      return {
        isNew: true, version: '', id: '', provider: 'deepseek', model: 'deepseek-flash', customModel: '',
        credentialRef: '', endpoint: 'https://api.deepseek.com/chat/completions',
        outputMode: 'json', thinking: 'enabled', reasoningEffort: 'high',
        maxInputTokens: '160000', maxOutputTokens: '64000', contextWindow: '1048576', timeoutMs: '240000',
        dayBudgetUsd: '5', apiKey: '', price: null, credentialConfigured: false,
      };
    }
    const c = hit.config || {};
    return {
      isNew: false, version: hit.version || '', id: c.id || '', provider: c.provider || 'deepseek', model: c.model || '', customModel: '',
      credentialRef: c.credentialRef || c.id || '', endpoint: c.endpoint || '',
      outputMode: c.outputMode || 'json', thinking: c.thinking || 'enabled', reasoningEffort: c.reasoningEffort || 'high',
      maxInputTokens: String(c.maxInputTokens || 160000), maxOutputTokens: String(c.maxOutputTokens || 64000),
      contextWindow: String(c.contextWindow || 1048576), timeoutMs: String(c.timeoutMs || 240000),
      dayBudgetUsd: c.limits && c.limits.dayMicros ? String(c.limits.dayMicros / 1_000_000) : '5',
      apiKey: '', price: c.price || null,
      credentialConfigured: Boolean(hit.credential && hit.credential.configured),
    };
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    try {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '—';
      const pad = (n) => String(n).padStart(2, '0');
      return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    } catch (_e) {
      return '—';
    }
  }

  function renderCorpus() {
    const snap = STATE.snapshot || {};
    const pulse = STATE.pulse || {};
    const cCounts = pulse.corpusCounts || (snap.v2 && snap.v2.corpus) || {};
    const pendingSov = (snap.carbon && snap.carbon.pendingSovereignCount) || 0;
    const recentTasks = (STATE.learningStatus && STATE.learningStatus.recentRuns) || (snap.v2 && snap.v2.recentTasks) || [];
    const activeTask = pulse.activeTask || (STATE.learningStatus && STATE.learningStatus.active) || (snap.v2 && snap.v2.activeTask) || null;
    const projects = (STATE.memories || []).filter((m) => m.lifecycle !== 'archived' && m.form === 'cognition' && m.cognitionKind === 'project').sort((a, b) => a.id.localeCompare(b.id));
    const v2Projects = (snap.v2 && snap.v2.projects) || [];
    const readiness = snap.readiness || {};
    const dr = snap.dreaming || {};
    const autoState = dr.automationState || {};
    const budget = dr.budget || {};
    const activity = dr.activity || {};

    const totalC = Math.max(0, Number(cCounts.total || 0));
    const learnedN = Number(cCounts.learned || 0);
    const noChangeN = Number(cCounts.noChange || 0);
    const skippedN = Number(cCounts.skipped || 0);
    const unclsN = Number(cCounts.unclassified || 0);
    const readyN = Number(cCounts.readyToLearn || 0);
    const insN = Number(cCounts.insufficientEvidence || 0);
    const blockedN = Number(cCounts.blocked || 0) + Number(cCounts.retryWait || 0);
    const denom = Math.max(1, totalC);
    const pct = (v) => ((v / denom) * 100).toFixed(2) + '%';

    const budgetUsed = Number(budget.todayUsedUsd || 0);
    const budgetLimit = Number(budget.dailyLimitUsd || 0);
    const budgetPct = budgetLimit > 0 ? Math.min(100, Math.round((budgetUsed / budgetLimit) * 100)) : 0;

    const statusTone = readiness.state === 'blocked' || readiness.state === 'missing_credential'
      ? 'bad'
      : readiness.state === 'running' || readiness.state === 'pending'
        ? 'warn'
        : 'ok';

    const jumpToQueue = (statusFilter, projectKey) => {
      const cf = STATE.corpusFilter || (STATE.corpusFilter = { status: 'all', projectKey: '', query: '' });
      cf.status = statusFilter || 'all';
      cf.projectKey = projectKey !== undefined ? projectKey : '';
      STATE.corpusTab = 'queue';
      if (g.ymLoadCorpusQueue) g.ymLoadCorpusQueue();
      triggerRender();
    };

    const overviewCard = el('section', { className: 'ym-card', style: 'gap:10px' }, [
      el('div', { className: 'ym-between' }, [
        el('div', { className: 'ym-row' }, [
          el('button', {
            type: 'button', className: 'ym-pill-btn' + (statusTone === 'warn' ? ' is-warn' : statusTone === 'bad' ? ' is-bad' : ' is-ok'),
            title: '点击查看学习任务与启动页',
            onClick: () => { STATE.corpusTab = 'learn'; if (g.ymLoadLearningStatus) g.ymLoadLearningStatus(); triggerRender(); },
            textContent: '学习态势：' + (readiness.label || '就绪'),
          }),
          autoState.label ? el('button', {
            type: 'button', className: 'ym-pill-btn',
            title: '点击调整自动学习策略与定时',
            onClick: () => { STATE.mode = 'settings'; STATE.settingsTab = 'dreaming'; if (g.ymLoadSchedule) g.ymLoadSchedule(); triggerRender(); },
            textContent: autoState.label,
          }) : null,
          el('button', {
            type: 'button', className: 'ym-pill-btn',
            title: '点击查看实时模型余额与用量',
            onClick: () => { STATE.mode = 'settings'; STATE.settingsTab = 'usage'; if (g.ymLoadUsage) g.ymLoadUsage(); if (g.ymLoadBalances) g.ymLoadBalances(false); triggerRender(); },
            textContent: budgetLimit > 0 ? ('今日费用 $' + budgetUsed.toFixed(4) + ' / $' + budgetLimit.toFixed(2)) : ('今日费用 $' + budgetUsed.toFixed(4)),
          }),
        ]),
        el('div', { className: 'ym-row' }, [
          el('span', { className: 'ym-muted ym-mono', style: 'font-size:10.5px', textContent: '上次成功 ' + fmtTime(activity.lastAutomaticSuccessAt) + ' · 下次 ' + fmtTime(activity.nextCheckAt) }),
        ]),
      ]),
      readiness.reason ? el('div', { className: 'ym-muted', style: 'font-size:11.5px', textContent: readiness.reason }) : null,
      budgetLimit > 0 ? el('div', { className: 'ym-progress', title: '今日预算进度 ' + budgetPct + '%' }, [
        el('div', { style: 'width:' + budgetPct + '%;background:' + (budgetPct > 85 ? 'var(--ym-error)' : 'var(--ym-primary)') }),
      ]) : null,
      el('div', { className: 'ym-seg-bar', title: '点击各段直接筛选对应语料队列' }, [
        learnedN > 0 ? el('span', { className: 'ym-seg is-learned is-clickable', style: 'width:' + pct(learnedN), title: '已学 ' + learnedN + '（点击筛选）', onClick: () => jumpToQueue('learned', '') }) : null,
        noChangeN > 0 ? el('span', { className: 'ym-seg is-nochange is-clickable', style: 'width:' + pct(noChangeN), title: '无变更 ' + noChangeN + '（点击筛选）', onClick: () => jumpToQueue('no_change', '') }) : null,
        skippedN > 0 ? el('span', { className: 'ym-seg is-skipped is-clickable', style: 'width:' + pct(skippedN), title: '冷层过滤 ' + skippedN + '（点击筛选）', onClick: () => jumpToQueue('skipped', '') }) : null,
        (unclsN + readyN + pendingSov) > 0 ? el('span', { className: 'ym-seg is-pending is-clickable', style: 'width:' + pct(unclsN + readyN + pendingSov), title: '待处理 ' + (unclsN + readyN + pendingSov) + '（点击筛选）', onClick: () => jumpToQueue(unclsN > 0 ? 'unclassified' : 'ready_to_learn', '') }) : null,
        (blockedN + insN) > 0 ? el('span', { className: 'ym-seg is-blocked is-clickable', style: 'width:' + pct(blockedN + insN), title: '阻塞/待补证 ' + (blockedN + insN) + '（点击筛选）', onClick: () => jumpToQueue('blocked', '') }) : null,
      ]),
      el('div', { className: 'ym-grid-4' }, [
        ['总语料', String(totalC), '', () => jumpToQueue('all', '')],
        ['已学 / 无变更', learnedN + ' / ' + noChangeN, 'var(--ym-success)', () => jumpToQueue('learned', '')],
        ['冷层已过滤', String(skippedN), 'var(--ym-muted)', () => jumpToQueue('skipped', '')],
        ['待分 / 待学 / 高敏', unclsN + ' / ' + readyN + ' / ' + pendingSov, 'var(--ym-warning)', () => jumpToQueue(unclsN > 0 ? 'unclassified' : 'ready_to_learn', '')],
      ].map(([l, v, c, onClk]) => el('button', { type: 'button', className: 'ym-kpi-btn', onClick: onClk, title: '点击筛选查看对应语料' }, [
        el('div', { className: 'ym-muted', style: 'font-size:10px', textContent: l }),
        el('div', { className: 'ym-mono', style: 'font-size:14px;font-weight:700' + (c ? ';color:' + c : ''), textContent: v }),
      ]))),
      el('div', { className: 'ym-row' }, [
        el('button', {
          type: 'button', className: 'ym-pill-btn',
          onClick: () => jumpToQueue(blockedN > 0 ? 'blocked' : 'all', ''),
          textContent: '证据不足：' + insN + ' · 阻塞/重试：' + blockedN,
        }),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-sm',
          onClick: async () => {
            try {
              const res = await callTool('ym_collection_run', {});
              const col = (res && res._meta && res._meta.collection) || (res && res.collection) || {};
              const imported = (col.totals && col.totals.imported) || col.importedTurns || 0;
              const scanned = (col.totals && col.totals.scanned) || col.scannedFiles || 0;
              showToast('采集完成：扫描 ' + scanned + ' 文件，新增 ' + imported + ' 条');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) { showToast('采集失败：' + err.message); }
          },
        }, '扫描并导入对话'),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-sm',
          onClick: () => { STATE.corpusTab = 'import'; triggerRender(); },
        }, '导入网页对话'),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-sm',
          onClick: async () => {
            try {
              const res = await callTool('ym_v2_classify', { action: 'triage', apply: true });
              const tr = (res && res._meta && res._meta.triage) || (res && res.triage) || {};
              showToast('Triage 完成：扫 ' + (tr.scanned || 0) + '，冷沉 ' + (tr.coldArchive || 0) + '，跳过 ' + (tr.skipped || 0));
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) { showToast('Triage 失败：' + err.message); }
          },
        }, '一键 Triage 净化'),
        blockedN > 0 ? el('button', {
          type: 'button', className: 'ym-btn ym-btn-sm',
          onClick: async () => {
            try {
              await callTool('ym_corpus_requeue_bulk', { mode: 'all', confirmed: true });
              showToast('已重排全部阻塞/重试任务');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) { showToast(err.message); }
          },
        }, '批量重排失败项') : null,
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm',
          onClick: async () => {
            try {
              await callTool('ym_dreaming_run', { confirmed: true });
              showToast('已触发一次 Dreaming 巡检');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) { showToast(err.message); }
          },
        }, '立即巡检 Dreaming'),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm',
          disabled: Boolean(activeTask) || (unclsN + readyN) === 0,
          onClick: () => {
            const prof = (STATE.manualForm && STATE.manualForm.profile) || 'ds';
            showConfirm(
              '一键全量消化待学队列',
              '将使用阶段一模型（' + prof + '）自动串行消化全部普通语料：\n'
                + '1. 全量分类当前 ' + unclsN + ' 条待分类语料（含 Triage 零成本冷沉过滤）\n'
                + '2. 连续分批学习全部筛出的普通待学语料（当前已待学 ' + readyN + ' 条）\n\n'
                + '期间随时可点「取消任务」安全中断，触达每日预算上限自动停机；'
                + pendingSov + ' 条高敏语料不会触碰。确认启动？',
              async () => {
                try {
                  const res = await callTool('ym_learning_start', { profile: prof, mode: 'formal_learning', all: true, drain: true, confirmed: true });
                  const st = (res && res._meta && res._meta.learning) || (res && res.learning) || {};
                  showToast(st.status === 'running' ? ('已启动全量消化：第 ' + (st.drainWave || 1) + ' 批（' + (st.mode || '') + '）') : ('未启动：' + (st.stopReason || st.status || '')));
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('启动失败：' + err.message); }
              },
            );
          },
        }, '一键全量消化'),
      ]),
    ]);

    const liveTaskCard = activeTask ? el('section', { className: 'ym-card', style: 'padding:10px 12px' }, [
      el('div', { className: 'ym-between' }, [
        el('div', { className: 'ym-row' }, [
          badge('实时运行中', 'warn'),
          (activeTask.drain || activeTask.origin === 'drain') ? badge('全量消化 · 第 ' + (activeTask.drainWave || 1) + ' 批', 'info') : null,
          el('span', { className: 'ym-mono', style: 'font-weight:600', textContent: (activeTask.mode || '') + ' · ' + (activeTask.profileId || '') }),
          el('span', { className: 'ym-mono ym-muted', textContent: (activeTask.completedCount || 0) + ' / ' + (activeTask.targetCount || 0) + ' 条 · 请求 ' + (activeTask.requestsCount || 0) }),
        ]),
        el('button', {
          type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm',
          onClick: async () => {
            try {
              await callTool('ym_learning_cancel', { id: activeTask.taskId || activeTask.id });
              showToast('已请求取消任务');
              if (g.ymRefreshAll) g.ymRefreshAll();
            } catch (err) { showToast(err.message); }
          },
        }, '取消任务'),
      ]),
      el('div', { className: 'ym-progress' }, [
        el('div', { style: 'width:' + Math.min(100, Math.round(((activeTask.completedCount || 0) / Math.max(1, activeTask.targetCount || 1)) * 100)) + '%' }),
      ]),
    ]) : null;

    const tabs = el('div', { className: 'ym-tabs' }, [
      ['cold', '冷层排障秒搜'],
      ['queue', '语料队列与原文'],
      ['import', '网页对话导入'],
      ['learn', '四级漏斗学习'],
      ['dream', '按项目消化 & 定时'],
    ].map(([k, lbl]) => el('button', {
      type: 'button', className: 'ym-tab' + (STATE.corpusTab === k ? ' is-active' : ''),
      onClick: () => {
        STATE.corpusTab = k;
        if (k === 'learn' && g.ymLoadLearningStatus) g.ymLoadLearningStatus();
        if (k === 'queue' && g.ymLoadCorpusQueue) g.ymLoadCorpusQueue();
        triggerRender();
      }, textContent: lbl,
    })));

    let body;
    if (STATE.corpusTab === 'cold') {
      const qInp = el('input', { type: 'search', className: 'ym-inp', placeholder: '直搜冷层原文 corpus_fts：400 / 卡顿 / git …' });
      const runCold = async () => {
        const q = qInp.value.trim();
        if (!q) return;
        try {
          const res = await callTool('memory_search', { query: q, source: 'corpus', limit: 15 });
          const txt = res && res.content && res.content[0] && res.content[0].text;
          const parsed = txt ? JSON.parse(txt) : {};
          STATE.coldHits = parsed.corpusItems || [];
          triggerRender();
        } catch (err) { showToast('冷层检索失败：' + err.message); }
      };
      qInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') runCold(); });
      body = el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-row' }, [
          el('div', { style: 'flex:1;min-width:160px' }, qInp),
          el('button', { type: 'button', className: 'ym-btn ym-btn-primary', onClick: runCold }, '搜冷层原文'),
        ]),
        ...(STATE.coldHits || []).map((c) => el('div', { className: 'ym-subcard' }, [
          el('div', { className: 'ym-mono ym-muted', textContent: (c.completedAt || '').slice(0, 10) + ' · ' + (c.platform || '') + ' · ' + (c.projectName || c.projectKey || '') }),
          el('div', { style: 'font-size:12px;margin-top:3px', textContent: c.snippet || c.id }),
        ])),
      ]);
    } else if (STATE.corpusTab === 'queue') {
      const cf = STATE.corpusFilter || (STATE.corpusFilter = { status: 'all', projectKey: '', query: '' });
      const qObj = STATE.corpusQueue || {};
      const qItems = qObj.items || [];
      const qProjs = qObj.projects || [];
      const detail = STATE.corpusDetail;
      body = el('div', { style: 'display:flex;flex-direction:column;gap:10px' }, [
        el('section', { className: 'ym-card', style: 'padding:10px 12px' }, [
          el('div', { className: 'ym-row' }, [
            el('select', {
              className: 'ym-sel', style: 'width:auto;min-width:130px', value: cf.status,
              onChange: (e) => { cf.status = e.target.value; if (g.ymLoadCorpusQueue) g.ymLoadCorpusQueue(); },
            }, [
              ['all', '全部状态'],
              ['unclassified', '待分类'],
              ['ready_to_learn', '待学习'],
              ['learned', '已学习'],
              ['no_change', '无变更'],
              ['skipped', '已跳过/冷沉'],
              ['retry_wait', '等待重试'],
              ['blocked', '已阻塞'],
            ].map(([v, l]) => el('option', { value: v, textContent: l }))),
            el('select', {
              className: 'ym-sel', style: 'width:auto;min-width:130px', value: cf.projectKey,
              onChange: (e) => { cf.projectKey = e.target.value; if (g.ymLoadCorpusQueue) g.ymLoadCorpusQueue(); },
            }, [
              el('option', { value: '', textContent: '全部项目' }),
              ...qProjs.map((p) => el('option', { value: p.projectKey, textContent: (p.label || p.projectKey) + ' (' + p.total + ')' })),
            ]),
            el('input', {
              type: 'search', className: 'ym-inp', style: 'flex:1;min-width:140px', value: cf.query, placeholder: '按项目/标签/ID 筛选…',
              onInput: (e) => { cf.query = e.target.value; },
              onKeydown: (e) => { if (e.key === 'Enter' && g.ymLoadCorpusQueue) g.ymLoadCorpusQueue(); },
            }),
            el('button', { type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm', onClick: () => g.ymLoadCorpusQueue && g.ymLoadCorpusQueue() }, '查询'),
          ]),
          qItems.length === 0 ? el('div', { className: 'ym-muted', textContent: '暂无匹配语料（点「查询」拉取）。' }) : el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['状态', '分区/敏感', '项目', '摘要', '操作'].map((h) => el('th', null, h)))),
              el('tbody', null, qItems.map((it) => el('tr', null, [
                el('td', null, badge(it.status || it.learnStatus || '', it.status === 'learned' ? 'ok' : it.status === 'blocked' ? 'bad' : it.status === 'ready_to_learn' || it.status === 'unclassified' ? 'warn' : '')),
                el('td', { className: 'ym-mono', textContent: (it.targetZone || '—') + (it.sensitivity === 'sovereign' ? ' ★' : '') }),
                el('td', { className: 'ym-mono', textContent: String(it.projectLabel || it.projectKey || '').slice(0, 18) }),
                el('td', { style: 'max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', textContent: String(it.previewText || it.corpusId).slice(0, 80) }),
                el('td', null, el('div', { className: 'ym-row', style: 'flex-wrap:nowrap' }, [
                  el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => g.ymOpenCorpusDetail && g.ymOpenCorpusDetail(it.corpusId) }, '原文'),
                  it.learnStatus === 'skipped'
                    ? el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => { try { await callTool('ym_v2_classify', { action: 'restore', corpusId: it.corpusId }); showToast('已恢复待学'); if (g.ymLoadCorpusQueue) g.ymLoadCorpusQueue(); } catch (err) { showToast(err.message); } } }, '恢复')
                    : el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => { try { await callTool('ym_v2_classify', { action: 'skip', corpusId: it.corpusId, reason: 'panel_skip' }); showToast('已跳过'); if (g.ymLoadCorpusQueue) g.ymLoadCorpusQueue(); } catch (err) { showToast(err.message); } } }, '跳过'),
                ])),
              ]))),
            ]),
          ]),
        ]),
        detail ? el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('span', { className: 'ym-mono', style: 'font-weight:600', textContent: '语料原文 · ' + (detail.projectName || detail.projectKey || '') + ' (' + (detail.totalMessages || 0) + ' 条消息)' }),
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => { STATE.corpusDetail = null; triggerRender(); } }, '收起'),
          ]),
          el('pre', { className: 'ym-code-block', style: 'max-height:280px;overflow-y:auto;white-space:pre-wrap', textContent: detail.content || '' }),
        ]) : null,
      ]);
    } else if (STATE.corpusTab === 'learn') {
      const profiles = (STATE.settings && STATE.settings.profiles) || [];
      const mf = STATE.manualForm;
      const pv = STATE.learnPreview;
      body = el('div', { style: 'display:flex;flex-direction:column;gap:12px' }, [
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '四级漏斗学习手动启动' }),
            badge('Triage v2 · 沙盒预学习 · 双模型硬隔离', 'info'),
          ]),
          el('div', { className: 'ym-grid-4' }, [
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '模型档案' }),
              el('select', { className: 'ym-sel', value: mf.profile, onChange: (e) => { mf.profile = e.target.value; } },
                profiles.map((p) => el('option', { value: p.config.id, textContent: p.config.id + ' · ' + p.config.model }))),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '学习模式' }),
              el('select', { className: 'ym-sel', value: mf.mode, onChange: (e) => { mf.mode = e.target.value; STATE.learnPreview = null; triggerRender(); } }, [
                el('option', { value: 'classification', textContent: '① 预分类 · 5+1 语料分类' }),
                el('option', { value: 'prelearning', textContent: '② 预学习 · 沙盒碎片提取 (pre:*)' }),
                el('option', { value: 'formal_learning', textContent: '③ 正式学习 · 增量归纳 (standard)' }),
                el('option', { value: 'alias_backfill', textContent: '③ 旁路 · 口语别名补全 (memory)' }),
                el('option', { value: 'sovereign_synthesis', textContent: '④ 强模型 · 高敏主权归纳' }),
                el('option', { value: 'timeline_consolidation', textContent: '④ 强模型 · 项目时间轴收拢' }),
                el('option', { value: 'knowledge_distillation', textContent: '④ 强模型 · 知识精炼裁决' }),
              ]),
            ]),
            mf.mode === 'timeline_consolidation' ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: '目标项目' }),
              el('select', { className: 'ym-sel', value: mf.project, onChange: (e) => { mf.project = e.target.value; } }, [
                el('option', { value: '', textContent: '全部项目' }),
                ...projects.map((p) => el('option', { value: p.id, textContent: p.id + ' · ' + (p.title || '') })),
              ]),
            ]) : el('label', { className: 'ym-field' }, [
              el('span', { textContent: '目标条数' }),
              el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:nowrap' }, [
                el('input', { type: 'number', className: 'ym-inp', style: 'flex:1;min-width:72px', disabled: Boolean(mf.all), value: mf.count, onInput: (e) => { mf.count = e.target.value; } }),
                el('label', { className: 'ym-row', style: 'gap:4px;white-space:nowrap;font-size:11.5px;cursor:pointer' }, [
                  el('input', { type: 'checkbox', checked: Boolean(mf.all), onChange: (e) => { mf.all = Boolean(e.target.checked); triggerRender(); } }),
                  el('span', { textContent: '全量' }),
                ]),
              ]),
            ]),
            el('div', { className: 'ym-field', style: 'justify-content:flex-end' }, [
              el('div', { className: 'ym-row' }, [
                el('button', {
                  type: 'button', className: 'ym-btn',
                  onClick: async () => {
                    try {
                      const args = mf.all
                        ? { profile: mf.profile, mode: mf.mode, all: true }
                        : { profile: mf.profile, mode: mf.mode, targetCount: Number(mf.count) || 6 };
                      if (mf.mode === 'timeline_consolidation' && mf.project) args.projectKey = mf.project;
                      const res = await callTool('ym_learning_preview', args);
                      STATE.learnPreview = (res && res._meta && res._meta.preview) || (res && res.preview) || null;
                      triggerRender();
                    } catch (err) { showToast('预览失败：' + err.message); }
                  },
                }, '预览范围'),
                el('button', {
                  type: 'button', className: 'ym-btn ym-btn-primary',
                  onClick: async () => {
                    try {
                      const args = mf.all
                        ? { profile: mf.profile, mode: mf.mode, all: true, confirmed: true }
                        : { profile: mf.profile, mode: mf.mode, targetCount: Number(mf.count) || 6, confirmed: true };
                      if (mf.mode === 'timeline_consolidation' && mf.project) args.projectKey = mf.project;
                      const res = await callTool('ym_learning_start', args);
                      const st = (res && res._meta && res._meta.learning) || (res && res.learning) || {};
                      showToast('任务状态：' + (st.status || st.stopReason || '已提交'));
                      if (g.ymRefreshAll) g.ymRefreshAll();
                    } catch (err) { showToast('启动失败：' + err.message); }
                  },
                }, '启动学习'),
                el('button', {
                  type: 'button', className: 'ym-btn ym-btn-primary',
                  disabled: Boolean(activeTask) || (unclsN + readyN) === 0,
                  onClick: () => {
                    const usePre = mf.usePrelearning !== false;
                    showConfirm(
                      '一键全量消化待学队列',
                      '将使用阶段①–③模型（' + mf.profile + '）自动先全量分类 ' + unclsN + ' 条待分类语料，'
                        + (usePre ? '再经 ② 预学习沙盒 (pre:*) 产出碎片后，' : '')
                        + '连续分批执行 ③ 正式归纳（当前已待学 ' + readyN + ' 条）。随时可取消，达预算上限自动停机，不触碰 ' + pendingSov + ' 条高敏语料。确认启动？',
                      async () => {
                        try {
                          const res = await callTool('ym_learning_start', { profile: mf.profile, mode: 'formal_learning', all: true, drain: true, usePrelearning: usePre, confirmed: true });
                          const st = (res && res._meta && res._meta.learning) || (res && res.learning) || {};
                          showToast(st.status === 'running' ? ('已启动全量消化：第 ' + (st.drainWave || 1) + ' 批（' + (st.mode || '') + '）') : ('未启动：' + (st.stopReason || st.status || '')));
                          if (g.ymRefreshAll) g.ymRefreshAll();
                        } catch (err) { showToast('启动失败：' + err.message); }
                      },
                    );
                  },
                }, '一键全量消化'),
              ]),
            ]),
          ]),
          el('label', { className: 'ym-row', style: 'font-size:11.5px;cursor:pointer;margin-top:6px' }, [
            el('input', { type: 'checkbox', checked: mf.usePrelearning !== false, onChange: (e) => { mf.usePrelearning = Boolean(e.target.checked); triggerRender(); } }),
            el('span', { textContent: '全量消化先走 ② 预学习沙盒（开启自主检索，仅隔离写入 pre:<runId>，推荐大批量语料勾选）' }),
          ]),
          pv ? el('div', { className: 'ym-subcard', style: 'font-size:11.5px' }, [
            el('div', { className: 'ym-row' }, [
              badge('目标数：' + (pv.targetCount || 0), pv.targetCount > 0 ? 'ok' : 'warn'),
              pv.targetKind ? badge('目标源：' + pv.targetKind) : null,
              pv.stopReason ? badge('状态：' + pv.stopReason, 'warn') : null,
            ]),
            ...(pv.targetPreviews || []).slice(0, 8).map((tp) => el('div', { className: 'ym-muted', style: 'margin-top:3px', textContent: '· ' + (tp.title || tp.entryId || tp.corpusId) + (tp.previewText ? ' — ' + String(tp.previewText).slice(0, 72) : '') })),
          ]) : null,
          el('div', { className: 'ym-muted', textContent: '提示：④ 强模型阶段（sovereign_synthesis / timeline_consolidation / knowledge_distillation）按 stage2Backend 路由（auto / deepseek_max / external_profile / work_model）。' }),
        ]),
        (() => {
          const ff = STATE.finalLearnForm || (STATE.finalLearnForm = { subtask: 'vault_atlas_synthesis', domain: '', project: '', sched: null, radar: null });
          const drFl = (STATE.snapshot && STATE.snapshot.dreaming && STATE.snapshot.dreaming.finalLearningSchedule) || ff.sched || null;
          return el('section', { className: 'ym-card' }, [
            el('div', { className: 'ym-between' }, [
              el('h3', { className: 'ym-h3', textContent: '④ 强模型最终学习（方案 C 统一入口）' }),
              drFl ? badge((drFl.available ? (drFl.backend + (drFl.profileId ? ' · ' + drFl.profileId : '')) : '未绑定'), drFl.available ? 'ok' : 'warn') : badge('全库图谱 / 裁决 / 精炼 / 综合 / 审计', 'info'),
            ]),
            el('div', { className: 'ym-grid-3' }, [
              el('label', { className: 'ym-field' }, [
                el('span', { textContent: '子任务 (subtask)' }),
                el('select', { className: 'ym-sel', value: ff.subtask, onChange: (e) => { ff.subtask = e.target.value; triggerRender(); } }, [
                  ['vault_atlas_synthesis', '全库冻结图谱综合 (vault_atlas_synthesis)'],
                  ['domain_distillation', '领域知识精炼 (domain_distillation)'],
                  ['cross_period_synthesis', '跨期综合梳理 (cross_period_synthesis)'],
                  ['adjudication', '冲突裁决 (adjudication)'],
                  ['relearn_audit', '重学审计 (relearn_audit)'],
                ].map(([v, l]) => el('option', { value: v, textContent: l }))),
              ]),
              el('label', { className: 'ym-field' }, [
                el('span', { textContent: '领域 ID（可选）' }),
                el('input', { type: 'text', className: 'ym-inp', value: ff.domain, placeholder: '留空自动轮转', onInput: (e) => { ff.domain = e.target.value; } }),
              ]),
              el('label', { className: 'ym-field' }, [
                el('span', { textContent: '项目 ID（可选）' }),
                el('input', { type: 'text', className: 'ym-inp', value: ff.project, placeholder: '留空自动轮转', onInput: (e) => { ff.project = e.target.value; } }),
              ]),
            ]),
            el('div', { className: 'ym-row' }, [
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                onClick: async () => {
                  try {
                    const res = await callTool('ym_final_learning_pack', { action: 'check_schedule' });
                    ff.sched = (res && res._meta && res._meta.schedule) || (res && res.schedule) || null;
                    showToast('排期状态：' + ((ff.sched && ff.sched.reason) || 'ok'));
                    triggerRender();
                  } catch (err) { showToast('检查排期失败：' + err.message); }
                },
              }, '检查排期'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                onClick: async () => {
                  try {
                    const args = { action: 'export_pack', subtask: ff.subtask };
                    if (ff.domain.trim()) args.domain = ff.domain.trim();
                    if (ff.project.trim()) args.project = ff.project.trim();
                    const res = await callTool('ym_final_learning_pack', args);
                    const pk = (res && res._meta && res._meta.pack) || (res && res.pack) || null;
                    showToast(pk ? ('已导出任务包 ' + pk.packId + '（' + (pk.targetCount || pk.caseCount || 0) + ' 项）') : '无待导出目标');
                  } catch (err) { showToast('导出失败：' + err.message); }
                },
              }, '导出任务包'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
                onClick: () => showConfirm('运行强模型最终学习', '确认调用强模型执行 ' + ff.subtask + '？', async () => {
                  try {
                    const args = { action: 'run_auto', subtask: ff.subtask, force: true, confirmed: true };
                    if (ff.domain.trim()) args.domain = ff.domain.trim();
                    if (ff.project.trim()) args.project = ff.project.trim();
                    const res = await callTool('ym_final_learning_pack', args);
                    const out = (res && res._meta) || res || {};
                    showToast(out.started ? ('已启动强模型任务：' + (out.subtask || ff.subtask)) : ('未启动：' + (out.reason || out.status || '')));
                    if (g.ymRefreshAll) g.ymRefreshAll();
                  } catch (err) { showToast('启动失败：' + err.message); }
                }),
              }, '强模型自动执行'),
            ]),
            drFl ? el('div', { className: 'ym-muted', style: 'font-size:11.5px;margin-top:4px', textContent: '状态：' + (drFl.reason || 'idle') + ' · 今日周期 ' + (drFl.periodicRunsToday || 0) + '/' + (drFl.maxRunsPerDay || 2) + (drFl.dueStage ? (' · 待跑：' + drFl.dueStage.subtask + (drFl.dueStage.scopeKey ? ('/' + drFl.dueStage.scopeKey) : '')) : '') }) : null,
          ]);
        })(),
        (() => {
          const rf = STATE.relearnForm || (STATE.relearnForm = { project: '', since: '', includeSkipped: false, preview: null });
          const rpv = rf.preview;
          return el('section', { className: 'ym-card' }, [
            el('div', { className: 'ym-between' }, [
              el('h3', { className: 'ym-h3', textContent: '独立重新学习运行（v0.16 · ym_relearn）' }),
              badge('保留旧进度 · 证据根溯源去重', 'info'),
            ]),
            el('div', { className: 'ym-grid-3' }, [
              el('label', { className: 'ym-field' }, [
                el('span', { textContent: '项目 ID（可选）' }),
                el('input', { type: 'text', className: 'ym-inp', value: rf.project, placeholder: '留空表示不限项目', onInput: (e) => { rf.project = e.target.value; rf.preview = null; } }),
              ]),
              el('label', { className: 'ym-field' }, [
                el('span', { textContent: '起始日期（可选）' }),
                el('input', { type: 'text', className: 'ym-inp', value: rf.since, placeholder: 'YYYY-MM-DD', onInput: (e) => { rf.since = e.target.value; rf.preview = null; } }),
              ]),
              el('label', { className: 'ym-row', style: 'font-size:11.5px;cursor:pointer;align-items:flex-end;padding-bottom:6px' }, [
                el('input', { type: 'checkbox', checked: Boolean(rf.includeSkipped), onChange: (e) => { rf.includeSkipped = Boolean(e.target.checked); rf.preview = null; triggerRender(); } }),
                el('span', { textContent: '包含已跳过语料' }),
              ]),
            ]),
            el('div', { className: 'ym-row' }, [
              el('button', {
                type: 'button', className: 'ym-btn',
                onClick: async () => {
                  try {
                    const args = { action: 'preview', includeSkipped: Boolean(rf.includeSkipped) };
                    if (rf.project.trim()) args.project = rf.project.trim();
                    if (rf.since.trim()) args.since = rf.since.trim();
                    if (!args.project && !args.since) args.all = true;
                    const res = await callTool('ym_relearn', args);
                    rf.preview = (res && res._meta && res._meta.relearn) || (res && res.relearn) || null;
                    triggerRender();
                  } catch (err) { showToast('重学预览失败：' + err.message); }
                },
              }, '预览重学范围'),
              rpv && rpv.scopeHash ? el('button', {
                type: 'button', className: 'ym-btn ym-btn-primary',
                onClick: () => showConfirm('启动独立重新学习', '确认按 scopeHash=' + String(rpv.scopeHash).slice(0, 12) + ' 启动重学运行？（共 ' + (rpv.authorizedCount ?? rpv.targetCount ?? 0) + ' 条）', async () => {
                  try {
                    const args = { action: 'start', scopeHash: rpv.scopeHash, includeSkipped: Boolean(rf.includeSkipped), confirmed: true };
                    if (rf.project.trim()) args.project = rf.project.trim();
                    if (rf.since.trim()) args.since = rf.since.trim();
                    if (!args.project && !args.since) args.all = true;
                    const res = await callTool('ym_relearn', args);
                    const out = (res && res._meta && res._meta.relearn) || (res && res.relearn) || {};
                    showToast('已创建重学运行：' + (out.runId || 'OK'));
                    rf.preview = null;
                    if (g.ymRefreshAll) g.ymRefreshAll();
                  } catch (err) { showToast('启动重学失败：' + err.message); }
                }),
              }, '启动重新学习') : null,
            ]),
            rpv ? el('div', { className: 'ym-subcard', style: 'font-size:11.5px' }, [
              el('div', { className: 'ym-row' }, [
                badge('匹配语料：' + (rpv.authorizedCount ?? rpv.targetCount ?? 0), 'ok'),
                badge(rpv.usePrelearning ? '建议先走预学习' : '直接正式重学', rpv.usePrelearning ? 'info' : ''),
                rpv.scopeHash ? badge('hash: ' + String(rpv.scopeHash).slice(0, 10)) : null,
              ]),
            ]) : null,
          ]);
        })(),
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '② 预学习沙盒运行与碎片（pre:*）' }),
            el('div', { className: 'ym-row' }, [
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                onClick: async () => {
                  try {
                    const r = await callTool('ym_v2_prelearn', { action: 'list_runs' });
                    STATE.prelearnRuns = (r && r._meta && r._meta.runs) || (r && r.runs) || [];
                    const f = await callTool('ym_v2_prelearn', { action: 'list_fragments' });
                    STATE.prelearnFrags = (f && f._meta && f._meta.fragments) || (f && f.fragments) || [];
                    triggerRender();
                  } catch (err) { showToast('读取预学习沙盒失败：' + err.message); }
                },
              }, '刷新沙盒'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
                onClick: () => {
                  showConfirm('启动 ② 沙盒预学习', '将使用模型（' + mf.profile + '）以自主检索模式（includeMemoryContext=true）读取待学语料，所有碎片仅写入隔离空间 pre:<runId>，不污染主库。确认启动？', async () => {
                    try {
                      const r = await callTool('ym_v2_prelearn', { action: 'start', profile: mf.profile, count: Number(mf.count) || 8, confirmed: true });
                      const tk = (r && r._meta && r._meta.task) || (r && r.task) || null;
                      showToast(tk ? ('已启动预学习沙盒：' + tk.runId) : ('未启动：' + ((r && r.stopReason) || '无待预学习语料')));
                      if (g.ymRefreshAll) g.ymRefreshAll();
                    } catch (err) { showToast('启动失败：' + err.message); }
                  });
                },
              }, '启动预学习'),
            ]),
          ]),
          Array.isArray(STATE.prelearnRuns) && STATE.prelearnRuns.length > 0 ? el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['Run ID', '状态', '碎片数', '进度', '操作'].map((h) => el('th', null, h)))),
              el('tbody', null, STATE.prelearnRuns.slice(0, 8).map((r) => el('tr', null, [
                el('td', { className: 'ym-mono', textContent: String(r.runId || '').slice(0, 22) }),
                el('td', null, badge(r.status || '', r.status === 'active' ? 'info' : r.status === 'purged' ? 'ok' : '')),
                el('td', { className: 'ym-mono', textContent: String(r.candidateObjectsCount || 0) }),
                el('td', { className: 'ym-mono', textContent: (r.completedCount || 0) + '/' + (r.totalCount || 0) }),
                el('td', null, r.status === 'active' ? el('button', {
                  type: 'button', className: 'ym-btn ym-btn-sm',
                  onClick: async () => {
                    try {
                      await callTool('ym_v2_prelearn', { action: 'retire', runId: r.runId, confirmed: true });
                      showToast('已请求退役沙盒 ' + r.runId);
                      const rr = await callTool('ym_v2_prelearn', { action: 'list_runs' });
                      STATE.prelearnRuns = (rr && rr._meta && rr._meta.runs) || (rr && rr.runs) || [];
                      triggerRender();
                    } catch (err) { showToast(err.message); }
                  },
                }, '检查退役') : el('span', { className: 'ym-muted', textContent: '—' })),
              ]))),
            ]),
          ]) : el('div', { className: 'ym-muted', style: 'font-size:11.5px', textContent: '点击「刷新沙盒」查看历史预学习运行与当前隔离碎片（' + ((STATE.snapshot && STATE.snapshot.v2 && STATE.snapshot.v2.prelearningRunsCount) || 0) + ' 条运行记录）。' }),
          Array.isArray(STATE.prelearnFrags) && STATE.prelearnFrags.length > 0 ? el('div', { className: 'ym-subcard', style: 'font-size:11.5px;margin-top:6px' }, [
            el('div', { style: 'font-weight:600;margin-bottom:4px', textContent: '最新沙盒碎片（前 8 条）' }),
            ...STATE.prelearnFrags.slice(0, 8).map((fr) => el('div', { className: 'ym-muted', textContent: '· [' + (fr.zone || 'knowledge') + '] ' + (fr.title || fr.id) + (fr.eventAt ? ' (' + fr.eventAt + ')' : '') })),
          ]) : null,
        ]),
        recentTasks.length > 0 ? el('section', { className: 'ym-card' }, [
          el('h3', { className: 'ym-h3', textContent: '最近学习任务记录' }),
          el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['模式', '模型', '状态', '进度', '请求数', '操作 / 说明'].map((h) => el('th', null, h)))),
              el('tbody', null, recentTasks.slice(0, 12).map((t) => {
                const canResume = ['partial', 'failed', 'blocked', 'cancelled'].includes(t.status);
                return el('tr', null, [
                  el('td', { className: 'ym-mono', textContent: t.subtask ? ((t.mode || '') + ' · ' + t.subtask) : (t.mode || '') }),
                  el('td', { className: 'ym-mono', textContent: t.profileId || '' }),
                  el('td', null, badge(t.status || '', t.status === 'completed' ? 'ok' : t.status === 'failed' || t.status === 'unconfirmed_hold' ? 'bad' : 'warn')),
                  el('td', { className: 'ym-mono', textContent: (t.completedCount || 0) + '/' + (t.targetCount || 0) }),
                  el('td', { className: 'ym-mono', textContent: String(t.requestsCount || 0) }),
                  el('td', null, canResume ? el('button', {
                    type: 'button', className: 'ym-btn ym-btn-sm',
                    onClick: async () => {
                      try {
                        await callTool('ym_learning_resume', { taskId: t.taskId || t.id, confirmed: true });
                        showToast('已尝试继续执行任务');
                        if (g.ymRefreshAll) g.ymRefreshAll();
                      } catch (err) { showToast(err.message); }
                    },
                  }, '继续执行') : el('span', { className: 'ym-muted', textContent: String(t.lastError || '—').slice(0, 48) })),
                ]);
              })),
            ]),
          ]),
        ]) : null,
      ]);
    } else if (STATE.corpusTab === 'import') {
      const wi = STATE.webImport || (STATE.webImport = { format: 'auto', filePath: '', rawText: '', query: '', targetProjectId: '', autoTriage: true, preview: null, selectedIds: [], result: null, error: '', loading: false });
      const pv = wi.preview;
      const pvConvs = (pv && Array.isArray(pv.conversations)) ? pv.conversations : [];
      const selectedSet = new Set(wi.selectedIds || []);

      const runPreview = async () => {
        try {
          wi.loading = true; wi.result = null; wi.error = ''; triggerRender();
          const args = { action: 'preview', format: wi.format || 'auto' };
          if (wi.filePath && wi.filePath.trim()) args.filePath = wi.filePath.trim();
          else args.rawText = wi.rawText || '';
          if (wi.query && wi.query.trim()) args.query = wi.query.trim();
          const res = await callTool('ym_web_import', args);
          wi.preview = (res && res._meta && res._meta.webImportPreview) || (res && res.webImportPreview) || null;
          wi.selectedIds = ((wi.preview && wi.preview.conversations) || []).map((c) => c.sessionId);
          showToast('解析成功：' + (wi.preview ? (wi.preview.matchedConversations + ' 段会话 / ' + wi.preview.totalTurns + ' 轮') : ''));
        } catch (err) {
          wi.error = err.message || String(err);
          showToast('解析失败：' + wi.error);
        } finally {
          wi.loading = false; triggerRender();
        }
      };

      const runImport = async (importAllMatched) => {
        try {
          wi.loading = true; wi.error = ''; triggerRender();
          const args = {
            action: 'import',
            format: wi.format || 'auto',
            autoTriage: Boolean(wi.autoTriage),
          };
          if (wi.filePath && wi.filePath.trim()) args.filePath = wi.filePath.trim();
          else args.rawText = wi.rawText || '';
          if (wi.targetProjectId) args.targetProjectId = wi.targetProjectId;
          if (importAllMatched) {
            if (wi.query && wi.query.trim()) args.query = wi.query.trim();
          } else if (wi.selectedIds && wi.selectedIds.length > 0) {
            args.sessionIds = wi.selectedIds;
          }
          const res = await callTool('ym_web_import', args);
          wi.result = (res && res._meta && res._meta.webImportResult) || (res && res.webImportResult) || null;
          showToast('导入完成：新增 ' + ((wi.result && wi.result.importedTurns) || 0) + ' 轮');
          if (g.ymRefreshAll) g.ymRefreshAll();
        } catch (err) {
          wi.error = err.message || String(err);
          showToast('导入失败：' + wi.error);
        } finally {
          wi.loading = false; triggerRender();
        }
      };

      body = el('div', { style: 'display:flex;flex-direction:column;gap:10px' }, [
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '导入网页端聊天（ChatGPT / Claude / Gemini / DeepSeek / ZIP / 解压目录）' }),
            badge('幂等去重 · 批量事务极速入库', 'info'),
          ]),
          el('p', { className: 'ym-muted', style: 'margin:0', textContent: '直接支持原始 .zip 压缩包、已解压文件夹（自动合并 conversations-000.json 等分片、忽略元数据文件）、chat.html、DeepSeek fragments、Gemini Takeout MyActivity.json、Claude JSON 或粘贴 Markdown 对话；Windows 带双引号路径可直接粘贴。' }),
          el('div', { className: 'ym-grid-3' }, [
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '导出格式' }),
              el('select', { className: 'ym-sel', value: wi.format, onChange: (e) => { wi.format = e.target.value; } }, [
                ['auto', '自动识别'],
                ['chatgpt', 'ChatGPT (conversations*.json / chat.html)'],
                ['claude', 'Claude (chat_messages)'],
                ['gemini_web', 'Gemini (Takeout MyActivity.json / 通用 JSON)'],
                ['deepseek_web', 'DeepSeek (网页导出 fragments)'],
                ['markdown', 'Markdown / 纯文本'],
              ].map(([v, l]) => el('option', { value: v, textContent: l }))),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '归入项目（含暂缓项目）' }),
              el('select', { className: 'ym-sel', value: wi.targetProjectId, onChange: (e) => { wi.targetProjectId = e.target.value; } }, [
                el('option', { value: '', textContent: '不指定（交由分类器自动识别）' }),
                ...projects.map((p) => el('option', { value: p.id, textContent: p.id + ' · ' + (p.title || p.id) })),
              ]),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '按标题/内容筛选预览' }),
              el('input', { type: 'text', className: 'ym-inp', value: wi.query, placeholder: '可选关键词过滤大导出文件', onInput: (e) => { wi.query = e.target.value; } }),
            ]),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '本地路径：支持 .zip 压缩包、已解压文件夹或单个文件（单文件上限 200 MB，可带双引号）' }),
            el('input', { type: 'text', className: 'ym-inp ym-mono', value: wi.filePath, placeholder: '例如 "C:\\Users\\...\\chatgpt-export" 或 .zip / conversations.json', onInput: (e) => { wi.filePath = e.target.value; } }),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '或直接粘贴对话内容 / JSON' }),
            el('textarea', { className: 'ym-ta', style: 'min-height:110px', value: wi.rawText, placeholder: '用户：...\nChatGPT：...', onInput: (e) => { wi.rawText = e.target.value; } }),
          ]),
          el('div', { className: 'ym-between' }, [
            el('label', { className: 'ym-row', style: 'font-size:11.5px;cursor:pointer' }, [
              el('input', { type: 'checkbox', checked: wi.autoTriage !== false, onChange: (e) => { wi.autoTriage = e.target.checked; } }),
              '导入时自动执行零费用 Triage v2（跳过纯寒暄与一次性日志）',
            ]),
            el('div', { className: 'ym-row' }, [
              el('button', { type: 'button', className: 'ym-btn', disabled: wi.loading, onClick: runPreview }, wi.loading ? '解析中…' : '解析并预览会话'),
              (pv && pv.truncated) ? el('button', {
                type: 'button', className: 'ym-btn',
                disabled: wi.loading,
                onClick: () => runImport(true),
              }, '导入全部匹配 (' + pv.matchedConversations + ' 段)') : null,
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-primary',
                disabled: wi.loading || (pv && selectedSet.size === 0),
                onClick: () => runImport(false),
              }, pv ? ('导入所选 (' + selectedSet.size + ' 段)') : '直接导入'),
            ]),
          ]),
          wi.error ? el('div', { className: 'ym-alert is-bad', textContent: '失败原因：' + wi.error }) : null,
          wi.result ? el('div', { className: 'ym-alert is-ok ym-between' }, [
            el('span', { textContent: '已导入 ' + wi.result.sessionsImported + ' 段会话：新增 ' + wi.result.importedTurns + ' 轮，去重跳过 ' + wi.result.duplicateTurns + ' 轮，Triage 冷沉 ' + wi.result.skippedByTriage + ' 轮。' }),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
              onClick: () => { STATE.corpusTab = 'learn'; if (g.ymLoadLearningStatus) g.ymLoadLearningStatus(); triggerRender(); },
            }, '去启动学习 →'),
          ]) : null,
        ]),
        pv ? el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('div', { className: 'ym-row' }, [
              el('h3', { className: 'ym-h3', textContent: '预览会话（' + pv.detectedFormat + '）' }),
              badge('匹配 ' + pv.matchedConversations + ' / ' + pv.totalConversations + ' 段 · ' + pv.totalTurns + ' 轮', 'info'),
              ...(Array.isArray(pv.sourceFiles) && pv.sourceFiles.length > 0
                ? pv.sourceFiles.slice(0, 4).map((fn) => badge(fn))
                : []),
              Array.isArray(pv.sourceFiles) && pv.sourceFiles.length > 4
                ? badge('+' + (pv.sourceFiles.length - 4) + ' 个文件')
                : null,
            ]),
            el('div', { className: 'ym-row' }, [
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => { wi.selectedIds = pvConvs.map((c) => c.sessionId); triggerRender(); } }, '全选'),
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => { wi.selectedIds = []; triggerRender(); } }, '全不选'),
            ]),
          ]),
          pv.truncated ? el('div', { className: 'ym-muted', style: 'font-size:11px', textContent: '共匹配 ' + pv.matchedConversations + ' 段会话，下方仅展示最新 200 段；如需全部入库请点上方「导入全部匹配 (' + pv.matchedConversations + ' 段)」。' }) : null,
          pvConvs.length === 0 ? el('div', { className: 'ym-muted', textContent: '未匹配到有效对话。' }) : el('div', { className: 'ym-tbl-wrap', style: 'max-height:320px;overflow-y:auto' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['选', '标题与首句摘要', '轮数', '日期'].map((h) => el('th', null, h)))),
              el('tbody', null, pvConvs.map((c) => {
                const checked = selectedSet.has(c.sessionId);
                return el('tr', {
                  className: 'is-clickable',
                  onClick: () => {
                    const next = new Set(wi.selectedIds || []);
                    if (next.has(c.sessionId)) next.delete(c.sessionId);
                    else next.add(c.sessionId);
                    wi.selectedIds = [...next];
                    triggerRender();
                  },
                }, [
                  el('td', null, el('input', { type: 'checkbox', checked, onChange: () => {} })),
                  el('td', null, [
                    el('div', { style: 'font-weight:600', textContent: String(c.title || c.sessionId).slice(0, 60) }),
                    el('div', { className: 'ym-muted', style: 'font-size:11px', textContent: String(c.preview || '').slice(0, 88) }),
                  ]),
                  el('td', { className: 'ym-mono', textContent: String(c.turnCount || 0) }),
                  el('td', { className: 'ym-mono ym-muted', textContent: String(c.updatedAt || c.createdAt || '').slice(0, 10) }),
                ]);
              })),
            ]),
          ]),
        ]) : null,
      ]);
    } else if (STATE.corpusTab === 'dream') {
      body = el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '按项目语料消化分布（点击行下钻队列）' }),
          el('button', {
            type: 'button', className: 'ym-pill-btn',
            onClick: () => { STATE.mode = 'settings'; STATE.settingsTab = 'dreaming'; if (g.ymLoadSchedule) g.ymLoadSchedule(); triggerRender(); },
            textContent: '自动定时：' + (dr.enabled ? (dr.scheduleSummary || '已启用') : '未开启'),
          }),
        ]),
        el('div', { className: 'ym-grid-3' }, [
          el('button', { type: 'button', className: 'ym-kpi-btn', onClick: () => { STATE.corpusTab = 'learn'; triggerRender(); } }, [el('div', { className: 'ym-muted', textContent: '今日已跑 / 剩余' }), el('div', { className: 'ym-mono', style: 'font-weight:700', textContent: (dr.runsToday || 0) + ' / ' + (dr.remainingRunsToday || 0) })]),
          el('button', { type: 'button', className: 'ym-kpi-btn', onClick: () => { STATE.corpusTab = 'learn'; triggerRender(); } }, [el('div', { className: 'ym-muted', textContent: '待强模型归纳' }), el('div', { className: 'ym-mono', style: 'font-weight:700', textContent: String(pendingSov) })]),
          el('div', { className: 'ym-subcard' }, [el('div', { className: 'ym-muted', textContent: '活跃学习会话 (PEC)' }), el('div', { className: 'ym-mono', style: 'font-weight:700', textContent: String((snap.v2 && snap.v2.sessionsCount) || 0) })]),
        ]),
        v2Projects.length > 0 ? el('div', { className: 'ym-tbl-wrap' }, [
          el('table', { className: 'ym-tbl' }, [
            el('thead', null, el('tr', null, ['项目 / 来源', '总数', '待分类', '待学', '已学', '无变更', '跳过'].map((h) => el('th', null, h)))),
            el('tbody', null, v2Projects.map((p) => el('tr', {
              className: 'is-clickable',
              title: '点击查看该项目语料队列',
              onClick: () => jumpToQueue('all', p.projectKey || ''),
            }, [
              el('td', { className: 'ym-mono', textContent: String(p.name || p.projectKey || '').slice(0, 26) }),
              el('td', { className: 'ym-mono', textContent: String(p.total || 0) }),
              el('td', { className: 'ym-mono', textContent: String(p.unclassified || 0) }),
              el('td', { className: 'ym-mono', textContent: String(p.readyToLearn || 0) }),
              el('td', { className: 'ym-mono', textContent: String(p.learned || 0) }),
              el('td', { className: 'ym-mono', textContent: String(p.noChange || 0) }),
              el('td', { className: 'ym-mono', textContent: String(p.skipped || 0) }),
            ]))),
          ]),
        ]) : el('div', { className: 'ym-muted', textContent: '暂无按项目统计数据。' }),
      ]);
    } else {
      body = el('section', { className: 'ym-card' }, '请选择上方子标签。');
    }
    return el('div', { className: 'ym-container' }, [overviewCard, liveTaskCard, tabs, body]);
  }

  function renderTodo() {
    const snap = STATE.snapshot || {};
    const hb = (snap.carbon && snap.carbon.holdBuckets) || { sovereign_gate: 0, auth_approval: 0, fact_review: 0, general_draft: 0 };
    const holds = (snap.carbon && snap.carbon.holds) || [];
    const conflicts = STATE.conflictsList || [];
    const awaitingUser = conflicts.filter((c) => c.status === 'awaiting_user');
    const pendingFinal = conflicts.filter((c) => c.status === 'pending_final');
    const openOther = conflicts.filter((c) => c.status !== 'awaiting_user' && c.status !== 'pending_final');
    const activeTodoTab = STATE.todoTab || (awaitingUser.length > 0 ? 'awaiting_user' : pendingFinal.length > 0 ? 'pending_final' : 'open');
    const cands = (STATE.memories || []).filter((m) => m.publication === 'candidate' && m.lifecycle !== 'archived');
    const SIX_LABELS = [
      ['originalIntent', '原有用户意愿'],
      ['newEvidence', '新证据'],
      ['conflictReason', '冲突原因'],
      ['confirmedFacts', '已确认事实'],
      ['decisionNeeded', '需裁决问题'],
      ['recommendation', '建议选项'],
    ];
    return el('div', { className: 'ym-container' }, [
      el('div', { className: 'ym-grid-4' }, [
        ['待用户裁决 (awaiting_user)', awaitingUser.length],
        ['待最终学习 (pending_final)', pendingFinal.length],
        ['其他冲突 (open)', openOther.length],
        ['授权审批 / 事实复核', (hb.auth_approval || 0) + (hb.fact_review || 0)],
      ].map(([lbl, cnt]) => el('div', { className: 'ym-card', style: 'padding:10px' }, [
        el('div', { className: 'ym-muted', style: 'font-size:10.5px', textContent: lbl }),
        el('div', { className: 'ym-mono', style: 'font-size:18px;font-weight:700', textContent: String(cnt) }),
      ]))),
      holds.length > 0 ? el('section', { className: 'ym-card' }, [
        el('h3', { className: 'ym-h3', textContent: '未确认付费挂起（dispatched_unconfirmed）' }),
        ...holds.map((h) => {
          const aid = h.attemptId || h.attempt_id || '';
          const pid = h.profileId || h.profile_id || '';
          const model = h.model || '';
          const resMicros = Number(h.reservedMicros ?? h.reserved_micros ?? 0);
          return el('div', { className: 'ym-between ym-subcard' }, [
            el('span', { className: 'ym-mono', textContent: aid + ' · ' + pid + (model ? ' (' + model + ')' : '') + ' · $' + (resMicros / 1_000_000).toFixed(4) }),
            el('div', { className: 'ym-row' }, [
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
                try {
                  await callTool('ym_dashboard_reconcile_hold', { attemptId: aid, resolution: 'confirmed_unexecuted', confirmed: true });
                  showToast('已确认未扣费并释放');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              } }, '确认未扣费释放'),
              el('button', { type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm', onClick: async () => {
                try {
                  await callTool('ym_dashboard_reconcile_hold', { attemptId: aid, resolution: 'confirmed_billed_discard', confirmed: true });
                  showToast('已确认已扣费并弃置');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              } }, '确认已扣费弃置'),
            ]),
          ]);
        }),
      ]) : null,
      el('div', { className: 'ym-tabs' }, [
        ['awaiting_user', '待用户裁决 (' + awaitingUser.length + ')'],
        ['pending_final', '待最终学习 (' + pendingFinal.length + ')'],
        ['open', '其他开放冲突 (' + openOther.length + ')'],
      ].map(([k, lbl]) => el('button', {
        type: 'button',
        className: 'ym-tab' + (activeTodoTab === k ? ' is-active' : ''),
        onClick: () => { STATE.todoTab = k; triggerRender(); },
        textContent: lbl,
      }))),
      activeTodoTab === 'awaiting_user' ? el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '待用户裁决升级事项（六要素）' }),
          el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => g.ymLoadConflicts && g.ymLoadConflicts() }, '刷新'),
        ]),
        awaitingUser.length === 0 ? el('div', { className: 'ym-muted', textContent: '当前无待用户裁决事项。' }) : null,
        ...awaitingUser.map((cf) => {
          const sx = cf.sixElements || {};
          const props = Array.isArray(cf.proposedOps) ? cf.proposedOps : [];
          const editKey = 'edit_' + cf.conflictId;
          const condKey = 'cond_' + cf.conflictId;
          const openKey = 'open_' + cf.conflictId;
          if (!STATE.conflictEdits) STATE.conflictEdits = {};
          const showEdit = Boolean(STATE.conflictEdits[openKey]);
          return el('div', { className: 'ym-subcard', style: 'display:flex;flex-direction:column;gap:6px' }, [
            el('div', { className: 'ym-between' }, [
              el('div', { className: 'ym-row' }, [
                badge(cf.escalationKind || cf.flagType || 'awaiting_user', 'bad'),
                el('span', { className: 'ym-mono ym-muted', textContent: (cf.id || '') + ' · v' + (cf.caseVersion || 1) }),
              ]),
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => g.ymOpenInspector && g.ymOpenInspector(cf.id, null) }, '查看条目'),
            ]),
            g.ymRichBlock('div', cf.existingTitle || cf.id || ''),
            el('div', { className: 'ym-grid-2', style: 'font-size:11.5px;gap:6px' }, SIX_LABELS.map(([fk, fl]) => el('div', { className: 'ym-spec-cell' }, [
              el('div', { className: 'ym-spec-k', textContent: fl }),
              el('div', { textContent: sx[fk] ? String(sx[fk]) : '—' }),
            ]))),
            props.length > 0 ? el('div', { className: 'ym-subcard', style: 'font-size:11.5px' }, [
              el('div', { className: 'ym-spec-k', textContent: '待裁决建议操作 (' + props.length + ')' }),
              ...props.map((op, idx) => el('div', { className: 'ym-mono ym-muted', style: 'margin-top:3px;white-space:pre-wrap', textContent: '[' + (op.opId || ('proposed-' + idx)) + '] ' + (op.action || 'revise') + ' ' + (op.id || cf.id || '') + '：\n' + String(op.content || '').slice(0, 320) })),
            ]) : null,
            showEdit ? el('div', { style: 'display:flex;flex-direction:column;gap:4px' }, [
              el('textarea', {
                className: 'ym-input',
                rows: 4,
                placeholder: '填写修订后的完整正文（留空则采用建议操作）',
                value: STATE.conflictEdits[editKey] || '',
                onInput: (e) => { STATE.conflictEdits[editKey] = e.target.value; },
              }),
              el('input', {
                className: 'ym-input',
                type: 'text',
                placeholder: '可选：适用条件（逗号分隔）',
                value: STATE.conflictEdits[condKey] || '',
                onInput: (e) => { STATE.conflictEdits[condKey] = e.target.value; },
              }),
            ]) : null,
            el('div', { className: 'ym-row' }, [
              el('button', { type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm', onClick: async () => {
                try {
                  await callTool('ym_v2_conflicts', { action: 'resolve', conflictId: cf.conflictId, resolution: 'uphold_original', expectedCaseVersion: cf.caseVersion || 1, reason: '面板用户裁决：维持原意愿' });
                  showToast('已裁决：维持原意愿');
                  if (g.ymLoadConflicts) g.ymLoadConflicts();
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('裁决失败：' + err.message); }
              } }, '维持原意愿'),
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
                const edited = String(STATE.conflictEdits[editKey] || '').trim();
                const conds = String(STATE.conflictEdits[condKey] || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
                const selectedOpIds = props.map((op, idx) => String(op.opId || ('proposed-' + idx)));
                if (!edited && conds.length === 0 && selectedOpIds.length === 0) {
                  STATE.conflictEdits[openKey] = true;
                  showToast('当前无可执行建议操作，请填写适用条件或修订内容后再提交。');
                  triggerRender();
                  return;
                }
                try {
                  const payload = { action: 'resolve', conflictId: cf.conflictId, resolution: 'narrow_conditions', expectedCaseVersion: cf.caseVersion || 1, reason: '面板用户裁决：收窄适用条件' };
                  if (edited) payload.editedContent = edited;
                  if (conds.length > 0) payload.applicability = conds;
                  if (!edited && conds.length === 0 && selectedOpIds.length > 0) payload.selectedOpIds = selectedOpIds;
                  await callTool('ym_v2_conflicts', payload);
                  showToast('已裁决：收窄适用条件');
                  if (g.ymLoadConflicts) g.ymLoadConflicts();
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('裁决失败：' + err.message); }
              } }, '收窄条件'),
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
                const edited = String(STATE.conflictEdits[editKey] || '').trim();
                const selectedOpIds = props.map((op, idx) => String(op.opId || ('proposed-' + idx)));
                if (!edited && selectedOpIds.length === 0) {
                  STATE.conflictEdits[openKey] = true;
                  showToast('当前无可执行建议操作，请填写修订内容后再提交。');
                  triggerRender();
                  return;
                }
                try {
                  const payload = { action: 'resolve', conflictId: cf.conflictId, resolution: 'correct_objective', expectedCaseVersion: cf.caseVersion || 1, reason: '面板用户裁决：采纳客观纠偏' };
                  if (edited) payload.editedContent = edited;
                  else if (selectedOpIds.length > 0) payload.selectedOpIds = selectedOpIds;
                  await callTool('ym_v2_conflicts', payload);
                  showToast('已裁决：采纳客观纠偏');
                  if (g.ymLoadConflicts) g.ymLoadConflicts();
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('裁决失败：' + err.message); }
              } }, '采纳客观纠偏'),
              el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => {
                STATE.conflictEdits[openKey] = !showEdit;
                triggerRender();
              } }, showEdit ? '收起编辑' : '编辑修订'),
            ]),
          ]);
        }),
      ]) : null,
      activeTodoTab === 'pending_final' ? el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '待最终学习裁决队列 (' + pendingFinal.length + ')' }),
          el('div', { className: 'ym-row' }, [
            pendingFinal.length > 0 ? el('button', { type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm', onClick: async () => {
              try {
                const res = await callTool('ym_final_learning_pack', { action: 'export_pack', subtask: 'adjudication', caseIds: pendingFinal.map((c) => c.conflictId) });
                const pk = (res && res._meta && res._meta.pack) || (res && res.pack) || null;
                showToast(pk ? ('已导出最终学习任务包 ' + pk.packId) : '已导出任务包');
              } catch (err) { showToast('导出失败：' + err.message); }
            } }, '导出全部裁决包') : null,
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => g.ymLoadConflicts && g.ymLoadConflicts() }, '刷新'),
          ]),
        ]),
        pendingFinal.length === 0 ? el('div', { className: 'ym-muted', textContent: '当前无待最终学习案件。' }) : null,
        ...pendingFinal.map((cf) => el('div', { className: 'ym-between ym-subcard' }, [
          el('div', { style: 'min-width:0;flex:1' }, [
            el('div', { className: 'ym-row' }, [
              badge(cf.escalationKind || cf.flagType || 'pending_final', 'warn'),
              el('span', { className: 'ym-mono ym-muted', textContent: ((cf.targetIds && cf.targetIds.join(', ')) || cf.id || '') + ' · v' + (cf.caseVersion || 1) }),
            ]),
            g.ymRichBlock('div', cf.existingTitle || cf.id || ''),
            cf.evidence ? el('div', { className: 'ym-muted', style: 'font-size:11px', textContent: String(cf.evidence).slice(0, 180) }) : null,
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
              try {
                const res = await callTool('ym_final_learning_pack', { action: 'export_pack', subtask: 'adjudication', caseIds: [cf.conflictId] });
                const pk = (res && res._meta && res._meta.pack) || (res && res.pack) || null;
                showToast(pk ? ('已导出任务包 ' + pk.packId) : '已导出任务包');
              } catch (err) { showToast('导出失败：' + err.message); }
            } }, '导出裁决包'),
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
              try {
                await callTool('ym_v2_conflicts', { action: 'resolve', conflictId: cf.conflictId, resolution: 'uphold_original', expectedCaseVersion: cf.caseVersion || 1, reason: '面板用户直接维持原状' });
                showToast('已直接裁决维持原状');
                if (g.ymLoadConflicts) g.ymLoadConflicts();
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast(err.message); }
            } }, '直接维持'),
          ]),
        ])),
      ]) : null,
      activeTodoTab === 'open' && openOther.length > 0 ? el('section', { className: 'ym-card' }, [
        el('h3', { className: 'ym-h3', textContent: '其他开放冲突与复核项 (' + openOther.length + ')' }),
        ...openOther.map((cf) => el('div', { className: 'ym-between ym-subcard' }, [
          el('div', { style: 'min-width:0;flex:1' }, [
            el('div', { className: 'ym-row' }, [
              badge(cf.flagType || cf.reason || 'conflict', 'bad'),
              el('span', { className: 'ym-mono ym-muted', textContent: cf.id || '' }),
            ]),
            g.ymRichBlock('div', cf.existingTitle || cf.id || ''),
            cf.evidence ? el('div', { className: 'ym-muted', style: 'font-size:11px', textContent: String(cf.evidence).slice(0, 160) }) : null,
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
              try {
                await callTool('ym_v2_conflicts', { action: 'resolve', conflictId: cf.conflictId, resolution: 'keep_verified', reason: '面板裁决保留正式版' });
                showToast('已裁决保留正式版');
                if (g.ymLoadConflicts) g.ymLoadConflicts();
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast(err.message); }
            } }, '保留正式版'),
            el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: async () => {
              try {
                await callTool('ym_v2_conflicts', { action: 'resolve', conflictId: cf.conflictId, resolution: 'discard_conflict', reason: '面板忽略冲突' });
                showToast('已忽略该冲突');
                if (g.ymLoadConflicts) g.ymLoadConflicts();
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast(err.message); }
            } }, '忽略'),
          ]),
        ])),
      ]) : (activeTodoTab === 'open' ? el('section', { className: 'ym-card' }, el('div', { className: 'ym-muted', textContent: '当前无其他开放冲突。' })) : null),
      el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '待审候选池 (' + cands.length + ')' }),
          el('button', { type: 'button', className: 'ym-btn ym-btn-sm', onClick: () => g.ymLoadConflicts && g.ymLoadConflicts() }, '刷新冲突'),
        ]),
        cands.length === 0 ? el('div', { className: 'ym-muted', textContent: '当前无待审候选条目。' }) : null,
        ...cands.slice(0, 40).map((c) => el('div', {
          className: 'ym-between ym-subcard', style: 'cursor:pointer',
          onClick: () => g.ymOpenInspector && g.ymOpenInspector(c.id, c.version),
        }, [
          el('div', null, [
            el('div', { className: 'ym-row' }, [
              badge(c.holdBucket || 'general_draft', c.holdBucket === 'sovereign_gate' ? 'info' : c.holdBucket === 'auth_approval' ? 'warn' : ''),
              badge(c.zone || c.type || 'memory'),
            ]),
            g.ymRichBlock('div', c.title || c.id, ''),
          ]),
          el('span', { className: 'ym-muted', textContent: '查看详情 →' }),
        ])),
      ]),
    ]);
  }

  function renderSettings() {
    const settings = STATE.settings || {};
    const profiles = settings.profiles || [];
    const policyVer = settings.policyVersion || 'v0';
    const providers = (Array.isArray(settings.providers) && settings.providers.length > 0) ? settings.providers : [
      { id: 'deepseek', label: 'DeepSeek', defaultProfileId: 'ds', endpoint: 'https://api.deepseek.com/chat/completions', recommendedModels: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'], pricePresets: {} },
      { id: 'gemini', label: 'Google Gemini (OpenAI Compatible)', defaultProfileId: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', recommendedModels: ['gemini-4-neon', 'gemini-2.5-flash'], pricePresets: {} },
      { id: 'openai', label: 'OpenAI', defaultProfileId: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', recommendedModels: ['gpt-4.1-mini', 'gpt-4.1'], pricePresets: {} },
      { id: 'openai-compatible', label: 'OpenAI-Compatible', defaultProfileId: 'custom', endpoint: '', recommendedModels: [], pricePresets: {} },
    ];

    const tabs = el('div', { className: 'ym-tabs' }, [
      ['models', '模型与凭据'],
      ['dreaming', '自动学习'],
      ['usage', '用量与系统'],
      ['export', '双仓隔离与公开导出'],
    ].map(([k, lbl]) => el('button', {
      type: 'button', className: 'ym-tab' + (STATE.settingsTab === k ? ' is-active' : ''),
      onClick: () => {
        STATE.settingsTab = k;
        if (k === 'usage' && g.ymLoadUsage) g.ymLoadUsage();
        if (k === 'dreaming' && g.ymLoadSchedule) g.ymLoadSchedule();
        triggerRender();
      }, textContent: lbl,
    })));

    let body;
    if (STATE.settingsTab === 'models') {
      if (!STATE.selectedProfileId) STATE.selectedProfileId = (profiles[0] && profiles[0].config.id) || '__new__';
      if (!STATE.profileDraft) STATE.profileDraft = buildProfileDraft(STATE.selectedProfileId);
      const d = STATE.profileDraft;
      const spec = providers.find((p) => p.id === d.provider) || providers[0];
      const recModels = spec.recommendedModels || [];
      const isCustomModel = d.model === '__custom__' || (recModels.length > 0 && !recModels.includes(d.model));
      const resolvedModel = isCustomModel ? (d.customModel || d.model) : d.model;
      const preset = (spec.pricePresets && spec.pricePresets[resolvedModel]) || null;
      const stageMatrix = (STATE.snapshot && STATE.snapshot.carbon && STATE.snapshot.carbon.stageMatrix) || {};

      body = el('div', { className: 'ym-grid-5' }, [
        el('section', { className: 'ym-card ym-col-3' }, [
          el('div', { className: 'ym-between' }, [
            el('div', { className: 'ym-row' }, [
              el('h3', { className: 'ym-h3', textContent: '模型档案、本机凭据与连接测试' }),
              !d.isNew ? badge(d.credentialConfigured ? '已配本机 Key' : '缺 Key', d.credentialConfigured ? 'ok' : 'warn') : null,
            ]),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm',
              onClick: () => { STATE.selectedProfileId = '__new__'; STATE.profileDraft = buildProfileDraft('__new__'); STATE.profileTestMsg = ''; triggerRender(); },
            }, '+ 新增模型'),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '选取或新增配置' }),
            el('select', {
              className: 'ym-sel', value: STATE.selectedProfileId,
              onChange: (e) => { STATE.selectedProfileId = e.target.value; STATE.profileDraft = buildProfileDraft(e.target.value); STATE.profileTestMsg = ''; triggerRender(); },
            }, [
              ...profiles.map((p) => el('option', { value: p.config.id, textContent: p.config.id + ' · ' + p.config.model + (p.credential && p.credential.configured ? '' : ' (缺 Key)') })),
              el('option', { value: '__new__', textContent: '+ 新增模型档案' }),
            ]),
          ]),
          el('div', { className: 'ym-grid-2' }, [
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '模型服务' }),
              el('select', {
                className: 'ym-sel', value: d.provider,
                onChange: (e) => {
                  const np = providers.find((p) => p.id === e.target.value) || providers[0];
                  d.provider = np.id;
                  d.endpoint = np.endpoint || '';
                  d.model = (np.recommendedModels && np.recommendedModels[0]) || '__custom__';
                  triggerRender();
                },
              }, providers.map((p) => el('option', { value: p.id, textContent: p.label }))),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '档案 ID' }),
              el('input', { type: 'text', className: 'ym-inp', value: d.id, placeholder: spec.defaultProfileId || 'custom', onInput: (e) => { d.id = e.target.value; } }),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '模型名称' }),
              el('select', {
                className: 'ym-sel', value: isCustomModel ? '__custom__' : d.model,
                onChange: (e) => { d.model = e.target.value; triggerRender(); },
              }, [
                ...recModels.map((m) => el('option', { value: m, textContent: m })),
                el('option', { value: '__custom__', textContent: '自定义模型…' }),
              ]),
            ]),
            isCustomModel ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: '自定义模型名' }),
              el('input', { type: 'text', className: 'ym-inp', value: d.customModel || (recModels.includes(d.model) ? '' : d.model), onInput: (e) => { d.customModel = e.target.value; } }),
            ]) : el('label', { className: 'ym-field' }, [
              el('span', { textContent: '每日预算 (USD)' }),
              el('input', { type: 'number', className: 'ym-inp', value: d.dayBudgetUsd, onInput: (e) => { d.dayBudgetUsd = e.target.value; } }),
            ]),
            el('label', { className: 'ym-field ym-col-2' }, [
              el('span', { textContent: 'API Endpoint (HTTPS)' }),
              el('input', { type: 'text', className: 'ym-inp', value: d.endpoint, onInput: (e) => { d.endpoint = e.target.value; } }),
            ]),
            d.provider === 'deepseek' ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: 'DeepSeek thinking' }),
              el('select', { className: 'ym-sel', value: d.thinking, onChange: (e) => { d.thinking = e.target.value; } }, [
                el('option', { value: 'enabled', textContent: 'enabled' }),
                el('option', { value: 'disabled', textContent: 'disabled' }),
              ]),
            ]) : null,
            d.provider === 'deepseek' ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: 'reasoningEffort' }),
              el('select', { className: 'ym-sel', value: d.reasoningEffort, onChange: (e) => { d.reasoningEffort = e.target.value; } }, [
                el('option', { value: 'low', textContent: 'low' }),
                el('option', { value: 'high', textContent: 'high' }),
                el('option', { value: 'max', textContent: 'max' }),
              ]),
            ]) : null,
            el('label', { className: 'ym-field ym-col-2' }, [
              el('span', { textContent: '本机 API Key（留空表示保留原凭据）' }),
              el('input', { type: 'password', className: 'ym-inp', value: d.apiKey, placeholder: 'sk-… 仅存入系统凭据库，绝不写进仓库', onInput: (e) => { d.apiKey = e.target.value; } }),
            ]),
          ]),
          (preset || d.price) ? el('div', { className: 'ym-subcard ym-between', style: 'font-size:11px' }, [
            el('span', {
              className: 'ym-mono',
              textContent: d.price
                ? ('已存定价：$' + d.price.inputPerMillion + ' / $' + d.price.outputPerMillion + ' per 1M')
                : ('官方预设：$' + preset.inputPerMillion + ' / $' + preset.outputPerMillion + ' per 1M'),
            }),
            preset ? el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm',
              onClick: () => { d.price = preset; showToast('已套用官方定价预设，请点保存'); triggerRender(); },
            }, '套用官方预设') : null,
          ]) : null,
          STATE.profileTestMsg ? el('div', { className: 'ym-alert is-ok', textContent: STATE.profileTestMsg }) : null,
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary',
              onClick: async () => {
                const resolvedId = (d.id || spec.defaultProfileId || 'custom').trim();
                const finalModel = isCustomModel ? (d.customModel || d.model).trim() : d.model;
                const config = {
                  id: resolvedId, provider: d.provider, model: finalModel,
                  credentialRef: (d.credentialRef || resolvedId).trim(),
                  endpoint: d.endpoint.trim() || spec.endpoint || '',
                  outputMode: d.outputMode || 'json',
                  ...(d.provider === 'deepseek' ? { thinking: d.thinking, reasoningEffort: d.reasoningEffort } : {}),
                  ...(d.price ? { price: d.price } : {}),
                  maxInputTokens: Number(d.maxInputTokens) || 160000,
                  maxOutputTokens: Number(d.maxOutputTokens) || 64000,
                  contextWindow: Number(d.contextWindow) || 1048576,
                  timeoutMs: Number(d.timeoutMs) || 240000,
                  limits: { dayMicros: Math.round((Number(d.dayBudgetUsd) || 5) * 1_000_000) },
                };
                const saveArgs = {
                  config,
                  expectedVersion: d.version || settings.emptyVersion || 'v0',
                  ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}),
                };
                try {
                  await callTool('ym_profile_save', saveArgs);
                  d.apiKey = '';
                  STATE.selectedProfileId = resolvedId;
                  STATE.profileDraft = null;
                  showToast('已保存模型档案：' + resolvedId);
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('保存失败：' + err.message); }
              },
            }, '保存模型档案'),
            !d.isNew ? el('button', {
              type: 'button', className: 'ym-btn',
              onClick: async () => {
                try {
                  const res = await callTool('ym_provider_test', { profile: STATE.selectedProfileId, confirmed: true });
                  STATE.profileTestMsg = '测试完成：' + JSON.stringify((res && res._meta && res._meta.test) || res);
                  triggerRender();
                } catch (err) { showToast('测试失败：' + err.message); }
              },
            }, '测试连接') : null,
            !d.isNew ? el('button', {
              type: 'button', className: 'ym-btn',
              onClick: async () => {
                try {
                  await callTool('ym_credential_prompt', { profile: d.id, confirmed: true });
                  STATE.profileDraft = null;
                  showToast('已更新凭据状态');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              },
            }, '弹窗录 Key') : null,
            (!d.isNew && d.credentialConfigured) ? el('button', {
              type: 'button', className: 'ym-btn ym-btn-danger',
              onClick: () => showConfirm('清除本机 Key', '确认从系统凭据管理器清除 ' + d.id + ' 的 Key？', async () => {
                await callTool('ym_credential_delete', { profile: d.id, confirmed: true });
                STATE.profileDraft = null;
                showToast('已清除凭据');
                if (g.ymRefreshAll) g.ymRefreshAll();
              }),
            }, '清除 Key') : null,
            !d.isNew ? el('button', {
              type: 'button', className: 'ym-btn ym-btn-danger',
              onClick: () => showConfirm('删除模型档案', '确认删除档案 ' + d.id + '？', async () => {
                await callTool('ym_profile_delete', { profile: d.id, confirmed: true });
                STATE.selectedProfileId = ''; STATE.profileDraft = null;
                showToast('已删除档案 ' + d.id);
                if (g.ymRefreshAll) g.ymRefreshAll();
              }),
            }, '删除档案') : null,
          ]),
        ]),
        el('section', { className: 'ym-card ym-col-2' }, [
          el('h3', { className: 'ym-h3', textContent: '四级漏斗阶段路由矩阵' }),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '阶段④强模型后端路由 (stage2Backend)' }),
            el('select', {
              className: 'ym-sel',
              value: (STATE.snapshot && STATE.snapshot.dreaming && STATE.snapshot.dreaming.stage2Backend) || 'auto',
              onChange: async (e) => {
                try {
                  await callTool('ym_plugin_settings_update', { set: { stage2Backend: e.target.value } });
                  showToast('已更新阶段④后端路由：' + e.target.value);
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              },
            }, [
              el('option', { value: 'auto', textContent: 'auto（有 sovereignProfile 用外部档案，否则交给工作模型）' }),
              el('option', { value: 'deepseek_max', textContent: 'deepseek_max（DSH 最高推理档 effort=max）' }),
              el('option', { value: 'external_profile', textContent: 'external_profile（指定外部强模型档案）' }),
              el('option', { value: 'work_model', textContent: 'work_model（仅导出任务包给工作模型）' }),
            ]),
          ]),
          el('label', { className: 'ym-field' }, [
            el('span', { textContent: '阶段二强模型档案 (sovereignProfile)' }),
            el('select', {
              className: 'ym-sel',
              value: (STATE.snapshot && STATE.snapshot.dreaming && STATE.snapshot.dreaming.sovereignProfile) || '',
              onChange: async (e) => {
                try {
                  await callTool('ym_dreaming_update', {
                    action: 'save',
                    config: { sovereignProfile: e.target.value || null },
                    expectedVersion: policyVer,
                  });
                  showToast('已更新阶段二强模型绑定');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              },
            }, [
              el('option', { value: '', textContent: '未绑定（仅工作模型直写）' }),
              ...profiles.map((p) => el('option', { value: p.config.id, textContent: p.config.id + ' · ' + p.config.model })),
            ]),
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm',
              onClick: async () => {
                try {
                  const res = await callTool('ym_final_learning_pack', { action: 'export_pack', subtask: 'adjudication' });
                  const pk = (res && res._meta && res._meta.pack) || (res && res.pack) || null;
                  showToast(pk ? ('已生成最终学习任务包 ' + pk.packId) : '无待导出裁决案件');
                } catch (err) { showToast('导出失败：' + err.message); }
              },
            }, '导出最终学习任务包'),
          ]),
          settings.models ? el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['v0.16 角色', '后端 / 档案', '说明'].map((h) => el('th', null, h)))),
              el('tbody', null, [
                ['classification', (settings.models.classification && settings.models.classification.profile) || 'default', '多标签语料分类'],
                ['prelearning', (settings.models.prelearning && settings.models.prelearning.profile) || 'default', '沙盒预学习 (pre:*)'],
                ['formalLearning', (settings.models.formalLearning && settings.models.formalLearning.profile) || 'default', '五分区自治正式学习'],
                ['finalLearning', (settings.models.finalLearning && (settings.models.finalLearning.backend || settings.models.finalLearning.profile)) || 'auto', '跨期归纳与高级裁决'],
              ].map(([role, val, desc]) => el('tr', null, [
                el('td', { className: 'ym-mono', textContent: role }),
                el('td', { className: 'ym-mono', textContent: String(val) }),
                el('td', { textContent: desc }),
              ]))),
            ]),
          ]) : null,
          profiles.length > 0 ? el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['档案', 'allowedPrivacy', 'allowSensitive'].map((h) => el('th', null, h)))),
              el('tbody', null, profiles.map((p) => {
                const da = (p.config && p.config.dataAccess) || {};
                const ap = Array.isArray(da.allowedPrivacy) ? da.allowedPrivacy.join(',') : 'default';
                const as = da.allowSensitive === undefined ? 'default' : (da.allowSensitive ? 'true' : 'false');
                return el('tr', null, [
                  el('td', { className: 'ym-mono', textContent: p.config.id }),
                  el('td', { className: 'ym-mono', textContent: ap }),
                  el('td', { className: 'ym-mono', textContent: as }),
                ]);
              })),
            ]),
          ]) : null,
          Object.keys(stageMatrix).length > 0 ? el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['模式', 'thinking', 'effort', 'maxOut'].map((h) => el('th', null, h)))),
              el('tbody', null, Object.entries(stageMatrix).map(([m, cfg]) => el('tr', null, [
                el('td', { className: 'ym-mono', textContent: m }),
                el('td', { className: 'ym-mono', textContent: String((cfg && cfg.thinking) || '—') }),
                el('td', { className: 'ym-mono', textContent: String((cfg && cfg.reasoningEffort) || '—') }),
                el('td', { className: 'ym-mono', textContent: String((cfg && cfg.maxOutputTokens) || '—') }),
              ]))),
            ]),
          ]) : el('div', { className: 'ym-subcard ym-muted', textContent: '① classification / ② prelearning / ③ formal_learning · feedback_learning · alias_backfill；④ sovereign_synthesis / timeline_consolidation / knowledge_distillation' }),
        ]),
      ]);
    } else if (STATE.settingsTab === 'dreaming') {
      const dr = (STATE.snapshot && STATE.snapshot.dreaming) || {};
      const trig = dr.trigger || {};
      const paused = Boolean(STATE.snapshot && STATE.snapshot.corpus && STATE.snapshot.corpus.paused);
      const sched = STATE.scheduleStatus || dr.schedule || {};
      const selProf = el('select', { className: 'ym-sel', value: (STATE.snapshot && STATE.snapshot.profile) || 'ds' },
        profiles.map((p) => el('option', { value: p.config.id, textContent: p.config.id + ' · ' + p.config.model })));
      const selMode = el('select', { className: 'ym-sel', value: trig.scheduleMode || 'daily' }, [
        el('option', { value: 'daily', textContent: '每天定点 (daily)' }),
        el('option', { value: 'interval', textContent: '固定周期 (interval)' }),
      ]);
      const inpDailyAt = el('input', { type: 'text', className: 'ym-inp', value: trig.dailyAt || '03:00', placeholder: '03:00' });
      const inpInterval = el('input', { type: 'number', className: 'ym-inp', value: String(trig.intervalMinutes || 180) });
      const inpIdle = el('input', { type: 'number', className: 'ym-inp', value: String(trig.idleMinutes ?? 20) });
      const inpCool = el('input', { type: 'number', className: 'ym-inp', value: String(trig.cooldownMinutes ?? 60) });
      const flCfg = dr.finalLearning || {};
      const flSched = dr.finalLearningSchedule || {};
      const chkFlEnabled = el('input', { type: 'checkbox', checked: Boolean(flCfg.enabled) });
      const selFlBackend = el('select', { className: 'ym-sel', value: dr.stage2Backend || 'auto' }, [
        el('option', { value: 'auto', textContent: 'auto（有档案自动调度）' }),
        el('option', { value: 'external_profile', textContent: 'external_profile（指定强档案）' }),
        el('option', { value: 'deepseek_max', textContent: 'deepseek_max（DS max）' }),
        el('option', { value: 'work_model', textContent: 'work_model（仅工作模型包）' }),
      ]);
      const selFlProf = el('select', { className: 'ym-sel', value: dr.sovereignProfile || '' }, [
        el('option', { value: '', textContent: '未绑定' }),
        ...profiles.map((p) => el('option', { value: p.config.id, textContent: p.config.id + ' · ' + p.config.model })),
      ]);
      const selFlMode = el('select', { className: 'ym-sel', value: flCfg.scheduleMode || 'daily' }, [
        el('option', { value: 'daily', textContent: '每天定点 (daily)' }),
        el('option', { value: 'interval', textContent: '固定间隔 (interval)' }),
      ]);
      const selFlPeriodic = el('select', { className: 'ym-sel', value: flCfg.periodicMode || 'vault_atlas' }, [
        el('option', { value: 'vault_atlas', textContent: 'vault_atlas（方案 C：全库冻结图谱）' }),
        el('option', { value: 'scope_rotation', textContent: 'scope_rotation（按域/项目轮转）' }),
      ]);
      const inpFlDailyAt = el('input', { type: 'text', className: 'ym-inp', value: flCfg.dailyAt || '03:30', placeholder: '03:30' });
      const inpFlIntHr = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.intervalHours ?? 24) });
      const inpFlCoolHr = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.cooldownHours ?? 168) });
      const inpFlMinChg = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.minChangedEntries ?? 8) });
      const inpFlMinP = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.minPressureScore ?? 30) });
      const inpFlMaxMonth = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.maxRunsPerMonth ?? 4) });
      const inpFlBudget = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.monthlyBudgetSoftUsd ?? 10) });
      const inpFlMaxDay = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.maxRunsPerDay ?? 1) });
      const inpFlMaxTgt = el('input', { type: 'number', className: 'ym-inp', value: String(flCfg.maxTargetsPerRun ?? 25) });
      const chkFlAdj = el('input', { type: 'checkbox', checked: flCfg.autoAdjudication !== false });
      const chkFlDist = el('input', { type: 'checkbox', checked: flCfg.autoDistillation !== false });
      const chkFlSyn = el('input', { type: 'checkbox', checked: flCfg.autoSynthesis !== false });
      const chkFlAud = el('input', { type: 'checkbox', checked: flCfg.autoRelearnAudit !== false });
      body = el('div', { style: 'display:flex;flex-direction:column;gap:12px' }, [
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '自动学习策略与定时' }),
            el('div', { className: 'ym-row' }, [
              badge(paused ? '全局已暂停' : '正常监听', paused ? 'warn' : 'ok'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                onClick: async () => {
                  try {
                    await callTool('ym_corpus_pause', { paused: !paused });
                    showToast(!paused ? '已暂停队列领取' : '已恢复队列领取');
                    if (g.ymRefreshAll) g.ymRefreshAll();
                  } catch (err) { showToast(err.message); }
                },
              }, paused ? '恢复队列' : '暂停队列'),
            ]),
          ]),
          el('div', { className: 'ym-grid-3' }, [
            el('label', { className: 'ym-field' }, [el('span', { textContent: '阶段一自动学习档案' }), selProf]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '触发方式' }), selMode]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '每天时刻 (HH:MM)' }), inpDailyAt]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '周期 (分钟)' }), inpInterval]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '空闲阈值 (分钟)' }), inpIdle]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '冷却时间 (分钟)' }), inpCool]),
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary',
              onClick: async () => {
                try {
                  await callTool('ym_dreaming_update', {
                    action: 'save',
                    config: {
                      enabled: true,
                      allowRemote: true,
                      profile: selProf.value,
                      trigger: {
                        scheduleMode: selMode.value,
                        dailyAt: inpDailyAt.value.trim() || '03:00',
                        intervalMinutes: Number(inpInterval.value) || 180,
                        idleMinutes: Number(inpIdle.value) || 0,
                        cooldownMinutes: Number(inpCool.value) || 0,
                      },
                    },
                    expectedVersion: policyVer,
                  });
                  showToast('已保存自动学习策略');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              },
            }, '启用并保存策略'),
            el('button', {
              type: 'button', className: 'ym-btn',
              onClick: async () => {
                try {
                  await callTool('ym_dreaming_update', { action: 'disable', expectedVersion: policyVer });
                  showToast('已关闭自动学习');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast(err.message); }
              },
            }, '关闭自动学习'),
          ]),
        ]),
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '强模型自动学习（方案 C · 最终学习）' }),
            el('div', { className: 'ym-row' }, [
              badge(flSched.available ? ((flSched.backend || 'auto') + (flSched.profileId ? ' · ' + flSched.profileId : '')) : '不可用', flSched.available ? 'ok' : 'warn'),
              badge(flCfg.enabled ? '周期已启用' : '周期未启用', flCfg.enabled ? 'ok' : ''),
              badge(flSched.hasBaseline ? '基线已标定' : '未标定基线', flSched.hasBaseline ? 'ok' : 'warn'),
              badge('本月 $' + Number(flSched.monthlyFinalSpendUsd || 0).toFixed(2) + '/$' + Number(flSched.monthlyBudgetSoftUsd ?? flCfg.monthlyBudgetSoftUsd ?? 10).toFixed(0), 'info'),
            ]),
          ]),
          el('div', { className: 'ym-muted', style: 'font-size:11.5px', textContent: '状态：' + (flSched.reason || 'idle') + (flSched.radarSummary ? (' · L0 压力分 P=' + flSched.radarSummary.pressureScore + '（变动 ' + flSched.radarSummary.deltaChangedCount + ' 条）') : '') + ' · 本月 ' + (flSched.periodicRunsThisMonth || 0) + '/' + (flSched.maxRunsPerMonth || flCfg.maxRunsPerMonth || 4) + ' 次' }),
          el('label', { className: 'ym-row', style: 'font-size:11.5px;cursor:pointer' }, [
            chkFlEnabled,
            el('span', { textContent: '启用周期强模型自动学习（L0 雷达门控 + 独立低频调度，不随 3 分钟快速触发器空跑）' }),
          ]),
          el('div', { className: 'ym-grid-3' }, [
            el('label', { className: 'ym-field' }, [el('span', { textContent: '周期策略 (periodicMode)' }), selFlPeriodic]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '强模型后端 (stage2Backend)' }), selFlBackend]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '强模型档案 (sovereignProfile)' }), selFlProf]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '触发模式' }), selFlMode]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '每天时刻 (HH:MM)' }), inpFlDailyAt]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '冷却 (小时)' }), inpFlCoolHr]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '最小变动条目数' }), inpFlMinChg]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '最小压力分 P' }), inpFlMinP]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '月预算软上限 ($)' }), inpFlBudget]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '每月周期上限 (次)' }), inpFlMaxMonth]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '每日周期上限 (次)' }), inpFlMaxDay]),
            el('label', { className: 'ym-field' }, [el('span', { textContent: '单次目标/深读上限' }), inpFlMaxTgt]),
          ]),
          el('div', { className: 'ym-row', style: 'flex-wrap:wrap;gap:12px;font-size:11.5px' }, [
            el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkFlAdj, '自动裁决']),
            el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkFlDist, '领域精炼']),
            el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkFlSyn, '跨期综合']),
            el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkFlAud, '重学审计']),
          ]),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary',
              onClick: async () => {
                try {
                  await callTool('ym_dreaming_update', {
                    action: 'save',
                    config: {
                      stage2Backend: selFlBackend.value,
                      sovereignProfile: selFlProf.value || null,
                      finalLearning: {
                        enabled: Boolean(chkFlEnabled.checked),
                        periodicMode: selFlPeriodic.value,
                        scheduleMode: selFlMode.value,
                        dailyAt: inpFlDailyAt.value.trim() || '03:30',
                        intervalHours: Number(inpFlIntHr.value) || 24,
                        cooldownHours: Number(inpFlCoolHr.value) || 168,
                        minChangedEntries: Number(inpFlMinChg.value) || 8,
                        minPressureScore: Number(inpFlMinP.value) || 30,
                        maxRunsPerDay: Number(inpFlMaxDay.value) || 1,
                        maxRunsPerMonth: Number(inpFlMaxMonth.value) || 4,
                        monthlyBudgetSoftUsd: Number(inpFlBudget.value) || 10,
                        maxTargetsPerRun: Number(inpFlMaxTgt.value) || 25,
                        autoAdjudication: Boolean(chkFlAdj.checked),
                        autoDistillation: Boolean(chkFlDist.checked),
                        autoSynthesis: Boolean(chkFlSyn.checked),
                        autoRelearnAudit: Boolean(chkFlAud.checked),
                      },
                    },
                    expectedVersion: policyVer,
                  });
                  showToast('已保存强模型自动学习策略');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('保存失败：' + err.message); }
              },
            }, '保存强模型自动学习策略'),
            el('button', {
              type: 'button', className: 'ym-btn',
              onClick: async () => {
                try {
                  const r = await callTool('ym_final_learning_pack', { action: 'radar' });
                  const rd = (r && r._meta && r._meta.radar) || (r && r.radar) || null;
                  showToast(rd ? ('L0 雷达：P=' + rd.pressureScore + ' · 变动 ' + rd.summary.deltaChangedCount + ' · 重复簇 ' + rd.summary.duplicateClustersCount + ' · 漂移 ' + rd.summary.belongsToDriftCount) : '雷达为空');
                } catch (err) { showToast('雷达扫描失败：' + err.message); }
              },
            }, 'L0 雷达体检'),
            el('button', {
              type: 'button', className: 'ym-btn',
              onClick: () => showConfirm('标定当前全库基线', '将当前已发布条目版本集合标定为 L2 增量起点（零 API 费用，避免首次冷启动连刷）。确认？', async () => {
                try {
                  const r = await callTool('ym_final_learning_pack', { action: 'seed_baseline', confirmed: true });
                  const b = (r && r._meta && r._meta.baseline) || (r && r.baseline) || {};
                  showToast('已标定基线：' + (b.entryCount || 0) + ' 条');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('标定失败：' + err.message); }
              }),
            }, '标定当前基线'),
            el('button', {
              type: 'button', className: 'ym-btn',
              onClick: () => showConfirm('立即运行强模型学习', '确认按当前排期或默认领域精炼立即调用强模型执行一次最终学习？', async () => {
                try {
                  const res = await callTool('ym_final_learning_pack', { action: 'run_auto', force: true, confirmed: true });
                  const out = (res && res._meta) || res || {};
                  showToast(out.started ? ('已启动：' + (out.subtask || 'final_learning')) : ('未启动：' + (out.reason || out.status || '')));
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('启动失败：' + err.message); }
              }),
            }, '立即运行强模型学习'),
          ]),
        ]),
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: 'Windows 计划任务' }),
            badge(sched.installed ? '已安装' : '未安装', sched.installed ? 'ok' : ''),
          ]),
          el('div', { className: 'ym-muted', textContent: sched.supported === false ? '当前系统不支持计划任务管理' : ('当前计划：' + (dr.scheduleSummary || '未启用')) }),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm',
              onClick: async () => {
                try {
                  await callTool('ym_dreaming_schedule', { action: 'install', confirmed: true });
                  showToast('已安装 Windows 计划任务');
                  if (g.ymLoadSchedule) g.ymLoadSchedule();
                } catch (err) { showToast(err.message); }
              },
            }, '安装计划任务'),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm',
              onClick: async () => {
                try {
                  await callTool('ym_dreaming_schedule', { action: 'uninstall', confirmed: true });
                  showToast('已卸载 Windows 计划任务');
                  if (g.ymLoadSchedule) g.ymLoadSchedule();
                } catch (err) { showToast(err.message); }
              },
            }, '卸载计划任务'),
          ]),
        ]),
      ]);
    } else if (STATE.settingsTab === 'usage') {
      const u = STATE.usageReport || {};
      const daily = Array.isArray(u.dailySeries) ? u.dailySeries.slice(-7) : [];
      const maxVal = Math.max(1, ...daily.map((d) => Number((d.costUsd || 0) * 1000 + (d.requests || 0))));
      const heat = Array.isArray(u.heatmap) ? u.heatmap.slice(-70) : [];
      const rt = STATE.runtime || {};
      const profileRows = Array.isArray(u.profiles) ? u.profiles : [];
      const balItems = (STATE.balances && Array.isArray(STATE.balances.items)) ? STATE.balances.items : [];
      const selectedDay = STATE.usageSelectedDay;
      const drafts = STATE.balanceEditDrafts || (STATE.balanceEditDrafts = {});

      body = el('div', { style: 'display:flex;flex-direction:column;gap:12px' }, [
        el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('div', { className: 'ym-row' }, [
              el('h3', { className: 'ym-h3', textContent: '模型账户余额与充值追踪' }),
              STATE.balances && STATE.balances.checkedAt ? badge('更新于 ' + fmtTime(STATE.balances.checkedAt)) : null,
            ]),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
              disabled: Boolean(STATE.balancesLoading),
              onClick: () => g.ymLoadBalances && g.ymLoadBalances(true),
            }, STATE.balancesLoading ? '查询中…' : '刷新实时余额'),
          ]),
          balItems.length === 0
            ? el('div', { className: 'ym-muted', textContent: STATE.balancesLoading ? '正在查询 DeepSeek 余额与 Gemini 预充账本…' : '点击右上角「刷新实时余额」读取各模型账户状态。' })
            : el('div', { className: 'ym-grid-2' }, balItems.map((b) => {
                if (b.mode === 'live_api') {
                  const sym = b.currency === 'CNY' ? '¥' : '$';
                  return el('div', { className: 'ym-balance-card' }, [
                    el('div', { className: 'ym-between' }, [
                      el('div', { className: 'ym-row' }, [
                        badge(b.provider + ' · 实时 API', b.ok ? 'ok' : 'bad'),
                        el('span', { className: 'ym-mono ym-muted', style: 'font-size:11px', textContent: b.profileId + ' / ' + b.model }),
                      ]),
                      b.billingUrl ? el('button', {
                        type: 'button', className: 'ym-btn ym-btn-sm',
                        onClick: () => g.YM.openHostLink && g.YM.openHostLink(b.billingUrl),
                      }, '充值 ↗') : null,
                    ]),
                    b.ok
                      ? el('div', { className: 'ym-balance-num', style: 'color:var(--ym-success)', textContent: sym + b.totalBalance + ' ' + b.currency })
                      : el('div', { className: 'ym-muted', style: 'color:var(--ym-error)', textContent: '查询失败：' + (b.error || '未知错误') }),
                    el('div', { className: 'ym-muted ym-mono', style: 'font-size:11px', textContent: (b.ok ? ('充值 ' + sym + (b.toppedUpBalance || '0') + ' · 赠送 ' + sym + (b.grantedBalance || '0') + ' · ') : '') + '本地今日 $' + Number(b.todayUsedUsd || 0).toFixed(4) + ' · 本月 $' + Number(b.monthUsedUsd || 0).toFixed(4) }),
                  ]);
                }
                const draftVal = drafts[b.profileId] !== undefined ? drafts[b.profileId] : (b.baselineUsd != null ? String(b.baselineUsd) : '');
                return el('div', { className: 'ym-balance-card' }, [
                  el('div', { className: 'ym-between' }, [
                    el('div', { className: 'ym-row' }, [
                      badge(b.provider + ' · 预充账本追踪', 'info'),
                      el('span', { className: 'ym-mono ym-muted', style: 'font-size:11px', textContent: b.profileId + ' / ' + b.model }),
                    ]),
                    b.billingUrl ? el('button', {
                      type: 'button', className: 'ym-btn ym-btn-sm',
                      onClick: () => g.YM.openHostLink && g.YM.openHostLink(b.billingUrl),
                    }, 'AI Studio 账单 ↗') : null,
                  ]),
                  el('div', { className: 'ym-balance-num', style: b.estimatedRemainingUsd != null ? 'color:var(--ym-primary)' : 'color:var(--ym-muted)', textContent: b.estimatedRemainingUsd != null ? ('估算剩余 $' + b.estimatedRemainingUsd.toFixed(2)) : '未设预充基准' }),
                  el('div', { className: 'ym-muted', style: 'font-size:11px', textContent: b.note || '' }),
                  el('div', { className: 'ym-row', style: 'gap:6px;flex-wrap:nowrap' }, [
                    el('input', {
                      type: 'number', className: 'ym-inp ym-mono', style: 'max-width:140px;height:26px',
                      placeholder: '当前余额 USD', value: draftVal,
                      onInput: (e) => { drafts[b.profileId] = e.target.value; },
                    }),
                    el('button', {
                      type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
                      onClick: async () => {
                        try {
                          const raw = String(drafts[b.profileId] !== undefined ? drafts[b.profileId] : draftVal).trim();
                          const res = await callTool('ym_provider_balance', {
                            action: 'set_baseline',
                            profileId: b.profileId,
                            baselineUsd: raw === '' ? null : Number(raw),
                            currency: 'USD',
                          });
                          STATE.balances = (res && res._meta && res._meta.balances) || (res && res.balances) || STATE.balances;
                          showToast('已更新 ' + b.profileId + ' 预充余额基准');
                          triggerRender();
                        } catch (err) { showToast('保存失败：' + err.message); }
                      },
                    }, '保存基准'),
                    el('span', { className: 'ym-mono ym-muted', style: 'font-size:10.5px', textContent: '基准后已用 $' + Number(b.spentSinceBaselineUsd || 0).toFixed(4) + ' · 本月 $' + Number(b.monthUsedUsd || 0).toFixed(4) }),
                  ]),
                ]);
              })),
        ]),
        el('div', { className: 'ym-between' }, [
          el('div', { className: 'ym-tabs' }, [['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天'], ['all', '全部']].map(([k, lbl]) => el('button', {
            type: 'button', className: 'ym-tab' + (STATE.usagePeriod === k ? ' is-active' : ''),
            onClick: () => { STATE.usagePeriod = k; STATE.usageSelectedDay = null; if (g.ymLoadUsage) g.ymLoadUsage(); }, textContent: lbl,
          }))),
          el('span', { className: 'ym-mono ym-muted', textContent: 'v' + ((STATE.snapshot && STATE.snapshot.system && STATE.snapshot.system.version) || '1.0.0-beta.3') + ' · dashboard-v5' }),
        ]),
        el('div', { className: 'ym-grid-3' }, [
          el('div', { className: 'ym-grid-2' }, [
            ['API 请求', String(u.requests || 0), () => { STATE.usagePeriod = 'all'; if (g.ymLoadUsage) g.ymLoadUsage(); }],
            ['Token', String((u.usage && u.usage.totalTokens && u.usage.totalTokens.knownTotal) || 0), () => { STATE.usagePeriod = '30d'; if (g.ymLoadUsage) g.ymLoadUsage(); }],
            ['预估费用', '$' + (((u.costMicros && u.costMicros.knownTotal) || 0) / 1_000_000).toFixed(4), () => g.ymLoadBalances && g.ymLoadBalances(true)],
            ['冻结待对账', '$' + (((u.costMicros && u.costMicros.frozenMicros) || 0) / 1_000_000).toFixed(4), () => { STATE.mode = 'todo'; if (g.ymLoadConflicts) g.ymLoadConflicts(); triggerRender(); }],
          ].map(([l, v, onClk]) => el('button', { type: 'button', className: 'ym-kpi-btn', onClick: onClk }, [
            el('div', { className: 'ym-muted', style: 'font-size:10.5px', textContent: l }),
            el('div', { className: 'ym-mono', style: 'font-size:14px;font-weight:700', textContent: v }),
          ]))),
          el('section', { className: 'ym-card' }, [
            el('div', { className: 'ym-between' }, [
              el('h3', { className: 'ym-h3', textContent: '近 7 天用量趋势' }),
              selectedDay ? el('span', { className: 'ym-mono ym-muted', style: 'font-size:10px', textContent: selectedDay.date + ' · ' + selectedDay.requests + '次 · $' + Number(selectedDay.costUsd || 0).toFixed(4) }) : null,
            ]),
            el('div', { className: 'ym-bars' }, daily.map((d) => {
              const h = Math.max(6, Math.round((((d.costUsd || 0) * 1000 + (d.requests || 0)) / maxVal) * 68));
              const isSel = selectedDay && selectedDay.date === d.date;
              return el('div', {
                className: 'ym-bar-col is-clickable' + (isSel ? ' is-selected' : ''),
                title: d.date + '：' + (d.requests || 0) + ' 次请求 · $' + Number(d.costUsd || 0).toFixed(4),
                onClick: () => { STATE.usageSelectedDay = d; triggerRender(); },
              }, [
                el('div', { className: 'ym-bar-pair' }, [
                  el('div', { className: 'ym-bar', style: 'height:' + h + 'px' }),
                  el('div', { className: 'ym-bar is-cost', style: 'height:' + Math.max(4, Math.round(h * 0.72)) + 'px' }),
                ]),
                el('span', { className: 'ym-mono ym-muted', style: 'font-size:9px', textContent: String(d.date || '').slice(-5) }),
              ]);
            })),
          ]),
          el('section', { className: 'ym-card' }, [
            el('div', { className: 'ym-between' }, [
              el('h3', { className: 'ym-h3', textContent: '10 周活跃度' }),
              el('span', { className: 'ym-muted', style: 'font-size:10px', textContent: '悬停/点击看当日明细' }),
            ]),
            el('div', { className: 'ym-heatmap' }, (heat.length === 70 ? heat : new Array(70).fill({ date: '', requests: 0, costUsd: 0 })).map((c) => {
              const n = Number(c.requests || 0);
              const op = n === 0 ? '0.12' : n < 3 ? '0.35' : n < 8 ? '0.62' : '1';
              return el('span', {
                className: 'ym-heat-cell is-clickable',
                style: 'opacity:' + op,
                title: (c.date || '无数据') + '：' + n + ' 次请求 · $' + Number(c.costUsd || 0).toFixed(4),
                onClick: () => { STATE.usageSelectedDay = c; triggerRender(); },
              });
            })),
          ]),
        ]),
        profileRows.length > 0 ? el('section', { className: 'ym-card' }, [
          el('div', { className: 'ym-between' }, [
            el('h3', { className: 'ym-h3', textContent: '按模型档案分账（点击直达模型配置）' }),
          ]),
          el('div', { className: 'ym-tbl-wrap' }, [
            el('table', { className: 'ym-tbl' }, [
              el('thead', null, el('tr', null, ['档案', '模型', '请求数', 'Token', '已知费用'].map((h) => el('th', null, h)))),
              el('tbody', null, profileRows.map((p) => el('tr', {
                className: 'is-clickable',
                title: '点击编辑 ' + p.profileId + ' 模型档案',
                onClick: () => {
                  STATE.selectedProfileId = p.profileId;
                  STATE.profileDraft = null;
                  STATE.settingsTab = 'models';
                  triggerRender();
                },
              }, [
                el('td', { className: 'ym-mono', textContent: p.profileId || '' }),
                el('td', { className: 'ym-mono', textContent: (p.provider || '') + '/' + (p.model || '') }),
                el('td', { className: 'ym-mono', textContent: String(p.requests || 0) }),
                el('td', { className: 'ym-mono', textContent: String((p.usage && p.usage.totalTokens && p.usage.totalTokens.knownTotal) || 0) }),
                el('td', { className: 'ym-mono', textContent: '$' + (((p.costMicros && p.costMicros.knownTotal) || 0) / 1_000_000).toFixed(4) }),
              ]))),
            ]),
          ]),
        ]) : null,
        el('section', { className: 'ym-card' }, [
          el('h3', { className: 'ym-h3', textContent: '运行环境与双模式 MCP 重启' }),
          el('div', { className: 'ym-mono ym-muted', textContent: 'PID ' + (rt.pid || '—') + ' · Worker Gen ' + (rt.workerGeneration || '—') + ' · SQLite 28+15' }),
          el('div', { className: 'ym-row' }, [
            el('button', { type: 'button', className: 'ym-btn ym-btn-primary', onClick: () => g.ymRestartMcp && g.ymRestartMcp('worker') }, '热重载后台引擎'),
            el('button', { type: 'button', className: 'ym-btn ym-btn-danger', onClick: () => showConfirm('彻底退出 MCP 进程', '确认退出当前 MCP 进程以便宿主拉起最新版本？', () => g.ymRestartMcp && g.ymRestartMcp('process')) }, '彻底退出 MCP 进程'),
          ]),
        ]),
        (() => {
          const upd = STATE.updateInfo || (STATE.snapshot && STATE.snapshot.system && STATE.snapshot.system.update) || {};
          const draft = STATE.updateConfigDraft || (STATE.updateConfigDraft = {
            enabled: upd.enabled !== false,
            autoUpdate: upd.autoUpdate !== false,
            channel: upd.channel || 'auto',
          });
          const chkEn = el('input', { type: 'checkbox', checked: Boolean(draft.enabled), onChange: (e) => { draft.enabled = Boolean(e.target.checked); } });
          const chkAuto = el('input', { type: 'checkbox', checked: Boolean(draft.autoUpdate), onChange: (e) => { draft.autoUpdate = Boolean(e.target.checked); } });
          const selCh = el('select', { className: 'ym-sel', value: draft.channel, onChange: (e) => { draft.channel = e.target.value; } }, [
            el('option', { value: 'auto', textContent: 'auto（随当前通道）' }),
            el('option', { value: 'stable', textContent: 'stable（仅正式版）' }),
            el('option', { value: 'beta', textContent: 'beta（含预发布）' }),
          ]);
          const modeLabel = upd.installMode === 'git_private_dev'
            ? '私有开发仓（禁自动覆盖）'
            : upd.installMode === 'git_public'
              ? (upd.canAutoUpdate ? '公开仓（可自动更新）' : ('公开仓（' + (upd.autoUpdateSkipReason || '有本地改动') + '）'))
              : '独立安装包（可自动更新）';
          return el('section', { className: 'ym-card' }, [
            el('div', { className: 'ym-between' }, [
              el('div', { className: 'ym-row' }, [
                el('h3', { className: 'ym-h3', textContent: '插件版本检测与自动更新' }),
                badge('当前 v' + (upd.currentVersion || '1.0.0-beta.3'), 'info'),
                upd.hasUpdate ? badge('新版 v' + upd.latestVersion, 'warn') : (upd.latestVersion ? badge('已是最新', 'ok') : null),
              ]),
              badge(modeLabel, upd.canAutoUpdate ? 'ok' : ''),
            ]),
            el('div', { className: 'ym-muted ym-mono', style: 'font-size:11px', textContent: '仓库：' + (upd.repo || 'YM-XH/carbon-memory') + ' · 上次检查：' + fmtTime(upd.checkedAt) + (upd.lastUpdate && upd.lastUpdate.at ? (' · 上次更新：' + fmtTime(upd.lastUpdate.at) + (upd.lastUpdate.ok ? (' → v' + upd.lastUpdate.toVersion) : '（失败已回滚）')) : '') }),
            upd.error ? el('div', { className: 'ym-muted', style: 'font-size:11px;color:var(--ym-error)', textContent: '最近检查异常：' + upd.error }) : null,
            el('div', { className: 'ym-row', style: 'flex-wrap:wrap;gap:12px;font-size:11.5px' }, [
              el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkEn, el('span', { textContent: '启用新版本检测（每 24 小时）' })]),
              el('label', { className: 'ym-row', style: 'gap:4px;cursor:pointer' }, [chkAuto, el('span', { textContent: '发现新版自动无损更新' })]),
              el('label', { className: 'ym-row', style: 'gap:4px' }, [el('span', { textContent: '通道' }), selCh]),
            ]),
            el('div', { className: 'ym-row' }, [
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                disabled: Boolean(STATE.updateChecking),
                onClick: () => g.ymCheckPluginUpdate && g.ymCheckPluginUpdate(true),
              }, STATE.updateChecking ? '检查中…' : '立即检查更新'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
                onClick: async () => {
                  try {
                    const res = await callTool('ym_plugin_update', {
                      action: 'config',
                      enabled: Boolean(chkEn.checked),
                      autoUpdate: Boolean(chkAuto.checked),
                      channel: selCh.value,
                    });
                    const nextUpd = (res && res._meta && res._meta.update) || (res && res.update) || null;
                    if (nextUpd) STATE.updateInfo = nextUpd;
                    STATE.updateConfigDraft = null;
                    showToast('已保存插件更新策略');
                    triggerRender();
                  } catch (err) { showToast('保存失败：' + err.message); }
                },
              }, '保存更新策略'),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm ym-btn-primary',
                disabled: Boolean(STATE.updateApplying || !upd.hasUpdate || !upd.canAutoUpdate),
                onClick: () => showConfirm(
                  '立即自动更新至 v' + (upd.latestVersion || ''),
                  '仅覆盖白名单代码文件，绝不触碰 memory/、corpus/、config/ 与 .ym-runtime/；失败自动回滚。确认更新并热重载？',
                  () => g.ymApplyPluginUpdate && g.ymApplyPluginUpdate(),
                ),
              }, STATE.updateApplying ? '更新中…' : '立即自动更新'),
              upd.releaseUrl ? el('button', {
                type: 'button', className: 'ym-btn ym-btn-sm',
                onClick: () => g.YM.openHostLink && g.YM.openHostLink(upd.releaseUrl),
              }, 'Release 页面 ↗') : null,
            ]),
          ]);
        })(),
      ]);
    } else {
      body = el('section', { className: 'ym-card' }, [
        el('div', { className: 'ym-between' }, [
          el('h3', { className: 'ym-h3', textContent: '双仓隔离与纯公开框架导出 (export:public)' }),
          el('div', { className: 'ym-row' }, [
            el('button', { type: 'button', className: 'ym-btn', onClick: () => runExport(true) }, '预演 (--dry-run)'),
            el('button', { type: 'button', className: 'ym-btn ym-btn-primary', onClick: () => runExport(false) }, '执行白名单导出'),
          ]),
        ]),
        el('p', { className: 'ym-muted', textContent: '覆盖扫描 src/、ui-src/、memory/、config/、plugins/，自动排除个人记忆与私有关键词，确保零泄露。' }),
        STATE.exportResult ? el('div', { className: 'ym-alert ' + (STATE.exportResult.ok ? 'is-ok' : 'is-bad'), textContent: JSON.stringify(STATE.exportResult) }) : null,
      ]);
    }
    return el('div', { className: 'ym-container' }, [tabs, body]);
  }

  async function runExport(dryRun) {
    try {
      const res = await callTool('ym_dashboard_export_public', { dryRun: Boolean(dryRun) });
      STATE.exportResult = (res && res._meta && res._meta.exportResult) || (res && res.exportResult) || res;
      showToast(STATE.exportResult && STATE.exportResult.ok ? '导出隐私门禁通过' : '导出发现问题');
      triggerRender();
    } catch (err) {
      STATE.exportResult = { ok: false, error: err.message };
      triggerRender();
    }
  }

  g.ymSystemViews = { renderCorpus, renderTodo, renderSettings };
})(typeof window !== 'undefined' ? window : globalThis);
