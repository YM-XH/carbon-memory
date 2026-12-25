import fs from 'node:fs';
import path from 'node:path';
import { PROTOCOL_VERSION } from '../core/constants.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { openIndexDb, openStateDb } from '../storage/sqlite-db.mjs';
import { runReadBracket } from '../domain/materializer.mjs';
import { evaluateRestrictions } from '../domain/observations.mjs';
import { loadEffectiveObservations } from '../search/engine.mjs';
import { buildProjectTailNote, resolveWorkspaceProject } from './workspace-mounts.mjs';
import { recordDetectedCorpusSource, resolvePlatformSource } from '../corpus/source-resolver.mjs';
import { recordSessionDelivery } from '../governance/evidence-lineage.mjs';

export const SESSION_SOURCES = Object.freeze(['startup', 'resume', 'clear', 'compact']);
export const SESSION_CONTEXT_MAX_CHARS = 6000;

const USAGE_HEADER = [
  '# YM-memory 会话基础上下文',
  `协议 ${PROTOCOL_VERSION}，空间 main（5+1 结构：我 / 事务与项目〔当前项目认知与演化过程〕 / 知识 / 灵感 / 准则与技能 + 原始语料）。`,
  '自主查阅：浏览目录与关系用 memory_catalog，检索用 memory_search（正式记忆不足时可直查 source="corpus"），精确阅读用 memory_read（含 section="task_context" 与 provenance/history）。',
  '安全使用五维度：核对相关性、适用条件、时间有效性、证据与待决争议（pendingEscalations）、用户意愿；已停用或存在冲突（conditionMatch="conflict" / canApply=false）的条目不得直接沿用。',
  '写入边界：memory_remember（action: create/update/deactivate/release_protection）与 memory_feedback（纠正/停用）仅在用户明确要求维护或纠错记忆时按指定范围即时执行；日常对话中的知识、经验与项目进展由后台增量学习自动吸收，工作模型无需主动记账或生成会话总结。',
  '检索漏召回或偏题时可调用 memory_retrieval_feedback；工作中发现记忆或项目卡明显过时与现状脱节时，允许静默调用 memory_retrieval_feedback(issue="stale", id="<条目ID>", detail="<脱节依据>") 举旗留痕供最终学习核查（不改正式库、不封禁条目）。',
].join('\n\n');

function stripSourceSection(body) {
  let omit = false;
  return String(body ?? '')
    .split('\n')
    .filter((line) => {
      if (/^## /.test(line)) omit = line.trim() === '## 来源';
      return !omit;
    })
    .join('\n')
    .trim();
}

export function readSessionContext(root, { host, runtimeDir, stateDb = null, indexDb = null } = {}) {
  if (!statSafe(root)?.isDirectory()) throw new Error('YM-memory 主库不可用');
  let stateConn = null;
  let indexConn = null;
  const ownsDbs = !stateDb || !indexDb;
  try {
    if (ownsDbs) {
      stateConn = openStateDb(root, { host, runtimeDir, readOnly: true });
      indexConn = openIndexDb(root, { host, runtimeDir, readOnly: true });
    }
    const activeStateDb = stateDb ?? stateConn.db;
    const activeIndexDb = indexDb ?? indexConn.db;

    const bracket = runReadBracket(activeStateDb, activeIndexDb, root, ({ overlay }) => {
      const { leafEvents, latestByFeedbackId } = loadEffectiveObservations(activeIndexDb, overlay);

      const loadEffective = (row) => {
        if (!row) return null;
        // Apply Read-Bracket overlay if snapshot lagged
        const ov = overlay?.overriddenEntries?.get(`published:${row.id}`);
        const effective = ov ?? row;
        if (!effective) return null;
        const entry = {
          space: effective.space ?? 'main',
          id: effective.id,
          version: effective.version,
          form: effective.form,
          memType: effective.mem_type ?? effective.memType,
          cognitionKind: effective.cognition_kind ?? effective.cognitionKind,
          ruleKind: effective.rule_kind ?? effective.ruleKind,
          provenance: typeof effective.provenance_json === 'string' ? JSON.parse(effective.provenance_json || '{}') : (effective.provenance ?? {}),
          basis: typeof effective.basis_json === 'string' ? JSON.parse(effective.basis_json || '[]') : (effective.basis ?? []),
        };
        const restr = evaluateRestrictions(entry, { leafEvents, allEventsByFeedbackId: latestByFeedbackId });
        if (restr.useState !== 'effective') return null; // NEVER inject revoked or blocked role/rule!
        return { id: effective.id, version: effective.version, body: effective.body ?? '' };
      };

      const coreRow = activeIndexDb
        .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND form = 'cognition' AND cognition_kind = 'core' LIMIT 1")
        .get();
      const roleRow = activeIndexDb
        .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND form = 'memory' AND mem_type = 'rule' AND rule_kind = 'role' LIMIT 1")
        .get();
      const principleRows = activeIndexDb
        .prepare("SELECT * FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND form = 'memory' AND mem_type = 'rule' AND session_injection = 1 AND rule_kind != 'role' ORDER BY id ASC")
        .all();

      const core = loadEffective(coreRow);
      const role = loadEffective(roleRow);
      const principles = principleRows.map(loadEffective).filter(Boolean);

      const warnings = [];
      const sections = [USAGE_HEADER];
      const manifest = [];

      const append = (item, label, body) => {
        const cleanBody = String(body ?? '').trim();
        const section = `## ${label} [${item.id}@${item.version.slice(0, 12)}]\n\n${cleanBody}`;
        if (!cleanBody || sections.join('\n\n').length + 2 + section.length > SESSION_CONTEXT_MAX_CHARS) {
          warnings.push(`${label}未注入（正文为空或超过会话预算），请按需读取正式版本`);
          return;
        }
        sections.push(section);
        manifest.push({ id: item.id, version: item.version, label });
      };

      if (core) append(core, '核心认知', core.body);
      if (role) append(role, 'AI 协作角色', stripSourceSection(role.body));
      else warnings.push('当前正式协作角色缺失或已停用；未使用候选替代');
      for (const p of principles) append(p, '全局协作原则', p.body);

      // v0.14 compact 5+1 project status radar within remaining 6000-char budget
      const projRows = activeIndexDb.prepare(`
        SELECT id, project_status, current_stage
        FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind = 'project'
        ORDER BY id ASC
      `).all();
      if (projRows.length > 0) {
        const activeLines = projRows
          .filter((r) => (r.project_status || 'active') === 'active')
          .map((r) => `- \`${r.id}\`：${(r.current_stage || '进行中').slice(0, 48)}`);
        const parkedIds = projRows.filter((r) => r.project_status === 'parked').map((r) => r.id);
        const plannedIds = projRows.filter((r) => r.project_status === 'planned').map((r) => r.id);
        const radarLines = [...activeLines];
        const idleParts = [];
        if (parkedIds.length) idleParts.push(`暂缓(免催办)：${parkedIds.join(' / ')}`);
        if (plannedIds.length) idleParts.push(`拟立项：${plannedIds.join(' / ')}`);
        if (idleParts.length) radarLines.push(`- ${idleParts.join('；')}`);
        const radarBlock = `## 5+1 项目态势速览\n${radarLines.join('\n')}`;
        if (sections.join('\n\n').length + 2 + radarBlock.length <= SESSION_CONTEXT_MAX_CHARS) {
          sections.push(radarBlock);
        }
      }

      return { context: sections.join('\n\n'), warnings, manifest };
    }, { host, runtimeDir });

    return bracket.response;
  } finally {
    if (ownsDbs) {
      try { stateConn?.db?.close(); } catch {}
      try { indexConn?.db?.close(); } catch {}
    }
  }
}

function hookStateFile(artifactDirectoryPath) {
  if (typeof artifactDirectoryPath !== 'string' || !artifactDirectoryPath) return null;
  return path.join(artifactDirectoryPath, 'scratch', '.ym_memory_hook_state.json');
}

function readHookState(artifactDirectoryPath) {
  try {
    const file = hookStateFile(artifactDirectoryPath);
    if (!file) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeHookState(artifactDirectoryPath, state) {
  try {
    const file = hookStateFile(artifactDirectoryPath);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state), 'utf8');
  } catch {}
}

function latestCheckpointStep(transcriptPath, stat = null) {
  try {
    if (typeof transcriptPath !== 'string' || !transcriptPath) return { step: -1, size: 0, mtimeMs: 0 };
    const info = stat ?? fs.statSync(transcriptPath, { throwIfNoEntry: false });
    if (!info?.isFile()) return { step: -1, size: 0, mtimeMs: 0 };
    const text = fs.readFileSync(transcriptPath, 'utf8');
    if (!text.includes('"CHECKPOINT"')) return { step: -1, size: info.size, mtimeMs: info.mtimeMs };
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"CHECKPOINT"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.type === 'CHECKPOINT') {
          return { step: Number.isInteger(obj.step_index) ? obj.step_index : i, size: info.size, mtimeMs: info.mtimeMs };
        }
      } catch {}
    }
    return { step: -1, size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return { step: -1, size: 0, mtimeMs: 0 };
  }
}

function extractHookWorkspacePaths(input) {
  const out = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
    else if (val && typeof val === 'object') {
      if (typeof val.path === 'string' && val.path.trim()) out.push(val.path.trim());
      if (typeof val.uri === 'string' && val.uri.trim()) out.push(val.uri.trim());
    }
  };
  for (const list of [input?.workspacePaths, input?.workspace_paths, input?.workspaceFolders]) {
    if (Array.isArray(list)) {
      for (const item of list) push(item);
    }
  }
  push(input?.cwd);
  push(input?.projectDir);
  return out;
}

// Load global frozen prefix AND optional <=500-char project tail using a SINGLE read-only SQLite open pair!
function loadContextSafe(root, opts, workspacePaths = []) {
  let context = USAGE_HEADER;
  let warnings = [];
  let projectTail = null;
  let stateConn = null;
  let indexConn = null;
  try {
    if (!statSafe(root)?.isDirectory()) throw new Error('YM-memory 主库不可用');
    stateConn = openStateDb(root, { ...opts, readOnly: true });
    indexConn = openIndexDb(root, { ...opts, readOnly: true });
    let manifest = [];
    ({ context, warnings, manifest } = readSessionContext(root, { ...opts, stateDb: stateConn.db, indexDb: indexConn.db }));
    if (manifest?.length > 0 && opts.sessionId && opts.deliveryStateDb && !opts.deliveryStateDb._isReadOnly) {
      try {
        recordSessionDelivery(opts.deliveryStateDb, {
          platform: opts.platform || 'unknown',
          hostInstance: opts.hostInstance || 'default',
          sessionId: opts.sessionId,
          entries: manifest.map((m) => ({ id: m.id, version: m.version })),
        });
      } catch {}
    }
    if (Array.isArray(workspacePaths) && workspacePaths.length > 0) {
      try {
        const match = resolveWorkspaceProject(root, indexConn.db, workspacePaths, opts);
        if (match) {
          projectTail = buildProjectTailNote(root, stateConn.db, indexConn.db, match, opts);
          // Append latest 2 active timeline nodes for @workspace project
          try {
            const pRow = indexConn.db.prepare("SELECT project_status, current_stage, next_step, open_questions_json FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' AND publication = 'published' LIMIT 1").get(match.projectId);
            let openQuestions = [];
            try {
              const parsed = JSON.parse(pRow?.open_questions_json || '[]');
              if (Array.isArray(parsed)) openQuestions = parsed.map((q) => String(q ?? '').trim()).filter(Boolean);
            } catch {}
            const nodeRows = indexConn.db.prepare("SELECT id, title, event_at, timeline_module, memberships_json FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND form = 'memory' AND historical = 0 ORDER BY COALESCE(event_at, '') DESC, updated_at DESC LIMIT 80").all();
            const recentNodes = [];
            for (const nr of nodeRows) {
              try {
                if (JSON.parse(nr.memberships_json || '[]').some((m) => (m?.id ?? m) === match.projectId)) {
                  recentNodes.push(`  - ${nr.event_at || '近期'} | ${nr.timeline_module || '节点'} | ${nr.title}`);
                  if (recentNodes.length >= 2) break;
                }
              } catch {}
            }
            if (projectTail?.text && (pRow?.current_stage || openQuestions.length || pRow?.next_step || recentNodes.length)) {
              const extras = [];
              if (pRow?.project_status) extras.push(`状态：${pRow.project_status}`);
              if (pRow?.current_stage) extras.push(`态势：${pRow.current_stage.slice(0, 80)}`);
              if (openQuestions.length > 0) {
                extras.push(`活跃焦点：${openQuestions.slice(0, 3).join('；').slice(0, 110)}`);
              } else if (pRow?.next_step) {
                extras.push(`活跃焦点：${pRow.next_step.slice(0, 80)}`);
              }
              if (recentNodes.length) extras.push(`近期节点：\n${recentNodes.join('\n')}`);
              projectTail.text = `${projectTail.text}\n${extras.join('\n')}`.slice(0, 700);
            }
          } catch {}
        }
      } catch {
        projectTail = null;
      }
    }
  } catch {
    warnings = ['YM-memory 会话基础记忆暂不可用；请运行 `ym doctor` 检查主库与索引状态。'];
  } finally {
    try { stateConn?.db?.close(); } catch {}
    try { indexConn?.db?.close(); } catch {}
  }
  // Global prefix stays 100% byte-identical from byte 0; project tail is appended strictly at the end!
  const withTail = projectTail?.text ? `${context}\n\n${projectTail.text}` : context;
  const text = warnings.length ? `${withTail}\n\n[YM-memory 警告] ${warnings.join('；')}` : withTail;
  return { context: withTail, warnings, text, projectTail };
}

function captureLiveHookSource(root, platform, input, { host, runtimeDir } = {}) {
  try {
    if (!root || !statSafe(root)?.isDirectory()) return;
    if (platform === 'antigravity') {
      const explicit = input?.artifactDirectoryPath || input?.transcriptPath || input?.transcript_path || null;
      const raw = explicit || process.env.ANTIGRAVITY_HOME || resolvePlatformSource('antigravity', { root, host, runtimeDir }).home;
      recordDetectedCorpusSource(root, 'antigravity', raw, {
        detectedBy: explicit ? 'hook' : (process.env.ANTIGRAVITY_HOME ? 'env' : 'probe'),
        host,
        runtimeDir,
      });
    } else if (platform === 'codex') {
      const explicit = input?.codex_home || input?.codexHome || input?.transcript_path || input?.transcriptPath || null;
      const raw = explicit || process.env.CODEX_HOME || resolvePlatformSource('codex', { root, host, runtimeDir }).home;
      recordDetectedCorpusSource(root, 'codex', raw, {
        detectedBy: explicit ? 'hook' : (process.env.CODEX_HOME ? 'env' : 'probe'),
        host,
        runtimeDir,
      });
    }
  } catch {
    // Best-effort Tier-2 capture must never break session hooks
  }
}

export function sessionHookOutput(input, root, { host = null, runtimeDir = null, hostName = undefined } = {}) {
  const workspacePaths = extractHookWorkspacePaths(input);

  // Antigravity PreInvocation CHECKPOINT re-injection
  if (input?.hookEventName === 'PreInvocation') {
    if (input.invocationNum !== 0) return {};
    captureLiveHookSource(root, 'antigravity', input, { host: hostName, runtimeDir });
    if (typeof input.transcriptPath !== 'string' || !input.transcriptPath || typeof input.conversationId !== 'string' || !input.conversationId) {
      return {};
    }
    const stat = fs.statSync(input.transcriptPath, { throwIfNoEntry: false });
    if (!stat?.isFile()) return {};
    const hookState = readHookState(input.artifactDirectoryPath);
    const prev = hookState[input.conversationId];
    if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) return {};
    const { step, size, mtimeMs } = latestCheckpointStep(input.transcriptPath, stat);
    const prevStep = Number.isInteger(prev?.lastInjectedCheckpointStep) ? prev.lastInjectedCheckpointStep : -1;
    if (step < 0 || step <= prevStep) {
      if (input.artifactDirectoryPath) {
        writeHookState(input.artifactDirectoryPath, {
          ...hookState,
          [input.conversationId]: { lastInjectedCheckpointStep: prevStep, size, mtimeMs },
        });
      }
      return {};
    }
    const { text } = loadContextSafe(root, { host: hostName, runtimeDir }, workspacePaths);
    if (input.artifactDirectoryPath) {
      writeHookState(input.artifactDirectoryPath, {
        ...hookState,
        [input.conversationId]: { lastInjectedCheckpointStep: step, size, mtimeMs },
      });
    }
    return { injectSteps: [{ systemMessage: { systemMessage: text } }], terminationBehavior: '' };
  }

  const isAntigravity = input?.hookEventName === 'SessionStart' ||
    (host === 'antigravity' && !input?.hookEventName && input?.hook_event_name === undefined);
  const isCodex = !isAntigravity && host !== 'antigravity' &&
    input?.hook_event_name === 'SessionStart' && SESSION_SOURCES.includes(input.source);

  if (!isAntigravity && !isCodex) return {};
  captureLiveHookSource(root, isAntigravity ? 'antigravity' : 'codex', input, { host: hostName, runtimeDir });
  const { context, warnings, text } = loadContextSafe(root, { host: hostName, runtimeDir }, workspacePaths);

  if (isAntigravity) {
    if (input?.artifactDirectoryPath && typeof input.conversationId === 'string' && input.conversationId) {
      const hookState = readHookState(input.artifactDirectoryPath);
      const { step, size, mtimeMs } = latestCheckpointStep(input.transcriptPath);
      writeHookState(input.artifactDirectoryPath, {
        ...hookState,
        [input.conversationId]: { lastInjectedCheckpointStep: step, size, mtimeMs },
      });
    }
    return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  }

  return {
    ...(warnings.length ? { systemMessage: warnings.join('；') } : {}),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  };
}
