import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { classifyUnilateralUserTurnKind, createCorpusRecord, hashObject, sha256 } from '../schema.mjs';
import { jsonLines, maxRecordBytes } from '../lines.mjs';
import { isPublicOrTempPath, projectKeyFromPath } from '../projects.mjs';
import { normalizeCodexHome, resolvePlatformSource } from '../source-resolver.mjs';

const resolveCodexHome = (env = process.env) => resolvePlatformSource('codex', { env }).home;
const injectedCodex = (text) =>
  /^\s*(?:# AGENTS\.md instructions\b|<environment_context>|<external_codex_apps_open_page>|<subagent_notification>|<turn_aborted>|<permissions instructions>|The following is the Codex agent history\b|## Referenced ChatGPT conversation:\s*This is an untrusted)/i.test(text);

const contentText = (content) => {
  if (typeof content === 'string') return content;
  const blocks = Array.isArray(content) ? content : content?.parts ?? [];
  return blocks
    .map((b) => (typeof b === 'string' ? b : ['text', 'input_text', 'output_text'].includes(b?.type) ? (b.text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
};

function isCodexApprovalTurn(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const userTexts = messages.filter((m) => m.role === 'user' && m.kind === 'text').map((m) => m.content.trim());
  if (userTexts.length === 0) return false;
  return userTexts.every((t) => /^(?:approved|denied|yes|no|ok|y|n|继续|好的|行|通过|同意|拒绝)$/i.test(t) && t.length <= 12);
}

function codexMessage(item, { dropInjected = true } = {}) {
  if (item.type !== 'message' || !['user', 'assistant'].includes(item.role) ||
    item.channel === 'analysis' || item.phase === 'analysis') return null;
  const text = contentText(item.content);
  if (!text) return null;
  const injected = item.role === 'user' && injectedCodex(text);
  if (injected && dropInjected) return null;
  return { role: item.role, text, injected };
}

export function discoverCodex(codexHome = resolveCodexHome()) {
  const files = [];
  const inaccessible = [];
  codexHome = normalizeCodexHome(codexHome) || resolveCodexHome();
  try {
    if (!fs.statSync(codexHome).isDirectory()) {
      return { home: codexHome, files, inaccessible: [{ file: codexHome, code: 'NOT_DIRECTORY' }] };
    }
  } catch (error) {
    return { home: codexHome, files, inaccessible: [{ file: codexHome, code: error.code ?? 'DISCOVERY' }] };
  }
  function walk(folder, top = false) {
    let rows;
    try { rows = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (error) {
      if (!top || error.code !== 'ENOENT') inaccessible.push({ file: folder, code: error.code ?? 'DISCOVERY' });
      return;
    }
    for (const item of rows) {
      const full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && /\.jsonl(?:\.zst)?$/i.test(item.name)) files.push(full);
    }
  }
  for (const subdir of ['sessions', 'archived_sessions']) {
    const folder = path.join(codexHome, subdir);
    try {
      if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) {
        inaccessible.push({ file: folder, code: 'LINKED_DIRECTORY' });
      } else walk(folder, true);
    } catch (error) { inaccessible.push({ file: folder, code: error.code ?? 'DISCOVERY' }); }
  }
  return { home: codexHome, files: files.sort(), inaccessible };
}

const iso = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
const phases = new Set(['analysis', 'reasoning', 'hidden']);
const started = new Set(['task_started', 'turn_started']);
const ended = new Set(['task_complete', 'turn_complete']);
const aborted = new Set(['task_aborted', 'turn_aborted']);
const toolCalls = new Set(['function_call', 'custom_tool_call']);
const toolResults = new Set(['function_call_output', 'custom_tool_call_output']);

function userDocument(item) {
  const content = typeof item.content === 'string' ? [item.content] : Array.isArray(item.content) ? item.content : item.content?.parts ?? [];
  return content.flatMap((part) => {
    if (typeof part === 'string') return [{ kind: 'text', content: part }];
    if (['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string') return [{ kind: 'text', content: part.text }];
    if (['input_image', 'input_file', 'attachment', 'file'].includes(part?.type)) {
      const reference = part.path ?? part.file_path ?? part.file_id ?? part.filename ?? part.url ?? part.image_url;
      if (typeof reference === 'string') return [{ kind: 'attachment', content: reference.startsWith('data:') ? 'embedded:' + sha256(reference) : reference }];
    }
    return [];
  });
}

function visibleMessages(entry) {
  const item = entry.payload ?? {};
  if (phases.has(item.channel) || phases.has(item.phase) || item.visible_to_user === false) return [];
  if (entry.type === 'response_item') {
    if (item.type === 'message' && ['user', 'assistant'].includes(item.role)) {
      const parts = userDocument(item);
      if (!codexMessage(item) && (parts.some((p) => p.kind === 'text') || !parts.length)) return [];
      return parts.map((p, i) => ({ ...p, role: item.role, key: item.id ? item.id + ':' + i : null, mirror: false }));
    }
    if (item.visible_to_user === true || item.visibility === 'user' || item.channel === 'commentary') {
      if (toolCalls.has(item.type)) {
        return [{
          role: 'assistant', kind: 'tool_call',
          content: JSON.stringify({ name: item.name, arguments: item.arguments ?? item.input ?? '', callId: item.call_id }),
          key: item.id ?? item.call_id ?? null,
        }];
      }
      if (toolResults.has(item.type)) {
        return [{
          role: 'tool', kind: 'tool_result',
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? null),
          key: item.id ?? item.call_id ?? null,
        }];
      }
    }
  }
  if (entry.type === 'event_msg' && ['user_message', 'agent_message'].includes(item.type) && typeof item.message === 'string') {
    const role = item.type === 'user_message' ? 'user' : 'assistant';
    if (!codexMessage({ type: 'message', role, content: item.message })) return [];
    return [{ role, kind: 'text', content: item.message, key: null, mirror: true }];
  }
  return [];
}

function canonicalMessages(messages, turnId) {
  const textKey = (m) => hashObject([m.role, m.kind, m.content]);
  const canonical = new Set(messages.filter((m) => !m.mirror).map(textKey));
  const mirrored = new Set();
  const ids = new Set();
  const result = [];
  for (const m of messages) {
    const ck = textKey(m);
    if (m.mirror) {
      if (canonical.has(ck) || mirrored.has(ck)) continue;
      mirrored.add(ck);
    }
    const messageId = m.key ? hashObject([turnId, m.kind, m.key]) : hashObject([turnId, result.length, ck]);
    if (ids.has(messageId)) continue;
    ids.add(messageId);
    result.push({ messageId, role: m.role, kind: m.kind, content: m.content });
  }
  return result;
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

export async function scanCodexFile(file, { cursor, onTurn, now = Date.now() }) {
  const info = fs.statSync(file);
  const compressed = /\.zst$/i.test(file);
  const fingerprint = { bytes: info.size, modified: info.mtimeMs, created: info.birthtimeMs };
  if (cursor && Object.entries(fingerprint).every(([k, v]) => cursor[k] === v) && !cursor.partial) {
    return { cursor, unchanged: true, turns: 0 };
  }
  if (!info.size) return { cursor: { ...fingerprint, offset: 0, partial: true }, turns: 0 };

  let cachedSourceFileHash = null;
  const getSourceFileHash = async () => (cachedSourceFileHash ??= await fileHash(file, info.size));
  const resume = !compressed && cursor?.sessionId &&
    Math.trunc(cursor.created ?? -1) === Math.trunc(fingerprint.created) &&
    (info.size > cursor.bytes || Math.trunc(info.mtimeMs) === Math.trunc(cursor.modified ?? -1)) &&
    Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 &&
    cursor.offset < info.size && cursor.anchor === anchor(file, cursor.offset);
  const from = resume ? cursor.offset : 0;
  const input = fs.createReadStream(file, { start: from, end: info.size - 1 });
  const decompressor = compressed ? createZstdDecompress() : null;
  let endedStream;
  if (decompressor) endedStream = pipeline(input, decompressor).then(() => null, (err) => err);

  let session = resume ? { id: cursor.sessionId, cwd: cursor.project, internalApproval: Boolean(cursor.internalApproval) } : null;
  let active = null;
  let checkpoint = from;
  let turns = 0;
  let excluded = 0;
  let partial = false;
  let ordinal = -1;
  let historyEnd = 0;

  // Helper to emit a dialogue OR unilateral user_abort / user_correction turn (Fix #2 per Spec §4.1.1)
  const flushActiveTurn = async (endOffset, whenTime, { isAborted = false, isPreempted = false } = {}) => {
    if (!active) return;
    const messages = canonicalMessages(active.messages, active.id);
    if (session?.internalApproval || isCodexApprovalTurn(messages)) {
      excluded++;
      return;
    }
    const userTextMsgs = messages.filter((m) => m.role === 'user' && m.kind === 'text' && m.content.trim().length > 0);
    const hasAssistantText = messages.some((m) => m.role === 'assistant' && m.kind === 'text');

    let turnKind = null;
    if (!isAborted && !isPreempted && userTextMsgs.length > 0 && hasAssistantText) {
      turnKind = 'dialogue';
    } else if (userTextMsgs.length > 0) {
      // Unilateral user turn (aborted or preempted by new turn_id) with substantive user text!
      const combinedUser = userTextMsgs.map((m) => m.content).join('\n');
      turnKind = classifyUnilateralUserTurnKind(combinedUser, { aborted: isAborted || isPreempted });
    }

    if (!turnKind || !session) {
      excluded++;
      return;
    }

    const completedAt = whenTime ?? active.when ?? new Date(now).toISOString();
    const rawStarted = active.when ?? completedAt;
    const startedAt = Date.parse(rawStarted) > Date.parse(completedAt) ? completedAt : rawStarted;
    const safeEnd = Math.max(active.start + 1, endOffset);
    const source = {
      platform: 'codex',
      sessionId: session.id,
      turnId: active.id,
      originalFile: file,
      sourceFileHash: await getSourceFileHash(),
      startOffset: active.start,
      endOffset: safeEnd,
      offsetKind: compressed ? 'decompressed' : 'file',
    };
    const isPublic = isPublicOrTempPath(active.cwd);
    const project = {
      path: active.cwd && !isPublic ? active.cwd : null,
      name: active.cwd && !isPublic ? path.win32.basename(active.cwd.replaceAll('/', '\\')) : null,
      key: active.cwd && !isPublic ? projectKeyFromPath(active.cwd) : 'unassigned',
      confidence: active.cwd && !isPublic ? 'high' : 'unassigned',
    };
    const record = createCorpusRecord({
      source,
      project,
      time: { startedAt, completedAt },
      messages,
      turnKind,
      now,
    });
    await onTurn(record);
    turns++;
  };

  try {
    for await (const row of jsonLines(decompressor ?? input, { offset: from, partial: () => { partial = true; } })) {
      const entry = row.value;
      const item = entry?.payload ?? {};
      const event = entry?.type === 'event_msg' ? item.type : null;
      const when = iso(entry?.timestamp);
      ordinal++;

      if (!resume && ordinal === 0 && entry?.type === 'session_meta' && item.forked_from_id &&
        item.parent_thread_id === item.forked_from_id && Number.isSafeInteger(item.subagent_history_start_ordinal) &&
        item.subagent_history_start_ordinal > 1) {
        historyEnd = item.subagent_history_start_ordinal;
      }
      if (ordinal > 0 && ordinal < historyEnd) {
        if (ended.has(event)) excluded++;
        continue;
      }

      if (entry?.type === 'session_meta' && (item.id || item.session_id)) {
        const id = item.id ?? item.session_id;
        if (session && session.id !== id) {
          throw Object.assign(new Error('日志混入其他会话且缺少可识别的继承边界。'), { code: 'SESSION_METADATA', offset: row.start });
        }
        session = {
          id,
          cwd: typeof item.cwd === 'string' ? item.cwd : null,
          internalApproval: Boolean(
            item.source?.subagent === 'guardian' ||
            item.subagent_type === 'guardian' ||
            /guardian|approval[_-]?review/i.test(String(item.originator ?? item.source?.subagent ?? '')),
          ),
        };
      } else if (item.turn_id && (started.has(event) || entry?.type === 'turn_context')) {
        if (!active || active.id !== item.turn_id) {
          // Preempted previous turn -> flush unilateral user text before starting new turn! (Fix #2)
          if (active) {
            await flushActiveTurn(row.start, when, { isPreempted: true });
          }
          active = { id: item.turn_id, cwd: session?.cwd ?? null, when, start: row.start, messages: [], bytes: 0 };
        }
        if (typeof item.cwd === 'string') active.cwd = item.cwd;
      } else if (active && (ended.has(event) || aborted.has(event)) && item.turn_id === active.id) {
        await flushActiveTurn(row.end, when, { isAborted: aborted.has(event) });
        active = null;
      } else if (active) {
        for (const msg of visibleMessages(entry)) {
          active.bytes += Buffer.byteLength(JSON.stringify(msg));
          if (active.bytes > maxRecordBytes / 2) {
            throw Object.assign(new Error('单个完整工作轮超过归档安全读取上限。'), { code: 'TURN_TOO_LARGE' });
          }
          active.messages.push(msg);
        }
      }
      if (!active && ordinal >= historyEnd) checkpoint = row.end;
    }

    const failure = await endedStream;
    if (failure) throw failure;
    if (!session && !partial) throw Object.assign(new Error('日志缺少 Codex 会话元数据。'), { code: 'SESSION_METADATA' });
    const waitingForHistory = historyEnd > 0 && ordinal < historyEnd;
    if (waitingForHistory) checkpoint = 0;

    return {
      cursor: {
        ...fingerprint,
        sessionId: waitingForHistory ? null : session?.id ?? null,
        project: session?.cwd ?? null,
        internalApproval: Boolean(session?.internalApproval),
        offset: checkpoint,
        anchor: compressed ? null : anchor(file, checkpoint),
        partial: partial || active !== null || waitingForHistory,
      },
      turns,
      excluded,
    };
  } finally {
    input.destroy();
    decompressor?.destroy();
    await endedStream;
  }
}
