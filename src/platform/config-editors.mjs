import path from 'node:path';
import { SESSION_CONTEXT_MAX_CHARS, SESSION_SOURCES } from './session-hook.mjs';

const MARKER_START = '# BEGIN YM-memory managed stdio';
const MARKER_END = '# END YM-memory managed stdio';
const HOOK_MARKER = 'YM-memory: initialize collaboration context';
const MANAGED_ENV = 'YM_MEMORY_MANAGED_STDIO';
const MANAGED_VALUE = 'ym-carbon-v1';

const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');
const posixQuote = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
const psQuote = (v) => "'" + String(v).replace(/'/g, "''") + "'";

export function editCodexToml(text, definition, action) {
  const eol = eolOf(text || '\n');
  const startIdx = text.indexOf(MARKER_START);
  const endIdx = text.indexOf(MARKER_END);
  let before = text;
  let after = '';
  if (startIdx >= 0 && endIdx > startIdx) {
    let s = startIdx;
    if (s > 0 && text[s - 1] === '\n') s -= text[s - 2] === '\r' ? 2 : 1;
    let e = endIdx + MARKER_END.length;
    if (text.startsWith('\r\n', e)) e += 2;
    else if (text[e] === '\n') e++;
    before = text.slice(0, s);
    after = text.slice(e);
  }
  if (action === 'uninstall') {
    return startIdx >= 0 ? before + (before && after ? eol : '') + after : text;
  }
  const lines = [
    MARKER_START,
    '[mcp_servers.ym_memory]',
    `command = ${JSON.stringify(definition.command)}`,
    `args = ${JSON.stringify(definition.args)}`,
    `cwd = ${JSON.stringify(definition.cwd)}`,
    'startup_timeout_sec = 20',
    'enabled = true',
    '',
    '[mcp_servers.ym_memory.env]',
    `YM_MEMORY_ROOT = ${JSON.stringify(definition.env.YM_MEMORY_ROOT)}`,
    `YM_MEMORY_RUNTIME = ${JSON.stringify(definition.env.YM_MEMORY_RUNTIME)}`,
    MARKER_END,
    '',
  ];
  return before + (before && !before.endsWith('\n') ? eol : '') + lines.join(eol) + after;
}

export function editAntigravityMcpJson(text, definition, action) {
  const hasBom = text.startsWith('\uFEFF');
  const data = JSON.parse(hasBom ? text.slice(1) : text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid Antigravity mcp_config.json');
  }
  data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
  if (action === 'uninstall') {
    delete data.mcpServers.ym_memory;
  } else {
    data.mcpServers.ym_memory = {
      command: definition.command,
      args: definition.args,
      env: {
        YM_MEMORY_ROOT: definition.env.YM_MEMORY_ROOT,
        YM_MEMORY_RUNTIME: definition.env.YM_MEMORY_RUNTIME,
        [MANAGED_ENV]: MANAGED_VALUE,
      },
    };
  }
  return (hasBom ? '\uFEFF' : '') + JSON.stringify(data, null, 2) + '\n';
}

export function editCodexHooksJson(text, definition, removing = false) {
  if (text === null && removing) return null;
  const raw = (text ?? '{}').replace(/^\uFEFF/, '');
  const config = JSON.parse(raw);
  config.hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks : {};
  const groups = Array.isArray(config.hooks.SessionStart) ? config.hooks.SessionStart : [];

  const isOurs = (h) => {
    const cmds = [h?.command, h?.commandWindows].filter((c) => typeof c === 'string');
    return h?.statusMessage === HOOK_MARKER ||
      cmds.some((c) => c.includes('ym-memory-session-start.mjs') || (c.includes('ym-memory.mjs') && c.includes('hook')));
  };

  const retained = [];
  for (const g of groups) {
    const others = (g.hooks ?? []).filter((h) => !isOurs(h));
    if (others.length > 0) retained.push({ ...g, hooks: others });
  }

  if (!removing) {
    const root = definition.env.YM_MEMORY_ROOT;
    const entry = path.join(root, 'ym-memory.mjs');
    const argv = [definition.command, entry, 'hook', root];
    retained.push({
      matcher: `^(${SESSION_SOURCES.join('|')})$`,
      hooks: [
        {
          type: 'command',
          command: argv.map(posixQuote).join(' '),
          commandWindows: `& ${argv.map(psQuote).join(' ')}; exit $LASTEXITCODE`,
          timeout: 15,
          statusMessage: HOOK_MARKER,
          additionalContextLimit: SESSION_CONTEXT_MAX_CHARS,
        },
      ],
    });
  }

  if (retained.length > 0) config.hooks.SessionStart = retained;
  else delete config.hooks.SessionStart;
  return JSON.stringify(config, null, 2) + '\n';
}

export function editAntigravityHooksJson(text, definition, removing = false) {
  if (text === null && removing) return null;
  const raw = (text ?? '{}').replace(/^\uFEFF/, '');
  const config = JSON.parse(raw);
  if (removing) {
    delete config['ym-memory-session-start'];
  } else {
    const quoteIfSpace = (s) => (/\s/.test(String(s)) ? '"' + String(s).replace(/"/g, '\\"') + '"' : String(s));
    const root = definition.env.YM_MEMORY_ROOT;
    const entry = path.join(root, 'ym-memory.mjs');
    const cmd = `${quoteIfSpace(definition.command)} ${quoteIfSpace(entry)} hook ${quoteIfSpace(root)} --antigravity`;
    config['ym-memory-session-start'] = {
      SessionStart: [{ type: 'command', command: cmd, timeout: 10 }],
      PreInvocation: [{ type: 'command', command: cmd, timeout: 5 }],
    };
  }
  return JSON.stringify(config, null, 2) + '\n';
}
