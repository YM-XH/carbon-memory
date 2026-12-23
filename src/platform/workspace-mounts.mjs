import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLayout } from '../core/constants.mjs';
import { ensureDir, readJsonSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';
import { readProjectWorkProgress } from '../domain/work-progress.mjs';
import { collectCognitionDescendants } from '../search/engine.mjs';

export const WORKSPACE_MOUNTS_SCHEMA = 'ym-workspace-mounts-v1';
export const PROJECT_TAIL_MAX_CHARS = 500;

// Tier-2 host-isolated mount mapping file (NEVER stored inside Tier-1 synced memory/!)
export function workspaceMountsPath(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  return path.join(layout.runtimeDir, `workspace-mounts.${layout.hostTag}.json`);
}

export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let str = raw.trim();
  if (/^file:\/\//i.test(str)) {
    try {
      str = fileURLToPath(str);
    } catch {
      return null;
    }
  }
  const normalized = path.resolve(str).replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || null;
}

function comparablePath(normPath) {
  if (!normPath) return '';
  return process.platform === 'win32' ? normPath.toLowerCase() : normPath;
}

function normalizeSlug(name) {
  return String(name ?? '')
    .trim()
    .replace(/^\d{2,4}[-_.\s]+/, '') // Strip leading project index prefixes like 000-, 002-
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function readWorkspaceMounts(root, opts = {}) {
  const file = workspaceMountsPath(root, opts);
  const doc = readJsonSafe(file, null);
  if (!doc || doc.schema !== WORKSPACE_MOUNTS_SCHEMA || !Array.isArray(doc.mounts)) {
    return { schema: WORKSPACE_MOUNTS_SCHEMA, mounts: [] };
  }
  return doc;
}

export function upsertWorkspaceMount(root, { workspacePath, projectId }, opts = {}) {
  const norm = normalizeWorkspacePath(workspacePath);
  if (!norm) throw new Error('Invalid workspacePath for mount.');
  if (!projectId || typeof projectId !== 'string') throw new Error('Invalid projectId for mount.');
  const doc = readWorkspaceMounts(root, opts);
  const key = comparablePath(norm);
  const nextMounts = doc.mounts.filter((m) => comparablePath(normalizeWorkspacePath(m?.path)) !== key);
  nextMounts.push({ path: norm, projectId: projectId.trim(), updatedAt: new Date().toISOString() });
  const updated = { schema: WORKSPACE_MOUNTS_SCHEMA, mounts: nextMounts };
  const file = workspaceMountsPath(root, opts);
  ensureDir(path.dirname(file));
  writeJsonAtomic(file, updated);
  return { file, mounts: nextMounts };
}

export function removeWorkspaceMount(root, workspacePath, opts = {}) {
  const norm = normalizeWorkspacePath(workspacePath);
  if (!norm) throw new Error('Invalid workspacePath to remove.');
  const doc = readWorkspaceMounts(root, opts);
  const key = comparablePath(norm);
  const nextMounts = doc.mounts.filter((m) => comparablePath(normalizeWorkspacePath(m?.path)) !== key);
  const removed = nextMounts.length !== doc.mounts.length;
  const file = workspaceMountsPath(root, opts);
  if (removed) {
    ensureDir(path.dirname(file));
    writeJsonAtomic(file, { schema: WORKSPACE_MOUNTS_SCHEMA, mounts: nextMounts });
  }
  return { file, removed, mounts: nextMounts };
}

// Resolve workspace path(s) or MCP file:// roots to a published cognition project node.
// Order: 1) Longest-prefix match in Tier-2 workspace-mounts.<HOST>.json; 2) Deterministic normalized basename match.
export function resolveWorkspaceProject(root, indexDb, workspaceInputs = [], opts = {}) {
  if (!indexDb) return null;
  const rawList = Array.isArray(workspaceInputs) ? workspaceInputs : [workspaceInputs];
  const candidates = [...new Set(rawList.map(normalizeWorkspacePath).filter(Boolean))];
  if (candidates.length === 0) return null;

  const projects = indexDb
    .prepare(
      "SELECT id, title FROM entries WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published' AND historical = 0 AND form = 'cognition' AND cognition_kind = 'project' ORDER BY id ASC",
    )
    .all();
  if (projects.length === 0) return null;

  const projectById = new Map(projects.map((p) => [p.id.toLowerCase(), p]));
  const projectBySlug = new Map();
  for (const p of projects) {
    projectBySlug.set(normalizeSlug(p.id), p);
  }

  // Pass 1: Explicit Tier-2 host-local mounts (longest path prefix wins)
  const mountsDoc = readWorkspaceMounts(root, opts);
  let bestMount = null;
  for (const ws of candidates) {
    const wsCmp = comparablePath(ws);
    for (const m of mountsDoc.mounts) {
      const mNorm = normalizeWorkspacePath(m?.path);
      if (!mNorm || !m?.projectId) continue;
      const proj = projectById.get(String(m.projectId).toLowerCase());
      if (!proj) continue;
      const mCmp = comparablePath(mNorm);
      const isMatch = wsCmp === mCmp || wsCmp.startsWith(`${mCmp}/`);
      if (isMatch && (!bestMount || mCmp.length > bestMount.matchLen)) {
        bestMount = {
          projectId: proj.id,
          projectTitle: proj.title,
          workspacePath: ws,
          source: 'mount',
          matchLen: mCmp.length,
        };
      }
    }
  }
  if (bestMount) {
    return {
      projectId: bestMount.projectId,
      projectTitle: bestMount.projectTitle,
      workspacePath: bestMount.workspacePath,
      source: bestMount.source,
    };
  }

  // Pass 2: Zero-config deterministic basename match (also checks immediate parent dir if inside subfolder like `code/` or `paper/`)
  for (const ws of candidates) {
    const parts = ws.split('/').filter(Boolean);
    const tailNames = [parts.at(-1), parts.length >= 2 ? parts.at(-2) : null].filter(Boolean);
    for (const name of tailNames) {
      const slug = normalizeSlug(name);
      if (!slug) continue;
      const proj = projectById.get(slug) || projectBySlug.get(slug);
      if (proj) {
        return {
          projectId: proj.id,
          projectTitle: proj.title,
          workspacePath: ws,
          source: 'basename',
        };
      }
    }
  }

  return null;
}

// Build compact <=500-char project tail note (strictly appended AFTER byte-0 frozen global prefix!)
export function buildProjectTailNote(root, stateDb, indexDb, projectMatch, { maxChars = PROJECT_TAIL_MAX_CHARS, host, runtimeDir } = {}) {
  if (!projectMatch?.projectId || !indexDb) return null;
  const { projectId, projectTitle } = projectMatch;

  // 1. Active work checkpoint from Tier-1 memory/work/<projectId>.json
  const workDoc = readProjectWorkProgress(root, projectId, { host, runtimeDir });
  const activeWork =
    workDoc.works.find((w) => w.workId === workDoc.activeWorkId && w.status !== 'completed') ??
    workDoc.works.find((w) => w.status !== 'completed') ??
    null;

  // 2. Descendant subtree active counterexamples & open review cases
  const descIds = [...collectCognitionDescendants(indexDb, [projectId])];
  const alerts = [];
  if (descIds.length > 0) {
    const placeholders = descIds.map(() => '?').join(', ');
    const negRows = indexDb
      .prepare(
        `SELECT DISTINCT id, verdict FROM observation_events WHERE lower(id) IN (${placeholders}) AND is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked') ORDER BY observed_at DESC LIMIT 6`,
      )
      .all(...descIds);
    for (const n of negRows) alerts.push(`${n.verdict}:${n.id}`);

    const revRows = indexDb
      .prepare(
        `SELECT DISTINCT id, flag_type FROM review_cases WHERE lower(id) IN (${placeholders}) AND status = 'open' AND flag_type IN ('refutes', 'rolled_back', 'outdated', 'inconclusive') ORDER BY created_at DESC LIMIT 6`,
      )
      .all(...descIds);
    for (const r of revRows) {
      const tag = `${r.flag_type}:${r.id}`;
      if (!alerts.includes(tag)) alerts.push(tag);
    }
  }

  // 3. Waiting deferred gaps count
  const gapCount = stateDb
    ? Number(
        stateDb
          .prepare("SELECT COUNT(*) AS c FROM deferred_gaps WHERE status = 'waiting' AND (project_key = ? OR related_entry_id = ?)")
          .get(projectId, projectId)?.c ?? 0,
      )
    : 0;

  const lines = [
    `## 当前工作区项目尾注 [${projectId}]`,
    `- 已匹配项目：${projectTitle}（接续请按需调用 \`memory_read(target:{id:"${projectId}"}, section="task_context")\`）`,
  ];

  if (activeWork) {
    const rejCount = Array.isArray(activeWork.rejectedPaths) ? activeWork.rejectedPaths.length : 0;
    const rejHint = rejCount > 0 ? `；含 ${rejCount} 条未验证死路提示` : '';
    const stageHint = activeWork.stage ? `[${activeWork.stage.slice(0, 40)}] ` : '';
    const issueCount = Array.isArray(activeWork.openIssues) ? activeWork.openIssues.length : 0;
    const issueHint = issueCount > 0 ? `；遗留 ${issueCount} 项` : '';
    const nextHint = activeWork.nextAction ? `；下一步：${activeWork.nextAction.slice(0, 70)}` : '';
    lines.push(`- 活跃进度（${activeWork.status}）：${stageHint}${activeWork.goal.slice(0, 80)}${nextHint}${issueHint}${rejHint}`);
  }

  if (alerts.length > 0) {
    lines.push(`- 活跃反例/待审预警（${alerts.length} 条）：${alerts.slice(0, 4).join('、')}${alerts.length > 4 ? ' 等' : ''}`);
  }

  if (gapCount > 0) {
    lines.push(`- 待补证缺口：${gapCount} 条`);
  }

  let out = lines.join('\n');
  if (out.length > maxChars) {
    out = out.slice(0, Math.max(80, maxChars - 1)).trimEnd() + '…';
  }
  return {
    projectId,
    projectTitle,
    hasActiveWork: Boolean(activeWork),
    alertCount: alerts.length,
    gapCount,
    text: out,
  };
}
