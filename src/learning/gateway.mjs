import crypto from 'node:crypto';
import { estimateTokens, sha256Canonical } from '../core/constants.mjs';
import {
  assertProfileDataAccess,
  classifyLocalPrivacyFloor,
  computeDataAccessHash,
  normalizeProfileDataAccess,
} from '../core/data-access.mjs';
import { loadPolicy } from '../core/policy.mjs';
import { appendRecoveryJournal } from '../storage/recovery.mjs';
import { classifyTransportFailure, computeCostMicros, defaultHttpTransport, ProviderError, resolveStageModelConfig } from './providers.mjs';

export const ATTEMPT_STATES = Object.freeze([
  'created_not_sent',
  'provider_confirmed_unexecuted',
  'dispatched_unconfirmed',
  'response_persisted',
  'settled_uncommitted',
  'committed',
]);

function extractMessageTexts(messages = []) {
  const texts = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string' && m.content) {
      texts.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string' && part) texts.push(part);
        else if (part && typeof part.text === 'string' && part.text) texts.push(part.text);
      }
    }
    if (typeof m.reasoning_content === 'string' && m.reasoning_content) {
      texts.push(m.reasoning_content);
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (typeof tc?.function?.arguments === 'string' && tc.function.arguments) {
          texts.push(tc.function.arguments);
        }
      }
    }
  }
  return texts;
}

function enforceOutboundDataAccess({
  root = null,
  host = null,
  runtimeDir = null,
  profile,
  messages = [],
  dataAccessMaterials = null,
  policy = null,
  recipient = 'external_profile',
} = {}) {
  let effPolicy = policy;
  if (!effPolicy && root) {
    try {
      effPolicy = loadPolicy(root, { host, runtimeDir });
    } catch {
      effPolicy = null;
    }
  }
  const norm = normalizeProfileDataAccess(profile);

  // 1. Always enforce declared caller-supplied material privacy floors
  if (dataAccessMaterials !== null) {
    assertProfileDataAccess(profile, dataAccessMaterials, { recipient, policy: effPolicy });
  }

  // 2. Wire-level defense-in-depth across ALL outbound messages (user prompts, tool results, PEC summaries, retries)
  const msgTexts = extractMessageTexts(messages);
  if (dataAccessMaterials === null && norm.explicit && msgTexts.length > 0) {
    // Fail-closed: caller omitted dataAccessMaterials for a restricted profile!
    const fallbackMats = msgTexts.map((text, idx) => ({
      id: `msg:${idx}`,
      text,
      privacy: null, // falls back to policy.privacy.defaultCorpusPrivacy (default 'private')
    }));
    assertProfileDataAccess(profile, fallbackMats, { recipient, policy: effPolicy });
  } else if (msgTexts.length > 0 && !norm.allowSensitive) {
    // Even when dataAccessMaterials is supplied, scan EVERY wire-level message for sensitive/secret patterns!
    const sensMats = msgTexts.map((text, idx) => ({
      id: `wire-msg:${idx}`,
      privacyFloor: classifyLocalPrivacyFloor({ text, privacy: 'framework', policy: effPolicy }),
    }));
    const hasSens = sensMats.some((m) => m.privacyFloor.isSensitive);
    if (hasSens) {
      assertProfileDataAccess(profile, sensMats.filter((m) => m.privacyFloor.isSensitive), { recipient, policy: effPolicy });
    }
  }
}

// Deterministic 6-State Paid Request Gateway + Persistent EMA Token Calibrator (Spec §2.3)
export class ModelGateway {
  constructor({ root, stateDb, transport = null, credentialReader = null, host, runtimeDir } = {}) {
    this.root = root;
    this.db = stateDb;
    this.transport = transport ?? defaultHttpTransport;
    this.credentialReader = credentialReader;
    this.host = host;
    this.runtimeDir = runtimeDir;
  }

  getCalibratorRatio(provider, model, outputMode = 'json') {
    const key = `${provider}:${model}:${outputMode}`;
    const row = this.db.prepare('SELECT ema_ratio FROM token_calibrators WHERE calibrator_key = ?').get(key);
    return row ? Number(row.ema_ratio) : 1.0;
  }

  updateCalibrator(provider, model, outputMode, estimatedTokens, actualTokens, now = Date.now()) {
    if (!estimatedTokens || !actualTokens || estimatedTokens <= 0 || actualTokens <= 0) return;
    const key = `${provider}:${model}:${outputMode || 'json'}`;
    const observedRatio = Math.max(0.4, Math.min(2.5, actualTokens / estimatedTokens));
    const existing = this.db.prepare('SELECT ema_ratio, sample_count FROM token_calibrators WHERE calibrator_key = ?').get(key);
    const alpha = 0.2;
    const nextRatio = existing ? existing.ema_ratio * (1 - alpha) + observedRatio * alpha : observedRatio;
    const nextCount = (existing?.sample_count ?? 0) + 1;
    this.db.prepare(`
      INSERT INTO token_calibrators(calibrator_key, ema_ratio, sample_count, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(calibrator_key) DO UPDATE SET
        ema_ratio = excluded.ema_ratio,
        sample_count = excluded.sample_count,
        updated_at = excluded.updated_at
    `).run(key, nextRatio, nextCount, now);
  }

  // Compute budget usage INCLUDING frozen reserved_micros of dispatched_unconfirmed holds!
  getBudgetUsageMicros(budgetKey, sinceMs) {
    const row = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN lifecycle_state IN ('settled_uncommitted', 'committed') AND settled_micros IS NOT NULL THEN settled_micros ELSE 0 END), 0) AS settled,
        COALESCE(SUM(CASE WHEN lifecycle_state IN ('created_not_sent', 'dispatched_unconfirmed', 'response_persisted') OR (lifecycle_state = 'settled_uncommitted' AND settled_micros IS NULL) THEN reserved_micros ELSE 0 END), 0) AS frozen
      FROM usage_attempts
      WHERE budget_key = ? AND created_at >= ?
    `).get(budgetKey, sinceMs);
    return {
      settledMicros: Number(row?.settled ?? 0),
      frozenMicros: Number(row?.frozen ?? 0),
      totalMicros: Number(row?.settled ?? 0) + Number(row?.frozen ?? 0),
    };
  }

  checkBudgetGate(profile, budgetKey, reserveMicros, now = Date.now()) {
    const limits = profile.limits ?? {};
    if (limits.requestMicros != null && reserveMicros > limits.requestMicros) {
      throw new ProviderError('BUDGET_EXCEEDED', `单次预留 ${reserveMicros} micros 超过上限 ${limits.requestMicros}。`);
    }
    if (limits.dayMicros != null) {
      const dayStart = new Date(now).setUTCHours(0, 0, 0, 0);
      const used = this.getBudgetUsageMicros(budgetKey, dayStart);
      if (used.totalMicros + reserveMicros > limits.dayMicros) {
        throw new ProviderError('BUDGET_EXCEEDED', `当日预算不足（已用+冻结 ${used.totalMicros} + 预留 ${reserveMicros} > ${limits.dayMicros}）。`);
      }
    }
    if (limits.monthMicros != null) {
      const d = new Date(now);
      const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const used = this.getBudgetUsageMicros(budgetKey, monthStart);
      if (used.totalMicros + reserveMicros > limits.monthMicros) {
        throw new ProviderError('BUDGET_EXCEEDED', `当月预算不足（已用+冻结 ${used.totalMicros} + 预留 ${reserveMicros} > ${limits.monthMicros}）。`);
      }
    }
  }

  // Execute or deterministically recover a paid logical operation through the exact 6-state machine!
  async executeOperation({
    operationId = null,
    fingerprint,
    runId = null,
    taskId = null,
    batchId = null,
    origin = 'manual',
    stage = 'formal_learning',
    profile,
    messages,
    tools = null,
    toolChoice = null,
    maxOutputTokens = null,
    thinking = null,
    reasoningEffort = null,
    responseFormat = null,
    targetCount = 1,
    policyStageConfig = null,
    dataAccessMaterials = null,
    policy = null,
    recipient = 'external_profile',
    onCommitLocal = null, // async/sync callback to commit local snapshot / DB work after settlement
    now = Date.now(),
  }) {
    // v0.16 Pre-send data access check BEFORE creating usage_operations, reserving budget, or dispatching!
    enforceOutboundDataAccess({
      root: this.root,
      host: this.host,
      runtimeDir: this.runtimeDir,
      profile,
      messages,
      dataAccessMaterials,
      policy,
      recipient,
    });
    const accessHash = computeDataAccessHash(profile);
    const budgetKey = sha256Canonical([profile.id, profile.provider, profile.model]);
    const opId = operationId ?? `op-${now}-${crypto.randomBytes(6).toString('hex')}`;
    const stageConfig = resolveStageModelConfig(profile, stage, {
      policyStageConfig,
      targetCount,
      thinking,
      reasoningEffort,
      maxOutputTokens,
    });

    // 1. Check existing operation by operationId for deterministic crash recovery!
    let op = this.db.prepare('SELECT * FROM usage_operations WHERE operation_id = ?').get(opId);
    if (!op) {
      this.db.prepare(`
        INSERT INTO usage_operations (
          operation_id, fingerprint, run_id, task_id, batch_id, origin, stage, status, recoverable_response_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
      `).run(opId, fingerprint, runId, taskId, batchId, origin, stage, now, now);
      op = this.db.prepare('SELECT * FROM usage_operations WHERE operation_id = ?').get(opId);
    }

    const latestAttempt = this.db
      .prepare('SELECT * FROM usage_attempts WHERE operation_id = ? ORDER BY attempt_no DESC LIMIT 1')
      .get(opId);

    // State 6: committed -> idempotent skip! Zero external calls, zero billing!
    if (latestAttempt && latestAttempt.lifecycle_state === 'committed') {
      return {
        status: 'committed',
        idempotentSkip: true,
        operationId: opId,
        attemptId: latestAttempt.attempt_id,
        settledMicros: latestAttempt.settled_micros,
        externalCalls: 0,
      };
    }

    // State 5: settled_uncommitted -> zero external calls, zero double-billing! Replay ONLY local commit!
    if (latestAttempt && latestAttempt.lifecycle_state === 'settled_uncommitted') {
      const recoveredResponse = op.recoverable_response_json
        ? JSON.parse(op.recoverable_response_json)
        : latestAttempt.persisted_response_json
          ? JSON.parse(latestAttempt.persisted_response_json)
          : null;
      const commitSummary = onCommitLocal ? await onCommitLocal(recoveredResponse, { attemptId: latestAttempt.attempt_id, recovered: true }) : null;
      this._markCommitted(opId, latestAttempt.attempt_id, now);
      return {
        status: 'committed',
        recoveredFrom: 'settled_uncommitted',
        operationId: opId,
        attemptId: latestAttempt.attempt_id,
        settledMicros: latestAttempt.settled_micros,
        reservedMicros: latestAttempt.reserved_micros,
        finishReason: recoveredResponse?.finishReason ?? null,
        reasoningTokens: recoveredResponse?.usage?.reasoningTokens ?? null,
        effectiveConfig: stageConfig,
        response: recoveredResponse,
        commitSummary,
        externalCalls: 0,
      };
    }

    // State 4: response_persisted -> zero external calls! Parse, settle billing, then commit locally!
    if (latestAttempt && latestAttempt.lifecycle_state === 'response_persisted') {
      const persisted = JSON.parse(latestAttempt.persisted_response_json);
      const settledMicros = this._settleAttempt(opId, latestAttempt, profile, persisted, now);
      const commitSummary = onCommitLocal ? await onCommitLocal(persisted, { attemptId: latestAttempt.attempt_id, recovered: true }) : null;
      this._markCommitted(opId, latestAttempt.attempt_id, now);
      return {
        status: 'committed',
        recoveredFrom: 'response_persisted',
        operationId: opId,
        attemptId: latestAttempt.attempt_id,
        settledMicros,
        reservedMicros: latestAttempt.reserved_micros,
        finishReason: persisted?.finishReason ?? null,
        reasoningTokens: persisted?.usage?.reasoningTokens ?? null,
        effectiveConfig: stageConfig,
        response: persisted,
        commitSummary,
        externalCalls: 0,
      };
    }

    // State 3: dispatched_unconfirmed -> STRICTLY FORBID BLIND RESEND unless provider supports idempotency_key!
    if (latestAttempt && latestAttempt.lifecycle_state === 'dispatched_unconfirmed') {
      if (latestAttempt.retry_eligibility !== 'allow_idempotent_retry' || !latestAttempt.idempotency_key || !profile.supportsIdempotencyKey) {
        this.db.prepare("UPDATE usage_operations SET status = 'unconfirmed_hold', updated_at = ? WHERE operation_id = ?").run(now, opId);
        return {
          status: 'unconfirmed_hold',
          lifecycleState: 'dispatched_unconfirmed',
          retryEligibility: 'forbid_resend',
          operationId: opId,
          attemptId: latestAttempt.attempt_id,
          frozenMicros: latestAttempt.reserved_micros,
          externalCalls: 0,
          message: '外部付费请求处于 dispatched_unconfirmed，已冻结预算并禁止自动重发，请核对账单后处置。',
        };
      }
      // Idempotency-key supported provider: replay SAME attempt with SAME idempotency_key
      return this._dispatchAttempt({
        opId, attempt: latestAttempt, profile, messages, tools, toolChoice, stageConfig, responseFormat, dataAccessMaterials, policy, recipient, accessHash, onCommitLocal, now,
      });
    }

    // State 1 (created_not_sent -> reuse) OR State 2 (provider_confirmed_unexecuted -> new attempt_no if allowed) OR fresh!
    let attemptToRun = null;
    if (latestAttempt && latestAttempt.lifecycle_state === 'created_not_sent') {
      attemptToRun = latestAttempt;
    } else if (latestAttempt && latestAttempt.lifecycle_state === 'provider_confirmed_unexecuted' && latestAttempt.retry_eligibility !== 'allow_send') {
      return {
        status: 'failed',
        lifecycleState: 'provider_confirmed_unexecuted',
        operationId: opId,
        attemptId: latestAttempt.attempt_id,
        errorCode: latestAttempt.error_code,
        externalCalls: 0,
      };
    } else {
      const attemptNo = (latestAttempt?.attempt_no ?? 0) + 1;
      const attemptId = `${opId}-a${attemptNo}`;
      const rawInEst = estimateTokens(JSON.stringify(messages));
      const ratio = this.getCalibratorRatio(profile.provider, profile.model, profile.outputMode);
      const calibratedIn = Math.ceil(rawInEst * ratio);
      const outLimit = stageConfig.maxOutputTokens;
      const estCost = computeCostMicros(profile.price, { inputTokens: calibratedIn, outputTokens: outLimit, fromProvider: false });
      const reservedMicros = estCost.micros ?? 0;

      this.checkBudgetGate(profile, budgetKey, reservedMicros, now);

      const idempotencyKey = profile.supportsIdempotencyKey ? `ym-${opId}` : null;
      this.db.prepare(`
        INSERT INTO usage_attempts (
          attempt_id, operation_id, attempt_no, idempotency_key, budget_key,
          profile_id, provider, model, provider_request_id,
          lifecycle_state, retry_eligibility, price_snapshot_json, cost_source,
          input_tokens, cached_input_tokens, output_tokens,
          reserved_micros, settled_micros, persisted_response_json, http_status, error_code,
          created_at, dispatched_at, settled_at, committed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'created_not_sent', 'allow_send', ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL)
      `).run(
        attemptId, opId, attemptNo, idempotencyKey, budgetKey,
        profile.id, profile.provider, profile.model,
        JSON.stringify(profile.price ?? {}), estCost.costSource,
        calibratedIn, reservedMicros, now,
      );
      attemptToRun = this.db.prepare('SELECT * FROM usage_attempts WHERE attempt_id = ?').get(attemptId);
    }

    return this._dispatchAttempt({
      opId, attempt: attemptToRun, profile, messages, tools, toolChoice, stageConfig, responseFormat, dataAccessMaterials, policy, recipient, accessHash, onCommitLocal, now,
    });
  }

  async _dispatchAttempt({ opId, attempt, profile, messages, tools, toolChoice = null, stageConfig, responseFormat = null, dataAccessMaterials = null, policy = null, recipient = 'external_profile', accessHash = null, onCommitLocal, now }) {
    // Re-verify data access immediately before reading credentials & sending outbound request
    enforceOutboundDataAccess({
      root: this.root,
      host: this.host,
      runtimeDir: this.runtimeDir,
      profile,
      messages,
      dataAccessMaterials,
      policy,
      recipient,
    });
    let apiKey = null;
    if (this.credentialReader) {
      try {
        apiKey = await this.credentialReader(profile.credentialRef ?? profile.id);
      } catch (credErr) {
        this.db.prepare(`
          UPDATE usage_attempts
          SET lifecycle_state = 'provider_confirmed_unexecuted', retry_eligibility = 'done',
              settled_micros = 0, error_code = ?, settled_at = ?
          WHERE attempt_id = ?
        `).run(credErr?.code ?? 'CREDENTIAL_ERROR', Date.now(), attempt.attempt_id);
        throw credErr;
      }
    }
    let bytesWritten = false;

    let response;
    try {
      response = await this.transport({
        profile,
        apiKey,
        messages,
        tools,
        toolChoice,
        maxOutputTokens: stageConfig.maxOutputTokens,
        thinking: stageConfig.thinking,
        reasoningEffort: stageConfig.reasoningEffort,
        responseFormat,
        idempotencyKey: attempt.idempotency_key,
        timeoutMs: profile.timeoutMs ?? 120_000,
        onBeforeWrite: () => {
          // CRITICAL: Flush dispatched_unconfirmed to FULL-sync SQLite BEFORE socket write begins!
          bytesWritten = true;
          const retryElig = profile.supportsIdempotencyKey && attempt.idempotency_key ? 'allow_idempotent_retry' : 'forbid_resend';
          this.db.prepare(`
            UPDATE usage_attempts
            SET lifecycle_state = 'dispatched_unconfirmed', retry_eligibility = ?, dispatched_at = ?
            WHERE attempt_id = ?
          `).run(retryElig, Date.now(), attempt.attempt_id);
          appendRecoveryJournal(this.root, { type: 'attempt_dispatched', operationId: opId, attemptId: attempt.attempt_id }, { host: this.host, runtimeDir: this.runtimeDir });
        },
      });
    } catch (err) {
      const classified = classifyTransportFailure(err, {
        bytesWrittenToSocket: bytesWritten,
        supportsIdempotencyKey: Boolean(profile.supportsIdempotencyKey && attempt.idempotency_key),
      });
      const ts = Date.now();
      this.db.prepare(`
        UPDATE usage_attempts
        SET lifecycle_state = ?, retry_eligibility = ?, http_status = ?, error_code = ?,
            settled_micros = CASE WHEN ? = 'provider_confirmed_unexecuted' THEN 0 ELSE NULL END,
            settled_at = CASE WHEN ? = 'provider_confirmed_unexecuted' THEN ? ELSE NULL END
        WHERE attempt_id = ?
      `).run(
        classified.lifecycleState,
        classified.retryEligibility,
        classified.httpStatus,
        classified.errorCode,
        classified.lifecycleState,
        classified.lifecycleState,
        ts,
        attempt.attempt_id,
      );

      if (classified.lifecycleState === 'dispatched_unconfirmed') {
        this.db.prepare("UPDATE usage_operations SET status = 'unconfirmed_hold', updated_at = ? WHERE operation_id = ?").run(ts, opId);
        return {
          status: 'unconfirmed_hold',
          lifecycleState: 'dispatched_unconfirmed',
          retryEligibility: classified.retryEligibility,
          httpStatus: classified.httpStatus,
          errorCode: classified.errorCode,
          operationId: opId,
          attemptId: attempt.attempt_id,
          frozenMicros: attempt.reserved_micros,
          externalCalls: 1,
        };
      }

      // provider_confirmed_unexecuted
      const opStatus = classified.retryEligibility === 'allow_send' ? 'active' : 'failed';
      this.db.prepare('UPDATE usage_operations SET status = ?, updated_at = ? WHERE operation_id = ?').run(opStatus, ts, opId);
      return {
        status: opStatus === 'active' ? 'retry_wait' : 'failed',
        lifecycleState: 'provider_confirmed_unexecuted',
        retryEligibility: classified.retryEligibility,
        retryAfterMs: classified.retryAfterMs,
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        operationId: opId,
        attemptId: attempt.attempt_id,
        externalCalls: 1,
      };
    }

    // Post-transport states (4: response_persisted -> 5: settled_uncommitted -> 6: committed)
    // Strictly OUTSIDE transport catch so local crashes preserve exact recovery state!
    const respJson = JSON.stringify(response);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        UPDATE usage_attempts
        SET lifecycle_state = 'response_persisted', retry_eligibility = 'local_resume_only',
            provider_request_id = ?, http_status = ?, persisted_response_json = ?
        WHERE attempt_id = ?
      `).run(response.providerRequestId ?? null, response.httpStatus ?? 200, respJson, attempt.attempt_id);
      this.db.prepare('UPDATE usage_operations SET recoverable_response_json = ?, updated_at = ? WHERE operation_id = ?').run(
        respJson, Date.now(), opId,
      );
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }

    // State 5: Settle billing precisely & update EMA calibrator
    const updatedAttempt = this.db.prepare('SELECT * FROM usage_attempts WHERE attempt_id = ?').get(attempt.attempt_id);
    const settledMicros = this._settleAttempt(opId, updatedAttempt, profile, response, Date.now());

    // Run local commit callback (if caller crashes here, next recovery sees 'settled_uncommitted'!)
    const commitSummary = onCommitLocal ? await onCommitLocal(response, { attemptId: attempt.attempt_id, recovered: false }) : null;

    // State 6: Committed (clear persisted_response_json & recoverable_response_json)
    this._markCommitted(opId, attempt.attempt_id, Date.now());

    return {
      status: 'committed',
      lifecycleState: 'committed',
      operationId: opId,
      attemptId: attempt.attempt_id,
      reservedMicros: attempt.reserved_micros,
      settledMicros,
      finishReason: response.finishReason ?? null,
      reasoningTokens: response.usage?.reasoningTokens ?? null,
      effectiveConfig: stageConfig,
      response,
      commitSummary,
      externalCalls: 1,
    };
  }

  _settleAttempt(opId, attempt, profile, response, now) {
    const usage = response.usage ?? {};
    const cost = computeCostMicros(profile.price, usage);
    this.db.prepare(`
      UPDATE usage_attempts
      SET lifecycle_state = 'settled_uncommitted', retry_eligibility = 'local_resume_only',
          cost_source = ?, input_tokens = ?, cached_input_tokens = ?, output_tokens = ?,
          settled_micros = ?, settled_at = ?
      WHERE attempt_id = ?
    `).run(
      cost.costSource,
      usage.inputTokens ?? null,
      usage.cachedInputTokens ?? null,
      usage.outputTokens ?? null,
      cost.micros,
      now,
      attempt.attempt_id,
    );
    if (usage.inputTokens && attempt.input_tokens) {
      this.updateCalibrator(profile.provider, profile.model, profile.outputMode, attempt.input_tokens, usage.inputTokens, now);
    }
    appendRecoveryJournal(
      this.root,
      {
        type: 'attempt_settled',
        operationId: opId,
        attemptId: attempt.attempt_id,
        settledMicros: cost.micros,
        accessHash: computeDataAccessHash(profile),
        finishReason: response.finishReason ?? null,
        reasoningTokens: usage.reasoningTokens ?? null,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        model: response.model ?? profile.model,
        systemFingerprint: response.systemFingerprint ?? null,
      },
      { host: this.host, runtimeDir: this.runtimeDir },
    );
    return cost.micros;
  }

  _markCommitted(opId, attemptId, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        UPDATE usage_attempts
        SET lifecycle_state = 'committed', retry_eligibility = 'done',
            persisted_response_json = NULL, committed_at = ?
        WHERE attempt_id = ?
      `).run(now, attemptId);
      this.db.prepare(`
        UPDATE usage_operations
        SET status = 'completed', recoverable_response_json = NULL, updated_at = ?
        WHERE operation_id = ?
      `).run(now, opId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }
}
