import { resolveLayout } from '../../../core/constants.mjs';
import { statSafe } from '../../../core/fs-atomic.mjs';
import { savePolicy } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { VALID_TARGET_ZONES } from '../../../learning/classifier.mjs';
import { triageCorpusRecord } from '../../../learning/triage.mjs';
import { LearningSessionManager } from '../../../learning/session-pec.mjs';
import { LearningScheduler } from '../../../learning/scheduler.mjs';
import { checkIndexIntegrity, verifyDdlCompleteness } from '../../../storage/sqlite-db.mjs';
import { pageOf, parseJsonSafe } from '../shared.mjs';
import { loadCorpusJoined, readCorpusJsonAt, selectLearningTargets } from './target-selection.mjs';
import { runBackgroundLearningTask } from './background-task.mjs';

export { handleV2ConflictsAction, handleV2PrelearnAction } from './action-v2-helpers.mjs';

export function handleV2CorpusAction(args, { root, stateDb, indexDb, policy }) {
  if (args.corpusId) {
    const recRow = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(args.corpusId);
    if (!recRow) throw new Error(`找不到语料 ${args.corpusId}。`);
    const raw = readCorpusJsonAt(root, recRow);
    const prog = stateDb.prepare('SELECT * FROM corpus_progress WHERE corpus_id = ?').get(args.corpusId);
    const maxChars = Math.max(500, Math.min(40_000, Number(args.maxChars) || 24_000));
    const allMsgs = raw?.messages ?? [];
    const fullText = allMsgs.map((m, i) => `[${i}] ${m.role}(${m.kind || 'text'}): ${m.content}`).join('\n\n');
    let usedChars = 0;
    const shownMsgs = [];
    for (const m of allMsgs) {
      const txt = String(m.content ?? '');
      if (usedChars + txt.length > maxChars && shownMsgs.length > 0) break;
      const remaining = Math.max(200, maxChars - usedChars);
      shownMsgs.push({ ...m, content: txt.slice(0, remaining) });
      usedChars += Math.min(txt.length, remaining);
    }
    return {
      corpusDetail: {
        corpusId: recRow.corpus_id,
        platform: recRow.platform,
        projectKey: prog?.project_key ?? recRow.project_key,
        projectName: recRow.project_name || recRow.project_key,
        turnKind: recRow.turn_kind,
        categoryId: prog?.category_id ?? null,
        tags: parseJsonSafe(prog?.tags_json, []),
        valueLevel: prog?.value_level ?? null,
        learnStatus: prog?.learn_status ?? 'pending',
        lastError: prog?.last_error ?? null,
        completedAt: recRow.completed_at ? new Date(recRow.completed_at).toISOString() : null,
        totalMessages: allMsgs.length,
        messages: shownMsgs,
        content: fullText.slice(0, maxChars),
        shownChars: Math.min(fullText.length, maxChars),
        truncated: fullText.length > maxChars,
        totalChars: fullText.length,
      },
    };
  }

  const joined = loadCorpusJoined(stateDb, indexDb);
  const q = String(args.query ?? '').trim().toLowerCase();
  const filtered = joined.filter((item) => {
    if (args.projectKey && item.projectKey !== args.projectKey) return false;
    if (args.categoryId && item.categoryId !== args.categoryId) return false;
    if (args.source && item.platform !== args.source) return false;
    if (args.status && args.status !== 'all') {
      if (args.status === 'ready_to_prelearn') {
        if (!item.needsPrelearning) return false;
      } else if (args.status === 'prelearned') {
        if (!item.prelearned) return false;
      } else if (item.status !== args.status) {
        return false;
      }
    }
    if (q) {
      const hay = `${item.corpusId} ${item.projectName} ${item.categoryId ?? ''} ${item.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const page = pageOf(filtered, args.offset ?? 0, args.limit ?? 20);
  // Enrich visible page items with real first-user-message preview text (at most 20 file reads!)
  const enrichedItems = page.items.map((it) => {
    const raw = readCorpusJsonAt(root, { part_rel_path: it.partRelPath, byte_offset: it.byteOffset, byte_length: it.byteLength });
    const firstUser = (raw?.messages ?? []).find((m) => m.role === 'user' && m.content)?.content || raw?.messages?.[0]?.content || '';
    const cleanPreview = String(firstUser).replace(/\s+/g, ' ').trim().slice(0, 140);
    return { ...it, previewText: cleanPreview || it.previewText };
  });
  const projMap = new Map();
  for (const it of joined) {
    if (!projMap.has(it.projectKey)) projMap.set(it.projectKey, { projectKey: it.projectKey, label: it.projectLabel, total: 0 });
    projMap.get(it.projectKey).total++;
  }
  const custom = Array.isArray(policy.learning?.categories) ? policy.learning.categories : [];
  const categories = [
    ...VALID_TARGET_ZONES.map((id) => ({ id, name: id, enabled: true })),
    ...custom.filter((c) => !VALID_TARGET_ZONES.includes(c.id)),
  ];
  return {
    corpus: {
      ...page,
      items: enrichedItems,
      categories,
      projects: [...projMap.values()].sort((a, b) => b.total - a.total),
    },
  };
}

export function handleV2CategoriesAction(args, { root, stateDb, host, runtimeDir, policy }) {
  const custom = Array.isArray(policy.learning?.categories) ? [...policy.learning.categories] : [];
  const countsRows = stateDb.prepare('SELECT category_id, COUNT(*) AS c FROM corpus_progress GROUP BY category_id').all();
  const countMap = Object.fromEntries(countsRows.map((r) => [r.category_id || 'general', r.c]));

  if (args.action === 'list') {
    const list = [
      ...VALID_TARGET_ZONES.map((id) => ({ id, name: id, description: '', enabled: true, builtIn: true, count: countMap[id] ?? 0 })),
      ...custom.filter((c) => !VALID_TARGET_ZONES.includes(c.id)).map((c) => ({ ...c, count: countMap[c.id] ?? 0 })),
    ].filter((c) => args.includeDisabled || c.enabled !== false);
    const tagRows = stateDb.prepare("SELECT tags_json FROM corpus_progress WHERE tags_json IS NOT NULL AND tags_json != '[]' LIMIT 2000").all();
    const tagSet = new Set();
    for (const tr of tagRows) {
      for (const t of parseJsonSafe(tr.tags_json, [])) {
        if (typeof t === 'string' && t.trim()) tagSet.add(t.trim());
      }
    }
    return { categories: list, tags: [...tagSet].sort() };
  }
  if (args.action === 'create') {
    const id = String(args.id ?? '').trim();
    if (!id) throw new Error('创建类别需要提供 id。');
    if (!custom.some((c) => c.id === id) && !VALID_TARGET_ZONES.includes(id)) {
      custom.push({ id, name: args.name || id, description: args.description || '', enabled: true });
      savePolicy(root, { learning: { categories: custom } }, { host, runtimeDir });
    }
    return { category: custom.find((c) => c.id === id) ?? { id, name: id, enabled: true } };
  }
  if (['rename', 'disable', 'enable'].includes(args.action)) {
    const id = String(args.id ?? '').trim();
    let entry = custom.find((c) => c.id === id);
    if (!entry) {
      entry = { id, name: id, description: '', enabled: true };
      custom.push(entry);
    }
    if (args.action === 'rename') {
      if (args.name) entry.name = String(args.name).trim();
      if (args.description !== undefined) entry.description = String(args.description).trim();
    }
    if (args.action === 'disable') entry.enabled = false;
    if (args.action === 'enable') entry.enabled = true;
    savePolicy(root, { learning: { categories: custom } }, { host, runtimeDir });
    return { category: entry };
  }
  throw new Error(`未知类别操作：${args.action}`);
}

export function handleV2ClassifyAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx }) {
  const now = Date.now();
  if (args.action === 'get_config') {
    return {
      config: {
        profileId: policy.learning?.classifierProfileId ?? policy.dreaming?.profile ?? 'ds',
        batchSize: policy.learning?.classifierBatchSize ?? 10,
      },
    };
  }
  if (args.action === 'set_config') {
    const next = savePolicy(root, { learning: { classifierProfileId: args.profile || '' } }, { host, runtimeDir });
    return { config: { profileId: next.learning?.classifierProfileId ?? '', batchSize: next.learning?.classifierBatchSize ?? 10 } };
  }
  if (args.action === 'list_failures') {
    const rows = stateDb.prepare("SELECT * FROM corpus_progress WHERE last_error LIKE 'CLASSIFIER_%' ORDER BY updated_at DESC LIMIT 100").all();
    return {
      failures: rows.map((r) => ({
        corpusId: r.corpus_id,
        projectKey: r.project_key,
        projectLabel: r.project_key || '未归属项目',
        previewText: `语料 ${r.corpus_id.slice(0, 12)}`,
        error: r.last_error,
        lastError: r.last_error,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      })),
    };
  }
  if (args.action === 'set') {
    const cat = String(args.category ?? 'general').trim();
    const val = args.value ?? 'normal';
    const tags = Array.isArray(args.tags) ? args.tags : [];
    const learnStatus = val === 'skip' ? 'skipped' : 'pending';
    stateDb.prepare(`
      UPDATE corpus_progress
      SET category_id = ?, tags_json = ?, value_level = ?, classified_hash = content_hash,
          classified_at = ?, learn_status = ?, last_error = NULL, updated_at = ?
      WHERE corpus_id = ?
    `).run(cat, JSON.stringify(tags), val, now, learnStatus, now, args.corpusId);
    return { ok: true, corpusId: args.corpusId, category: cat, value: val };
  }
  if (args.action === 'skip') {
    const ids = Array.isArray(args.corpusIds) ? args.corpusIds : args.corpusId ? [args.corpusId] : [];
    for (const id of ids) {
      stateDb.prepare("UPDATE corpus_progress SET value_level = 'skip', learn_status = 'skipped', triage_reason = ?, classified_hash = content_hash, updated_at = ? WHERE corpus_id = ?")
        .run(args.reason ?? 'manual_skip', now, id);
    }
    return { skipped: ids.length };
  }
  if (args.action === 'restore') {
    const ids = Array.isArray(args.corpusIds) ? args.corpusIds : args.corpusId ? [args.corpusId] : [];
    for (const id of ids) {
      stateDb.prepare("UPDATE corpus_progress SET value_level = 'normal', learn_status = 'pending', last_error = NULL, updated_at = ? WHERE corpus_id = ?")
        .run(now, id);
    }
    return { restored: ids.length };
  }
  if (args.action === 'triage') {
    const triageRuleVer = args.triageRuleVer ?? policy.learning?.triageRuleVer ?? 3;
    const customNoisePatterns = policy.learning?.customNoisePatterns ?? [];
    const joined = loadCorpusJoined(stateDb, indexDb).filter((x) => x.status === 'unclassified');
    let skippedCount = 0;
    let coldArchiveCount = 0;
    let contextOnlyCount = 0;
    let needsContextCount = 0;
    for (const item of joined) {
      const raw = readCorpusJsonAt(root, { part_rel_path: item.partRelPath, byte_offset: item.byteOffset, byte_length: item.byteLength });
      if (!raw) continue;
      const tr = triageCorpusRecord(raw, { triageRuleVer, customNoisePatterns });
      if (tr.needsSessionContext) needsContextCount++;
      if (tr.decision === 'cold_archive') {
        coldArchiveCount++;
        if (args.apply) {
          stateDb.prepare(`
            UPDATE corpus_progress
            SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                value_level = 'cold_archive', sensitivity = 'standard', learn_status = 'skipped',
                classified_hash = content_hash, classified_at = ?, updated_at = ?
            WHERE corpus_id = ?
          `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
        }
      } else if (tr.decision === 'skip') {
        skippedCount++;
        if (args.apply) {
          stateDb.prepare(`
            UPDATE corpus_progress
            SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                value_level = 'skip', learn_status = 'skipped', classified_hash = content_hash,
                classified_at = ?, updated_at = ?
            WHERE corpus_id = ?
          `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
        }
      } else if (tr.decision === 'context_only' && !tr.canGenerateNegativeFeedback) {
        contextOnlyCount++;
        if (args.apply) {
          stateDb.prepare(`
            UPDATE corpus_progress
            SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold',
                value_level = 'skip', learn_status = 'skipped', classified_hash = content_hash,
                classified_at = ?, updated_at = ?
            WHERE corpus_id = ?
          `).run(tr.reason, tr.triageRuleVer ?? triageRuleVer, now, now, item.corpusId);
        }
      }
    }
    return { triage: { scanned: joined.length, skipped: skippedCount, coldArchive: coldArchiveCount, contextOnly: contextOnlyCount, needsSessionContext: needsContextCount, triageRuleVer, applied: Boolean(args.apply) } };
  }
  if (args.action === 'run') {
    if (policy.learning?.paused) return { stopReason: 'paused', classificationTask: { targetCount: 0 } };
    const profileId = args.profile || policy.learning?.classifierProfileId || policy.dreaming?.profile || 'ds';
    const profile = loadProviderProfile(root, profileId, { host, runtimeDir });
    if (!profile) throw new Error(`找不到模型档案 ${profileId}。`);
    const targets = selectLearningTargets(stateDb, indexDb, { ...args, mode: 'classification', count: args.count ?? 20 });
    if (targets.length === 0) return { stopReason: 'no_material', classificationTask: { targetCount: 0 } };
    const sched = new LearningScheduler({ root, stateDb, indexDb, host, runtimeDir });
    const taskId = sched.createTask({ mode: 'classification', origin: 'manual', profileId, modelVersion: profile.model ?? null, targets: targets.map((t) => ({ id: t.corpusId, kind: 'corpus', version: t.contentHash })) });
    const tracker = { id: taskId, taskId, mode: 'classification', profileId, status: 'running', startedAt: Date.now(), targetCount: targets.length, completedCount: 0 };
    ctx.learningTasks.set(taskId, tracker);
    runBackgroundLearningTask({ root, stateDb, indexDb, profile, mode: 'classification', targets, taskId, host, runtimeDir, deps }).catch(() => {});
    return { classificationTask: tracker };
  }
  throw new Error(`未知分类操作：${args.action}`);
}

export function handleV2SessionsAction(args, { root, stateDb, host, runtimeDir }) {
  const now = Date.now();
  if (args.action === 'list') {
    const rows = stateDb.prepare('SELECT * FROM learning_sessions ORDER BY updated_at DESC LIMIT 60').all();
    const filtered = rows.filter((r) => (!args.categoryId || r.category_id === args.categoryId) && (!args.projectKey || r.project_key === args.projectKey));
    const conversations = filtered.map((r) => {
      const segCount = stateDb.prepare('SELECT COUNT(*) AS c FROM conversation_segments WHERE conv_id = ?').get(r.conv_id).c;
      const activeSeg = stateDb.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(r.active_seg_id);
      const turns = parseJsonSafe(activeSeg?.committed_turns_json, []);
      const access = parseJsonSafe(r.access_state_json, {});
      return {
        convId: r.conv_id,
        namespace: r.namespace,
        projectKey: r.project_key,
        categoryId: r.category_id,
        title: `${r.project_key || 'global'} · ${r.category_id || r.namespace}`,
        status: r.status,
        allowAutoLearning: access.allowAutoLearning !== false,
        activeTurnsCount: turns.length,
        learnedCorpusCount: turns.length,
        activePromptTokens: r.token_watermark ?? 0,
        segmentCount: segCount,
        hasCheckpoint: Boolean(activeSeg?.pec_summary_json),
        topics: parseJsonSafe(r.topics_json, []),
        updatedAt: r.updated_at,
      };
    });
    return { conversations };
  }
  if (args.action === 'detail') {
    const row = stateDb.prepare('SELECT * FROM learning_sessions WHERE conv_id = ?').get(args.convId);
    if (!row) throw new Error(`找不到学习会话 ${args.convId}。`);
    const activeSeg = stateDb.prepare('SELECT * FROM conversation_segments WHERE seg_id = ?').get(row.active_seg_id);
    const turns = parseJsonSafe(activeSeg?.committed_turns_json, []);
    return {
      detail: {
        convId: row.conv_id,
        namespace: row.namespace,
        projectKey: row.project_key,
        categoryId: row.category_id,
        status: row.status,
        topics: parseJsonSafe(row.topics_json, []),
        activePromptTokens: row.token_watermark ?? 0,
        latestCheckpoint: parseJsonSafe(activeSeg?.pec_summary_json, null),
        activeSegment: activeSeg ? {
          segId: activeSeg.seg_id,
          ordinal: activeSeg.ordinal,
          turnsCount: turns.length,
          activePromptTokens: row.token_watermark ?? 0,
          recentTurns: turns.slice(-6),
        } : null,
      },
    };
  }
  if (args.action === 'create') {
    const sessMgr = new LearningSessionManager({ root, stateDb, host, runtimeDir });
    const created = sessMgr.selectOrCreateSession({
      namespace: 'formal',
      projectKey: args.projectKey || 'unassigned',
      categoryId: args.categoryId || 'general',
      topicText: (args.topicKeywords ?? []).join(' ') || args.title || '',
      now,
    });
    return { conversation: { convId: created.session.conv_id, status: created.session.status } };
  }
  if (['pause', 'resume', 'archive'].includes(args.action)) {
    const nextStatus = args.action === 'pause' ? 'paused' : args.action === 'resume' ? 'active' : 'archived';
    stateDb.prepare('UPDATE learning_sessions SET status = ?, updated_at = ? WHERE conv_id = ?').run(nextStatus, now, args.convId);
    return { conversation: { convId: args.convId, status: nextStatus } };
  }
  if (args.action === 'set_auto') {
    const row = stateDb.prepare('SELECT access_state_json FROM learning_sessions WHERE conv_id = ?').get(args.convId);
    const access = { ...parseJsonSafe(row?.access_state_json, {}), allowAutoLearning: Boolean(args.allowAutoLearning) };
    stateDb.prepare('UPDATE learning_sessions SET access_state_json = ?, updated_at = ? WHERE conv_id = ?').run(JSON.stringify(access), now, args.convId);
    return { conversation: { convId: args.convId, allowAutoLearning: Boolean(args.allowAutoLearning) } };
  }
  throw new Error(`未知会话操作：${args.action}`);
}

export function handleV2MigrateAction({ root, stateDb, indexDb, host, runtimeDir }) {
  const layout = resolveLayout(root, { host, runtimeDir });
  const ddl = verifyDdlCompleteness(stateDb, indexDb);
  const integrity = checkIndexIntegrity(indexDb, { root });
  return {
    migration: {
      carbonReady: ddl.ok && integrity.ok,
      stateTables: ddl.stateTableCount,
      indexTables: ddl.indexTableCount,
      frozenLegacyBackupExists: Boolean(statSafe(layout.frozenLegacyDir)?.isDirectory()),
      note: '当前仓库已完成 Carbon 0.12.0 双 SQLite 迁移；旧 .ym-learning 已只读冻结为 .ym-learning.frozen-pre-v1。',
    },
  };
}
