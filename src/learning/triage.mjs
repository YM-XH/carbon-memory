// Rule-versioned triage v3 (v0.16 M3 §5.2, G12 #3)
// Explicit user directives & corrections ALWAYS bypass skip/cold_archive/customNoisePatterns.
// Zero private domain keywords hardcoded; short contextual phrases & tool/attachment records are NEVER dropped.

const TRIVIAL_ACK_RE = /^(?:ok|okay|yes|no|y|n|thanks|thank you|thx|好的|好|行|收到|谢谢|继续|可以|没问题|明白了|知道了|嗯|👌|👍)[.。!！~]*$/iu;
const HEARTBEAT_OR_PROBE_RE = /^(?:ping|pong|heartbeat|healthcheck|__ping__|status\s*check|\[\s*heartbeat\s*\])$/iu;
const CONTEXTUAL_SHORT_REPLY_RE = /^(?:ok|okay|yes|no|y|n|option\s*\d+|choose\s*\d+|use\s+[A-Za-z0-9_-]+|好的|好|行|可以|同意|收到|继续|没问题|明白了|知道了|嗯|不要了|这个不要了|选第[一二三四五六七八九十\d]+个?|第[一二三四五六七八九十\d]+个?|就按这个来|以后就按这个来|按第[一二三四五六七八九十\d]+个?|换第[一二三四五六七八九十\d]+个?|改用\s*[A-Za-z0-9_\u4e00-\u9fff-]{1,12}|停用这个|就这个|这个可以|👌|👍)[.。!！~]*$/iu;
const EXPLICIT_DIRECTIVE_OR_NEGATION_RE = /(?:不要再|别再用|撤销|作废|停用|项目停止|停止项目|停止|错了|不对|搞错了|推翻|更正|纠正|严禁|必须|不得|一律|以后(?:都|一律|不要|别|就按)|只适用|改用|stop using|revoke|never use|do not use|wrong|incorrect|must not)/iu;
const COLD_ARCHIVE_LOG_RE = /(?:HTTP\s*400|proxy\s*error|FAILED_PRECONDITION|User location is not supported|Command exited with code [1-9]|^\s*On branch |^\s*Changes not staged for commit|^\s*Untracked files:|^\s*[MAD?]{1,2}\s+\S+)/im;
const GUARDIAN_MIRROR_ONLY_RE = /^\s*(?:<system-reminder>|\[SYSTEM\s+(?:REMINDER|NOTICE|MESSAGE)\]|<\s*guardian[^>]*>|Tool approval (?:request|mirror)|The following is a <SYSTEM_MESSAGE>)/i;
const SUBSTANTIVE_SIGNAL_RE = /(?:\d+(?:\.\d+)?\s*(?:ms|s|GB|MB|%|倍|x)|\b(?:theorem|proof|lemma|claim|algorithm|complexity|benchmark|idea|brainstorm|experiment|decision)\b|公式|定理|证明|反例|边界|实测|实验|灵感|脑暴|立项|准则|原则|决定|结论)/iu;

function compileCustomNoisePatterns(patterns = []) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const out = [];
  for (const p of patterns) {
    if (p instanceof RegExp) out.push(p);
    else if (typeof p === 'string' && p.trim()) {
      try { out.push(new RegExp(p.trim(), 'im')); } catch {}
    }
  }
  return out;
}

export function triageCorpusRecord(record, { triageRuleVer = 3, hasPriorTurn = false, customNoisePatterns = [] } = {}) {
  const turnKind = record?.turnKind ?? 'dialogue';
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  const userTexts = messages
    .filter((m) => m.role === 'user' && m.kind === 'text')
    .map((m) => String(m.content ?? '').trim())
    .filter(Boolean);
  const combinedUser = userTexts.join('\n').trim();
  const hasAttachments = messages.some((m) => m.role === 'user' && m.kind === 'attachment');
  const hasToolResults = messages.some((m) => m.role === 'tool' && m.kind === 'tool_result' && String(m.content ?? '').trim().length > 0);

  // Legacy Triage v1/v2 compatibility strictly when caller explicitly requests triageRuleVer <= 2
  if (triageRuleVer <= 2) {
    if (!combinedUser) {
      return {
        decision: 'skip',
        reason: 'empty_user_text',
        triageRuleVer,
        canGenerateNegativeFeedback: false,
      };
    }
    if (TRIVIAL_ACK_RE.test(combinedUser)) {
      return {
        decision: 'skip',
        reason: 'trivial_ack',
        triageRuleVer,
        canGenerateNegativeFeedback: false,
      };
    }
    if (turnKind === 'user_abort') {
      const hasExplicitNegation = EXPLICIT_DIRECTIVE_OR_NEGATION_RE.test(combinedUser) && !/[?？]\s*$/.test(combinedUser);
      return {
        decision: 'context_only',
        reason: hasExplicitNegation ? 'user_abort_with_explicit_directive' : 'user_abort_context_archive',
        triageRuleVer,
        canGenerateNegativeFeedback: hasExplicitNegation,
        forbidAutoRule: !hasExplicitNegation,
      };
    }
    if (turnKind === 'user_correction') {
      return {
        decision: 'classify',
        priority: 'high',
        reason: 'unilateral_user_correction',
        triageRuleVer,
        canGenerateNegativeFeedback: true,
      };
    }
    if (EXPLICIT_DIRECTIVE_OR_NEGATION_RE.test(combinedUser)) {
      return {
        decision: 'classify',
        priority: 'high',
        reason: 'explicit_user_directive',
        triageRuleVer,
        canGenerateNegativeFeedback: true,
      };
    }
    if (combinedUser.length < 8) {
      return {
        decision: 'skip',
        reason: 'too_short',
        triageRuleVer,
        canGenerateNegativeFeedback: false,
      };
    }
    if (triageRuleVer >= 2) {
      const hasSubstantive = SUBSTANTIVE_SIGNAL_RE.test(combinedUser);
      if (COLD_ARCHIVE_LOG_RE.test(combinedUser) && !hasSubstantive) {
        return {
          decision: 'cold_archive',
          reason: 'cold_archive_rule_v2',
          triageRuleVer,
          canGenerateNegativeFeedback: false,
        };
      }
      if (combinedUser.length < 15 && !/\d/.test(combinedUser) && !hasSubstantive) {
        return {
          decision: 'cold_archive',
          reason: 'cold_archive_short_probe_v2',
          triageRuleVer,
          canGenerateNegativeFeedback: false,
        };
      }
    }
    return {
      decision: 'classify',
      priority: 'normal',
      reason: 'substantive_dialogue',
      triageRuleVer,
      canGenerateNegativeFeedback: false,
    };
  }

  // ===== Triage v3 (v0.16 M3 §5.2) =====
  // Only truly empty records (no user text, no attachments, no tool results, normal dialogue) skip directly.
  if (!combinedUser && !hasAttachments && !hasToolResults && turnKind === 'dialogue') {
    return {
      decision: 'skip',
      reason: 'empty_record',
      triageRuleVer,
      needsSessionContext: false,
      canGenerateNegativeFeedback: false,
    };
  }

  // Tool results or attachments with empty user text MUST be kept for classification!
  if (!combinedUser && (hasToolResults || hasAttachments)) {
    return {
      decision: 'classify',
      priority: 'normal',
      reason: 'tool_or_attachment_material',
      triageRuleVer,
      needsSessionContext: true,
      canGenerateNegativeFeedback: false,
    };
  }

  // Confirmed protocol heartbeat / probe only
  if (turnKind === 'dialogue' && !hasToolResults && !hasAttachments && HEARTBEAT_OR_PROBE_RE.test(combinedUser)) {
    return {
      decision: 'skip',
      reason: 'protocol_heartbeat',
      triageRuleVer,
      needsSessionContext: false,
      canGenerateNegativeFeedback: false,
    };
  }

  if (turnKind === 'user_abort') {
    const hasExplicitNegation = EXPLICIT_DIRECTIVE_OR_NEGATION_RE.test(combinedUser) && !/[?？]\s*$/.test(combinedUser);
    return {
      decision: 'context_only',
      reason: hasExplicitNegation ? 'user_abort_with_explicit_directive' : 'user_abort_context_archive',
      triageRuleVer,
      needsSessionContext: combinedUser.length <= 24 || CONTEXTUAL_SHORT_REPLY_RE.test(combinedUser),
      canGenerateNegativeFeedback: hasExplicitNegation,
      forbidAutoRule: !hasExplicitNegation,
    };
  }

  const isContextualShort = CONTEXTUAL_SHORT_REPLY_RE.test(combinedUser) || (hasPriorTurn && combinedUser.length <= 24);

  if (turnKind === 'user_correction') {
    return {
      decision: 'classify',
      priority: 'high',
      reason: 'unilateral_user_correction',
      triageRuleVer,
      needsSessionContext: isContextualShort,
      canGenerateNegativeFeedback: true,
    };
  }

  // Explicit directives always enter classification even if short or matching noise patterns
  if (EXPLICIT_DIRECTIVE_OR_NEGATION_RE.test(combinedUser) && !/[?？]\s*$/.test(combinedUser)) {
    return {
      decision: 'classify',
      priority: 'high',
      reason: 'explicit_user_directive',
      triageRuleVer,
      needsSessionContext: isContextualShort,
      canGenerateNegativeFeedback: true,
    };
  }

  // Short contextual replies ("可以", "选第二个", "不要了", "就按这个来") MUST enter classification with session context!
  if (CONTEXTUAL_SHORT_REPLY_RE.test(combinedUser)) {
    return {
      decision: 'classify',
      priority: 'normal',
      reason: 'contextual_short_reply',
      triageRuleVer,
      needsSessionContext: true,
      canGenerateNegativeFeedback: false,
    };
  }

  // Guardian / system-reminder mirror wrappers without explicit directives, attachments, or tool outputs
  if (
    turnKind === 'dialogue' &&
    !hasToolResults &&
    !hasAttachments &&
    GUARDIAN_MIRROR_ONLY_RE.test(combinedUser) &&
    !SUBSTANTIVE_SIGNAL_RE.test(combinedUser)
  ) {
    return {
      decision: 'cold_archive',
      reason: 'guardian_or_system_mirror_v3',
      triageRuleVer,
      needsSessionContext: false,
      canGenerateNegativeFeedback: false,
    };
  }

  // User-configured customNoisePatterns NEVER override explicit directives, corrections, evidence, or tool/attachment outputs
  const hasSubstantive = SUBSTANTIVE_SIGNAL_RE.test(combinedUser);
  const compiledNoise = compileCustomNoisePatterns(customNoisePatterns);
  if (compiledNoise.length > 0 && !hasSubstantive && !hasToolResults && !hasAttachments && turnKind === 'dialogue') {
    if (compiledNoise.some((re) => re.test(combinedUser))) {
      return {
        decision: 'cold_archive',
        reason: 'custom_noise_pattern_v3',
        triageRuleVer,
        needsSessionContext: false,
        canGenerateNegativeFeedback: false,
      };
    }
  }

  // Never drop short phrases or first-turn decisions by length alone!
  return {
    decision: 'classify',
    priority: 'normal',
    reason: 'substantive_dialogue',
    triageRuleVer,
    needsSessionContext: hasPriorTurn && combinedUser.length <= 24,
    canGenerateNegativeFeedback: false,
  };
}
