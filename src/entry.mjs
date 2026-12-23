#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, workerData } from 'node:worker_threads';
import { runControlWorker } from './mcp/control-worker.mjs';
import { startMcpServer } from './mcp/server.mjs';
import { registerBundledDashboardAsset } from './mcp/dashboard-handlers.mjs';
import { sessionHookOutput } from './platform/session-hook.mjs';
import { runCli } from './cli/cli.mjs';

// Replaced at bundle time by scripts/build.mjs with Brotli-11 base64 dashboard HTML
const __CARBON_BUNDLED_UI_BR_B64__ = globalThis.__YM_CARBON_UI_BR_B64__ ?? null;
if (__CARBON_BUNDLED_UI_BR_B64__) {
  registerBundledDashboardAsset(__CARBON_BUNDLED_UI_BR_B64__);
}

function readAllStdinUtf8() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.resume();
  });
}

async function main() {
  // Role 4: Background control-worker thread inside the exact same single file!
  if (!isMainThread && workerData?.role === 'control-worker') {
    runControlWorker(workerData);
    return;
  }

  const argv = process.argv.slice(2);
  const first = argv[0];
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultRoot = process.env.YM_MEMORY_ROOT || (path.basename(selfDir) === 'src' ? path.dirname(selfDir) : selfDir);

  // Role 2: Hook mode (`ym-memory.mjs hook <root> [--antigravity]`)
  if (first === 'hook') {
    const rest = argv.slice(1);
    const isAgy = rest.includes('--antigravity');
    const pos = rest.filter((a) => !a.startsWith('--'));
    const root = path.resolve(pos[0] || defaultRoot);
    const runtimeDir = pos[1] && !pos[1].endsWith('.ym-learning') ? path.resolve(pos[1]) : null;
    const raw = await readAllStdinUtf8();
    let input = {};
    try { input = raw.trim() ? JSON.parse(raw) : {}; } catch {}
    const out = sessionHookOutput(input, root, { host: isAgy ? 'antigravity' : 'codex', runtimeDir });
    process.stdout.write(JSON.stringify(out) + '\n');
    return;
  }

  // Role 1: MCP server mode (`ym-memory.mjs` default, `ym-memory.mjs mcp`, `--dashboard-only`, `--settings-only`, `--library`, `--root`)
  if (!first || first === 'mcp' || first === '--dashboard-only' || first === '--settings-only' || first === '--library' || first === '--root' || first.startsWith('--library=') || first.startsWith('--root=')) {
    const args = first === 'mcp' ? argv.slice(1) : argv;
    let mode = 'default';
    let noWorker = false;
    let explicitRoot = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--settings-only') mode = 'settings-only';
      else if (a === '--dashboard-only') mode = 'dashboard-only';
      else if (a === '--no-worker') noWorker = true;
      else if (a === '--library' || a === '--root') {
        if (!args[i + 1] || args[i + 1].startsWith('--')) {
          throw new Error(`Flag '${a}' requires a directory path.`);
        }
        explicitRoot = path.resolve(args[++i]);
      } else if (a.startsWith('--library=') || a.startsWith('--root=')) {
        explicitRoot = path.resolve(a.slice(a.indexOf('=') + 1));
      } else if (a.startsWith('--')) {
        throw new Error(`Unknown MCP flag '${a}'. Supported flags: --library <dir>, --root <dir>, --dashboard-only, --settings-only, --no-worker.`);
      }
    }
    const root = explicitRoot ?? path.resolve(defaultRoot);
    const runtimeDir = process.env.YM_MEMORY_RUNTIME || null;
    await startMcpServer({
      root,
      mode,
      workerEntryUrl: pathToFileURL(fileURLToPath(import.meta.url)),
      useWorkerThread: !noWorker,
      runtimeDir,
    });
    return;
  }

  // Role 3: CLI mode (`ym-memory.mjs cli <cmd> ...` or `ym-memory.mjs <cmd> ...`)
  const cliArgv = first === 'cli' ? argv.slice(1) : argv;
  const code = await runCli(cliArgv, { defaultRoot });
  if (code) process.exitCode = code;
}

main().catch((err) => {
  process.stderr.write(`YM-memory Carbon error: ${err?.message ?? String(err)}\n`);
  process.exit(1);
});
