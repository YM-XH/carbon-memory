import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CARBON_VERSION, CORE_WORK_TOOLS, MCP_PROTOCOL_VERSION, resolveLayout } from '../core/constants.mjs';
import { ensureDir, readTextUtf8, statSafe, writeTextAtomic } from '../core/fs-atomic.mjs';
import { editAntigravityHooksJson, editAntigravityMcpJson, editCodexHooksJson, editCodexToml } from './config-editors.mjs';
import { normalizeAntigravityHome, recordDetectedCorpusSource, resolveAllCorpusSources } from '../corpus/source-resolver.mjs';

export function buildMcpDefinition(root, { nodePath = process.execPath, runtimeDir = null } = {}) {
  const layout = resolveLayout(root, { runtimeDir });
  const entry = path.join(layout.root, 'ym-memory.mjs');
  if (!statSafe(entry, { followSymlinks: true })?.isFile()) {
    throw new Error(`找不到单文件入口 ym-memory.mjs，请先运行 build：${entry}`);
  }
  return {
    version: CARBON_VERSION,
    definition: {
      command: nodePath,
      args: [entry, 'mcp'],
      cwd: layout.root,
      env: {
        YM_MEMORY_ROOT: layout.root,
        YM_MEMORY_RUNTIME: layout.runtimeDir,
      },
    },
  };
}

// Strict 8-tool MCP handshake self-check (Spec §3.3 & Phase 4.2)
export function verifyMcpHandshake(definition, expectedVersion = CARBON_VERSION) {
  const requests = [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ym-installer', version: expectedVersion } },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list', params: {} },
    { id: 3, method: 'tools/call', params: { name: 'memory_status', arguments: {} } },
  ];
  const envBase = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => /^(SystemRoot|WINDIR|SystemDrive|COMPUTERNAME|HOSTNAME|TEMP|TMP)$/i.test(k)),
  );
  const run = spawnSync(definition.command, definition.args, {
    cwd: definition.cwd,
    env: { ...envBase, ...definition.env },
    shell: false,
    windowsHide: true,
    input: requests.map((r) => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    throw new Error(`MCP 握手失败 (exit=${run.status}): ${run.stderr || run.error?.message || ''}`);
  }
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const responses = new Map(lines.map((r) => [r.id, r.result]));
  const init = responses.get(1);
  const listed = responses.get(2)?.tools ?? [];
  const publicNames = listed.filter((t) => !t._meta?.ui?.visibility?.includes('app')).map((t) => t.name);
  const missingTools = CORE_WORK_TOOLS.filter((name) => !publicNames.includes(name));
  const statusCall = responses.get(3);
  const statusPayload = JSON.parse(statusCall?.content?.[0]?.text ?? 'null');

  if (init?.protocolVersion !== MCP_PROTOCOL_VERSION || init?.serverInfo?.name !== 'ym-memory' || init?.serverInfo?.version !== expectedVersion) {
    throw new Error(`MCP initialize 协议或版本不匹配: ${JSON.stringify(init)}`);
  }
  if (missingTools.length > 0) {
    throw new Error(`MCP 握手缺少核心工作端工具（必须全部 8 个）: ${missingTools.join(', ')}`);
  }
  if (statusCall?.isError || !statusPayload || !Number.isInteger(statusPayload.pending)) {
    throw new Error(`memory_status 握手异常: ${JSON.stringify(statusCall)}`);
  }
  return {
    ok: true,
    version: expectedVersion,
    coreToolsCount: CORE_WORK_TOOLS.length,
    totalToolsCount: listed.length,
    status: statusPayload.status,
    sqlite: statusPayload.sqlite,
  };
}

export function verifyHookHandshake(definition, { antigravity = false } = {}) {
  const root = definition.env.YM_MEMORY_ROOT;
  const entry = path.join(root, 'ym-memory.mjs');
  const args = [entry, 'hook', root, ...(antigravity ? ['--antigravity'] : [])];
  const payload = antigravity
    ? { hookEventName: 'SessionStart', conversationId: 'verify-hook' }
    : { hook_event_name: 'SessionStart', source: 'startup' };
  const run = spawnSync(definition.command, args, {
    cwd: root,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  if (run.error || run.status !== 0) {
    throw new Error(`Session Hook 验证失败 (${antigravity ? 'Antigravity' : 'Codex'}): ${run.stderr || run.error?.message}`);
  }
  const out = JSON.parse(run.stdout);
  if (antigravity) {
    if (!Array.isArray(out.injectSteps) || !out.injectSteps[0]?.systemMessage?.systemMessage?.includes('memory_search')) {
      throw new Error('Antigravity SessionStart Hook 输出格式不符。');
    }
  } else {
    if (out.hookSpecificOutput?.hookEventName !== 'SessionStart' || !out.hookSpecificOutput?.additionalContext?.includes('memory_search')) {
      throw new Error('Codex SessionStart Hook 输出格式不符。');
    }
  }
  return { ok: true };
}

function editAntigravityPluginJson(existingText, version) {
  const defaultManifest = {
    name: 'ym-memory',
    displayName: 'YM-memory',
    version,
    description: 'Local-first memory system guide for YM-memory: MCP memory retrieval, work-result feedback, API Learner, Dreaming, and human review, plus a dashboard in the Antigravity sidebar and side pane.',
    author: 'YM',
    suggestedPrompts: [
      '查看 YM-memory 当前状态和待人工处理的候选',
      '打开 YM-memory 管理面板',
      '查看并调整 YM-memory 的学习模型和每日费用上限',
    ],
  };
  if (typeof existingText === 'string' && existingText.trim()) {
    try {
      const parsed = JSON.parse(existingText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const next = {
          ...parsed,
          name: parsed.name || 'ym-memory',
          version,
        };
        return JSON.stringify(next, null, 2) + '\n';
      }
    } catch {}
  }
  return JSON.stringify(defaultManifest, null, 2) + '\n';
}

function applyPlansWithBackupAndRollback(plans) {
  const changed = plans.filter((p) => p.after !== p.before && !(p.before === null && p.after === null));
  const applied = [];
  try {
    for (const plan of changed) {
      if (plan.before !== null) {
        const bakDir = path.join(path.dirname(plan.file), '.ym-memory-install');
        ensureDir(bakDir);
        plan.backup = path.join(bakDir, `${path.basename(plan.file)}.${crypto.randomUUID()}.bak`);
        fs.writeFileSync(plan.backup, plan.before, 'utf8');
      }
      if (plan.after === null) {
        fs.rmSync(plan.file, { force: true });
      } else {
        ensureDir(path.dirname(plan.file));
        writeTextAtomic(plan.file, plan.after);
      }
      applied.push(plan);
    }
  } catch (err) {
    // Automatic rollback
    for (const p of applied.reverse()) {
      try {
        if (p.before === null) fs.rmSync(p.file, { force: true });
        else writeTextAtomic(p.file, p.before);
      } catch {}
    }
    throw err;
  }
  return changed.map((p) => ({ file: p.file, backup: p.backup ?? null }));
}

export function manageInstallation({
  action = 'update', // 'install' | 'update' | 'uninstall'
  client = 'all', // 'codex' | 'antigravity' | 'all'
  root,
  nodePath = process.execPath,
  profile = os.homedir(),
  codexHome = process.env.CODEX_HOME || path.join(profile, '.codex'),
  antigravityConfig = null,
  antigravityHome = null,
  dryRun = false,
} = {}) {
  const removing = action === 'uninstall';
  const { definition, version } = removing ? { definition: null, version: CARBON_VERSION } : buildMcpDefinition(root, { nodePath });
  const plans = [];
  let resolvedAgyHome = antigravityHome
    ? normalizeAntigravityHome(antigravityHome)
    : resolveAllCorpusSources({ root, profile }).antigravity.home;

  if (client === 'codex' || client === 'all') {
    const tomlFile = path.join(codexHome, 'config.toml');
    const beforeToml = readTextUtf8(tomlFile, null);
    if (beforeToml !== null || !removing) {
      const afterToml = editCodexToml(beforeToml ?? '', definition, action);
      plans.push({ client: 'codex', file: tomlFile, before: beforeToml, after: afterToml });
    }
    const hooksFile = path.join(codexHome, 'hooks.json');
    const beforeHooks = readTextUtf8(hooksFile, null);
    if (beforeHooks !== null || !removing) {
      const afterHooks = editCodexHooksJson(beforeHooks, definition, removing);
      plans.push({ client: 'codex-hook', file: hooksFile, before: beforeHooks, after: afterHooks });
    }
    // Codex local plugin .mcp.json (--dashboard-only and --settings-only)
    const pluginMcpFile = path.join(path.resolve(root), 'plugins', 'ym-memory', '.mcp.json');
    if (!removing && statSafe(path.join(path.resolve(root), 'plugins', 'ym-memory', '.codex-plugin', 'plugin.json'))?.isFile()) {
      const beforePlug = readTextUtf8(pluginMcpFile, null);
      const mcpServers = {
        ym_memory_dashboard: { ...definition, args: [...definition.args, '--dashboard-only'] },
        ym_memory_settings: { ...definition, args: [...definition.args, '--settings-only'] },
      };
      plans.push({ client: 'codex-plugin', file: pluginMcpFile, before: beforePlug, after: JSON.stringify({ mcpServers }, null, 2) + '\n' });
    }
  }

  if (client === 'antigravity' || client === 'all') {
    const agyCandidates = antigravityConfig
      ? [path.resolve(antigravityConfig)]
      : [
          path.join(profile, '.gemini', 'config', 'mcp_config.json'),
          path.join(profile, '.gemini', 'antigravity', 'mcp_config.json'),
        ].filter((f) => statSafe(f)?.isFile());
    const targetAgyMcp = agyCandidates[0]
      ?? (!removing
        ? (statSafe(path.join(profile, '.gemini', 'antigravity'))?.isDirectory()
          ? path.join(profile, '.gemini', 'antigravity', 'mcp_config.json')
          : path.join(profile, '.gemini', 'config', 'mcp_config.json'))
        : null);
    if (targetAgyMcp) {
      if (!antigravityHome && statSafe(targetAgyMcp)?.isFile()) {
        const inferred = normalizeAntigravityHome(targetAgyMcp);
        if (inferred) resolvedAgyHome = inferred;
      }
      const beforeAgy = readTextUtf8(targetAgyMcp, null);
      const afterAgy = editAntigravityMcpJson(beforeAgy ?? '{}', definition, action);
      plans.push({ client: 'antigravity', file: targetAgyMcp, before: beforeAgy, after: afterAgy });
    }
    const agyPlugDir = path.join(profile, '.gemini', 'config', 'plugins', 'ym-memory');
    const agyHooksFile = path.join(agyPlugDir, 'hooks.json');
    if (!removing || statSafe(agyHooksFile)?.isFile()) {
      const beforeAgyHooks = readTextUtf8(agyHooksFile, null);
      const afterAgyHooks = editAntigravityHooksJson(beforeAgyHooks, definition, removing);
      plans.push({ client: 'antigravity-hook', file: agyHooksFile, before: beforeAgyHooks, after: afterAgyHooks });
    }
    if (!removing) {
      const dstPlugJson = path.join(agyPlugDir, 'plugin.json');
      const beforePlug = readTextUtf8(dstPlugJson, null);
      plans.push({
        client: 'antigravity-plugin',
        file: dstPlugJson,
        before: beforePlug,
        after: editAntigravityPluginJson(beforePlug, version),
      });
      const srcSkillMd = path.join(path.resolve(root), 'plugins', 'ym-memory', 'skills', 'ym-memory-guide', 'SKILL.md');
      const dstSkillMd = path.join(agyPlugDir, 'skills', 'ym-memory-guide', 'SKILL.md');
      if (statSafe(srcSkillMd)?.isFile()) {
        plans.push({
          client: 'antigravity-skill',
          file: dstSkillMd,
          before: readTextUtf8(dstSkillMd, null),
          after: readTextUtf8(srcSkillMd, null),
        });
      }
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      action,
      client,
      version,
      plannedFiles: plans.map((p) => p.file),
      detectedSources: resolveAllCorpusSources({ root, profile }),
    };
  }

  let verification = null;
  if (!removing) {
    verification = verifyMcpHandshake(definition, version);
    if (client === 'codex' || client === 'all') verifyHookHandshake(definition, { antigravity: false });
    if (client === 'antigravity' || client === 'all') verifyHookHandshake(definition, { antigravity: true });
  }

  const changed = applyPlansWithBackupAndRollback(plans);
  if (!removing) {
    if (client === 'codex' || client === 'all') {
      recordDetectedCorpusSource(root, 'codex', codexHome, { detectedBy: 'installer' });
    }
    if (client === 'antigravity' || client === 'all') {
      recordDetectedCorpusSource(root, 'antigravity', resolvedAgyHome, { detectedBy: 'installer' });
    }
  }
  const detectedSources = resolveAllCorpusSources({ root, profile });
  return { ok: true, action, client, version, changed, verification, detectedSources };
}
