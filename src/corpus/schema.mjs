import { createHash } from 'node:crypto';

export const corpusSchema = 'ym-corpus-v1';
export const corpusPlatforms = Object.freeze(['codex', 'antigravity', 'chatgpt', 'claude', 'gemini_web', 'deepseek_web', 'web_import']);
export const TURN_KINDS = Object.freeze(['dialogue', 'user_correction', 'user_abort']);
export const PROJECT_CONFIDENCES = Object.freeze(['high', 'ambiguous', 'unassigned']);

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const hashObject = (value) => sha256(JSON.stringify(value));
export const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isIsoTimestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const knownKinds = {
  user: ['text', 'attachment'],
  assistant: ['text', 'tool_call'],
  tool: ['tool_result'],
};

export function corpusIdentity({ platform, sessionId, turnId }) {
  return hashObject([platform, sessionId, turnId]);
}

export function corpusHash({ source, project, time, messages, turnKind = 'dialogue' }) {
  // Hash only immutable v0.10.2-compatible project identity ({ path, name }), excluding volatile derived fields (confidence/key)
  const stableProject = { path: project?.path ?? null, name: project?.name ?? null };
  if (turnKind === 'dialogue') {
    return hashObject([corpusIdentity(source), stableProject, time, messages]);
  }
  return hashObject([corpusIdentity(source), stableProject, time, messages, turnKind]);
}

// Explicit user correction/revocation cue detection (strictly distinct from generic user_abort!)
const EXPLICIT_CORRECTION_RE = /(?:不要再|别再用|撤销|作废|停用|错了|不对|搞错了|反了|推翻|更正|纠正|以后(?:都|一律|不要|别)|只适用|不能用|stop using|revoke|wrong|incorrect|actually\b|do not use|never use)/iu;

export function classifyUnilateralUserTurnKind(text, { aborted = false } = {}) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (EXPLICIT_CORRECTION_RE.test(s) && !/[?？]\s*$/.test(s)) {
    return 'user_correction';
  }
  return aborted ? 'user_abort' : 'user_abort';
}

export function createCorpusRecord({
  source,
  project,
  time,
  messages,
  turnKind = 'dialogue',
  diagnostics = [],
  now = Date.now(),
}) {
  const normalizedProject = {
    name: project?.name ?? null,
    path: project?.path ?? null,
    ...(project?.confidence ? { confidence: project.confidence } : {}),
    ...(project?.key ? { key: project.key } : {}),
  };
  const record = {
    schema: corpusSchema,
    corpusId: corpusIdentity(source),
    turnKind,
    source,
    project: normalizedProject,
    time,
    status: 'completed',
    messages,
    diagnostics,
    contentHash: corpusHash({ source, project: normalizedProject, time, messages, turnKind }),
    importedAt: new Date(now).toISOString(),
  };
  validateCorpusRecord(record);
  return record;
}

export function validateCorpusRecord(record) {
  const { source, project, time, messages, diagnostics } = record ?? {};
  const turnKind = record?.turnKind ?? 'dialogue';
  const messageIds = new Set(messages?.map?.((m) => m?.messageId));

  const hasUserText = Array.isArray(messages) && messages.some((m) => m?.role === 'user' && m?.kind === 'text' && m.content.trim().length > 0);
  const hasAnyUser = Array.isArray(messages) && messages.some((m) => m?.role === 'user');
  const hasAssistantText = Array.isArray(messages) && messages.some((m) => m?.role === 'assistant' && m?.kind === 'text');
  const hasToolOrAttachment = Array.isArray(messages) && messages.some((m) =>
    (m?.role === 'tool' && m?.kind === 'tool_result' && String(m.content ?? '').trim().length > 0) ||
    (m?.role === 'user' && m?.kind === 'attachment'),
  );

  // v0.16 §5.2: Allow unilateral user corrections/aborts AND records with substantive tool results / attachments
  // even when user or assistant text is empty!
  const messagesValid = turnKind === 'dialogue'
    ? ((hasAnyUser && hasAssistantText) || hasToolOrAttachment)
    : (hasUserText || hasToolOrAttachment);

  if (
    record?.schema !== corpusSchema ||
    record.status !== 'completed' ||
    !TURN_KINDS.includes(turnKind) ||
    !isHash(record.corpusId) ||
    !source ||
    !corpusPlatforms.includes(source.platform) ||
    typeof source.sessionId !== 'string' || !source.sessionId ||
    typeof source.turnId !== 'string' || !source.turnId ||
    typeof source.originalFile !== 'string' || !source.originalFile ||
    !isHash(source.sourceFileHash) ||
    !Number.isSafeInteger(source.startOffset) || source.startOffset < 0 ||
    !Number.isSafeInteger(source.endOffset) || source.endOffset <= source.startOffset ||
    !['file', 'decompressed'].includes(source.offsetKind) ||
    record.corpusId !== corpusIdentity(source) ||
    !project ||
    (project.name !== null && typeof project.name !== 'string') ||
    (project.path !== null && typeof project.path !== 'string') ||
    !time ||
    !isIsoTimestamp(time.startedAt) ||
    !isIsoTimestamp(time.completedAt) ||
    Date.parse(time.startedAt) > Date.parse(time.completedAt) ||
    !messagesValid ||
    messageIds.size !== messages.length ||
    messages.some((m) =>
      typeof m?.messageId !== 'string' || !m.messageId ||
      !Object.hasOwn(knownKinds, m.role) || !knownKinds[m.role].includes(m.kind) ||
      typeof m.content !== 'string',
    ) ||
    !Array.isArray(diagnostics) ||
    diagnostics.some((d) => typeof d !== 'string') ||
    !isIsoTimestamp(record.importedAt)
  ) {
    throw new Error('Corpus 记录 Schema 或内容哈希无效。');
  }
  const expectedHash = corpusHash({ source, project, time, messages, turnKind });
  if (record.contentHash !== expectedHash) {
    // Allow legacy records created without turnKind or with raw project object in hash
    const legacyDialogueHash = corpusHash({ source, project, time, messages, turnKind: 'dialogue' });
    const rawProjectHash = turnKind === 'dialogue'
      ? hashObject([corpusIdentity(source), project, time, messages])
      : hashObject([corpusIdentity(source), project, time, messages, turnKind]);
    if (record.contentHash !== legacyDialogueHash && record.contentHash !== rawProjectHash) {
      throw new Error('Corpus 记录内容哈希校验失败。');
    }
  }
  return record;
}
