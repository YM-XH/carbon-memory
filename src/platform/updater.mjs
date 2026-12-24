// Zero-dependency GitHub release/tag update checker & safe atomic in-place auto-updater
// Strictly whitelist-scoped code updates: NEVER touches memory/, corpus/, config/, .ym-runtime/, or user skills.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CARBON_VERSION, compareSemver, normalizeSemver, resolveLayout } from '../core/constants.mjs';
import { ensureDir, readJsonSafe, statSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { resolveEnvProxyForUrl } from '../learning/providers.mjs';
import { buildMcpDefinition, manageInstallation, verifyMcpHandshake } from './installer.mjs';

export const DEFAULT_UPDATE_REPO = 'YM-XH/carbon-memory';
export const SUCCESS_TTL_MS = 24 * 3_600_000;
export const FAILURE_BACKOFF_MS = 2 * 3_600_000;
const CHECK_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_BACKUPS_TO_KEEP = 3;

export const UPDATABLE_CODE_FILES = Object.freeze([
  'ym-memory.mjs',
  'ym.cmd',
  'package.json',
  'package-lock.json',
  'LICENSE',
  'README.md',
  'ARCHITECTURE.md',
  'DESIGN.md',
  'PRODUCT.md',
  'docs/gpt-integration.md',
  '.agents/plugins/marketplace.json',
  'scripts/build.mjs',
  'scripts/export-public-release.mjs',
  'plugins/ym-memory/plugin.json',
  'plugins/ym-memory/.codex-plugin/plugin.json',
  'plugins/ym-memory/skills/ym-memory-guide/SKILL.md',
]);

export const UPDATABLE_CODE_DIRS = Object.freeze([
  'src',
  'ui-src',
  'skills/ym-memory-learner',
]);

function isUpdateCheckDisabled() {
  const v = String(process.env.YM_MEMORY_DISABLE_UPDATE_CHECK ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function normalizeRepoSlug(rawRepo) {
  const s = String(rawRepo ?? DEFAULT_UPDATE_REPO).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return DEFAULT_UPDATE_REPO;
  return s;
}

export function isAllowedGitHubUrl(rawUrl, repo = DEFAULT_UPDATE_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const slug = normalizeRepoSlug(repo).toLowerCase();
  let u;
  try { u = new URL(rawUrl.trim()); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const p = (u.pathname || '').toLowerCase();
  if (host === 'github.com') return p === `/${slug}` || p.startsWith(`/${slug}/`);
  if (host === 'api.github.com') return p.startsWith(`/repos/${slug}/`);
  if (host === 'codeload.github.com') return p.startsWith(`/${slug}/`);
  return false;
}

export function sanitizeReleaseUrl(rawUrl, repo = DEFAULT_UPDATE_REPO) {
  const slug = normalizeRepoSlug(repo);
  if (isAllowedGitHubUrl(rawUrl, slug)) {
    try {
      const u = new URL(rawUrl.trim());
      if (u.hostname.toLowerCase() === 'github.com') return u.toString();
    } catch {}
  }
  return `https://github.com/${slug}/releases`;
}

function parseRemoteSlug(remoteUrl) {
  const s = String(remoteUrl ?? '').trim();
  if (!s) return null;
  let m = s.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (m) return m[1];
  m = s.match(/^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (m) return m[1];
  m = s.match(/^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (m) return m[1];
  return null;
}

export function isUpdatableRelPath(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.includes('..') || norm.startsWith('/')) return false;
  if (UPDATABLE_CODE_FILES.includes(norm)) return true;
  return UPDATABLE_CODE_DIRS.some((dir) => norm === dir || norm.startsWith(`${dir}/`));
}

function readGitOriginFromConfig(absRoot) {
  const gitMarker = path.join(absRoot, '.git');
  const st = statSafe(gitMarker);
  if (!st) return { isGit: false, remoteUrl: null };
  let gitDir = gitMarker;
  if (st.isFile()) {
    try {
      const ptr = fs.readFileSync(gitMarker, 'utf8').trim();
      const m = ptr.match(/^gitdir:\s*(.+)$/i);
      if (m) gitDir = path.resolve(absRoot, m[1].trim());
    } catch {}
  }
  let remoteUrl = null;
  const cfgPath = path.join(gitDir, 'config');
  if (statSafe(cfgPath)?.isFile()) {
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const secMatch = raw.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\r?\n\[|$)/i);
      if (secMatch) {
        const urlMatch = secMatch[1].match(/^\s*url\s*=\s*(.+)$/im);
        if (urlMatch) remoteUrl = urlMatch[1].trim();
      }
    } catch {}
  }
  if (!remoteUrl) {
    const remoteRun = spawnSync('git', ['-C', absRoot, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    });
    if (remoteRun.status === 0) remoteUrl = remoteRun.stdout.trim() || null;
  }
  return { isGit: true, remoteUrl };
}

export function detectInstallMode(root, repo = DEFAULT_UPDATE_REPO) {
  const absRoot = path.resolve(root);
  const targetSlug = normalizeRepoSlug(repo).toLowerCase();
  const { isGit, remoteUrl } = readGitOriginFromConfig(absRoot);
  if (!isGit) {
    return { installMode: 'standalone', canAutoUpdate: true, autoUpdateSkipReason: null, gitRemote: null };
  }
  const remoteSlug = parseRemoteSlug(remoteUrl);
  if (remoteSlug && remoteSlug.toLowerCase() !== targetSlug) {
    return {
      installMode: 'git_private_dev',
      canAutoUpdate: false,
      autoUpdateSkipReason: 'private_dev_repo',
      gitRemote: remoteSlug,
    };
  }
  if (!remoteSlug) {
    return {
      installMode: 'git_local',
      canAutoUpdate: false,
      autoUpdateSkipReason: 'unknown_git_remote',
      gitRemote: remoteUrl || null,
    };
  }
  const statusRun = spawnSync('git', ['-C', absRoot, 'status', '--porcelain', '--', ...UPDATABLE_CODE_FILES, ...UPDATABLE_CODE_DIRS], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
  });
  if (statusRun.error || statusRun.status !== 0) {
    return {
      installMode: 'git_public',
      canAutoUpdate: true,
      autoUpdateSkipReason: null,
      gitRemote: remoteSlug,
    };
  }
  const dirtyLines = statusRun.stdout.trim().split(/\r?\n/).filter(Boolean);
  if (dirtyLines.length > 0) {
    return {
      installMode: 'git_public',
      canAutoUpdate: false,
      autoUpdateSkipReason: 'dirty_code_tree',
      gitRemote: remoteSlug,
    };
  }
  return {
    installMode: 'git_public',
    canAutoUpdate: true,
    autoUpdateSkipReason: null,
    gitRemote: remoteSlug,
  };
}

function resolveUpdatesConfig(policy, repoOverride = null, channelOverride = null) {
  const cfg = policy?.updates ?? {};
  const repo = normalizeRepoSlug(repoOverride || cfg.repo || DEFAULT_UPDATE_REPO);
  const rawChannel = String(channelOverride || cfg.channel || 'auto').trim().toLowerCase();
  const channel = ['auto', 'stable', 'beta'].includes(rawChannel) ? rawChannel : 'auto';
  const intervalHours = Math.max(1, Math.min(168, Number(cfg.checkIntervalHours ?? 24) || 24));
  return {
    enabled: cfg.enabled !== false,
    autoUpdate: cfg.autoUpdate !== false,
    channel,
    repo,
    checkIntervalHours: intervalHours,
    successTtlMs: intervalHours * 3_600_000,
  };
}

function isVersionAllowedByChannel(ver, currentVersion, channel) {
  const norm = normalizeSemver(ver);
  if (!norm) return false;
  const isPre = norm.includes('-');
  if (channel === 'stable') return !isPre;
  if (channel === 'beta') return true;
  // auto: prerelease installs follow beta+stable; stable installs follow stable only
  const curNorm = normalizeSemver(currentVersion) || '';
  return curNorm.includes('-') ? true : !isPre;
}

function httpsGetBuffer(url, { headers = {}, timeoutMs = CHECK_TIMEOUT_MS, maxBytes = MAX_JSON_BYTES, repo = DEFAULT_UPDATE_REPO, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isAllowedGitHubUrl(url, repo)) {
      reject(Object.assign(new Error(`Disallowed update URL: ${url}`), { code: 'DISALLOWED_UPDATE_URL' }));
      return;
    }
    const targetUrl = new URL(url);
    const proxyUrl = resolveEnvProxyForUrl(url);
    const reqHeaders = {
      'User-Agent': `carbon-memory-updater/${CARBON_VERSION} (${repo})`,
      ...headers,
    };

    const handleResp = (res) => {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) {
          reject(Object.assign(new Error('Too many redirects during update request'), { code: 'TOO_MANY_REDIRECTS' }));
          return;
        }
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        httpsGetBuffer(nextUrl, { headers, timeoutMs, maxBytes, repo, redirects: redirects + 1 }).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(Object.assign(new Error(`GitHub HTTP ${status}`), { code: `HTTP_${status}`, httpStatus: status }));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy(Object.assign(new Error('Update response exceeded size limit'), { code: 'RESPONSE_TOO_LARGE' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    };

    let req;
    const onTimeout = () => {
      req?.destroy?.(Object.assign(new Error('Update request timed out'), { code: 'TIMEOUT' }));
    };

    if (proxyUrl) {
      const proxyMod = proxyUrl.protocol === 'https:' ? https : http;
      const connectReq = proxyMod.request({
        hostname: proxyUrl.hostname,
        port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
        method: 'CONNECT',
        path: `${targetUrl.hostname}:${targetUrl.port || 443}`,
        headers: proxyUrl.username ? {
          'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`,
        } : {},
        timeout: timeoutMs,
      });
      connectReq.on('timeout', () => {
        connectReq.destroy(Object.assign(new Error('Proxy CONNECT timed out'), { code: 'TIMEOUT' }));
      });
      connectReq.on('error', reject);
      connectReq.on('connect', (cRes, socket) => {
        if (cRes.statusCode !== 200) {
          socket.destroy();
          reject(Object.assign(new Error(`Proxy CONNECT failed: HTTP ${cRes.statusCode}`), { code: 'PROXY_ERROR' }));
          return;
        }
        req = https.request({
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port) || 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: reqHeaders,
          socket,
          agent: false,
          servername: targetUrl.hostname,
          timeout: timeoutMs,
        }, handleResp);
        req.on('timeout', onTimeout);
        req.on('error', reject);
        req.end();
      });
      connectReq.end();
    } else {
      req = https.request({
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port) || 443,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'GET',
        headers: reqHeaders,
        timeout: timeoutMs,
      }, handleResp);
      req.on('timeout', onTimeout);
      req.on('error', reject);
      req.end();
    }
  });
}

async function defaultFetchJson(url, repo) {
  const buf = await httpsGetBuffer(url, {
    headers: { Accept: 'application/vnd.github+json' },
    timeoutMs: CHECK_TIMEOUT_MS,
    maxBytes: MAX_JSON_BYTES,
    repo,
  });
  return JSON.parse(buf.toString('utf8'));
}

async function defaultDownloadFile(url, destPath, repo) {
  const buf = await httpsGetBuffer(url, {
    headers: { Accept: 'application/octet-stream, application/gzip, application/zip, */*' },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    maxBytes: MAX_ARCHIVE_BYTES,
    repo,
  });
  ensureDir(path.dirname(destPath));
  fs.writeFileSync(destPath, buf);
  return { size: buf.length };
}

function getCachePaths(root, { host, runtimeDir } = {}) {
  const layout = resolveLayout(root, { host, runtimeDir });
  return {
    runtimeDir: layout.runtimeDir,
    checkCachePath: path.join(layout.runtimeDir, 'update-check.json'),
    statePath: path.join(layout.runtimeDir, 'update-state.json'),
    updatesDir: path.join(layout.runtimeDir, 'updates'),
  };
}

function buildStatusObject({
  enabled,
  autoUpdate,
  channel,
  repo,
  currentVersion,
  latestVersion = null,
  releaseTag = null,
  releaseUrl = null,
  releaseName = '',
  releaseNotes = '',
  publishedAt = null,
  checkedAt = null,
  source = 'cache',
  installInfo,
  lastUpdate = null,
  error = null,
}) {
  const normCur = normalizeSemver(currentVersion) || String(currentVersion || '0.0.0');
  const normLatest = latestVersion ? normalizeSemver(latestVersion) : null;
  const hasUpdate = Boolean(
    enabled
    && normLatest
    && normalizeSemver(normCur)
    && compareSemver(normLatest, normCur) > 0,
  );
  return {
    ok: !error,
    enabled,
    autoUpdate,
    channel,
    repo,
    currentVersion: normCur,
    latestVersion: normLatest,
    releaseTag: releaseTag || (normLatest ? `v${normLatest}` : null),
    hasUpdate,
    releaseUrl: sanitizeReleaseUrl(releaseUrl, repo),
    releaseName: releaseName || (normLatest ? `v${normLatest}` : ''),
    releaseNotes: String(releaseNotes ?? '').slice(0, 1200),
    publishedAt: publishedAt || null,
    checkedAt: checkedAt ? new Date(checkedAt).toISOString() : null,
    checkedAtMs: checkedAt || null,
    source,
    installMode: installInfo.installMode,
    canAutoUpdate: installInfo.canAutoUpdate,
    autoUpdateSkipReason: installInfo.autoUpdateSkipReason,
    gitRemote: installInfo.gitRemote ?? null,
    lastUpdate: lastUpdate ?? null,
    ...(error ? { error: String(error) } : {}),
  };
}

export function readCachedUpdateStatus(root, { policy = null, runtimeDir = null, host = null, currentVersion = CARBON_VERSION, now = Date.now(), deps = {} } = {}) {
  const effPolicy = policy ?? loadPolicy(root, { host, runtimeDir });
  const cfg = resolveUpdatesConfig(effPolicy);
  const paths = getCachePaths(root, { host, runtimeDir });
  const installInfo = deps.detectInstallMode ? deps.detectInstallMode(root, cfg.repo) : detectInstallMode(root, cfg.repo);
  const lastUpdate = readJsonSafe(paths.statePath, null);
  if (isUpdateCheckDisabled() || !cfg.enabled) {
    return buildStatusObject({
      enabled: false,
      autoUpdate: cfg.autoUpdate,
      channel: cfg.channel,
      repo: cfg.repo,
      currentVersion,
      source: isUpdateCheckDisabled() ? 'env_disabled' : 'policy_disabled',
      installInfo,
      lastUpdate,
    });
  }
  const cached = readJsonSafe(paths.checkCachePath, null);
  if (!cached || typeof cached !== 'object') {
    return buildStatusObject({
      enabled: true,
      autoUpdate: cfg.autoUpdate,
      channel: cfg.channel,
      repo: cfg.repo,
      currentVersion,
      source: 'never_checked',
      installInfo,
      lastUpdate,
    });
  }
  const ageMs = cached.checkedAtMs ? (now - Number(cached.checkedAtMs)) : Infinity;
  const ttl = cached.ok ? cfg.successTtlMs : FAILURE_BACKOFF_MS;
  return {
    ...buildStatusObject({
      enabled: true,
      autoUpdate: cfg.autoUpdate,
      channel: cfg.channel,
      repo: cfg.repo,
      currentVersion,
      latestVersion: cached.latestVersion ?? null,
      releaseTag: cached.releaseTag ?? null,
      releaseUrl: cached.releaseUrl ?? null,
      releaseName: cached.releaseName ?? '',
      releaseNotes: cached.releaseNotes ?? '',
      publishedAt: cached.publishedAt ?? null,
      checkedAt: cached.checkedAtMs ?? null,
      source: ageMs < ttl ? 'cache' : 'stale_cache',
      installInfo,
      lastUpdate,
      error: cached.error ?? null,
    }),
    cacheFresh: ageMs < ttl,
  };
}

export async function checkForUpdates({
  root,
  policy = null,
  runtimeDir = null,
  host = null,
  force = false,
  channel = null,
  repo = null,
  currentVersion = CARBON_VERSION,
  now = Date.now(),
  deps = {},
} = {}) {
  const effPolicy = policy ?? loadPolicy(root, { host, runtimeDir });
  const cfg = resolveUpdatesConfig(effPolicy, repo, channel);
  const paths = getCachePaths(root, { host, runtimeDir });
  const installInfo = deps.detectInstallMode ? deps.detectInstallMode(root, cfg.repo) : detectInstallMode(root, cfg.repo);
  const lastUpdate = readJsonSafe(paths.statePath, null);

  if (isUpdateCheckDisabled() || !cfg.enabled) {
    return buildStatusObject({
      enabled: false,
      autoUpdate: cfg.autoUpdate,
      channel: cfg.channel,
      repo: cfg.repo,
      currentVersion,
      source: isUpdateCheckDisabled() ? 'env_disabled' : 'policy_disabled',
      installInfo,
      lastUpdate,
    });
  }

  const cached = readJsonSafe(paths.checkCachePath, null);
  if (
    !force
    && cached
    && cached.repo === cfg.repo
    && cached.channel === cfg.channel
    && Number(cached.checkedAtMs) > 0
  ) {
    const ttl = cached.ok ? cfg.successTtlMs : FAILURE_BACKOFF_MS;
    if (now - Number(cached.checkedAtMs) < ttl) {
      return {
        ...buildStatusObject({
          enabled: true,
          autoUpdate: cfg.autoUpdate,
          channel: cfg.channel,
          repo: cfg.repo,
          currentVersion,
          latestVersion: cached.latestVersion ?? null,
          releaseTag: cached.releaseTag ?? null,
          releaseUrl: cached.releaseUrl ?? null,
          releaseName: cached.releaseName ?? '',
          releaseNotes: cached.releaseNotes ?? '',
          publishedAt: cached.publishedAt ?? null,
          checkedAt: Number(cached.checkedAtMs),
          source: 'cache',
          installInfo,
          lastUpdate,
          error: cached.error ?? null,
        }),
        cacheFresh: true,
      };
    }
  }

  const fetchJson = deps.fetchJson ?? ((url) => defaultFetchJson(url, cfg.repo));
  const releasesApi = `https://api.github.com/repos/${cfg.repo}/releases?per_page=10`;
  const tagsApi = `https://api.github.com/repos/${cfg.repo}/tags?per_page=15`;

  let best = null;
  const errors = [];

  const consider = (candidate) => {
    const ver = normalizeSemver(candidate?.version);
    if (!ver || !isVersionAllowedByChannel(ver, currentVersion, cfg.channel)) return;
    if (!best || compareSemver(ver, best.version) > 0) {
      best = {
        version: ver,
        tag: candidate.tag || `v${ver}`,
        url: sanitizeReleaseUrl(candidate.url, cfg.repo),
        name: candidate.name || candidate.tag || `v${ver}`,
        notes: String(candidate.notes ?? '').slice(0, 1200),
        publishedAt: candidate.publishedAt || null,
      };
    }
  };

  try {
    const rels = await fetchJson(releasesApi);
    if (Array.isArray(rels)) {
      for (const r of rels) {
        if (!r || r.draft) continue;
        consider({
          version: r.tag_name,
          tag: r.tag_name,
          url: r.html_url,
          name: r.name,
          notes: r.body,
          publishedAt: r.published_at,
        });
      }
    }
  } catch (err) {
    errors.push(err?.message || String(err));
  }

  try {
    const tags = await fetchJson(tagsApi);
    if (Array.isArray(tags)) {
      for (const t of tags) {
        if (!t?.name) continue;
        consider({
          version: t.name,
          tag: t.name,
          url: `https://github.com/${cfg.repo}/releases/tag/${encodeURIComponent(t.name)}`,
          name: t.name,
          notes: '',
          publishedAt: null,
        });
      }
    }
  } catch (err) {
    errors.push(err?.message || String(err));
  }

  const ok = Boolean(best || errors.length === 0);
  const errorMsg = ok ? null : errors.join('; ');
  try {
    ensureDir(paths.runtimeDir);
    writeJsonAtomic(paths.checkCachePath, {
      ok,
      repo: cfg.repo,
      channel: cfg.channel,
      latestVersion: best?.version ?? cached?.latestVersion ?? null,
      releaseTag: best?.tag ?? cached?.releaseTag ?? null,
      releaseUrl: best?.url ?? cached?.releaseUrl ?? null,
      releaseName: best?.name ?? cached?.releaseName ?? '',
      releaseNotes: best?.notes ?? cached?.releaseNotes ?? '',
      publishedAt: best?.publishedAt ?? cached?.publishedAt ?? null,
      checkedAtMs: now,
      error: errorMsg,
    });
  } catch {}

  return {
    ...buildStatusObject({
      enabled: true,
      autoUpdate: cfg.autoUpdate,
      channel: cfg.channel,
      repo: cfg.repo,
      currentVersion,
      latestVersion: best?.version ?? cached?.latestVersion ?? null,
      releaseTag: best?.tag ?? cached?.releaseTag ?? null,
      releaseUrl: best?.url ?? cached?.releaseUrl ?? null,
      releaseName: best?.name ?? cached?.releaseName ?? '',
      releaseNotes: best?.notes ?? cached?.releaseNotes ?? '',
      publishedAt: best?.publishedAt ?? cached?.publishedAt ?? null,
      checkedAt: now,
      source: 'remote',
      installInfo,
      lastUpdate,
      error: errorMsg,
    }),
    cacheFresh: ok,
  };
}

function listFilesRelative(baseDir, relBase = '') {
  const out = [];
  if (!statSafe(baseDir)?.isDirectory()) return out;
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    const full = path.join(baseDir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listFilesRelative(full, rel));
    } else if (ent.isFile()) {
      out.push(rel.replace(/\\/g, '/'));
    }
  }
  return out;
}

function collectUpdatableFiles(baseDir) {
  const set = new Set();
  for (const rel of UPDATABLE_CODE_FILES) {
    if (statSafe(path.join(baseDir, rel))?.isFile()) set.add(rel);
  }
  for (const dir of UPDATABLE_CODE_DIRS) {
    for (const rel of listFilesRelative(path.join(baseDir, dir), dir)) {
      if (isUpdatableRelPath(rel)) set.add(rel);
    }
  }
  return [...set].sort();
}

function validateArchiveEntriesSafe(tarPath) {
  const listRun = spawnSync('tar', ['-tzf', tarPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  if (listRun.status !== 0) {
    throw new Error(`Invalid tar.gz archive: ${listRun.stderr || listRun.error?.message || ''}`);
  }
  const entries = listRun.stdout.split(/\r?\n/).filter(Boolean);
  for (const ent of entries) {
    const norm = ent.replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..')) {
      throw Object.assign(new Error(`Unsafe archive entry rejected: ${ent}`), { code: 'UNSAFE_ARCHIVE_PATH' });
    }
  }
  return entries;
}

function extractArchive(archivePath, extractDir, format) {
  ensureDir(extractDir);
  if (format === 'tar.gz') {
    validateArchiveEntriesSafe(archivePath);
    const run = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    if (run.status !== 0) {
      throw new Error(`tar extraction failed: ${run.stderr || run.error?.message || ''}`);
    }
  } else {
    if (process.platform !== 'win32') {
      const run = spawnSync('unzip', ['-q', '-o', archivePath, '-d', extractDir], { encoding: 'utf8', timeout: 30_000 });
      if (run.status !== 0) throw new Error(`unzip failed: ${run.stderr || ''}`);
    } else {
      const run = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 45_000 });
      if (run.status !== 0) throw new Error(`Expand-Archive failed: ${run.stderr || ''}`);
    }
  }
  // Find unpacked root (GitHub tarballs wrap files in a single top-level folder)
  if (statSafe(path.join(extractDir, 'ym-memory.mjs'))?.isFile()) return extractDir;
  for (const ent of fs.readdirSync(extractDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const candidate = path.join(extractDir, ent.name);
    if (statSafe(path.join(candidate, 'ym-memory.mjs'))?.isFile()) return candidate;
  }
  throw new Error('Unpacked update archive is missing ym-memory.mjs');
}

function atomicCopyFile(srcFile, dstFile) {
  ensureDir(path.dirname(dstFile));
  const tmp = `${dstFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.copyFileSync(srcFile, tmp);
  try {
    fs.renameSync(tmp, dstFile);
  } catch {
    fs.copyFileSync(tmp, dstFile);
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function pruneOldBackups(updatesDir) {
  try {
    const backups = fs.readdirSync(updatesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('backup-'))
      .map((d) => {
        const full = path.join(updatesDir, d.name);
        return { full, mtimeMs: statSafe(full)?.mtimeMs ?? 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of backups.slice(MAX_BACKUPS_TO_KEEP)) {
      fs.rmSync(old.full, { recursive: true, force: true });
    }
  } catch {}
}

function detectInstalledClients(profile = os.homedir()) {
  const hasAgy = Boolean(statSafe(path.join(profile, '.gemini', 'config', 'plugins', 'ym-memory', 'plugin.json'))?.isFile());
  const hasCodex = Boolean(statSafe(path.join(process.env.CODEX_HOME || path.join(profile, '.codex'), 'config.toml'))?.isFile());
  if (hasAgy && hasCodex) return 'all';
  if (hasAgy) return 'antigravity';
  if (hasCodex) return 'codex';
  return null;
}

export async function applySelfUpdate({
  root,
  policy = null,
  runtimeDir = null,
  host = null,
  targetVersion = null,
  force = false,
  dryRun = false,
  skipInstallSync = false,
  channel = null,
  repo = null,
  currentVersion = CARBON_VERSION,
  nodePath = process.execPath,
  now = Date.now(),
  deps = {},
} = {}) {
  const absRoot = path.resolve(root);
  const effPolicy = policy ?? loadPolicy(absRoot, { host, runtimeDir });
  const cfg = resolveUpdatesConfig(effPolicy, repo, channel);
  const paths = getCachePaths(absRoot, { host, runtimeDir });
  const installInfo = deps.detectInstallMode ? deps.detectInstallMode(absRoot, cfg.repo) : detectInstallMode(absRoot, cfg.repo);

  if (!installInfo.canAutoUpdate && !force) {
    return {
      ok: false,
      updated: false,
      skipped: true,
      reason: installInfo.autoUpdateSkipReason || 'auto_update_blocked',
      installMode: installInfo.installMode,
      currentVersion,
    };
  }

  let resolvedVersion = targetVersion ? normalizeSemver(targetVersion) : null;
  let releaseTag = resolvedVersion ? `v${resolvedVersion}` : null;
  if (!resolvedVersion) {
    const chk = await checkForUpdates({
      root: absRoot, policy: effPolicy, runtimeDir, host, force: true, channel: cfg.channel, repo: cfg.repo, currentVersion, now, deps,
    });
    if (!chk.ok && !chk.latestVersion) {
      return { ok: false, updated: false, reason: 'check_failed', error: chk.error || 'Unable to check latest version' };
    }
    if (!chk.hasUpdate && !force) {
      return { ok: true, updated: false, reason: 'already_latest', currentVersion, latestVersion: chk.latestVersion };
    }
    resolvedVersion = chk.latestVersion;
    releaseTag = chk.releaseTag || (resolvedVersion ? `v${resolvedVersion}` : null);
  }
  if (!resolvedVersion || !releaseTag) {
    return { ok: false, updated: false, reason: 'no_target_version' };
  }

  if (dryRun) {
    const localFiles = collectUpdatableFiles(absRoot);
    return {
      ok: true,
      dryRun: true,
      updated: false,
      fromVersion: currentVersion,
      toVersion: resolvedVersion,
      releaseTag,
      installMode: installInfo.installMode,
      whitelistFilesCount: localFiles.length,
      protectedPaths: ['memory/', 'corpus/', 'config/', '.ym-runtime/', 'plugins/ym-memory/.mcp.json'],
    };
  }

  ensureDir(paths.updatesDir);
  const nonce = crypto.randomBytes(4).toString('hex');
  const stageDir = path.join(paths.updatesDir, `staging-${resolvedVersion}-${nonce}`);
  const backupDir = path.join(paths.updatesDir, `backup-${normalizeSemver(currentVersion) || 'prev'}-${now}`);
  ensureDir(stageDir);

  const downloadFile = deps.downloadFile ?? ((url, dest) => defaultDownloadFile(url, dest, cfg.repo));
  let unpackedRoot;
  let format = 'tar.gz';
  try {
    const tarUrl = `https://codeload.github.com/${cfg.repo}/tar.gz/refs/tags/${encodeURIComponent(releaseTag)}`;
    const zipUrl = `https://codeload.github.com/${cfg.repo}/zip/refs/tags/${encodeURIComponent(releaseTag)}`;
    let archivePath = path.join(stageDir, 'release.tar.gz');
    try {
      await downloadFile(tarUrl, archivePath);
    } catch (tarErr) {
      if (deps.downloadFile) throw tarErr;
      format = 'zip';
      archivePath = path.join(stageDir, 'release.zip');
      await downloadFile(zipUrl, archivePath);
    }
    unpackedRoot = extractArchive(archivePath, path.join(stageDir, 'unpacked'), format);

    // Pre-flight verification of staged release before touching a single file in root
    const stagedPkg = readJsonSafe(path.join(unpackedRoot, 'package.json'), null);
    const stagedVer = normalizeSemver(stagedPkg?.version);
    if (!stagedVer || stagedVer !== resolvedVersion) {
      throw new Error(`Staged package version mismatch: expected ${resolvedVersion}, got ${stagedPkg?.version ?? 'missing'}`);
    }
    const stagedEntry = path.join(unpackedRoot, 'ym-memory.mjs');
    const verRun = spawnSync(nodePath, [stagedEntry, 'version'], {
      cwd: unpackedRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    if (verRun.status !== 0) {
      throw new Error(`Staged bundle failed version pre-check: ${verRun.stderr || verRun.error?.message || ''}`);
    }
    const verOut = JSON.parse(verRun.stdout.trim());
    if (normalizeSemver(verOut?.version) !== resolvedVersion) {
      throw new Error(`Staged bundle runtime version mismatch: expected ${resolvedVersion}, got ${verOut?.version ?? 'missing'}`);
    }
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    const failState = { ok: false, fromVersion: currentVersion, toVersion: resolvedVersion, phase: 'preflight', error: err?.message || String(err), at: new Date(now).toISOString(), atMs: now };
    try { writeJsonAtomic(paths.statePath, failState); } catch {}
    return { ok: false, updated: false, reason: 'preflight_failed', error: failState.error };
  }

  // Stage 4 & 5: Backup & strict whitelist atomic copy
  const filesToCopy = collectUpdatableFiles(unpackedRoot);
  const backedUp = [];
  const createdNew = [];
  try {
    ensureDir(backupDir);
    for (const rel of filesToCopy) {
      const src = path.join(unpackedRoot, rel);
      const dst = path.join(absRoot, rel);
      if (statSafe(dst)?.isFile()) {
        const bak = path.join(backupDir, rel);
        ensureDir(path.dirname(bak));
        fs.copyFileSync(dst, bak);
        backedUp.push(rel);
      } else {
        createdNew.push(rel);
      }
      atomicCopyFile(src, dst);
    }

    // Stage 6: Verify MCP handshake on updated bundle
    const verifier = deps.verifyHandshake ?? ((ver) => {
      const { definition } = buildMcpDefinition(absRoot, { nodePath, runtimeDir });
      return verifyMcpHandshake(definition, ver);
    });
    await verifier(resolvedVersion);

    let clientSync = null;
    if (!skipInstallSync) {
      const syncFn = deps.syncInstallation ?? ((client) => manageInstallation({ action: 'update', client, root: absRoot, nodePath }));
      const detectedClient = detectInstalledClients();
      if (detectedClient) {
        clientSync = syncFn(detectedClient);
      }
    }

    const okState = {
      ok: true,
      fromVersion: normalizeSemver(currentVersion) || currentVersion,
      toVersion: resolvedVersion,
      releaseTag,
      updatedFilesCount: filesToCopy.length,
      backupDir,
      at: new Date(now).toISOString(),
      atMs: now,
    };
    writeJsonAtomic(paths.statePath, okState);
    pruneOldBackups(paths.updatesDir);
    return { ok: true, updated: true, ...okState, clientSync, needsReload: true };
  } catch (err) {
    // Automatic full rollback!
    for (const rel of backedUp) {
      try {
        atomicCopyFile(path.join(backupDir, rel), path.join(absRoot, rel));
      } catch {}
    }
    for (const rel of createdNew) {
      try { fs.rmSync(path.join(absRoot, rel), { force: true }); } catch {}
    }
    const failState = {
      ok: false,
      rolledBack: true,
      fromVersion: currentVersion,
      toVersion: resolvedVersion,
      phase: 'apply_or_verify',
      error: err?.message || String(err),
      at: new Date(now).toISOString(),
      atMs: now,
    };
    try { writeJsonAtomic(paths.statePath, failState); } catch {}
    return { ok: false, updated: false, rolledBack: true, reason: 'apply_failed_rolled_back', error: failState.error };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

export async function maybeBackgroundAutoUpdate({
  root,
  policy = null,
  runtimeDir = null,
  host = null,
  isBusy = false,
  now = Date.now(),
  deps = {},
} = {}) {
  if (isBusy || isUpdateCheckDisabled()) return { skipped: true, reason: isBusy ? 'busy' : 'env_disabled' };
  const effPolicy = policy ?? loadPolicy(root, { host, runtimeDir });
  const cfg = resolveUpdatesConfig(effPolicy);
  if (!cfg.enabled) return { skipped: true, reason: 'policy_disabled' };

  const status = await checkForUpdates({ root, policy: effPolicy, runtimeDir, host, force: false, now, deps });
  if (!status.hasUpdate) return { skipped: true, reason: 'no_update', status };
  if (!cfg.autoUpdate) return { skipped: true, reason: 'auto_update_disabled', status };
  if (!status.canAutoUpdate) return { skipped: true, reason: status.autoUpdateSkipReason || 'cannot_auto_update', status };

  const applied = await applySelfUpdate({
    root,
    policy: effPolicy,
    runtimeDir,
    host,
    targetVersion: status.latestVersion,
    now,
    deps,
  });
  return { skipped: false, status, applied };
}
