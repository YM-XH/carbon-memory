import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CARBON_VERSION } from '../src/core/constants.mjs';
import { defaultConceptLexicon, defaultPolicy } from '../src/core/policy.mjs';
import { ensureDir, statSafe, writeJsonAtomic, writeTextAtomic } from '../src/core/fs-atomic.mjs';
import { renderCanonicalMarkdown } from '../src/domain/markdown.mjs';
import { commitSnapshot } from '../src/domain/snapshot-committer.mjs';
import { openIndexDb, openStateDb } from '../src/storage/sqlite-db.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const WHITELIST_DIRS = [
  'src',
  'ui-src',
  'plugins',
  'skills/ym-memory-learner',
];

const WHITELIST_FILES = [
  'ym-memory.mjs',
  'ym.cmd',
  'package.json',
  'package-lock.json',
  'LICENSE',
  '.agents/plugins/marketplace.json',
  'README.md',
  'ARCHITECTURE.md',
  'DESIGN.md',
  'PRODUCT.md',
  'scripts/build.mjs',
  'scripts/export-public-release.mjs',
  'docs/gpt-integration.md',
];

const STARTER_DOMAINS = [
  ['domain-concepts-and-methods', '概念与方法论', '跨项目通用的方法论、分析框架与认知模型'],
  ['domain-math-and-theory', '数学与理论', '理论推导、定义边界、前提条件与证明结论'],
  ['domain-performance-and-systems', '性能与系统工程', '基准实测、硬件/运行时边界与系统优化经验'],
  ['domain-writing-and-experiments', '实验设计与写作', '对照实验规范、图表叙事、文档与论文写作经验'],
  ['domain-ai-and-engineering', 'AI 工具与工程实践', 'MCP、工作流自动化、插件架构与软件工程实践'],
];

const STARTER_ENTRY_IDS = new Set([
  'core',
  ...STARTER_DOMAINS.map(([id]) => id),
]);

const STARTER_SKILL_IDS = new Set([
  'ym-memory-learner',
]);

const FORBIDDEN_PATH_PREFIXES = [
  'corpus',
  '.ym-runtime',
  '.ym-learning',
  '.ym-learning.frozen-pre-v1',
  'memory/candidate',
  'memory/ledger',
  'memory/work',
  'skills/research-',
  'skills/frontend-ui-design',
];

const PRIVATE_PATTERNS = [
  /Bearer\s+sk-[A-Za-z0-9_-]{8,}/i,
  /\bsk-[A-Za-z0-9]{20,}\b/,
];

const PRIVATE_VAULT_CONTENT_PATTERNS = [
  /D:\\YM\\/i,
  /D:\/YM\//i,
  /C:\\Users\\YM/i,
  /C:\/Users\/YM/i,
  /stock-investing|teaching-livelihood|self-profile|ewbpca|l1-ewpca|k-modes-k-prototypes|\bewpca\b|latex-reader/i,
  /SOVEREIGN_CONTENT_RE|isSovereignEntry|plot_convergence|\bevalc\b|持仓|复盘|教课|教学与内容|投资与金融|职业与生活|论文预答辩|生活费|股票/i,
];

function copyFilteredDir(srcDir, dstDir, { excludeNames = new Set() } = {}) {
  if (!statSafe(srcDir)?.isDirectory()) return 0;
  ensureDir(dstDir);
  let count = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (excludeNames.has(ent.name)) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      count += copyFilteredDir(s, d, { excludeNames });
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

function walkAllFiles(dir, relBase = '') {
  const out = [];
  if (!statSafe(dir)?.isDirectory()) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkAllFiles(full, rel));
    } else if (ent.isFile()) {
      out.push({ rel: rel.replace(/\\/g, '/'), full });
    }
  }
  return out;
}

export function scanPublicReleasePrivacy(outDir, { extraForbiddenPatterns = [] } = {}) {
  const violations = [];
  const files = walkAllFiles(outDir);
  const allPatterns = [...PRIVATE_PATTERNS, ...extraForbiddenPatterns];

  for (const { rel, full } of files) {
    for (const prefix of FORBIDDEN_PATH_PREFIXES) {
      if (rel === prefix || rel.startsWith(`${prefix}/`)) {
        if (rel.endsWith('/.gitkeep')) continue;
        violations.push({ type: 'forbidden_path', file: rel, detail: `Matched forbidden prefix ${prefix}` });
      }
    }
    if (rel.startsWith('memory/verified/')) {
      const m = /^memory\/verified\/([^/]+)\.md$/i.exec(rel);
      if (!m || !STARTER_ENTRY_IDS.has(m[1])) {
        violations.push({ type: 'private_memory_file', file: rel, detail: 'Only starter core.md and generic domain-*.md anchors are allowed in public release.' });
      }
    }
    if (rel.startsWith('memory/archive/') && !rel.endsWith('/.gitkeep')) {
      const m = /^memory\/archive\/([^/]+)\/[0-9a-f]{64}\.md$/i.exec(rel);
      if (!m || !STARTER_ENTRY_IDS.has(m[1])) {
        violations.push({ type: 'private_archive_file', file: rel, detail: 'Only starter archive blobs are allowed in public release.' });
      }
    }
    if (rel.startsWith('memory/archive-skills/') && !rel.endsWith('/.gitkeep')) {
      const m = /^memory\/archive-skills\/([^/]+)\//i.exec(rel);
      if (!m || !STARTER_SKILL_IDS.has(m[1])) {
        violations.push({ type: 'private_archive_skill', file: rel, detail: 'Only starter skills are allowed in public release.' });
      }
    }
    if (/\.(sqlite|sqlite-wal|sqlite-shm|pem|key|env)$/i.test(rel)) {
      violations.push({ type: 'forbidden_extension', file: rel, detail: 'Database or secret file leaked.' });
    }

    // Strict text content scan across ALL text files (docs/ & root markdown included; only export script self-exempt)
    const isTextAsset = /\.(mjs|js|ts|json|md|html|css|cmd|txt|toml)$/i.test(rel);
    const exemptSelf = rel === 'scripts/export-public-release.mjs';
    if (isTextAsset && !exemptSelf) {
      const content = fs.readFileSync(full, 'utf8');
      for (const pat of allPatterns) {
        if (pat.test(content)) {
          violations.push({ type: 'private_content_match', file: rel, detail: `Matched ${String(pat)}` });
        }
      }
      for (const pat of PRIVATE_VAULT_CONTENT_PATTERNS) {
        if (pat.test(content)) {
          violations.push({ type: 'private_vault_leak', file: rel, detail: `Matched ${String(pat)}` });
        }
      }
    }
  }

  return { ok: violations.length === 0, fileCount: files.length, violations };
}

export function exportPublicRelease({
  root = REPO_ROOT,
  outDir = path.join(REPO_ROOT, 'dist', 'public-release'),
  dryRun = false,
  extraForbiddenPatterns = [],
} = {}) {
  const absRoot = path.resolve(root);
  const absOut = path.resolve(outDir);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      version: CARBON_VERSION,
      root: absRoot,
      outDir: absOut,
      whitelistDirs: WHITELIST_DIRS,
      whitelistFiles: WHITELIST_FILES,
      starterEntries: [...STARTER_ENTRY_IDS],
    };
  }

  fs.rmSync(absOut, { recursive: true, force: true });
  ensureDir(absOut);

  let copiedFiles = 0;
  for (const relDir of WHITELIST_DIRS) {
    const src = path.join(absRoot, relDir);
    const dst = path.join(absOut, relDir);
    copiedFiles += copyFilteredDir(src, dst, { excludeNames: new Set(['.mcp.json', '__pycache__']) });
  }
  for (const relFile of WHITELIST_FILES) {
    const src = path.join(absRoot, relFile);
    const dst = path.join(absOut, relFile);
    if (statSafe(src)?.isFile()) {
      ensureDir(path.dirname(dst));
      fs.copyFileSync(src, dst);
      copiedFiles++;
    }
  }

  // Sanitize exported package.json so public scripts only reference exported files
  const exportedPkgPath = path.join(absOut, 'package.json');
  if (statSafe(exportedPkgPath)?.isFile()) {
    const pkg = JSON.parse(fs.readFileSync(exportedPkgPath, 'utf8'));
    pkg.description = `Carbon Memory (YM-memory) ${CARBON_VERSION}: local-first personal long-term memory system for Codex and Antigravity (Pure 5+1, dual SQLite, offline Dashboard v5, autonomous formal & final learning)`;
    pkg.repository = { type: 'git', url: 'https://github.com/YM-XH/carbon-memory.git' };
    pkg.homepage = 'https://github.com/YM-XH/carbon-memory#readme';
    pkg.scripts = {
      build: 'node scripts/build.mjs',
      'export:public': 'node scripts/export-public-release.mjs',
      mcp: 'node ym-memory.mjs mcp',
      doctor: 'node ym-memory.mjs cli doctor',
      test: 'node ym-memory.mjs cli materialize && node ym-memory.mjs cli doctor',
    };
    writeJsonAtomic(exportedPkgPath, pkg);
  }

  // Write sanitized generic config
  const cleanPolicy = defaultPolicy('localhost');
  cleanPolicy.dreaming.since = null;
  cleanPolicy.dreaming.collection.sources.codex.home = null;
  cleanPolicy.dreaming.collection.sources.antigravity.home = null;
  writeJsonAtomic(path.join(absOut, 'config', 'policy.json'), cleanPolicy);
  const starterLexicon = {
    schema: 'ym-concept-lexicon-v1',
    updatedAt: new Date(0).toISOString(),
    concepts: defaultConceptLexicon().concepts.filter((c) => !['sparse-clustering', 'robust-pca-outlier'].includes(c.id)),
  };
  writeJsonAtomic(path.join(absOut, 'config', 'concept-lexicon.json'), starterLexicon);

  // Initialize a cryptographically consistent cold-start 5+1 skeleton vault via real commitSnapshot
  // (core + 5 generic domain anchors + skills/ym-memory-learner), then strip temporary .ym-runtime/ so zero SQLite files ship.
  const starterOps = [
    {
      kind: 'verified',
      id: 'core',
      content: renderCanonicalMarkdown({
        form: 'cognition',
        cognitionKind: 'core',
        zone: 'self',
        privacy: 'framework',
        title: '核心认知与 5+1 个人记忆入口',
        purpose: `YM-memory ${CARBON_VERSION} 起步模板入口`,
      }, '# 核心认知与 5+1 个人记忆入口\n\n请根据你的个人工作与研究轨道填写基础背景与偏好。\n').content,
    },
    ...STARTER_DOMAINS.map(([id, title, purpose]) => ({
      kind: 'verified',
      id,
      content: renderCanonicalMarkdown({
        form: 'cognition',
        cognitionKind: 'domain',
        zone: 'knowledge',
        privacy: 'framework',
        title,
        purpose,
      }, `# ${title}\n\n${purpose}\n`).content,
    })),
  ];
  const learnerSkillDir = path.join(absOut, 'skills', 'ym-memory-learner');
  if (statSafe(learnerSkillDir)?.isDirectory()) {
    starterOps.push({ kind: 'skill', id: 'ym-memory-learner', skillSrcDir: learnerSkillDir });
  }

  const starterState = openStateDb(absOut, { host: 'STARTER' });
  const starterIndex = openIndexDb(absOut, { host: 'STARTER' });
  try {
    commitSnapshot({
      root: absOut,
      stateDb: starterState.db,
      requestId: 'starter-init',
      txKind: 'seed',
      host: 'STARTER',
      operations: starterOps,
    });
  } finally {
    try { starterState.db.close(); } catch {}
    try { starterIndex.db.close(); } catch {}
    fs.rmSync(path.join(absOut, '.ym-runtime'), { recursive: true, force: true });
  }

  for (const emptyDir of ['candidate', 'work', 'retrieval', 'ledger']) {
    const d = path.join(absOut, 'memory', emptyDir);
    ensureDir(d);
    writeTextAtomic(path.join(d, '.gitkeep'), '');
  }

  // Write public-safe .gitignore
  writeTextAtomic(path.join(absOut, '.gitignore'), [
    'node_modules/',
    '/dist/',
    '*.log',
    'tmp/',
    '/corpus/',
    '/.ym-runtime/',
    '/.ym-learning*/',
    '*.sqlite*',
    '.ym-memory-install/',
    '/plugins/ym-memory/.mcp.json',
    '/memory/*/*.tmp',
    '__pycache__/',
    '*.py[cod]',
    '',
  ].join('\n'));

  const audit = scanPublicReleasePrivacy(absOut, { extraForbiddenPatterns });
  if (!audit.ok) {
    fs.rmSync(absOut, { recursive: true, force: true });
    const err = new Error(`Public release privacy gate FAILED (${audit.violations.length} violation(s)): ${JSON.stringify(audit.violations.slice(0, 8))}`);
    err.code = 'PUBLIC_EXPORT_PRIVACY_VIOLATION';
    err.violations = audit.violations;
    throw err;
  }

  return {
    ok: true,
    dryRun: false,
    version: CARBON_VERSION,
    outDir: absOut,
    copiedFiles,
    auditedFiles: audit.fileCount,
    starterEntries: [...STARTER_ENTRY_IDS],
    violations: 0,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : path.join(REPO_ROOT, 'dist', 'public-release');
  const res = exportPublicRelease({ root: REPO_ROOT, outDir, dryRun });
  console.log(JSON.stringify(res, null, 2));
}
