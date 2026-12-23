import fs from 'node:fs';
import path from 'node:path';
import { normalizeLineEndings, normalizePosixRel, resolveLayout, sha256Buffer, sha256Canonical, sha256Text } from '../core/constants.mjs';
import { copyDirRecursive, ensureDir, readJsonSafe, readTextUtf8, statSafe, walkFilesRecursive, writeJsonAtomic } from '../core/fs-atomic.mjs';
import { parseFrontmatterDocument } from './markdown.mjs';

const IGNORED_SKILL_ARTIFACT_RE = /(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache)(?:\/|$)|\.py[cod]$/i;

export function isIgnoredSkillArtifact(relPath) {
  return IGNORED_SKILL_ARTIFACT_RE.test(String(relPath ?? '').replace(/\\/g, '/'));
}

export function computeSkillManifest(skillDir, skillId) {
  if (!statSafe(skillDir)?.isDirectory()) return null;
  const files = walkFilesRecursive(skillDir)
    .filter((f) => path.basename(f) !== '.ym-skill-manifest.json')
    .filter((f) => !isIgnoredSkillArtifact(normalizePosixRel(skillDir, f)))
    .map((f) => {
      const rel = normalizePosixRel(skillDir, f);
      const buf = fs.readFileSync(f);
      const isText = /\.(md|txt|json|js|mjs|cjs|ts|py|m|sh|ps1|css|html|yml|yaml|csv|tsv)$/i.test(rel);
      const sha256 = isText ? sha256Text(buf.toString('utf8')) : sha256Buffer(buf);
      return { rel, sha256, size: buf.length };
    })
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const version = sha256Canonical({ skillId, files });
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  const skillMd = readTextUtf8(skillMdPath, '');
  const parsed = parseFrontmatterDocument(skillMd, { id: skillId, legacyKindHint: 'skill' });

  return {
    schema: 'ym-skill-manifest-v1',
    id: skillId,
    version,
    title: parsed.title || skillId,
    purpose: parsed.meta.purpose || parsed.rawMeta?.description || '',
    body: parsed.body ?? '',
    meta: parsed.meta,
    files,
  };
}

export function archiveSkillDirectory(root, skillId, srcDir, opts = {}) {
  const layout = resolveLayout(root, opts);
  const manifest = computeSkillManifest(srcDir, skillId);
  if (!manifest) throw new Error(`Skill directory not found for '${skillId}': ${srcDir}`);
  const dstDir = path.join(layout.archiveSkillsDir, skillId, manifest.version);
  if (!statSafe(path.join(dstDir, 'manifest.json'))?.isFile()) {
    copyDirRecursive(srcDir, dstDir);
    writeJsonAtomic(path.join(dstDir, 'manifest.json'), manifest);
  }
  return { dir: dstDir, manifest };
}

export function stageSkillDirectory(root, skillId, srcDir, opts = {}) {
  const layout = resolveLayout(root, opts);
  const manifest = computeSkillManifest(srcDir, skillId);
  if (!manifest) throw new Error(`Skill directory not found for '${skillId}': ${srcDir}`);
  const dstDir = path.join(layout.stagedSkillsDir, skillId, manifest.version);
  copyDirRecursive(srcDir, dstDir);
  writeJsonAtomic(path.join(dstDir, 'manifest.json'), manifest);
  return { dir: dstDir, manifest };
}

export function readArchivedSkillManifest(root, skillId, version, opts = {}) {
  const layout = resolveLayout(root, opts);
  const dir = path.join(layout.archiveSkillsDir, skillId, version);
  const m = readJsonSafe(path.join(dir, 'manifest.json'), null);
  if (m) return { dir, manifest: m };
  if (statSafe(dir)?.isDirectory()) {
    return { dir, manifest: computeSkillManifest(dir, skillId) };
  }
  return null;
}

export function readSkillPart(skillDir, partName = 'SKILL.md') {
  const safeRel = String(partName || 'SKILL.md').replace(/\\/g, '/').replace(/^\/+/, '');
  if (safeRel.includes('..')) throw new Error(`Invalid skill part path: '${partName}'`);
  const full = path.join(skillDir, safeRel);
  if (!statSafe(full)?.isFile()) return null;
  return normalizeLineEndings(fs.readFileSync(full, 'utf8'));
}

export function listActiveSkills(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.skillsDir)?.isDirectory()) return [];
  const out = [];
  for (const ent of fs.readdirSync(layout.skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(layout.skillsDir, ent.name);
    if (!statSafe(path.join(dir, 'SKILL.md'))?.isFile()) continue;
    const manifest = computeSkillManifest(dir, ent.name);
    if (manifest) out.push({ id: ent.name, dir, manifest });
  }
  return out;
}

export function extractLearnerQualityBlock(skillMdText) {
  const m = /<!--\s*learner-quality:start\s*-->([\s\S]*?)<!--\s*learner-quality:end\s*-->/.exec(String(skillMdText ?? ''));
  return m ? m[1].trim() : '';
}

function formatYamlScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return JSON.stringify(value);
  const s = String(value ?? '');
  if (!s || /[:#\[\]{},&*?|>!%@`"'\\\n]/.test(s) || /^\s|\s$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function updateSkillFrontmatter(skillMdText, updates = {}, { body = undefined } = {}) {
  const normalized = normalizeLineEndings(String(skillMdText ?? ''));
  const fmMatch = /^---\n([\s\S]*?)\n---(\n|$)/.exec(normalized);
  const existingBody = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
  const nextBody = body !== undefined ? normalizeLineEndings(String(body)).replace(/^\n+/, '') : existingBody;
  const lines = fmMatch ? fmMatch[1].split('\n') : [];

  const keysToHandle = Object.keys(updates);
  const handled = new Set();
  const nextLines = [];

  for (const line of lines) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m && Object.hasOwn(updates, m[1])) {
      const k = m[1];
      const v = updates[k];
      handled.add(k);
      if (v === null || v === undefined || (k === 'userMaintained' && v === false)) {
        continue;
      }
      nextLines.push(`${k}: ${formatYamlScalar(v)}`);
    } else {
      nextLines.push(line);
    }
  }

  for (const k of keysToHandle) {
    if (handled.has(k)) continue;
    const v = updates[k];
    if (v === null || v === undefined || (k === 'userMaintained' && v === false)) continue;
    nextLines.push(`${k}: ${formatYamlScalar(v)}`);
  }

  const head = nextLines.length > 0 ? `---\n${nextLines.join('\n')}\n---\n` : '';
  const bodyPart = nextBody && !nextBody.startsWith('\n') && head ? `\n${nextBody}` : nextBody;
  const combined = `${head}${bodyPart}`;
  return combined.endsWith('\n') ? combined : `${combined}\n`;
}
