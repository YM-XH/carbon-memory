import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { CARBON_VERSION } from '../core/constants.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { buildDashboardPulse, buildDashboardSnapshot } from './dashboard/snapshot.mjs';
import { handleMemoryAction } from './dashboard/memory-actions.mjs';
import { handleCorpusAction } from './dashboard/corpus-actions.mjs';
import { handleLearningAction } from './dashboard/learning-actions.mjs';
import { buildPluginSettings, handleSettingsAction, savePluginSetting } from './dashboard/settings-actions.mjs';
import { readDashboardUiState, saveDashboardUiState } from './dashboard/shared.mjs';

const DASHBOARD_SCRIPT_PARTS = [
  'markdown-katex.js',
  'app-core.js',
  'view-five-plus-one.js',
  'view-system.js',
  'inspector-drawer.js',
  'app-boot.js',
];

// Placeholder populated by scripts/build.mjs (Brotli-11 base64 encoded offline Dashboard v5 HTML)
let BUNDLED_DASHBOARD_BROTLI_B64 = null;
let cachedHtml = null;
let cachedBuildId = null;
let cachedEntryMtimeMs = null;

export function registerBundledDashboardAsset(brotliBase64, buildId = null) {
  BUNDLED_DASHBOARD_BROTLI_B64 = brotliBase64;
  cachedHtml = null;
  cachedBuildId = buildId || (typeof globalThis !== 'undefined' ? globalThis.__YM_CARBON_UI_BUILD_ID__ || null : null);
  cachedEntryMtimeMs = null;
}

function readBundledBuildIdFromEntryFile(entryPath) {
  if (!entryPath || !statSafe(entryPath)?.isFile()) return null;
  try {
    const raw = fs.readFileSync(entryPath, 'utf8');
    const marker = 'globalThis.__YM_CARBON_UI_BUILD_ID__ = "';
    const start = raw.indexOf(marker);
    if (start < 0) return null;
    const valStart = start + marker.length;
    const valEnd = raw.indexOf('"', valStart);
    if (valEnd <= valStart) return null;
    return raw.slice(valStart, valEnd);
  } catch {
    return null;
  }
}

function readBundledUiFromEntryFile(entryPath) {
  if (!entryPath || !statSafe(entryPath)?.isFile()) return null;
  try {
    const st = statSafe(entryPath);
    const raw = fs.readFileSync(entryPath, 'utf8');
    const marker = 'globalThis.__YM_CARBON_UI_BR_B64__ = "';
    const start = raw.indexOf(marker);
    if (start < 0) return null;
    const valStart = start + marker.length;
    const valEnd = raw.indexOf('"', valStart);
    if (valEnd <= valStart) return null;
    const b64 = raw.slice(valStart, valEnd);
    const html = zlib.brotliDecompressSync(Buffer.from(b64, 'base64')).toString('utf8');
    const idMarker = 'globalThis.__YM_CARBON_UI_BUILD_ID__ = "';
    const idStart = raw.indexOf(idMarker);
    let buildId = null;
    if (idStart >= 0) {
      const vs = idStart + idMarker.length;
      const ve = raw.indexOf('"', vs);
      if (ve > vs) buildId = raw.slice(vs, ve);
    }
    return { html, buildId, mtimeMs: st?.mtimeMs ?? null };
  } catch {
    return null;
  }
}

export function getDashboardBuildInfo(root, entryPath = null) {
  const diskBuildId = readBundledBuildIdFromEntryFile(entryPath);
  const loadedBuildId = cachedBuildId || (typeof globalThis !== 'undefined' ? globalThis.__YM_CARBON_UI_BUILD_ID__ || null : null);
  return {
    loadedUiBuildId: loadedBuildId,
    diskUiBuildId: diskBuildId || loadedBuildId,
  };
}

export function assembleDashboardHtmlFromUiSrc(root) {
  const uiDir = path.join(path.resolve(root), 'ui-src');
  if (!statSafe(path.join(uiDir, 'shell.html'))?.isFile()) return null;
  const readPart = (file) => {
    const full = path.join(uiDir, file);
    return statSafe(full)?.isFile() ? fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '') : '';
  };
  const shell = readPart('shell.html');
  const styles = readPart('styles.css');
  const rawAppScript = DASHBOARD_SCRIPT_PARTS.map(readPart).join('\n');
  const katexScript = readPart('katex.min.js').replace(/<\/script/gi, '<\\/script');
  const uiBuildId = crypto.createHash('sha256').update(`${shell}\n/*CSS*/\n${styles}\n/*JS*/\n${rawAppScript}`).digest('hex').slice(0, 12);
  const appScript = rawAppScript.replace(/\{\{UI_BUILD_ID\}\}/g, uiBuildId);
  cachedBuildId = uiBuildId;
  return shell
    .replace('{{STYLES}}', () => styles)
    .replace('{{KATEX_SCRIPT}}', () => katexScript)
    .replace('{{APP_SCRIPT}}', () => appScript)
    .replace(/\{\{UI_BUILD_ID\}\}/g, uiBuildId);
}

export function refreshDashboardHtmlFromDisk(root, entryPath = null) {
  cachedHtml = null;
  const fromBundle = readBundledUiFromEntryFile(entryPath);
  if (fromBundle) {
    cachedHtml = fromBundle.html;
    cachedBuildId = fromBundle.buildId || cachedBuildId;
    cachedEntryMtimeMs = fromBundle.mtimeMs;
    return { reloaded: true, source: 'bundle', htmlBytes: Buffer.byteLength(fromBundle.html, 'utf8'), uiBuildId: cachedBuildId };
  }
  const fromUiSrc = assembleDashboardHtmlFromUiSrc(root);
  if (fromUiSrc) {
    cachedHtml = fromUiSrc;
    cachedEntryMtimeMs = null;
    return { reloaded: true, source: 'ui-src', htmlBytes: Buffer.byteLength(fromUiSrc, 'utf8'), uiBuildId: cachedBuildId };
  }
  const fallback = getDashboardHtml(root);
  return { reloaded: Boolean(fallback), source: BUNDLED_DASHBOARD_BROTLI_B64 ? 'memory' : 'fallback', htmlBytes: Buffer.byteLength(fallback, 'utf8'), uiBuildId: cachedBuildId };
}

export function getDashboardHtml(root, { forceReload = false, entryPath = null } = {}) {
  const entryStat = entryPath ? statSafe(entryPath) : null;
  const diskChanged = Boolean(entryStat && cachedEntryMtimeMs !== null && entryStat.mtimeMs !== cachedEntryMtimeMs);
  const diskBuildId = entryPath ? readBundledBuildIdFromEntryFile(entryPath) : null;
  const buildChanged = Boolean(diskBuildId && cachedBuildId && diskBuildId !== cachedBuildId);
  if (forceReload || diskChanged || buildChanged) refreshDashboardHtmlFromDisk(root, entryPath);
  if (cachedHtml) return cachedHtml;
  if (BUNDLED_DASHBOARD_BROTLI_B64) {
    cachedHtml = zlib.brotliDecompressSync(Buffer.from(BUNDLED_DASHBOARD_BROTLI_B64, 'base64')).toString('utf8');
    if (!cachedBuildId && typeof globalThis !== 'undefined' && globalThis.__YM_CARBON_UI_BUILD_ID__) {
      cachedBuildId = globalThis.__YM_CARBON_UI_BUILD_ID__;
    }
    if (entryStat) cachedEntryMtimeMs = entryStat.mtimeMs;
    return cachedHtml;
  }
  const assembled = assembleDashboardHtmlFromUiSrc(root);
  if (assembled) {
    cachedHtml = assembled;
    return cachedHtml;
  }
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none';"><title>YM-memory ${CARBON_VERSION}</title></head><body><h1>YM-memory ${CARBON_VERSION}</h1></body></html>`;
}

export function extractDashboardUiBundle(root, { entryPath = null } = {}) {
  const html = getDashboardHtml(root, { forceReload: true, entryPath });
  const styleMatch = html.match(/<style(?:\s+[^>]*)?>([\s\S]*?)<\/style>/i);
  const appMatch = html.match(/<script id="ym-app">([\s\S]*?)<\/script>/i);
  const stylesCss = styleMatch ? styleMatch[1] : '';
  const appJs = appMatch ? appMatch[1] : '';
  const buildIdMatch = appJs.match(/CLIENT_UI_BUILD_ID\s*=\s*'([a-f0-9]{12})'/i);
  const uiBuildId = buildIdMatch ? buildIdMatch[1] : (cachedBuildId || null);
  return {
    ok: Boolean(appJs && uiBuildId),
    uiBuildId,
    stylesCss,
    appJs,
    stylesBytes: Buffer.byteLength(stylesCss, 'utf8'),
    appBytes: Buffer.byteLength(appJs, 'utf8'),
  };
}

export class DashboardHandlers {
  constructor({ root, stateDb, indexDb, workHandlers, host, runtimeDir, entryPath = null, deps = {} } = {}) {
    this.root = path.resolve(root);
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.workHandlers = workHandlers;
    this.host = host;
    this.runtimeDir = runtimeDir;
    this.entryPath = entryPath;
    this.deps = deps;
  }

  async handleTool(name, args = {}) {
    const ctx = {
      root: this.root,
      stateDb: this.stateDb,
      indexDb: this.indexDb,
      workHandlers: this.workHandlers,
      host: this.host,
      runtimeDir: this.runtimeDir,
      deps: this.deps,
    };

    if (name === 'ym_plugin_settings_read') {
      return buildPluginSettings(this.root, { host: this.host, runtimeDir: this.runtimeDir });
    }
    if (name === 'ym_plugin_settings_update') {
      return savePluginSetting(this.root, this.stateDb, args?.set, { host: this.host, runtimeDir: this.runtimeDir });
    }
    if (name === 'ym_dashboard_snapshot') {
      if (args?.mode === 'ui_bundle') {
        return { uiBundle: extractDashboardUiBundle(this.root, { entryPath: this.entryPath }) };
      }
      if (args?.mode === 'pulse') {
        return { pulse: buildDashboardPulse(ctx) };
      }
      return { snapshot: await buildDashboardSnapshot(ctx) };
    }
    if (name === 'ym_dashboard_ui_state') {
      if (args?.action === 'get') return { uiState: readDashboardUiState(this.root, { host: this.host, runtimeDir: this.runtimeDir }) };
      if (args?.action === 'set') return { uiState: saveDashboardUiState(this.root, args?.state, { host: this.host, runtimeDir: this.runtimeDir }) };
      throw new Error('未知的界面状态操作。');
    }

    if (name === 'ym_dashboard_export_public') {
      const scriptPath = path.join(this.root, 'scripts', 'export-public-release.mjs');
      if (!statSafe(scriptPath)?.isFile()) {
        return { exportResult: { ok: false, error: 'export-public-release.mjs not found' } };
      }
      const cliArgs = [scriptPath, ...(args?.dryRun ? ['--dry-run'] : [])];
      const out = execFileSync(process.execPath, cliArgs, { cwd: this.root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      return { exportResult: JSON.parse(out.trim()) };
    }

    const memRes = handleMemoryAction(name, args, ctx);
    if (memRes !== undefined) return memRes;

    const corpusRes = await handleCorpusAction(name, args, ctx);
    if (corpusRes !== undefined) return corpusRes;

    const learnRes = await handleLearningAction(name, args, ctx);
    if (learnRes !== undefined) return learnRes;

    const setRes = await handleSettingsAction(name, args, ctx);
    if (setRes !== undefined) return setRes;

    throw new Error(`Unknown dashboard tool: ${name}`);
  }
}
