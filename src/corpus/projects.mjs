import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashObject } from './schema.mjs';
import { extractQueryTerms } from '../search/tokenizer.mjs';

export const UNASSIGNED_PROJECT_KEY = 'unassigned';

const PUBLIC_OR_SYSTEM_ROOTS = [
  /^c:\\windows(?:\\|$)/i,
  /^c:\\program files/i,
  /^c:\\programdata(?:\\|$)/i,
  /^c:\\users\\[^\\]+\\appdata(?:\\|$)/i,
  /^c:\\users\\[^\\]+\\(?:desktop|downloads|documents|temp)(?:\\|$)/i,
  /^c:\\users\\[^\\]+\\.gemini(?:\\|$)/i,
  /^c:\\users\\[^\\]+\\.codex(?:\\|$)/i,
  /^\/(?:tmp|var|etc|usr|bin|lib)(?:\/|$)/i,
];

export function normalizeProjectPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const local = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:)/i, '');
  if (/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(local)) {
    const normalized = path.win32.normalize(local);
    return (normalized === path.win32.parse(normalized).root ? normalized : normalized.replace(/\\+$/, '')).toLowerCase();
  }
  if (!path.posix.isAbsolute(value)) return null;
  return path.posix.normalize(value).replace(/\/+$/, '') || '/';
}

export function isPublicOrTempPath(p) {
  const norm = normalizeProjectPath(p);
  if (!norm) return true;
  if (PUBLIC_OR_SYSTEM_ROOTS.some((re) => re.test(norm))) return true;
  const tmpNorm = normalizeProjectPath(os.tmpdir());
  if (tmpNorm && (norm === tmpNorm || norm.startsWith(tmpNorm + '\\') || norm.startsWith(tmpNorm + '/'))) {
    return true;
  }
  return false;
}

// Find enclosing git/project root for a file path if it exists locally on disk
export function findEnclosingProjectRoot(filePath) {
  const norm = normalizeProjectPath(filePath);
  if (!norm || isPublicOrTempPath(norm)) return null;
  let dir = norm;
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (st?.isFile()) dir = path.dirname(filePath);
    else if (!st) dir = path.dirname(filePath);
  } catch {
    dir = path.dirname(filePath);
  }
  for (let depth = 0; depth < 10; depth++) {
    if (isPublicOrTempPath(dir)) return null;
    for (const marker of ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
      try {
        if (fs.existsSync(path.join(dir, marker))) {
          return normalizeProjectPath(dir);
        }
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Entry Hard Constraint B (Spec §4.1.3):
// Single unambiguous .git/project root -> projectConfidence = 'high', projectKey = project-<hash>
// Multiple distinct repos OR only public/temp/system dirs -> projectConfidence = 'ambiguous', projectKey = 'unassigned'
export function inferProjectFromPaths(filePaths, { explicitRoots = null } = {}) {
  const roots = new Set();
  for (const fp of filePaths ?? []) {
    if (typeof fp !== 'string' || !fp.trim()) continue;
    if (isPublicOrTempPath(fp)) continue;
    const found = explicitRoots
      ? explicitRoots(fp)
      : findEnclosingProjectRoot(fp);
    if (found && !isPublicOrTempPath(found)) {
      roots.add(normalizeProjectPath(found));
    }
  }
  if (roots.size === 1) {
    const onlyRoot = [...roots][0];
    const name = path.win32.basename(onlyRoot.replaceAll('/', '\\')) || onlyRoot;
    return {
      path: onlyRoot,
      name,
      key: `project-${hashObject(['path', onlyRoot]).slice(0, 24)}`,
      confidence: 'high',
    };
  }
  if (roots.size > 1) {
    return {
      path: null,
      name: null,
      key: UNASSIGNED_PROJECT_KEY,
      confidence: 'ambiguous',
      candidateRoots: [...roots].sort(),
    };
  }
  return {
    path: null,
    name: null,
    key: UNASSIGNED_PROJECT_KEY,
    confidence: filePaths?.length ? 'ambiguous' : 'unassigned',
  };
}

export function projectKeyFromPath(projectPath) {
  const norm = normalizeProjectPath(projectPath);
  if (!norm || isPublicOrTempPath(norm)) return UNASSIGNED_PROJECT_KEY;
  return `project-${hashObject(['path', norm]).slice(0, 24)}`;
}

const STOP_WORDS = new Set('the and for with this that from into have please can could should how you your use used what to of as in on it is by be an or if'.split(' '));

export function topicTerms(text) {
  return new Set([...extractQueryTerms(text)].filter((w) => !STOP_WORDS.has(w) && !/^\d+$/.test(w)));
}

export function topicOverlap(first, second) {
  let shared = 0;
  for (const t of first) if (second.has(t)) shared++;
  return { shared, overlap: (2 * shared) / (first.size + second.size || 1) };
}
