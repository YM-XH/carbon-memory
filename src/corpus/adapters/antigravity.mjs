import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { classifyUnilateralUserTurnKind, createCorpusRecord, hashObject, sha256 } from '../schema.mjs';
import { jsonLines, maxRecordBytes } from '../lines.mjs';
import { inferProjectFromPaths } from '../projects.mjs';
import { normalizeAntigravityHome, resolvePlatformSource } from '../source-resolver.mjs';

export function resolveAntigravityHome() {
  return resolvePlatformSource('antigravity').home;
}

export function discoverAntigravity(antigravityHome = resolveAntigravityHome()) {
  const home = normalizeAntigravityHome(antigravityHome) || resolveAntigravityHome();
  const brain = path.join(home, 'brain');
  const files = [];
  const inaccessible = [];
  const stat = (f) => {
    try { return fs.lstatSync(f, { throwIfNoEntry: false }); }
    catch (err) { inaccessible.push({ file: f, code: err.code ?? 'DISCOVERY' }); return null; }
  };
  if (!stat(home)?.isDirectory()) return { home, files, inaccessible: [{ file: home, code: 'NOT_DIRECTORY' }] };
  const brainInfo = stat(brain);
  if (!brainInfo || !brainInfo.isDirectory() || brainInfo.isSymbolicLink()) return { home, files, inaccessible };

  for (const item of fs.readdirSync(brain, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    const logs = path.join(brain, item.name, '.system_generated', 'logs');
    if (!stat(logs)?.isDirectory()) continue;
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = path.join(logs, name);
      if (stat(candidate)?.isFile()) {
        files.push(candidate);
        break;
      }
    }
  }
  return { home, files: files.sort(), inaccessible };
}

const iso = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

function extractUserRequest(raw) {
  if (typeof raw !== 'string') return '';
  const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(raw);
  return (match ? match[1] : raw).trim();
}

// Extract file paths mentioned in Antigravity tool calls / user metadata to infer project workspace root
const PATH_FIELD_NAMES = new Set(['Path', 'path', 'file_path', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'TargetFile', 'Cwd', 'cwd']);

function collectPathsFromEntry(entry, bucket) {
  if (!entry || typeof entry !== 'object') return;
  // Tool calls inside PLANNER_RESPONSE
  for (const tc of entry.tool_calls ?? []) {
    const args = typeof tc?.arguments === 'string'
      ? (() => { try { return JSON.parse(tc.arguments); } catch { return null; } })()
      : tc?.arguments;
    if (args && typeof args === 'object') {
      for (const [k, v] of Object.entries(args)) {
        if (PATH_FIELD_NAMES.has(k) && typeof v === 'string' && v.trim()) {
          bucket.add(v.trim());
        }
      }
    }
  }
  // Explicit path metadata on USER_INPUT or tool result
  for (const k of ['cwd', 'workspace', 'workspacePath', 'filePath']) {
    if (typeof entry[k] === 'string' && entry[k].trim()) bucket.add(entry[k].trim());
  }
}

function anchor(file, offset) {
  if (!offset) return sha256('');
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(offset, 512));
    if (fs.readSync(fd, bytes, 0, bytes.length, offset - bytes.length) !== bytes.length) return null;
    return sha256(bytes);
  } finally { fs.closeSync(fd); }
}

async function fileHash(file, size) {
  const hash = createHash('sha256');
  if (size) for await (const block of fs.createReadStream(file, { end: size - 1 })) hash.update(block);
  return hash.digest('hex');
}

function sessionIdFor(file) {
  const name = path.basename(path.resolve(path.dirname(file), '..', '..'));
  return name && name !== '.' && name !== '..' ? name : sha256(file);
}

export async function scanAntigravityFile(file, { cursor, onTurn, explicitRoots = null, now = Date.now() }) {
  const info = fs.statSync(file);
  const fingerprint = { bytes: info.size, modified: info.mtimeMs, created: info.birthtimeMs };
  if (cursor && Object.entries(fingerprint).every(([k, v]) => cursor[k] === v) && !cursor.partial) {
    return { cursor, unchanged: true, turns: 0 };
  }
  if (!info.size) return { cursor: { ...fingerprint, offset: 0, partial: true }, turns: 0 };

  const sessionId = sessionIdFor(file);
  let cachedSourceFileHash = null;
  const getSourceFileHash = async () => (cachedSourceFileHash ??= await fileHash(file, info.size));
  const resume = cursor?.sessionId === sessionId &&
    Math.trunc(cursor.created ?? -1) === Math.trunc(fingerprint.created) &&
    (info.size > cursor.bytes || Math.trunc(info.mtimeMs) === Math.trunc(cursor.modified ?? -1)) &&
    Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 &&
    cursor.offset < info.size && cursor.anchor === anchor(file, cursor.offset);
  const from = resume ? cursor.offset : 0;

  // Pre-scan touched file paths in this session so projectConfidence obeys Hard Constraint B (Spec §4.1.3)
  const sessionTouchedPaths = new Set();
  const preStream = fs.createReadStream(file, { start: 0, end: info.size - 1 });
  try {
    for await (const row of jsonLines(preStream)) {
      collectPathsFromEntry(row.value, sessionTouchedPaths);
    }
  } finally {
    preStream.destroy();
  }
  const sessionProject = inferProjectFromPaths([...sessionTouchedPaths], { explicitRoots });

  const input = fs.createReadStream(file, { start: from, end: info.size - 1 });
  let active = null;
  let checkpoint = from;
  let turns = 0;
  let excluded = 0;
  let partial = false;

  const emitTurn = async (turnObj, endOffset, whenTime, turnKind) => {
    const startedAt = turnObj.when ?? whenTime ?? new Date(now).toISOString();
    const rawCompleted = whenTime ?? turnObj.when ?? startedAt;
    const completedAt = Date.parse(rawCompleted) < Date.parse(startedAt) ? startedAt : rawCompleted;
    const safeEnd = Math.max(turnObj.start + 1, endOffset);
    const source = {
      platform: 'antigravity',
      sessionId,
      turnId: turnObj.id,
      originalFile: file,
      sourceFileHash: await getSourceFileHash(),
      startOffset: turnObj.start,
      endOffset: safeEnd,
      offsetKind: 'file',
    };
    const record = createCorpusRecord({
      source,
      project: {
        path: sessionProject.path,
        name: sessionProject.name,
        key: sessionProject.key,
        confidence: sessionProject.confidence,
      },
      time: { startedAt, completedAt },
      messages: turnObj.messages,
      turnKind,
      now,
    });
    await onTurn(record);
    turns++;
  };

  try {
    for await (const row of jsonLines(input, { offset: from, partial: () => { partial = true; } })) {
      const entry = row.value;
      const when = iso(entry?.created_at);
      if (entry?.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT' && entry.status === 'DONE') {
        // Fix #3 (Spec §4.1.1): Before starting a consecutive USER_INPUT, flush previous unanswered substantive user turn!
        if (active) {
          const prevUserText = active.messages.filter((m) => m.role === 'user' && m.kind === 'text').map((m) => m.content).join('\n').trim();
          const hasAssistant = active.messages.some((m) => m.role === 'assistant' && m.kind === 'text');
          if (prevUserText) {
            const tk = hasAssistant ? 'dialogue' : classifyUnilateralUserTurnKind(prevUserText, { aborted: true });
            if (tk) await emitTurn(active, row.start, when, tk);
            else excluded++;
          } else {
            excluded++;
          }
        }
        active = null;
        const text = extractUserRequest(entry.content);
        if (!text) {
          excluded++;
        } else {
          if (entry.step_index == null && !when) {
            throw Object.assign(new Error('Antigravity 用户轮缺少稳定标识和时间。'), { code: 'SESSION_METADATA' });
          }
          const turnId = entry.step_index == null ? 'event-' + hashObject([when, text]) : 'step-' + entry.step_index;
          const msg = { messageId: hashObject([turnId, 'user']), role: 'user', kind: 'text', content: text };
          const bytes = Buffer.byteLength(JSON.stringify(msg));
          if (bytes > maxRecordBytes / 2) throw Object.assign(new Error('单个完整工作轮超过安全上限。'), { code: 'TURN_TOO_LARGE' });
          active = { id: turnId, when, start: row.start, messages: [msg], bytes };
        }
      } else if (active && entry?.type === 'PLANNER_RESPONSE') {
        if (entry.status === 'ERROR') {
          // Even on planner error, preserve substantive user turn as user_abort/user_correction
          const prevUserText = active.messages.filter((m) => m.role === 'user' && m.kind === 'text').map((m) => m.content).join('\n').trim();
          const tk = classifyUnilateralUserTurnKind(prevUserText, { aborted: true });
          if (tk) await emitTurn(active, row.end, when, tk);
          else excluded++;
          active = null;
        } else if (entry.status === 'DONE') {
          if (typeof entry.content === 'string' && entry.content.trim()) {
            const msg = {
              messageId: hashObject([active.id, 'assistant', entry.step_index ?? 'x', active.messages.length]),
              role: 'assistant',
              kind: 'text',
              content: entry.content.trim(),
            };
            active.bytes += Buffer.byteLength(JSON.stringify(msg));
            if (active.bytes > maxRecordBytes / 2) throw Object.assign(new Error('单个完整工作轮超过安全上限。'), { code: 'TURN_TOO_LARGE' });
            active.messages.push(msg);
          }
          if ((!Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0) &&
            active.messages.some((m) => m.role === 'assistant' && m.kind === 'text')) {
            await emitTurn(active, row.end, when, 'dialogue');
            active = null;
          }
        }
      }
      if (!active) checkpoint = row.end;
    }

    return {
      cursor: {
        ...fingerprint,
        sessionId,
        project: sessionProject.path,
        projectConfidence: sessionProject.confidence,
        offset: checkpoint,
        anchor: anchor(file, checkpoint),
        partial: partial || active !== null,
      },
      turns,
      excluded,
      sessionProject,
    };
  } finally {
    input.destroy();
  }
}
