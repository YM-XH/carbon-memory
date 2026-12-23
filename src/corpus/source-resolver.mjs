import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLayout } from '../core/constants.mjs';
import { readJsonSafe, statSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';

export const CORPUS_SOURCES_SCHEMA = 'ym-corpus-sources-v1';
export const COLLECTION_STATE_SCHEMA = 'ym-collection-state-v1';

const SOURCE_PRIORITY = Object.freeze({
  default: 0,
  probe: 1,
  env: 2,
  installer: 3,
  hook: 4,
  override: 5,
});

function isDir(p) {
  if (!p) return false;
  return Boolean(statSafe(p, { followSymlinks: true })?.isDirectory());
}

function isFile(p) {
  if (!p) return false;
  return Boolean(statSafe(p, { followSymlinks: true })?.isFile());
}

export function isCodexHomeReady(dir) {
  if (!isDir(dir)) return false;
  return isDir(path.join(dir, 'sessions')) || isDir(path.join(dir, 'archived_sessions'));
}

export function isAntigravityHomeReady(dir) {
  if (!isDir(dir)) return false;
  return isDir(path.join(dir, 'brain'));
}

export function isPlatformHomeReady(platform, dir) {
  if (platform === 'codex') return isCodexHomeReady(dir);
  if (platform === 'antigravity') return isAntigravityHomeReady(dir);
  return isDir(dir);
}

// Normalize a raw Codex path (codexHome, sessions/, archived_sessions/, or a transcript .jsonl/.zst file) -> codexHome
export function normalizeCodexHome(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  let cur = path.resolve(rawPath.trim());
  if (isFile(cur) || /\.(jsonl|zst|toml|json)$/i.test(path.basename(cur))) {
    cur = path.dirname(cur);
  }
  // Walk up if we are inside sessions/ or archived_sessions/ (e.g. ~/.codex/sessions/2026/12/17)
  let probe = cur;
  for (let i = 0; i < 6; i++) {
    const base = path.basename(probe).toLowerCase();
    if (base === 'sessions' || base === 'archived_sessions') {
      return path.dirname(probe);
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return cur;
}

// Normalize a raw Antigravity path (antigravity home, brain/, brain/<convId>, transcript*.jsonl, .gemini/config/*, .gemini) -> antigravity home
export function normalizeAntigravityHome(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  let cur = path.resolve(rawPath.trim());
  if (isFile(cur) || /\.(jsonl|json|pb|pbtxt|db)$/i.test(path.basename(cur))) {
    cur = path.dirname(cur);
  }
  if (isDir(path.join(cur, 'brain'))) return cur;
  // Walk up looking for 'brain' segment (covers artifactDirectoryPath & transcriptPath!)
  let probe = cur;
  for (let i = 0; i < 6; i++) {
    const base = path.basename(probe).toLowerCase();
    if (base === 'brain') {
      return path.dirname(probe);
    }
    if (base === 'config' && path.basename(path.dirname(probe)).toLowerCase() === '.gemini') {
      const sibling = path.join(path.dirname(probe), 'antigravity');
      if (isDir(sibling)) return sibling;
    }
    if (base === '.gemini') {
      const child = path.join(probe, 'antigravity');
      if (isDir(child)) return child;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  // Handle direct ~/.gemini/antigravity or custom appDataDir containing brain/
  if (isDir(path.join(cur, 'antigravity')) && isDir(path.join(cur, 'antigravity', 'brain'))) {
    return path.join(cur, 'antigravity');
  }
  return cur;
}

export function normalizePlatformHome(platform, rawPath) {
  if (platform === 'codex') return normalizeCodexHome(rawPath);
  if (platform === 'antigravity') return normalizeAntigravityHome(rawPath);
  return typeof rawPath === 'string' && rawPath.trim() ? path.resolve(rawPath.trim()) : null;
}

export function corpusSourcesPath(root, { host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  return path.join(layout.runtimeDir, `corpus-sources.${layout.hostTag}.json`);
}

export function collectionStatePath(root, { host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  return path.join(layout.runtimeDir, `collection-state.${layout.hostTag}.json`);
}

export function readRecordedCorpusSources(root, { host, runtimeDir } = {}) {
  if (!root) return { schema: CORPUS_SOURCES_SCHEMA, sources: {} };
  const file = corpusSourcesPath(root, { host, runtimeDir });
  const raw = readJsonSafe(file, null);
  if (!raw || typeof raw !== 'object') return { schema: CORPUS_SOURCES_SCHEMA, sources: {} };
  return {
    schema: CORPUS_SOURCES_SCHEMA,
    updatedAt: raw.updatedAt ?? null,
    sources: raw.sources && typeof raw.sources === 'object' ? raw.sources : {},
  };
}

// Host-local Tier-2 recorder called automatically by SessionStart/PreInvocation hooks and `ym install`
export function recordDetectedCorpusSource(
  root,
  platform,
  rawPath,
  { detectedBy = 'hook', host, runtimeDir } = {},
) {
  if (!root || !['codex', 'antigravity'].includes(platform)) return null;
  const home = normalizePlatformHome(platform, rawPath);
  if (!home || !isDir(home)) return null;

  const ready = isPlatformHomeReady(platform, home);
  const file = corpusSourcesPath(root, { host, runtimeDir });
  const current = readRecordedCorpusSources(root, { host, runtimeDir });
  const prev = current.sources[platform] ?? null;

  const prevPri = SOURCE_PRIORITY[prev?.detectedBy] ?? 0;
  const nextPri = SOURCE_PRIORITY[detectedBy] ?? 0;
  const samePath = prev?.home && path.resolve(prev.home).toLowerCase() === home.toLowerCase();

  // Fast no-op when already recorded with equal/higher confidence and readiness unchanged
  if (samePath && prevPri >= nextPri && Boolean(prev?.ready) === ready) {
    return prev;
  }
  // Do not downgrade a live hook/installer-captured ready home with a lower-priority probe
  if (!samePath && prev?.home && isDir(prev.home) && prevPri > nextPri && (prev.ready || !ready)) {
    return prev;
  }

  const nowIso = new Date().toISOString();
  const nextEntry = {
    home,
    ready,
    detectedBy,
    updatedAt: nowIso,
  };
  const nextDoc = {
    schema: CORPUS_SOURCES_SCHEMA,
    updatedAt: nowIso,
    sources: {
      ...current.sources,
      [platform]: nextEntry,
    },
  };
  try {
    writeJsonAtomic(file, nextDoc);
  } catch {
    // Non-fatal in read-only or sandboxed hook invocations
  }
  return nextEntry;
}

function candidateHomesFor(platform, { env = process.env, profile = os.homedir() } = {}) {
  const list = [];
  const push = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const abs = path.resolve(p.trim());
    if (!list.some((x) => x.toLowerCase() === abs.toLowerCase())) list.push(abs);
  };
  if (platform === 'codex') {
    push(path.join(profile, '.codex'));
    if (env.APPDATA) push(path.join(env.APPDATA, 'codex'));
    if (env.LOCALAPPDATA) push(path.join(env.LOCALAPPDATA, 'codex'));
    if (env.XDG_CONFIG_HOME) push(path.join(env.XDG_CONFIG_HOME, 'codex'));
    if (env.XDG_DATA_HOME) push(path.join(env.XDG_DATA_HOME, 'codex'));
  } else if (platform === 'antigravity') {
    push(path.join(profile, '.gemini', 'antigravity'));
    if (env.GEMINI_HOME) push(path.join(env.GEMINI_HOME, 'antigravity'));
    if (env.APPDATA) push(path.join(env.APPDATA, 'antigravity'));
    if (env.LOCALAPPDATA) push(path.join(env.LOCALAPPDATA, 'antigravity'));
    if (env.XDG_DATA_HOME) push(path.join(env.XDG_DATA_HOME, 'antigravity'));
    if (env.XDG_CONFIG_HOME) push(path.join(env.XDG_CONFIG_HOME, 'antigravity'));
  }
  return list;
}

export function resolvePlatformSource(
  platform,
  { root = null, host, runtimeDir, homeOverride = null, env = process.env, profile = os.homedir() } = {},
) {
  // 1. Explicit programmatic/test override (optional; UI never requires user input)
  if (typeof homeOverride === 'string' && homeOverride.trim()) {
    const home = normalizePlatformHome(platform, homeOverride);
    return {
      platform,
      home,
      exists: isDir(home),
      ready: isPlatformHomeReady(platform, home),
      detectedBy: 'override',
      detectedAt: null,
    };
  }

  // 2. Explicit environment variables
  const envRaw = platform === 'codex'
    ? (env.YM_MEMORY_CODEX_HOME || env.CODEX_HOME || '')
    : (env.YM_MEMORY_ANTIGRAVITY_HOME || env.ANTIGRAVITY_HOME || (env.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'antigravity') : ''));
  if (typeof envRaw === 'string' && envRaw.trim()) {
    const home = normalizePlatformHome(platform, envRaw);
    if (home) {
      return {
        platform,
        home,
        exists: isDir(home),
        ready: isPlatformHomeReady(platform, home),
        detectedBy: 'env',
        detectedAt: null,
      };
    }
  }

  // 3. Host-local plugin/hook-captured home (Tier-2 .ym-runtime/corpus-sources.<host>.json)
  if (root) {
    const recorded = readRecordedCorpusSources(root, { host, runtimeDir }).sources[platform];
    if (recorded?.home && isDir(recorded.home)) {
      const home = normalizePlatformHome(platform, recorded.home);
      return {
        platform,
        home,
        exists: true,
        ready: isPlatformHomeReady(platform, home),
        detectedBy: recorded.detectedBy || 'hook',
        detectedAt: recorded.updatedAt ?? null,
      };
    }
  }

  // 4. Smart multi-candidate OS probe (prefers existing dir with sessions/brain)
  const candidates = candidateHomesFor(platform, { env, profile });
  for (const cand of candidates) {
    if (isPlatformHomeReady(platform, cand)) {
      return {
        platform,
        home: cand,
        exists: true,
        ready: true,
        detectedBy: 'probe',
        detectedAt: null,
      };
    }
  }
  for (const cand of candidates) {
    if (isDir(cand)) {
      return {
        platform,
        home: cand,
        exists: true,
        ready: false,
        detectedBy: 'probe',
        detectedAt: null,
      };
    }
  }

  // 5. Default fallback path
  const fallback = candidates[0] || path.resolve(profile, platform === 'codex' ? '.codex' : path.join('.gemini', 'antigravity'));
  return {
    platform,
    home: fallback,
    exists: false,
    ready: false,
    detectedBy: 'default',
    detectedAt: null,
  };
}

export function resolveAllCorpusSources({ root = null, host, runtimeDir, overrides = {}, env = process.env, profile = os.homedir() } = {}) {
  return {
    codex: resolvePlatformSource('codex', { root, host, runtimeDir, homeOverride: overrides?.codex ?? null, env, profile }),
    antigravity: resolvePlatformSource('antigravity', { root, host, runtimeDir, homeOverride: overrides?.antigravity ?? null, env, profile }),
  };
}

export function readLastCollectionState(root, { host, runtimeDir } = {}) {
  if (!root) return null;
  return readJsonSafe(collectionStatePath(root, { host, runtimeDir }), null);
}

export function saveLastCollectionState(root, summary, { host, runtimeDir } = {}) {
  if (!root || !summary) return null;
  const doc = {
    schema: COLLECTION_STATE_SCHEMA,
    ...summary,
    ranAtMs: summary.ranAtMs ?? Date.now(),
    ranAt: summary.ranAt ?? new Date().toISOString(),
  };
  try {
    writeJsonAtomic(collectionStatePath(root, { host, runtimeDir }), doc);
  } catch {}
  return doc;
}
