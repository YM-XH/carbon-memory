// Generic Web Chat Export Adapter (ChatGPT, Claude, Gemini Takeout, DeepSeek Web, chat.html, ZIP, Unzipped Dir, Markdown/Text)
// Pure Node stdlib, UTF-8 without BOM, ZERO personal strings.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { statSafe } from '../../core/fs-atomic.mjs';
import { classifyUnilateralUserTurnKind, createCorpusRecord, sha256 } from '../schema.mjs';

const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
const MAX_TOTAL_TEXT_BYTES = 500 * 1024 * 1024;
const MAX_DIR_DEPTH = 4;

const ROLE_USER_RE = /^(?:#{1,4}\s*)?(?:\*\*)?(?:User|You|Human|用户|我|提问)(?:\*\*)?\s*[:：]\s*(.*)$/i;
const ROLE_ASST_RE = /^(?:#{1,4}\s*)?(?:\*\*)?(?:Assistant|ChatGPT|GPT(?:-?\d+(?:\.\d+)?)?|Gemini|DeepSeek|Claude|AI|助手|回答)(?:\*\*)?\s*[:：]\s*(.*)$/i;

const SKIP_DIRS = new Set(['__MACOSX', '.git', 'node_modules', '.DS_Store']);
const METADATA_JSON_BLOCKLIST = new Set([
  'user.json',
  'users.json',
  'message_feedback.json',
  'shared_conversations.json',
  'model_comparisons.json',
  'export_metadata.json',
  'projects.json',
  'memories.json',
  'account.json',
  'gizmos.json',
  'package.json',
  'manifest.json',
]);

const SKIP_CHATGPT_CONTENT_TYPES = new Set([
  'thoughts',
  'reasoning_recap',
  'user_editable_context',
  'model_editable_context',
  'system_error',
]);

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function normalizeInputPath(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/\/?/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw decoded best-effort
    }
    if (/^[a-zA-Z]:[\\/]/.test(s)) {
      // already Windows drive path
    } else if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
      s = s.slice(1);
    } else if (!s.startsWith('/')) {
      s = '/' + s;
    }
  }
  return s;
}

function stripBom(str) {
  return typeof str === 'string' && str.charCodeAt(0) === 0xFEFF ? str.slice(1) : String(str ?? '');
}

function toIso(ts, fallbackIso) {
  const validRange = (ms) => {
    if (!Number.isFinite(ms)) return false;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return false;
    const yr = d.getUTCFullYear();
    return yr >= 1990 && yr <= 2100;
  };
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    let ms = ts;
    if (ts < 1e12) ms = ts * 1000;
    else if (ts < 1e15) ms = ts;
    else if (ts < 1e18) ms = ts / 1000;
    else ms = ts / 1e6;
    if (validRange(ms)) return new Date(ms).toISOString();
    return fallbackIso;
  }
  if (typeof ts === 'string' && ts.trim()) {
    const num = Number(ts.trim());
    if (Number.isFinite(num) && num > 0 && /^\d+(?:\.\d+)?$/.test(ts.trim())) {
      return toIso(num, fallbackIso);
    }
    const parsed = Date.parse(ts);
    if (validRange(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

function stripHtmlToText(html) {
  const s = String(html ?? '');
  if (!s) return '';
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|pre|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTextContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!content || typeof content !== 'object') return '';
  if (typeof content.content_type === 'string' && SKIP_CHATGPT_CONTENT_TYPES.has(content.content_type)) {
    return '';
  }
  if (typeof content.text === 'string' && content.text.trim()) return content.text.trim();
  if (Array.isArray(content.parts)) {
    const parts = [];
    for (const p of content.parts) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n').trim();
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === 'string') parts.push(p);
      else if (p && typeof p === 'object' && typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('\n').trim();
  }
  return '';
}

function safeBaseName(entryName) {
  const norm = String(entryName ?? '').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : norm;
}

function shouldIgnoreEntry(entryName) {
  const norm = String(entryName ?? '').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.some((p) => SKIP_DIRS.has(p))) return true;
  if (norm.endsWith('/')) return true;
  const base = parts[parts.length - 1];
  if (base.startsWith('._')) return true;
  return false;
}

export function selectChatExportEntries(entryNames) {
  const valid = entryNames.filter((n) => !shouldIgnoreEntry(n));
  const sortNat = (arr) => [...arr].sort((a, b) => naturalCollator.compare(a, b));

  // Priority 1: conversations.json or sharded conversations-000.json / conversations_001.json
  const convFiles = sortNat(valid.filter((n) => /^conversations(?:[-_]\d+)?\.json$/i.test(safeBaseName(n))));
  if (convFiles.length > 0) return convFiles;

  // Priority 2: Google Takeout MyActivity.json (prefer Gemini / Bard paths)
  const myAct = valid.filter((n) => /^myactivity\.json$/i.test(safeBaseName(n)));
  if (myAct.length > 0) {
    const geminiFirst = myAct.filter((n) => /gemini|bard/i.test(n));
    return sortNat(geminiFirst.length > 0 ? geminiFirst : myAct);
  }

  // Priority 3: ChatGPT chat.html / chat.htm
  const chatHtml = sortNat(valid.filter((n) => /^chat\.html?$/i.test(safeBaseName(n))));
  if (chatHtml.length > 0) return chatHtml;

  // Priority 4: Other .json files excluding metadata blocklist
  const otherJson = sortNat(
    valid.filter((n) => {
      const base = safeBaseName(n).toLowerCase();
      return base.endsWith('.json') && !METADATA_JSON_BLOCKLIST.has(base);
    }),
  );
  if (otherJson.length > 0) return otherJson;

  // Priority 5: Markdown / plain text files
  const textFiles = sortNat(
    valid.filter((n) => {
      const base = safeBaseName(n).toLowerCase();
      return base.endsWith('.md') || base.endsWith('.txt');
    }),
  );
  return textFiles;
}

function readChatFilesFromDir(dirPath) {
  const allRel = [];
  const absByRel = new Map();

  const walk = (curDir, relPrefix, depth) => {
    if (depth > MAX_DIR_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('._')) continue;
      const full = path.join(curDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        allRel.push(rel);
        absByRel.set(rel, full);
      }
    }
  };

  walk(dirPath, '', 0);
  const selected = selectChatExportEntries(allRel);
  if (selected.length === 0) {
    const sample = allRel.slice(0, 10).join(', ') || '（空目录）';
    throw new Error(`目录中未找到支持的聊天导出文件（conversations*.json / MyActivity.json / chat.html / *.json / *.md / *.txt）。当前文件示例：${sample}`);
  }

  const files = [];
  let totalBytes = 0;
  for (const rel of selected) {
    const abs = absByRel.get(rel);
    const st = statSafe(abs);
    if (!st || !st.isFile()) continue;
    if (st.size > MAX_IMPORT_BYTES) {
      throw new Error(`文件体积超过上限（${rel}: ${Math.round(st.size / 1024 / 1024)} MB > 200 MB）`);
    }
    totalBytes += st.size;
    if (totalBytes > MAX_TOTAL_TEXT_BYTES) {
      throw new Error(`合并读取的聊天文件总大小超过上限（> 500 MB），请仅指定目标 JSON 文件导入。`);
    }
    const content = stripBom(fs.readFileSync(abs, 'utf8'));
    files.push({ name: rel, fullPath: abs, content });
  }
  return files;
}

function readUInt64LE(buf, offset) {
  if (typeof buf.readBigUInt64LE === 'function') {
    const big = buf.readBigUInt64LE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('ZIP 文件偏移或体积超出安全整数范围。');
    }
    return Number(big);
  }
  const lo = buf.readUInt32LE(offset);
  const hi = buf.readUInt32LE(offset + 4);
  return hi * 0x100000000 + lo;
}

function readChatFilesFromZip(zipPath) {
  const st = statSafe(zipPath);
  if (!st || !st.isFile()) {
    throw new Error(`找不到 ZIP 压缩包：${zipPath}`);
  }
  const fileSize = st.size;
  if (fileSize < 22) {
    throw new Error(`ZIP 文件过小或已损坏：${zipPath}`);
  }

  const fd = fs.openSync(zipPath, 'r');
  try {
    const tailLen = Math.min(fileSize, 65557);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tailLen) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error('无法识别该 ZIP 文件（未找到 EOCD 目录尾），请先解压后选择文件夹导入。');
    }

    let cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdPos + 16);
    let totalEntries = tailBuf.readUInt16LE(eocdPos + 10);

    // ZIP64 check
    if (cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF || totalEntries === 0xFFFF) {
      const locPos = eocdPos - 20;
      if (locPos >= 0 && tailBuf.readUInt32LE(locPos) === 0x07064b50) {
        const z64EocdOffset = readUInt64LE(tailBuf, locPos + 8);
        const z64Buf = Buffer.allocUnsafe(56);
        fs.readSync(fd, z64Buf, 0, 56, z64EocdOffset);
        if (z64Buf.readUInt32LE(0) !== 0x06064b50) {
          throw new Error('ZIP64 目录结构无效，请先解压后导入文件夹。');
        }
        totalEntries = readUInt64LE(z64Buf, 32);
        cdSize = readUInt64LE(z64Buf, 40);
        cdOffset = readUInt64LE(z64Buf, 48);
      }
    }

    if (cdOffset + cdSize > fileSize) {
      throw new Error('ZIP 中央目录越界或文件未下载完整。');
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = [];
    let pos = 0;
    for (let idx = 0; idx < totalEntries && pos + 46 <= cdSize; idx++) {
      if (cdBuf.readUInt32LE(pos) !== 0x02014b50) break;
      const method = cdBuf.readUInt16LE(pos + 10);
      let compSize = cdBuf.readUInt32LE(pos + 20);
      let uncompSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      let localOffset = cdBuf.readUInt32LE(pos + 42);
      const flags = cdBuf.readUInt16LE(pos + 8);
      const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
      const name = nameBuf.toString((flags & 0x0800) ? 'utf8' : 'utf8');

      // Parse ZIP64 extra field if needed
      if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
        const extraStart = pos + 46 + nameLen;
        const extraEnd = extraStart + extraLen;
        let ep = extraStart;
        while (ep + 4 <= extraEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          if (headerId === 0x0001) {
            let zp = ep + 4;
            const zEnd = Math.min(extraEnd, zp + dataSize);
            if (uncompSize === 0xFFFFFFFF && zp + 8 <= zEnd) { uncompSize = readUInt64LE(cdBuf, zp); zp += 8; }
            if (compSize === 0xFFFFFFFF && zp + 8 <= zEnd) { compSize = readUInt64LE(cdBuf, zp); zp += 8; }
            if (localOffset === 0xFFFFFFFF && zp + 8 <= zEnd) { localOffset = readUInt64LE(cdBuf, zp); zp += 8; }
            break;
          }
          ep += 4 + dataSize;
        }
      }

      entries.push({ name, method, compSize, uncompSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }

    const entryByName = new Map(entries.map((e) => [e.name, e]));
    const selected = selectChatExportEntries(entries.map((e) => e.name));
    if (selected.length === 0) {
      const sample = entries.map((e) => e.name).filter((n) => !n.endsWith('/')).slice(0, 10).join(', ') || '（空压缩包）';
      throw new Error(`压缩包中未找到支持的聊天导出文件（conversations*.json / MyActivity.json / chat.html / *.json / *.md / *.txt）。包内文件示例：${sample}`);
    }

    const files = [];
    let totalBytes = 0;
    for (const name of selected) {
      const ent = entryByName.get(name);
      if (!ent) continue;
      if (ent.uncompSize > MAX_IMPORT_BYTES) {
        throw new Error(`压缩包内文件解压后超过上限（${name}: ${Math.round(ent.uncompSize / 1024 / 1024)} MB > 200 MB）`);
      }
      totalBytes += ent.uncompSize;
      if (totalBytes > MAX_TOTAL_TEXT_BYTES) {
        throw new Error('压缩包内合并聊天文件总大小超过上限（> 500 MB），请先解压后仅指定目标 JSON 文件导入。');
      }
      if (ent.method !== 0 && ent.method !== 8) {
        throw new Error(`压缩包使用了不支持的压缩算法（${name}, method=${ent.method}），请先用系统解压工具解压，再填入解压后的文件夹路径。`);
      }

      const lfh = Buffer.allocUnsafe(30);
      fs.readSync(fd, lfh, 0, 30, ent.localOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`压缩包本地文件头损坏（${name}），请先解压后导入文件夹。`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = ent.localOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataStart + ent.compSize > fileSize) {
        throw new Error(`压缩包条目数据越界（${name}），请先解压后导入文件夹。`);
      }

      const compBuf = Buffer.allocUnsafe(ent.compSize);
      if (ent.compSize > 0) {
        fs.readSync(fd, compBuf, 0, ent.compSize, dataStart);
      }
      let outBuf;
      if (ent.method === 0) {
        outBuf = compBuf;
      } else {
        outBuf = zlib.inflateRawSync(compBuf, { maxOutputLength: MAX_IMPORT_BYTES });
      }
      files.push({
        name,
        fullPath: `${zipPath}!/${name}`,
        content: stripBom(outBuf.toString('utf8')),
      });
    }
    return files;
  } finally {
    fs.closeSync(fd);
  }
}

function messagesToTurns(rawMessages, fallbackIso) {
  const clean = [];
  for (const m of rawMessages) {
    const text = String(m?.text ?? '').trim();
    if (!text) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const ts = toIso(m.ts, fallbackIso);
    const prev = clean[clean.length - 1];
    if (prev && prev.role === role) {
      prev.text += '\n\n' + text;
      if (Date.parse(ts) > Date.parse(prev.ts)) prev.ts = ts;
    } else {
      clean.push({ role, text, ts });
    }
  }

  const turns = [];
  let i = 0;
  while (i < clean.length) {
    const cur = clean[i];
    if (cur.role === 'user') {
      const next = clean[i + 1];
      if (next && next.role === 'assistant') {
        const startedAt = cur.ts;
        const completedAt = Date.parse(next.ts) >= Date.parse(startedAt) ? next.ts : startedAt;
        turns.push({
          turnKind: 'dialogue',
          startedAt,
          completedAt,
          messages: [
            { role: 'user', kind: 'text', content: cur.text },
            { role: 'assistant', kind: 'text', content: next.text },
          ],
        });
        i += 2;
      } else {
        const tk = classifyUnilateralUserTurnKind(cur.text) || 'user_abort';
        turns.push({
          turnKind: tk,
          startedAt: cur.ts,
          completedAt: cur.ts,
          messages: [{ role: 'user', kind: 'text', content: cur.text }],
        });
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return turns;
}

function makeConversationObj(sessionId, rawTitle, createdAt, updatedAt, turns) {
  if (!turns || turns.length === 0) return null;
  const firstUser = turns[0]?.messages?.[0]?.content || '';
  const title = String(rawTitle || firstUser.slice(0, 48) || sessionId).trim();
  const charCount = turns.reduce((s, t) => s + t.messages.reduce((ss, m) => ss + m.content.length, 0), 0);
  const preview = String(firstUser).replace(/\s+/g, ' ').slice(0, 140);
  return { sessionId: String(sessionId), title, createdAt, updatedAt, turnCount: turns.length, charCount, preview, turns };
}

function isDeepSeekMappingConv(conv) {
  const mapping = conv?.mapping;
  if (!mapping || typeof mapping !== 'object') return false;
  for (const node of Object.values(mapping)) {
    if (Array.isArray(node?.message?.fragments)) return true;
  }
  return false;
}

function parseDeepSeekConversation(conv, idx, nowIso) {
  const mapping = conv?.mapping;
  if (!mapping || typeof mapping !== 'object') return null;

  let orderedNodes = [];
  if (conv.current_node && mapping[conv.current_node]) {
    const seen = new Set();
    let curId = conv.current_node;
    while (curId && mapping[curId] && !seen.has(curId)) {
      seen.add(curId);
      orderedNodes.push(mapping[curId]);
      curId = mapping[curId].parent ?? null;
    }
    orderedNodes.reverse();
  } else if (mapping.root && Array.isArray(mapping.root.children) && mapping.root.children.length > 0) {
    // Follow linear/latest child path from root
    const seen = new Set();
    let curId = 'root';
    while (curId && mapping[curId] && !seen.has(curId)) {
      seen.add(curId);
      const node = mapping[curId];
      orderedNodes.push(node);
      const children = Array.isArray(node.children) ? node.children.filter((cid) => mapping[cid] && !seen.has(cid)) : [];
      curId = children.length ? children[children.length - 1] : null;
    }
  } else {
    orderedNodes = Object.values(mapping).sort((a, b) => {
      const ta = Date.parse(a?.message?.inserted_at ?? '') || 0;
      const tb = Date.parse(b?.message?.inserted_at ?? '') || 0;
      return ta - tb;
    });
  }

  const rawMsgs = [];
  for (const node of orderedNodes) {
    const msg = node?.message;
    if (!msg) continue;
    const frags = msg.fragments;
    const ts = msg.inserted_at ?? msg.create_time ?? conv.updated_at ?? conv.inserted_at ?? nowIso;
    if (Array.isArray(frags)) {
      for (const f of frags) {
        if (!f || typeof f !== 'object') continue;
        const type = String(f.type || '').toUpperCase();
        if (type === 'THINK') continue;
        if (type === 'REQUEST') {
          const text = String(f.content ?? '').trim();
          if (text) rawMsgs.push({ role: 'user', text, ts });
        } else if (type === 'RESPONSE') {
          const text = String(f.content ?? '').trim();
          if (text) rawMsgs.push({ role: 'assistant', text, ts });
        }
      }
    } else if (typeof msg.content === 'string' && msg.content.trim()) {
      const rLow = String(msg.role || msg.author?.role || '').toLowerCase();
      if (rLow === 'user' || rLow === 'assistant') {
        rawMsgs.push({ role: rLow, text: msg.content.trim(), ts });
      }
    }
  }
  if (rawMsgs.length === 0) return null;
  const createdAt = toIso(conv.inserted_at ?? conv.create_time ?? rawMsgs[0].ts, nowIso);
  const updatedAt = toIso(conv.updated_at ?? conv.update_time ?? rawMsgs[rawMsgs.length - 1].ts, createdAt);
  const turns = messagesToTurns(rawMsgs, createdAt);
  const sessionId = conv.id || conv.conversation_id || `deepseek-${idx + 1}`;
  return makeConversationObj(sessionId, conv.title, createdAt, updatedAt, turns);
}

function parseChatGptConversation(conv, idx, nowIso) {
  if (isDeepSeekMappingConv(conv)) {
    return parseDeepSeekConversation(conv, idx, nowIso);
  }
  const mapping = conv?.mapping;
  if (!mapping || typeof mapping !== 'object') return null;
  let orderedNodes = [];

  if (conv.current_node && mapping[conv.current_node]) {
    const seen = new Set();
    let curId = conv.current_node;
    while (curId && mapping[curId] && !seen.has(curId)) {
      seen.add(curId);
      orderedNodes.push(mapping[curId]);
      curId = mapping[curId].parent ?? null;
    }
    orderedNodes.reverse();
  } else {
    orderedNodes = Object.values(mapping).sort((a, b) => {
      const ta = Number(a?.message?.create_time ?? 0);
      const tb = Number(b?.message?.create_time ?? 0);
      return ta - tb;
    });
  }

  const rawMsgs = [];
  for (const node of orderedNodes) {
    const msg = node?.message;
    if (!msg) continue;
    const authorRole = msg.author?.role;
    if (authorRole !== 'user' && authorRole !== 'assistant') continue;
    const ct = msg.content?.content_type;
    if (typeof ct === 'string' && SKIP_CHATGPT_CONTENT_TYPES.has(ct)) continue;
    const text = extractTextContent(msg.content);
    if (!text) continue;
    rawMsgs.push({
      role: authorRole,
      text,
      ts: msg.create_time ?? conv.update_time ?? conv.create_time ?? nowIso,
    });
  }
  if (rawMsgs.length === 0) return null;
  const createdAt = toIso(conv.create_time ?? rawMsgs[0].ts, nowIso);
  const updatedAt = toIso(conv.update_time ?? rawMsgs[rawMsgs.length - 1].ts, createdAt);
  const turns = messagesToTurns(rawMsgs, createdAt);
  const sessionId = conv.id || conv.conversation_id || `chatgpt-${idx + 1}`;
  return makeConversationObj(sessionId, conv.title, createdAt, updatedAt, turns);
}

function parseClaudeConversation(conv, idx, nowIso) {
  const arr = conv?.chat_messages;
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const rawMsgs = [];
  for (const m of arr) {
    const sender = String(m?.sender || '').toLowerCase();
    const role = sender === 'assistant' ? 'assistant' : (sender === 'human' || sender === 'user' ? 'user' : null);
    if (!role) continue;
    const text = extractTextContent(m.text || m.content);
    if (!text) continue;
    rawMsgs.push({ role, text, ts: m.created_at ?? conv.updated_at ?? conv.created_at ?? nowIso });
  }
  if (rawMsgs.length === 0) return null;
  const createdAt = toIso(conv.created_at ?? rawMsgs[0].ts, nowIso);
  const updatedAt = toIso(conv.updated_at ?? rawMsgs[rawMsgs.length - 1].ts, createdAt);
  const turns = messagesToTurns(rawMsgs, createdAt);
  const sessionId = conv.uuid || conv.id || `claude-${idx + 1}`;
  return makeConversationObj(sessionId, conv.name || conv.title, createdAt, updatedAt, turns);
}

function isGoogleTakeoutGeminiArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  return arr.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const hdr = String(item.header || '');
    const ttl = String(item.title || '');
    const hasPayload = Array.isArray(item.safeHtmlItem) || Array.isArray(item.subtitles);
    return hasPayload && (/gemini|bard/i.test(hdr) || /^prompted\s+/i.test(ttl));
  });
}

function parseGoogleTakeoutGemini(arr, nowIso) {
  const byDay = new Map();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const titleRaw = String(item.title || '').trim();
    const prompt = titleRaw.replace(/^Prompted\s+/i, '').trim();
    const replyParts = [];
    if (Array.isArray(item.safeHtmlItem)) {
      for (const sh of item.safeHtmlItem) {
        const cleaned = stripHtmlToText(sh?.html ?? sh?.text ?? '');
        if (cleaned) replyParts.push(cleaned);
      }
    }
    if (replyParts.length === 0 && Array.isArray(item.subtitles)) {
      for (const sub of item.subtitles) {
        const cleaned = stripHtmlToText(sub?.name ?? sub?.text ?? '');
        if (cleaned) replyParts.push(cleaned);
      }
    }
    const userText = prompt;
    const asstText = replyParts.join('\n\n').trim();
    if (!userText && !asstText) continue;

    const ts = toIso(item.time ?? item.timestamp, nowIso);
    const dayKey = ts.slice(0, 10);
    if (!byDay.has(dayKey)) byDay.set(dayKey, []);
    byDay.get(dayKey).push({ userText, asstText, ts });
  }

  const conversations = [];
  const days = [...byDay.keys()].sort();
  for (const dayKey of days) {
    const items = byDay.get(dayKey).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const rawMsgs = [];
    for (const it of items) {
      if (it.userText) rawMsgs.push({ role: 'user', text: it.userText, ts: it.ts });
      if (it.asstText) rawMsgs.push({ role: 'assistant', text: it.asstText, ts: it.ts });
    }
    const createdAt = items[0].ts;
    const updatedAt = items[items.length - 1].ts;
    const turns = messagesToTurns(rawMsgs, createdAt);
    const conv = makeConversationObj(
      `gemini-takeout-${dayKey}`,
      `Gemini Takeout ${dayKey}`,
      createdAt,
      updatedAt,
      turns,
    );
    if (conv) conversations.push(conv);
  }
  return conversations;
}

function parseGenericJsonConversation(conv, idx, nowIso) {
  const arr = conv?.messages || conv?.turns || conv?.history;
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const rawMsgs = [];
  for (const m of arr) {
    const rLow = String(m?.role || m?.sender || m?.author || '').toLowerCase();
    const role = (rLow === 'assistant' || rLow === 'model' || rLow === 'ai')
      ? 'assistant'
      : (rLow === 'user' || rLow === 'human' ? 'user' : null);
    if (!role) continue;
    const text = extractTextContent(m.content ?? m.text ?? m.parts);
    if (!text) continue;
    rawMsgs.push({ role, text, ts: m.timestamp ?? m.created_at ?? m.create_time ?? conv.updated_at ?? conv.created_at ?? nowIso });
  }
  if (rawMsgs.length === 0) return null;
  const createdAt = toIso(conv.created_at ?? conv.create_time ?? rawMsgs[0].ts, nowIso);
  const updatedAt = toIso(conv.updated_at ?? conv.update_time ?? rawMsgs[rawMsgs.length - 1].ts, createdAt);
  const turns = messagesToTurns(rawMsgs, createdAt);
  const sessionId = conv.id || conv.session_id || conv.uuid || `web-${idx + 1}`;
  return makeConversationObj(sessionId, conv.title || conv.name, createdAt, updatedAt, turns);
}

function extractChatHtmlJson(htmlContent) {
  const m = /(?:var|const|let)\s+jsonData\s*=\s*/.exec(htmlContent);
  if (!m) return null;
  const startIdx = htmlContent.indexOf('[', m.index + m[0].length);
  if (startIdx === -1) return null;

  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startIdx; i < htmlContent.length; i++) {
    const ch = htmlContent[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          const jsonStr = htmlContent.slice(startIdx, i + 1);
          return JSON.parse(jsonStr);
        }
      }
    }
  }
  return null;
}

function parseMarkdownTranscript(text, sourceHash, nowIso) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const rawMsgs = [];
  let curRole = null;
  let buf = [];
  let foundRoleHeaders = false;

  const flush = () => {
    if (!curRole) return;
    const joined = buf.join('\n').trim();
    if (joined) rawMsgs.push({ role: curRole, text: joined, ts: nowIso });
    buf = [];
  };

  for (const line of lines) {
    const mu = ROLE_USER_RE.exec(line);
    if (mu) {
      foundRoleHeaders = true;
      flush();
      curRole = 'user';
      if (mu[1]?.trim()) buf.push(mu[1].trim());
      continue;
    }
    const ma = ROLE_ASST_RE.exec(line);
    if (ma) {
      foundRoleHeaders = true;
      flush();
      curRole = 'assistant';
      if (ma[1]?.trim()) buf.push(ma[1].trim());
      continue;
    }
    if (curRole) buf.push(line);
  }
  flush();

  if (!foundRoleHeaders) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return [];
    const tk = classifyUnilateralUserTurnKind(trimmed) || 'user_abort';
    const sessionId = `md-${sourceHash.slice(0, 16)}`;
    const firstLine = trimmed.split('\n')[0].replace(/^#+\s*/, '').trim();
    return [{
      sessionId,
      title: firstLine.slice(0, 48) || sessionId,
      createdAt: nowIso,
      updatedAt: nowIso,
      turnCount: 1,
      charCount: trimmed.length,
      preview: trimmed.replace(/\s+/g, ' ').slice(0, 140),
      turns: [{
        turnKind: tk,
        startedAt: nowIso,
        completedAt: nowIso,
        messages: [{ role: 'user', kind: 'text', content: trimmed }],
      }],
    }];
  }

  const turns = messagesToTurns(rawMsgs, nowIso);
  if (turns.length === 0) return [];
  const headingMatch = /^#\s+(.+)$/m.exec(String(text ?? ''));
  const sessionId = `md-${sourceHash.slice(0, 16)}`;
  return [makeConversationObj(sessionId, headingMatch?.[1], nowIso, nowIso, turns)].filter(Boolean);
}

function unwrapJsonArray(jsonData) {
  if (Array.isArray(jsonData)) return jsonData;
  if (jsonData && typeof jsonData === 'object') {
    for (const key of ['conversations', 'chats', 'items', 'data']) {
      if (Array.isArray(jsonData[key])) return jsonData[key];
    }
    return [jsonData];
  }
  return [];
}

function parseSingleContent(rawContent, { format = 'auto', fileName = '', idxOffset = 0, nowIso }) {
  const clean = stripBom(rawContent);
  const trimmed = clean.trim();
  if (!trimmed) return { detectedFormat: 'markdown', conversations: [] };

  let jsonData = null;
  const looksHtml = /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed) || /\.html?$/i.test(fileName);

  if (looksHtml) {
    try {
      const extracted = extractChatHtmlJson(clean);
      if (extracted !== null) {
        jsonData = extracted;
      }
    } catch (err) {
      if (format !== 'auto') throw new Error(`HTML 内嵌 JSON 解析失败：${err.message}`);
    }
  } else if (
    format === 'auto'
    || format === 'chatgpt'
    || format === 'claude'
    || format === 'gemini_web'
    || format === 'deepseek_web'
  ) {
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        jsonData = JSON.parse(trimmed);
      } catch (err) {
        if (format !== 'auto') throw new Error(`JSON 解析失败：${err.message}`);
      }
    }
  }

  if (jsonData !== null) {
    const arr = unwrapJsonArray(jsonData);
    if (format === 'deepseek_web' || (format === 'auto' && arr.some((x) => isDeepSeekMappingConv(x)))) {
      const convs = arr.map((c, i) => parseDeepSeekConversation(c, idxOffset + i, nowIso)).filter(Boolean);
      return { detectedFormat: 'deepseek_web', conversations: convs };
    }
    if (format === 'chatgpt' || (format === 'auto' && arr.some((x) => x && typeof x === 'object' && x.mapping && typeof x.mapping === 'object'))) {
      const convs = arr.map((c, i) => parseChatGptConversation(c, idxOffset + i, nowIso)).filter(Boolean);
      return { detectedFormat: 'chatgpt', conversations: convs };
    }
    if (format === 'claude' || (format === 'auto' && arr.some((x) => x && typeof x === 'object' && Array.isArray(x.chat_messages)))) {
      const convs = arr.map((c, i) => parseClaudeConversation(c, idxOffset + i, nowIso)).filter(Boolean);
      return { detectedFormat: 'claude', conversations: convs };
    }
    if (isGoogleTakeoutGeminiArray(arr)) {
      const convs = parseGoogleTakeoutGemini(arr, nowIso);
      return { detectedFormat: 'gemini_web', conversations: convs };
    }
    let convs = arr.map((c, i) => parseGenericJsonConversation(c, idxOffset + i, nowIso)).filter(Boolean);
    if (convs.length === 0 && Array.isArray(jsonData) && jsonData.every((x) => x && (x.role || x.sender))) {
      convs = [parseGenericJsonConversation({ id: `web-${sha256(clean).slice(0, 12)}`, messages: jsonData }, idxOffset, nowIso)].filter(Boolean);
    }
    return { detectedFormat: 'gemini_web', conversations: convs };
  }

  const hash = sha256(clean);
  return { detectedFormat: 'markdown', conversations: parseMarkdownTranscript(clean, hash, nowIso) };
}

function formatToPlatform(detectedFormat) {
  if (detectedFormat === 'chatgpt') return 'chatgpt';
  if (detectedFormat === 'claude') return 'claude';
  if (detectedFormat === 'gemini_web') return 'gemini_web';
  if (detectedFormat === 'deepseek_web') return 'deepseek_web';
  return 'web_import';
}

export function parseWebChatExport({ filePath = null, rawText = null, format = 'auto', sourceLabel = 'web-import' } = {}) {
  const nowIso = new Date().toISOString();
  let files = [];
  let resolvedPath = null;

  if (filePath && String(filePath).trim()) {
    resolvedPath = normalizeInputPath(filePath);
    const st = statSafe(resolvedPath);
    if (!st) {
      throw new Error(`找不到导入路径：${resolvedPath}（支持单个文件、.zip 压缩包或已解压文件夹）`);
    }
    if (st.isDirectory()) {
      files = readChatFilesFromDir(resolvedPath);
    } else if (st.isFile()) {
      if (/\.zip$/i.test(resolvedPath)) {
        files = readChatFilesFromZip(resolvedPath);
      } else {
        if (st.size > MAX_IMPORT_BYTES) {
          throw new Error(`文件体积超过上限（${Math.round(st.size / 1024 / 1024)} MB > 200 MB）`);
        }
        files = [{
          name: path.basename(resolvedPath),
          fullPath: resolvedPath,
          content: stripBom(fs.readFileSync(resolvedPath, 'utf8')),
        }];
      }
    } else {
      throw new Error(`不支持的路径类型：${resolvedPath}`);
    }
  } else {
    const pasted = stripBom(String(rawText ?? ''));
    if (!pasted.trim()) {
      throw new Error('请填写本地文件 / .zip / 解压文件夹路径，或粘贴对话内容。');
    }
    files = [{ name: 'pasted', fullPath: `${sourceLabel}://pasted`, content: pasted }];
  }

  const hashConcat = files.map((f) => `${f.name}:${sha256(f.content)}`).join('\n');
  const sourceFileHash = files.length === 1 ? sha256(files[0].content) : sha256(hashConcat);

  const seenSessionIds = new Set();
  const conversations = [];
  const formatCounts = new Map();
  let idxOffset = 0;

  for (const f of files) {
    const parsed = parseSingleContent(f.content, { format, fileName: f.name, idxOffset, nowIso });
    idxOffset += parsed.conversations.length;
    if (parsed.conversations.length > 0) {
      formatCounts.set(parsed.detectedFormat, (formatCounts.get(parsed.detectedFormat) || 0) + parsed.conversations.length);
    }
    for (const conv of parsed.conversations) {
      let sid = conv.sessionId;
      if (seenSessionIds.has(sid)) {
        continue;
      }
      seenSessionIds.add(sid);
      conversations.push(conv);
    }
  }

  conversations.sort((a, b) => (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0));

  let detectedFormat = format && format !== 'auto' ? format : 'markdown';
  if (formatCounts.size > 0) {
    detectedFormat = [...formatCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  const platform = formatToPlatform(detectedFormat);
  const totalTurns = conversations.reduce((s, c) => s + c.turnCount, 0);

  return {
    ok: true,
    detectedFormat,
    platform,
    sourceFileHash,
    sourcePath: resolvedPath || `${sourceLabel}://pasted`,
    sourceFiles: files.map((f) => f.name),
    totalConversations: conversations.length,
    totalTurns,
    conversations,
  };
}

export function buildWebCorpusRecords({ parsed, sessionIds = [], targetProjectId = null, projectName = null, now = Date.now() } = {}) {
  const allowSet = Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds.map(String)) : null;
  const chosen = allowSet
    ? (parsed.conversations || []).filter((c) => allowSet.has(String(c.sessionId)))
    : (parsed.conversations || []);
  const cleanProjId = targetProjectId && String(targetProjectId).trim() ? String(targetProjectId).trim() : null;
  const records = [];
  let offset = 0;

  for (const conv of chosen) {
    conv.turns.forEach((turn, tIdx) => {
      const serializedLen = Math.max(1, turn.messages.reduce((s, m) => s + m.content.length, 0));
      const startOffset = offset;
      const endOffset = offset + serializedLen;
      offset = endOffset;
      const messages = turn.messages.map((m, mIdx) => ({
        messageId: `${conv.sessionId}-t${tIdx}-m${mIdx}`,
        role: m.role,
        kind: m.kind,
        content: m.content,
      }));
      records.push(createCorpusRecord({
        source: {
          platform: parsed.platform,
          sessionId: String(conv.sessionId),
          turnId: `t-${tIdx}`,
          originalFile: parsed.sourcePath || 'web-import://pasted',
          sourceFileHash: parsed.sourceFileHash,
          startOffset,
          endOffset,
          offsetKind: 'file',
        },
        project: {
          key: cleanProjId || 'unassigned',
          name: projectName || cleanProjId || '网页导入',
          path: null,
          confidence: cleanProjId ? 'high' : 'unassigned',
        },
        time: {
          startedAt: turn.startedAt,
          completedAt: turn.completedAt,
        },
        turnKind: turn.turnKind,
        messages,
        diagnostics: [`web_import:${parsed.detectedFormat}`, ...(conv.title ? [`title:${conv.title.slice(0, 80)}`] : [])],
        now,
      }));
    });
  }
  return { records, sessionsImported: chosen.length };
}
