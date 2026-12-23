import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = path.join(root, 'ui-src');

const DASHBOARD_SCRIPT_PARTS = [
  'markdown-katex.js',
  'app-core.js',
  'view-five-plus-one.js',
  'view-system.js',
  'inspector-drawer.js',
  'app-boot.js',
];

// 1. Assemble full Dashboard v5 offline strict-CSP HTML (KaTeX offline BEFORE app script!) and compress with Brotli quality 11
const readUi = (file) => fs.readFileSync(path.join(uiDir, file), 'utf8').replace(/^\uFEFF/, '');
const shellHtml = readUi('shell.html');
const stylesCss = readUi('styles.css');
const rawAppJs = DASHBOARD_SCRIPT_PARTS.map(readUi).join('\n');
const katexJs = readUi('katex.min.js').replace(/<\/script/gi, '<\\/script');
const uiBuildSource = `${shellHtml}\n/*CSS*/\n${stylesCss}\n/*JS*/\n${rawAppJs}`;
const uiBuildId = crypto.createHash('sha256').update(uiBuildSource).digest('hex').slice(0, 12);
const appJs = rawAppJs.replace(/\{\{UI_BUILD_ID\}\}/g, uiBuildId);
const assembledHtml = shellHtml
  .replace('{{STYLES}}', () => stylesCss)
  .replace('{{KATEX_SCRIPT}}', () => katexJs)
  .replace('{{APP_SCRIPT}}', () => appJs)
  .replace(/\{\{UI_BUILD_ID\}\}/g, uiBuildId);

if (!assembledHtml.includes("connect-src 'none'")) {
  throw new Error("Dashboard HTML must enforce strict CSP connect-src 'none'.");
}
const katexIdx = assembledHtml.indexOf('id="katex-offline"');
const appIdx = assembledHtml.indexOf('id="ym-app"');
if (katexIdx < 0 || appIdx < 0 || katexIdx >= appIdx) {
  throw new Error('Dashboard v5 build error: katex-offline script must appear BEFORE ym-app script.');
}
const forbiddenSinkMatch = appJs.match(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
if (forbiddenSinkMatch) {
  throw new Error(`Dashboard v5 build error: forbidden DOM sink detected in app scripts: ${forbiddenSinkMatch[0]}`);
}

const compressedUi = zlib.brotliCompressSync(Buffer.from(assembledHtml, 'utf8'), {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
});
const uiB64 = compressedUi.toString('base64');

// 2. Bundle src/entry.mjs -> root ym-memory.mjs (zero third-party runtime deps, Node 22+ ESM)
const outFile = path.join(root, 'ym-memory.mjs');
const result = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'entry.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: outFile,
  external: ['node:*'],
  banner: {
    js: `globalThis.__YM_CARBON_UI_BUILD_ID__ = ${JSON.stringify(uiBuildId)};\nglobalThis.__YM_CARBON_UI_BR_B64__ = ${JSON.stringify(uiB64)};`,
  },
  minifySyntax: true,
  minifyWhitespace: false,
  legalComments: 'none',
  metafile: true,
});

const outStat = fs.statSync(outFile);
console.log(JSON.stringify({
  ok: true,
  outfile: outFile,
  uiBuildId,
  bundleBytes: outStat.size,
  bundleKiB: Number((outStat.size / 1024).toFixed(1)),
  uiRawBytes: Buffer.byteLength(assembledHtml, 'utf8'),
  uiBrotli11Bytes: compressedUi.length,
  inputsCount: Object.keys(result.metafile.inputs).length,
}, null, 2));
