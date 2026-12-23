'use strict';

// YM-memory 0.14 · Right-Docked Specimen Inspector Drawer (Full Markdown + KaTeX MathML)
(function (g) {
  const {
    STATE, triggerRender, callTool,
    getConversationAttachMode, isContextAttached, attachContextItem, copyText, openHostFile,
    el, badge, icon, showToast, showConfirm,
  } = g.YM;

  function buildMemoryAttachText(det) {
    const rawBody = String(det.body || det.text || '').trim();
    const parts = ['参考记忆 [' + det.id + ']：' + (det.title || det.id)];
    if (det.purpose) parts.push('摘要：' + det.purpose);
    if (rawBody) {
      const clipped = rawBody.length > 1400
        ? rawBody.slice(0, 1400) + '\n…（正文较长，请调用 memory_read(space="main", id="' + det.id + '") 读取完整内容）'
        : rawBody;
      parts.push(clipped);
    }
    return parts.join('\n\n');
  }

  async function startInspectorEdit(det) {
    if (!det) return;
    if (det.publication === 'archived') {
      showToast('历史归档版本只读');
      return;
    }
    let fullDet = det;
    if (det.truncated) {
      try {
        const res = await callTool('ym_dashboard_memory', {
          id: det.id,
          ...(det.version ? { version: det.version } : {}),
          bodyOffset: 0,
          bodyLimit: 32000,
        });
        fullDet = (res && res._meta && res._meta.memory) || (res && res.memory) || det;
        if (fullDet.truncated) {
          showToast('正文超过 32,000 字符，为防截断不支持面板内整篇编辑');
          return;
        }
      } catch (err) {
        showToast('读取完整正文失败：' + err.message);
        return;
      }
    }
    STATE.inspectorEdit = {
      id: fullDet.id,
      version: fullDet.version,
      form: fullDet.form,
      publication: fullDet.publication,
      title: fullDet.title || '',
      purpose: fullDet.purpose || '',
      body: fullDet.body || fullDet.text || '',
      reason: '',
      preview: false,
      saving: false,
    };
    triggerRender();
  }

  async function openInspector(id, version, opts) {
    const silent = Boolean(opts && opts.silent);
    const sameId = Boolean(STATE.inspector && STATE.inspector.id === id);
    if (!sameId) STATE.inspectorEdit = null;
    STATE.inspector = { id, version: version || null };
    if (!silent || !sameId) {
      STATE.inspectorDetail = null;
      triggerRender();
    }
    try {
      const res = await callTool('ym_dashboard_memory', { id, ...(version ? { version } : {}) });
      if (!STATE.inspector || STATE.inspector.id !== id) return;
      STATE.inspectorDetail = (res && res._meta && res._meta.memory) || (res && res.memory) || null;
      triggerRender();
    } catch (err) {
      if (!silent) showToast('读取详情失败：' + err.message);
    }
  }

  function renderInspector() {
    if (!STATE.inspector) return null;
    const det = STATE.inspectorDetail;
    const id = STATE.inspector.id;
    let aliasInput;
    const canVerify = det && det.form === 'memory' && det.memType !== 'rule' && det.memType !== 'idea';
    const canArchive = det && det.id !== 'core' && det.publication !== 'archived';
    const isCandidate = det && det.publication === 'candidate';
    const outRels = (det && det.outgoingRelations) || [];
    const inRels = (det && det.incomingRelations) || [];
    const fbList = (det && det.feedbackEvidence) || [];
    const histList = (det && det.history) || [];
    const diff = det && det.revisionDiff;
    const attachMode = getConversationAttachMode();
    const attached = Boolean(det && isContextAttached(det.id));
    const isEditing = Boolean(det && STATE.inspectorEdit && STATE.inspectorEdit.id === det.id);
    const edit = isEditing ? STATE.inspectorEdit : null;
    let bodyCountEl = null;

    return el('aside', { className: 'ym-inspector' }, [
      el('div', { className: 'ym-insp-head' }, [
        el('span', { className: 'ym-muted', style: 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', textContent: '标本详情 · ' + ((det && (det.zone || det.type)) || '') }),
        el('button', { type: 'button', className: 'ym-icon-btn', title: '关闭详情', onClick: () => { STATE.inspector = null; STATE.inspectorDetail = null; STATE.inspectorEdit = null; triggerRender(); } }, icon('close', 14)),
      ]),
      el('div', { className: 'ym-insp-body' }, det ? [
        g.ymRichBlock('h3', det.title || id, 'ym-h3'),
        el('div', { className: 'ym-row' }, [
          el('button', {
            type: 'button',
            className: 'ym-btn ym-btn-primary ym-btn-sm',
            title: attachMode === 'copy'
              ? '当前为全局视图（无关联对话），点击复制引用内容'
              : (attachMode === 'message'
                ? '将记忆引用直接发送到当前对话'
                : (attached ? '已附加到下一条消息上下文，点击移除' : '将记忆附加到当前对话下一条消息上下文')),
            onClick: () => attachContextItem({
              id: det.id,
              label: det.title || det.id,
              description: det.purpose || ('记忆 ' + det.id),
              text: buildMemoryAttachText(det),
            }),
          }, [icon(attachMode === 'copy' ? 'copy' : 'attach', 11), attachMode === 'copy' ? '复制引用' : (attached ? '已附加 ✓' : '附加对话')]),
          det.publication !== 'archived' ? el('button', {
            type: 'button',
            className: 'ym-btn ym-btn-sm' + (isEditing ? ' ym-btn-primary' : ''),
            title: '在面板内直接编辑并原子保存（支持 Markdown / LaTeX 预览）',
            onClick: () => {
              if (isEditing) {
                STATE.inspectorEdit = null;
                triggerRender();
              } else {
                startInspectorEdit(det);
              }
            },
          }, [icon('edit', 11), isEditing ? '收起编辑' : '编辑内容']) : null,
          el('button', {
            type: 'button',
            className: 'ym-btn ym-btn-sm',
            onClick: () => copyText(det.id, '已复制 ID: ' + det.id, '复制记忆 ID'),
          }, [icon('copy', 11), '复制 ID']),
          canArchive ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm',
            onClick: () => showConfirm('归档记忆', '确认归档 ' + det.id + '？（不可变原文将保留在归档库）', async () => {
              try {
                await callTool('ym_memory_archive', { id: det.id, version: det.version, reason: '面板手动归档' });
                STATE.inspector = null; STATE.inspectorDetail = null; STATE.inspectorEdit = null;
                showToast('已归档 ' + det.id);
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast('归档失败：' + err.message); }
            }),
          }, '归档') : null,
        ]),
        isEditing ? el('div', { className: 'ym-subcard', style: 'display:flex;flex-direction:column;gap:8px' }, [
          el('div', { className: 'ym-between' }, [
            el('div', { className: 'ym-row' }, [
              el('strong', { style: 'font-size:12px', textContent: '编辑记忆内容' }),
              badge(det.publication === 'candidate' ? '草稿候选' : '正式版本', det.publication === 'candidate' ? 'warn' : 'ok'),
            ]),
            el('button', {
              type: 'button',
              className: 'ym-btn ym-btn-sm',
              onClick: () => { edit.preview = !edit.preview; triggerRender(); },
            }, edit.preview ? '返回编辑' : '预览效果'),
          ]),
          edit.preview ? el('div', { style: 'display:flex;flex-direction:column;gap:6px' }, [
            det.form !== 'skill' && edit.title ? g.ymRichBlock('h4', edit.title, 'ym-h3') : null,
            det.form !== 'skill' && edit.purpose ? el('div', { className: 'ym-muted', textContent: edit.purpose }) : null,
            el('div', { className: 'ym-subcard', style: 'background:var(--ym-card)' }, g.ymRenderRichBody(edit.body || '')),
          ]) : el('div', { style: 'display:flex;flex-direction:column;gap:7px' }, [
            det.form !== 'skill' ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: '标题' }),
              el('input', {
                type: 'text',
                className: 'ym-inp',
                value: edit.title,
                onInput: (e) => { edit.title = e.target.value; },
              }),
            ]) : null,
            det.form !== 'skill' ? el('label', { className: 'ym-field' }, [
              el('span', { textContent: '摘要 (purpose)' }),
              el('input', {
                type: 'text',
                className: 'ym-inp',
                value: edit.purpose,
                placeholder: '简要说明条目用途或核心结论',
                onInput: (e) => { edit.purpose = e.target.value; },
              }),
            ]) : null,
            el('label', { className: 'ym-field' }, [
              el('div', { className: 'ym-between' }, [
                el('span', { textContent: 'Markdown 正文（支持 LaTeX 公式）' }),
                (bodyCountEl = el('span', { className: 'ym-mono ym-muted', style: 'font-size:10.5px', textContent: String(edit.body.length) + ' / 32000 字符' })),
              ]),
              el('textarea', {
                className: 'ym-ta ym-mono',
                style: 'min-height:220px',
                value: edit.body,
                onInput: (e) => {
                  edit.body = e.target.value;
                  if (bodyCountEl) bodyCountEl.textContent = String(edit.body.length) + ' / 32000 字符';
                },
              }),
            ]),
            el('label', { className: 'ym-field' }, [
              el('span', { textContent: '修改说明（可选）' }),
              el('input', {
                type: 'text',
                className: 'ym-inp',
                value: edit.reason,
                placeholder: '可选：记录修改原因（记入维护审计）',
                onInput: (e) => { edit.reason = e.target.value; },
              }),
            ]),
          ]),
          el('div', { className: 'ym-between' }, [
            el('span', { className: 'ym-muted', style: 'font-size:10.5px', textContent: det.publication === 'candidate' ? '保存将更新候选版本。' : '保存将原子提交新版本、更新索引并记入维护审计。' }),
            el('div', { className: 'ym-row' }, [
              el('button', {
                type: 'button',
                className: 'ym-btn ym-btn-sm',
                disabled: Boolean(edit.saving),
                onClick: () => { STATE.inspectorEdit = null; triggerRender(); },
              }, '取消'),
              el('button', {
                type: 'button',
                className: 'ym-btn ym-btn-primary ym-btn-sm',
                disabled: Boolean(edit.saving),
                onClick: async () => {
                  const textVal = String(edit.body || '');
                  if (!textVal.trim()) {
                    showToast('正文不能为空');
                    return;
                  }
                  if (textVal.length > 32000) {
                    showToast('正文超过 32,000 字符上限，请精简后再保存');
                    return;
                  }
                  edit.saving = true;
                  triggerRender();
                  try {
                    const reasonVal = String(edit.reason || '').trim() || '面板编辑器修改';
                    if (det.form === 'skill') {
                      await callTool('ym_memory_save', {
                        id: det.id,
                        text: textVal,
                        expectedVersion: edit.version,
                        apply: true,
                        confirmed: true,
                        reason: reasonVal,
                      });
                    } else {
                      await callTool('ym_memory_save', {
                        id: det.id,
                        title: String(edit.title || '').trim() || det.title,
                        purpose: String(edit.purpose || '').trim(),
                        text: textVal,
                        expectedVersion: edit.version,
                        apply: det.publication !== 'candidate',
                        confirmed: true,
                        reason: reasonVal,
                      });
                    }
                    STATE.inspectorEdit = null;
                    showToast('已保存并提交新版本');
                    openInspector(det.id, null);
                    if (g.ymRefreshAll) g.ymRefreshAll({ silent: true });
                  } catch (err) {
                    edit.saving = false;
                    showToast('保存失败：' + err.message);
                    triggerRender();
                  }
                },
              }, edit.saving ? '保存中…' : '保存修改'),
            ]),
          ]),
        ]) : null,
        isCandidate ? el('div', { className: 'ym-subcard ym-between' }, [
          badge('待审候选 · ' + (det.holdBucket || 'general_draft'), 'warn'),
          el('div', { className: 'ym-row' }, [
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-primary ym-btn-sm',
              onClick: async () => {
                try {
                  await callTool('ym_dashboard_review', { id: det.id, version: det.version, action: 'promote', reason: '面板审核发布', confirmed: true });
                  showToast('已发布至正式库');
                  openInspector(det.id, null);
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('发布失败：' + err.message); }
              },
            }, '发布正式'),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm',
              onClick: () => showConfirm('归档候选', '确认丢弃候选 ' + det.id + '？', async () => {
                try {
                  await callTool('ym_dashboard_review', { id: det.id, version: det.version, action: 'archive', reason: '面板归档候选', confirmed: true });
                  STATE.inspector = null; STATE.inspectorDetail = null;
                  showToast('已归档候选');
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('操作失败：' + err.message); }
              }),
            }, '归档候选'),
          ]),
        ]) : null,
        (canVerify || det.zone === 'idea' || det.form === 'skill' || (det.zone === 'knowledge' && det.form === 'memory')) ? el('div', { className: 'ym-row' }, [
          det.form === 'skill' ? el('select', {
            className: 'ym-sel', style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
            value: det.track || 'general',
            title: '调整技能分类',
            onChange: async (e) => {
              try {
                await callTool('ym_memory_save', { id: det.id, text: det.body || det.purpose || det.title, expectedVersion: det.version, track: e.target.value, apply: true, confirmed: true });
                det.track = e.target.value;
                showToast('已更新技能分类');
                openInspector(det.id, null);
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast('分类更新失败：' + err.message); }
            },
          }, [
            el('option', { value: 'research', textContent: '科研与学术 (research)' }),
            el('option', { value: 'tool', textContent: '工程与设计 (tool)' }),
            el('option', { value: 'system', textContent: '系统内置 (system)' }),
            el('option', { value: 'general', textContent: '通用技能 (general)' }),
          ]) : null,
          canVerify ? el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: async () => {
              const nextState = det.verification === 'verified' ? 'to_verify' : 'verified';
              try {
                await callTool('ym_dashboard_verification', { id: det.id, version: det.version, state: nextState, method: 'user-review', evidence: '面板人工核验', confirmed: true });
                det.verification = nextState;
                showToast(nextState === 'verified' ? '已标记为已验证' : '已设为待验证');
                triggerRender();
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast('操作失败：' + err.message); }
            },
          }, det.verification === 'verified' ? '设为待验证' : '标记已验证') : null,
          det.zone === 'idea' ? el('select', {
            className: 'ym-sel', style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
            value: det.ideaStatus || 'incubating',
            onChange: async (e) => {
              try {
                await callTool('memory_remember', { action: 'update', id: det.id, expectedVersion: det.version, ideaStatus: e.target.value });
                det.ideaStatus = e.target.value;
                showToast('已更新灵感状态');
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast(err.message); }
            },
          }, [
            el('option', { value: 'incubating', textContent: '孵化中' }),
            el('option', { value: 'promoted', textContent: '已转立项' }),
            el('option', { value: 'falsified', textContent: '已证伪' }),
            el('option', { value: 'parked', textContent: '暂缓' }),
          ]) : null,
          det.zone === 'idea' ? el('select', {
            className: 'ym-sel', style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
            value: det.track || 'research',
            title: '调整灵感分类',
            onChange: async (e) => {
              try {
                await callTool('memory_remember', { action: 'update', id: det.id, expectedVersion: det.version, track: e.target.value });
                det.track = e.target.value;
                showToast('已更新灵感分类');
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast(err.message); }
            },
          }, [
            el('option', { value: 'research', textContent: '科研与算法' }),
            el('option', { value: 'tool', textContent: '工具与工程' }),
            el('option', { value: 'general', textContent: '通用' }),
            el('option', { value: 'other', textContent: '其他' }),
            det.track && !['research', 'tool', 'general', 'other'].includes(det.track)
              ? el('option', { value: det.track, textContent: det.track })
              : null,
          ]) : null,
          (det.zone === 'knowledge' && det.form === 'memory') ? el('select', {
            className: 'ym-sel', style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
            value: det.knowledgeKind || 'fact',
            title: '调整知识性质',
            onChange: async (e) => {
              try {
                await callTool('ym_memory_save', {
                  id: det.id,
                  text: det.body || det.purpose || det.title,
                  knowledgeKind: e.target.value,
                  expectedVersion: det.version,
                  apply: true,
                  confirmed: true,
                });
                det.knowledgeKind = e.target.value;
                showToast('已更新知识性质');
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast('性质更新失败：' + err.message); }
            },
          }, [
            el('option', { value: 'theory', textContent: '理论 (theory)' }),
            el('option', { value: 'method', textContent: '方法 (method)' }),
            el('option', { value: 'concept', textContent: '概念 (concept)' }),
            el('option', { value: 'benchmark', textContent: '实测 (benchmark)' }),
            el('option', { value: 'engineering', textContent: '工程 (engineering)' }),
            el('option', { value: 'fact', textContent: '文献与事实 (fact)' }),
          ]) : null,
          (det.zone === 'knowledge' && det.form === 'memory') ? (() => {
            const domains = (STATE.memories || [])
              .filter((m) => m.lifecycle !== 'archived' && m.form === 'cognition' && m.cognitionKind === 'domain')
              .sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id));
            const domIdSet = new Set(domains.map((d) => d.id));
            const curMems = Array.isArray(det.memberships) ? det.memberships : [];
            const curDomIds = curMems
              .map((m) => (m && (m.id || m)) || '')
              .filter((mid) => domIdSet.has(mid));
            const primaryDom = curDomIds[0] || '';
            return el('select', {
              className: 'ym-sel', style: 'width:auto;height:24px;padding:0 6px;font-size:11px',
              value: primaryDom,
              title: '调整所属知识分类',
              onChange: async (e) => {
                const nextDomId = e.target.value;
                const nonDomMems = curMems
                  .filter((m) => {
                    const mid = (m && (m.id || m)) || '';
                    return mid && !domIdSet.has(mid);
                  })
                  .map((m) => (typeof m === 'string' ? { space: 'main', id: m } : { space: m.space || 'main', id: m.id }));
                const nextMemberships = nextDomId
                  ? [{ space: 'main', id: nextDomId }, ...nonDomMems]
                  : nonDomMems;
                try {
                  await callTool('ym_memory_save', {
                    id: det.id,
                    text: det.body || det.purpose || det.title,
                    expectedVersion: det.version,
                    memberships: nextMemberships,
                    apply: true,
                    confirmed: true,
                  });
                  det.memberships = nextMemberships;
                  showToast('已调整知识分类');
                  openInspector(det.id, null, { silent: true });
                  if (g.ymRefreshAll) g.ymRefreshAll();
                } catch (err) { showToast('分类调整失败：' + err.message); }
              },
            }, [
              el('option', { value: '', textContent: '未归类' }),
              ...domains.map((d) => el('option', { value: d.id, textContent: d.title || d.id })),
            ]);
          })() : null,
        ]) : null,
        el('div', { className: 'ym-spec-grid' }, [
          ['编号', det.id],
          ['发布 · 验证', (det.publication || '') + ' · ' + (det.verification || '')],
          ['分区 · 分类', (() => {
            if (det.form === 'skill') {
              return (det.zone || '—') + ' / ' + ({ research: '科研与学术', tool: '工程与设计', system: '系统内置', general: '通用技能' }[det.track] || det.track || '通用技能');
            }
            if (det.zone === 'knowledge' && det.form === 'memory') {
              const domains = (STATE.memories || []).filter((m) => m.lifecycle !== 'archived' && m.form === 'cognition' && m.cognitionKind === 'domain');
              const domTitle = new Map(domains.map((d) => [d.id, d.title || d.id]));
              const dLabels = (Array.isArray(det.memberships) ? det.memberships : [])
                .map((m) => (m && (m.id || m)) || '')
                .filter((mid) => domTitle.has(mid))
                .map((mid) => domTitle.get(mid));
              return (det.zone || '—') + ' / ' + (det.knowledgeKind || 'fact') + (dLabels.length ? (' · ' + dLabels.join('、')) : '');
            }
            return (det.zone || '—') + (det.timelineModule ? ' / ' + det.timelineModule : det.knowledgeKind ? ' / ' + det.knowledgeKind : (det.zone === 'idea' && det.track ? ' / ' + det.track : ''));
          })()],
          ['来源文件', det.file || '—'],
        ].map(([k, v]) => el('div', { className: 'ym-spec-cell' }, [
          el('div', { className: 'ym-spec-k', textContent: k }),
          k === '来源文件' && det.fileUri
            ? el('button', {
                type: 'button',
                className: 'ym-spec-link',
                title: String(det.fullPath || det.fileUri) + '（点击在宿主中打开或复制路径）',
                textContent: String(v),
                onClick: () => openHostFile(det.fileUri, det.fullPath),
              })
            : el('div', { className: 'ym-spec-v', title: String(v), textContent: String(v) }),
        ]))),
        el('div', { className: 'ym-subcard ym-between', style: 'padding:6px 8px' }, [
          el('div', { style: 'min-width:0;flex:1' }, [
            el('div', { className: 'ym-row' }, [
              badge(det.userMaintained ? '已受用户维护保护 (user_maintained)' : '普通记忆', det.userMaintained ? 'info' : ''),
            ]),
            det.userMaintainedInfo && det.userMaintainedInfo.originalExpression
              ? el('div', { className: 'ym-muted', style: 'font-size:11px;margin-top:3px', textContent: '原始表达：' + String(det.userMaintainedInfo.originalExpression).slice(0, 120) })
              : null,
          ]),
          el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm',
            onClick: async () => {
              const nextAct = det.userMaintained ? 'release_protection' : 'set_protected';
              try {
                await callTool('ym_memory_protection', { id: det.id, expectedVersion: det.version, action: nextAct, reason: '面板切换保护', confirmed: true });
                det.userMaintained = !det.userMaintained;
                showToast(det.userMaintained ? '已开启用户维护保护' : '已解除保护');
                openInspector(det.id, null);
                if (g.ymRefreshAll) g.ymRefreshAll();
              } catch (err) { showToast('切换保护失败：' + err.message); }
            },
          }, det.userMaintained ? '解除保护' : '设为保护'),
        ]),
        det.pendingEscalations && det.pendingEscalations.length ? el('div', { className: 'ym-alert is-warn', style: 'display:flex;flex-direction:column;gap:4px' }, [
          el('div', { className: 'ym-between' }, [
            el('strong', { textContent: '存在待裁决升级事项 (' + det.pendingEscalations.length + ')' }),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm',
              onClick: () => { STATE.mode = 'todo'; if (g.ymLoadConflicts) g.ymLoadConflicts(); triggerRender(); },
            }, '前往裁决 →'),
          ]),
          ...det.pendingEscalations.slice(0, 5).map((esc) => el('div', { style: 'font-size:11px' }, [
            badge(esc.status || 'pending_final', esc.status === 'awaiting_user' ? 'bad' : 'warn'),
            el('span', { textContent: ' ' + (esc.escalationKind || '') + (esc.evidence ? ' · ' + String(esc.evidence).slice(0, 90) : '') }),
          ])),
        ]) : null,
        det.holdReasons && det.holdReasons.length ? el('div', { className: 'ym-alert is-warn', textContent: '挂起原因：' + det.holdReasons.join(' / ') }) : null,
        diff && diff.bodyChanged ? el('div', { className: 'ym-subcard', style: 'padding:8px' }, [
          el('div', { style: 'font-size:11.5px;font-weight:600;margin-bottom:4px', textContent: '版本对比：+' + diff.added.total + ' / -' + diff.removed.total + ' 行' }),
          ...(diff.hunks || []).slice(0, 14).map((hk) => el('div', {
            className: 'ym-mono',
            style: 'font-size:10.5px;color:' + (hk.type === 'added' ? 'var(--ym-success)' : 'var(--ym-error)'),
            textContent: (hk.type === 'added' ? '+ ' : '- ') + String(hk.text || '').slice(0, 90),
          })),
        ]) : null,
        el('div', { className: 'ym-subcard' }, g.ymRenderRichBody(det.text || det.body || det.purpose || '')),
        Array.isArray(det.openQuestions) && det.openQuestions.length > 0 ? el('div', { className: 'ym-subcard', style: 'padding:8px 10px' }, [
          el('div', { style: 'font-size:12px;font-weight:600;margin-bottom:4px', textContent: '活跃焦点 / 待决问题 (' + det.openQuestions.length + ')' }),
          el('ul', { className: 'ym-focus-list' }, det.openQuestions.map((q) => g.ymRichBlock('li', q))),
        ]) : null,
        det.claims && det.claims.length ? el('div', { style: 'display:flex;flex-direction:column;gap:6px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '判断级 Claims 与条件参数' }),
          ...det.claims.map((cl) => el('div', { className: 'ym-subcard', style: 'padding:7px 9px' }, [
            g.ymRichBlock('div', cl.statement || cl.text || ''),
            cl.parameters && Object.keys(cl.parameters).length ? badge(JSON.stringify(cl.parameters)) : null,
          ])),
        ]) : null,
        (outRels.length > 0 || inRels.length > 0) ? el('div', { style: 'display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '图谱关联 (' + (outRels.length + inRels.length) + ')' }),
          ...outRels.slice(0, 12).map((r) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', style: 'justify-content:flex-start',
            onClick: () => openInspector(r.target, null),
            textContent: '→ [' + r.type + '] ' + ((r.targetInfo && r.targetInfo.title) || r.target),
          })),
          ...inRels.slice(0, 12).map((r) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', style: 'justify-content:flex-start',
            onClick: () => openInspector(r.from, null),
            textContent: '← [' + r.type + '] ' + ((r.sourceInfo && r.sourceInfo.title) || r.from),
          })),
        ]) : null,
        fbList.length > 0 ? el('div', { style: 'display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '实证与反馈记录 (' + fbList.length + ')' }),
          ...fbList.slice(0, 8).map((fb) => el('div', { className: 'ym-subcard', style: 'padding:6px 8px;font-size:11px' }, [
            el('div', { className: 'ym-row' }, [
              badge(fb.verdict || 'feedback', ['refutes', 'rolled_back', 'revoked'].includes(fb.verdict) ? 'bad' : 'ok'),
              el('span', { className: 'ym-mono ym-muted', textContent: String(fb.observedAt || '').slice(0, 10) }),
            ]),
            fb.evidence ? el('div', { style: 'margin-top:3px', textContent: String(fb.evidence).slice(0, 180) }) : null,
          ])),
        ]) : null,
        det.maintenanceAudits && det.maintenanceAudits.length > 0 ? el('div', { style: 'display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '维护审计与选择性回退 (' + det.maintenanceAudits.length + ')' }),
          ...det.maintenanceAudits.map((a) => {
            const tone = a.verificationStatus === 'verified' ? 'ok' : a.verificationStatus === 'flagged' ? 'bad' : 'warn';
            return el('div', { className: 'ym-subcard ym-between', style: 'padding:6px 8px;font-size:11px' }, [
              el('div', { style: 'min-width:0;flex:1' }, [
                el('div', { className: 'ym-row' }, [
                  badge(a.verificationStatus || 'pending', tone),
                  badge(a.action || 'update'),
                  el('span', { className: 'ym-mono ym-muted', textContent: String(a.opId || '').slice(0, 14) }),
                ]),
                a.originalExpression ? el('div', { style: 'margin-top:3px', textContent: String(a.originalExpression).slice(0, 120) }) : null,
              ]),
              el('button', {
                type: 'button', className: 'ym-btn ym-btn-danger ym-btn-sm',
                onClick: () => showConfirm('按操作号回退', '确认按 opId=' + a.opId + ' 选择性回退该次变更？', async () => {
                  try {
                    await callTool('ym_memory_rollback_op', { opId: a.opId, reason: '面板选择性回退', confirmed: true });
                    showToast('已回退 ' + a.opId);
                    openInspector(det.id, null);
                    if (g.ymRefreshAll) g.ymRefreshAll();
                  } catch (err) { showToast('回退失败：' + err.message); }
                }),
              }, '回退'),
            ]);
          }),
        ]) : null,
        det.form === 'skill' && Array.isArray(det.skillParts) && det.skillParts.length ? el('div', { style: 'display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '包含文件与参考手册 (' + det.skillParts.length + ')' }),
          el('div', { style: 'max-height:220px;overflow:auto;display:flex;flex-direction:column;gap:3px' }, det.skillParts.map((sp) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm', style: 'justify-content:space-between;font-size:11px',
            onClick: () => openHostFile(sp.fileUri),
          }, [
            el('span', { className: 'ym-mono', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', textContent: sp.rel }),
            el('span', { className: 'ym-muted', style: 'flex-shrink:0;margin-left:6px', textContent: (Math.max(0.1, (sp.size || 0) / 1024)).toFixed(1) + ' KB' }),
          ]))),
        ]) : null,
        histList.length > 0 ? el('div', { style: 'display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '历史版本归档 (' + histList.length + ')' }),
          el('div', { className: 'ym-row' }, histList.slice(0, 8).map((h) => el('button', {
            type: 'button', className: 'ym-btn ym-btn-sm ym-mono',
            onClick: () => openInspector(det.id, h.version),
            textContent: String(h.version).slice(0, 8),
          }))),
        ]) : null,
        el('div', { style: 'display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--ym-card-border);padding-top:8px' }, [
          el('div', { style: 'font-size:12px;font-weight:600', textContent: '旁路口语别名 (aliases.json · 零版本抖动)' }),
          el('div', { className: 'ym-row' }, (det.sidecarAliases || []).map((al) => el('span', { className: 'ym-badge' }, [
            al + ' ',
            el('button', {
              type: 'button', style: 'border:0;background:transparent;padding:0 0 0 3px;color:var(--ym-muted)',
              onClick: async () => {
                const next = (det.sidecarAliases || []).filter((x) => x !== al);
                try {
                  await callTool('ym_dashboard_aliases', { action: 'upsert', entryId: det.id, phrases: next });
                  det.sidecarAliases = next; triggerRender();
                } catch (err) { showToast(err.message); }
              },
            }, '×'),
          ]))),
          el('div', { className: 'ym-row' }, [
            (aliasInput = el('input', { type: 'text', className: 'ym-inp', style: 'flex:1;min-width:100px;height:26px', placeholder: '添加口语检索短语…' })),
            el('button', {
              type: 'button', className: 'ym-btn ym-btn-sm',
              onClick: async () => {
                const v = aliasInput.value.trim();
                if (!v) return;
                const next = Array.from(new Set([...(det.sidecarAliases || []), v]));
                try {
                  await callTool('ym_dashboard_aliases', { action: 'upsert', entryId: det.id, phrases: next });
                  det.sidecarAliases = next; aliasInput.value = ''; showToast('已保存旁路别名'); triggerRender();
                } catch (err) { showToast(err.message); }
              },
            }, '添加'),
          ]),
        ]),
      ] : [el('div', { className: 'ym-muted', textContent: '正在加载标本详情…' })]),
    ]);
  }

  g.ymOpenInspector = openInspector;
  g.ymRenderInspector = renderInspector;
})(typeof window !== 'undefined' ? window : globalThis);
