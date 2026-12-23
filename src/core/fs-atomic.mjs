import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeLineEndings } from './constants.mjs';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function statSafe(filePath, { followSymlinks = false } = {}) {
  try {
    return followSymlinks ? fs.statSync(filePath) : fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function readTextUtf8(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  const text = readTextUtf8(filePath, null);
  if (text === null) return fallback;
  return JSON.parse(text);
}

function renameWithRetry(tmpPath, targetPath) {
  const maxAttempts = process.platform === 'win32' ? 12 : 2;
  let lastErr = null;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) {
        break;
      }
      // Short synchronous backoff using Atomics.wait on a dummy SAB
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 20 * (i + 1));
    }
  }
  throw lastErr;
}

export function writeBytesAtomic(filePath, data, { mode = undefined, allowInPlaceFallback = false } = {}) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  try {
    fd = fs.openSync(tmpPath, 'wx', mode ?? 0o666);
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      renameWithRetry(tmpPath, filePath);
    } catch (renErr) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(renErr?.code)) {
        try { fs.chmodSync(filePath, 0o666); } catch {}
        try {
          fs.renameSync(tmpPath, filePath);
          return;
        } catch (renErr2) {
          if (allowInPlaceFallback && ['EPERM', 'EACCES', 'EBUSY'].includes(renErr2?.code)) {
            let wfd;
            try {
              const exists = Boolean(statSafe(filePath));
              wfd = fs.openSync(filePath, exists ? 'r+' : 'w');
              if (exists) fs.ftruncateSync(wfd, 0);
              let off = 0;
              while (off < buf.length) {
                off += fs.writeSync(wfd, buf, off, buf.length - off, off);
              }
              fs.fsyncSync(wfd);
            } finally {
              if (wfd !== undefined) {
                try { fs.closeSync(wfd); } catch {}
              }
            }
            try { fs.rmSync(tmpPath, { force: true }); } catch {}
            return;
          }
          throw renErr2;
        }
      }
      throw renErr;
    }
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export function writeTextAtomic(filePath, text, { normalize = false, mode = undefined, allowInPlaceFallback = false } = {}) {
  const body = normalize ? normalizeLineEndings(text) : String(text ?? '');
  const clean = body.startsWith('\uFEFF') ? body.slice(1) : body;
  writeBytesAtomic(filePath, Buffer.from(clean, 'utf8'), { mode, allowInPlaceFallback });
}

export function writeJsonAtomic(filePath, obj, { pretty = true, mode = undefined } = {}) {
  const json = (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)) + '\n';
  writeTextAtomic(filePath, json, { mode });
}

export function appendJsonlSynced(filePath, obj) {
  ensureDir(path.dirname(filePath));
  const line = JSON.stringify(obj) + '\n';
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function walkFilesRecursive(dir, { filter = null } = {}) {
  const st = statSafe(dir);
  if (!st || !st.isDirectory()) return [];
  const out = [];
  function visit(cur) {
    const items = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(cur, item.name);
      if (item.isDirectory()) visit(full);
      else if (item.isFile() && (!filter || filter(full, item.name))) out.push(full);
    }
  }
  visit(dir);
  return out;
}

export function copyDirRecursive(srcDir, dstDir) {
  ensureDir(dstDir);
  for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, item.name);
    const dst = path.join(dstDir, item.name);
    if (item.isDirectory()) copyDirRecursive(src, dst);
    else if (item.isFile()) {
      ensureDir(path.dirname(dst));
      fs.copyFileSync(src, dst);
    }
  }
}
