import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const CARBON_VERSION = '1.0.0-beta.1';
export const PROTOCOL_VERSION = 'ym-memory/1.0.0-beta.1';
export const INDEX_SCHEMA_VERSION = 3;
export const MIN_WRITER_VERSION = '0.16.0';
export const TOKENIZER_VERSION = 'carbon-tok-v2';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export function compareSemver(a, b) {
  const parse = (v) => String(v ?? '0.0.0').trim().replace(/^v/i, '').split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export const CORE_WORK_TOOLS = Object.freeze([
  'memory_catalog',
  'memory_search',
  'memory_read',
  'memory_remember',
  'memory_feedback',
  'memory_retrieval_feedback',
  'memory_status',
  'ym_open_dashboard',
]);

export function sanitizeHostname(host = os.hostname()) {
  const cleaned = String(host || 'localhost').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'localhost';
}

export function getDeviceId(host = os.hostname()) {
  return sanitizeHostname(host).toLowerCase();
}

export function resolveLayout(root, { host = os.hostname(), runtimeDir = null } = {}) {
  const absRoot = path.resolve(root);
  const hostTag = sanitizeHostname(host);
  const runtime = runtimeDir ? path.resolve(runtimeDir) : path.join(absRoot, '.ym-runtime');
  const memoryDir = path.join(absRoot, 'memory');
  const configDir = path.join(absRoot, 'config');
  return {
    root: absRoot,
    hostTag,
    deviceId: getDeviceId(host),
    memoryDir,
    verifiedDir: path.join(memoryDir, 'verified'),
    candidateDir: path.join(memoryDir, 'candidate'),
    archiveDir: path.join(memoryDir, 'archive'),
    archiveSkillsDir: path.join(memoryDir, 'archive-skills'),
    manifestFile: path.join(memoryDir, 'manifest.json'),
    snapshotsDir: path.join(memoryDir, 'snapshots'),
    workDir: path.join(memoryDir, 'work'),
    retrievalDir: path.join(memoryDir, 'retrieval'),
    aliasesFile: path.join(memoryDir, 'retrieval', 'aliases.json'),
    domainLexiconFile: path.join(memoryDir, 'retrieval', 'domain-lexicon.json'),
    ledgerDir: path.join(memoryDir, 'ledger'),
    deviceLedgerFile: path.join(memoryDir, 'ledger', `events.${getDeviceId(host)}.jsonl`),
    skillsDir: path.join(absRoot, 'skills'),
    corpusDir: path.join(absRoot, 'corpus'),
    configDir,
    policyFile: path.join(configDir, 'policy.json'),
    conceptLexiconFile: path.join(configDir, 'concept-lexicon.json'),
    runtimeDir: runtime,
    stateDbPath: path.join(runtime, `state.${hostTag}.sqlite`),
    indexDbPath: path.join(runtime, `index.${hostTag}.sqlite`),
    recoveryDir: path.join(runtime, 'recovery'),
    recoverySnapshotsDir: path.join(runtime, 'recovery', 'snapshots'),
    recoveryJournalDir: path.join(runtime, 'recovery', 'journal'),
    quarantineDir: path.join(runtime, 'quarantine'),
    stagedSkillsDir: path.join(runtime, 'staged-skills'),
    preknowledgeDir: path.join(runtime, 'preknowledge'),
    conversationsDir: path.join(runtime, 'conversations'),
    providersDir: path.join(runtime, 'providers'),
    legacyLearningDir: path.join(absRoot, '.ym-learning'),
    frozenLegacyDir: path.join(absRoot, '.ym-learning.frozen-pre-v1'),
  };
}

export function normalizeLineEndings(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(normalizeLineEndings(text), 'utf8').digest('hex');
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Canonical(value) {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function toCodePoints(str) {
  return Array.from(String(str ?? ''));
}

export function sliceCodePoints(str, start = 0, end = undefined) {
  const cps = toCodePoints(str);
  const s = Math.max(0, Math.min(cps.length, Number.isInteger(start) ? start : 0));
  const e = end === undefined ? cps.length : Math.max(s, Math.min(cps.length, Number.isInteger(end) ? end : cps.length));
  return {
    text: cps.slice(s, e).join(''),
    start: s,
    end: e,
    total: cps.length,
    truncated: e < cps.length,
  };
}

export function estimateTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  let other = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + other / 3.8));
}

export function normalizePosixRel(root, fullPath) {
  return path.relative(root, fullPath).replace(/\\/g, '/');
}
