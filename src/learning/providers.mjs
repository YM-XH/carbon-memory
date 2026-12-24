import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { resolveLayout } from '../core/constants.mjs';
import { readJsonSafe, statSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';

const NATIVE_FETCH = globalThis.fetch;

export const PRE_EXECUTION_HTTP_CODES = new Set([400, 401, 402, 403, 404, 422, 429]);
export const AMBIGUOUS_HTTP_CODES = new Set([500, 502, 503, 504]);
export const PRE_WRITE_NET_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
]);
export const VALID_THINKING_MODES = new Set(['enabled', 'disabled']);
export const VALID_REASONING_EFFORTS = new Set(['none', 'low', 'high', 'max']);

// Per-stage optimal configuration matrix for v0.15 Four-Stage 8-Mode Pipeline
export const STAGE_MODEL_DEFAULTS = Object.freeze({
  classification: Object.freeze({ thinking: 'disabled', reasoningEffort: 'none', maxOutputTokens: 2048, batchSize: 10 }),
  prelearning: Object.freeze({ thinking: 'enabled', reasoningEffort: 'low', maxOutputTokens: 16384, multiTargetMaxOutputTokens: 24576, batchSize: 3 }),
  alias_backfill: Object.freeze({ thinking: 'disabled', reasoningEffort: 'none', maxOutputTokens: 4096, batchSize: 10 }),
  formal_learning: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, multiTargetMaxOutputTokens: 24576, batchSize: 2 }),
  feedback_learning: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, batchSize: 2 }),
  sovereign_synthesis: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, batchSize: 1 }),
  timeline_consolidation: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 4 }),
  knowledge_distillation: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 4 }),
  final_learning: Object.freeze({ thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 1 }),
  session_compaction: Object.freeze({ thinking: 'enabled', reasoningEffort: 'low', maxOutputTokens: 8192, batchSize: 1 }),
});

// Resolve effective stage parameters (call overrides > profile.stageOverrides > policy.learning.stageConfig > defaults)
export function resolveStageModelConfig(
  profile = {},
  stage = 'formal_learning',
  { policyStageConfig = null, targetCount = 1, thinking = null, reasoningEffort = null, maxOutputTokens = null } = {},
) {
  const base = STAGE_MODEL_DEFAULTS[stage] ?? STAGE_MODEL_DEFAULTS.formal_learning;
  const polStage = policyStageConfig?.[stage] ?? {};
  const profStage = profile?.stageOverrides?.[stage] ?? {};
  const isNoThinkStage = stage === 'classification' || stage === 'alias_backfill';

  let effThinking = thinking ?? profStage.thinking ?? polStage.thinking ?? null;
  if (!effThinking) {
    if (isNoThinkStage) {
      effThinking = base.thinking;
    } else if (profile?.thinking === 'disabled') {
      effThinking = 'disabled';
    } else {
      effThinking = base.thinking;
    }
  }

  let effEffort = reasoningEffort ?? profStage.reasoningEffort ?? polStage.reasoningEffort ?? null;
  if (!effEffort) {
    if (effThinking === 'disabled') {
      effEffort = 'none';
    } else if ((stage === 'formal_learning' || stage === 'feedback_learning') && VALID_REASONING_EFFORTS.has(profile?.reasoningEffort)) {
      effEffort = profile.reasoningEffort;
    } else {
      effEffort = base.reasoningEffort;
    }
  }

  if (effThinking === 'disabled' || effEffort === 'none') {
    effThinking = 'disabled';
    effEffort = 'none';
  } else {
    effThinking = 'enabled';
    if (!['low', 'high', 'max'].includes(effEffort)) effEffort = base.reasoningEffort === 'none' ? 'low' : base.reasoningEffort;
  }

  const stageDefaultOut = targetCount > 2 && base.multiTargetMaxOutputTokens
    ? base.multiTargetMaxOutputTokens
    : base.maxOutputTokens;
  const rawMaxOut = maxOutputTokens
    ?? (targetCount > 2 && profStage.multiTargetMaxOutputTokens ? profStage.multiTargetMaxOutputTokens : profStage.maxOutputTokens)
    ?? (targetCount > 2 && polStage.multiTargetMaxOutputTokens ? polStage.multiTargetMaxOutputTokens : polStage.maxOutputTokens)
    ?? stageDefaultOut;

  const profileCap = Number.isInteger(profile?.maxOutputTokens) && profile.maxOutputTokens > 0
    ? profile.maxOutputTokens
    : 64000;
  const effMaxOutputTokens = Math.max(256, Math.min(profileCap, Number(rawMaxOut) || profileCap));
  const batchSize = profStage.batchSize ?? polStage.batchSize ?? base.batchSize ?? 2;

  return {
    stage,
    thinking: effThinking,
    reasoningEffort: effEffort,
    maxOutputTokens: effMaxOutputTokens,
    profileMaxOutputTokens: profileCap,
    batchSize,
  };
}

export class ProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function loadProviderProfile(root, profileId, opts = {}) {
  const layout = resolveLayout(root, opts);
  const p = path.join(layout.providersDir, `${profileId}.json`);
  return readJsonSafe(p, null);
}

export function saveProviderProfile(root, profile, opts = {}) {
  const layout = resolveLayout(root, opts);
  const p = path.join(layout.providersDir, `${profile.id}.json`);
  writeJsonAtomic(p, profile);
  return p;
}

export function listProviderProfiles(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.providersDir)?.isDirectory()) return [];
  return fs
    .readdirSync(layout.providersDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => readJsonSafe(path.join(layout.providersDir, f), null))
    .filter(Boolean);
}

export function computeCostMicros(price, usage) {
  if (!price || typeof price !== 'object') {
    return { micros: null, costSource: 'unknown_price' };
  }
  const inRate = Number(price.inputPerMillion);
  const outRate = Number(price.outputPerMillion);
  if (!Number.isFinite(inRate) || !Number.isFinite(outRate)) {
    return { micros: null, costSource: 'unknown_price' };
  }
  const cachedRate = price.cachedInputPerMillion != null && Number.isFinite(Number(price.cachedInputPerMillion))
    ? Number(price.cachedInputPerMillion)
    : inRate;

  const totalIn = Number(usage?.inputTokens ?? usage?.prompt_tokens ?? 0);
  const rawCached = usage?.cachedInputTokens ?? usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0;
  const cachedIn = Math.min(totalIn, Number(rawCached) || 0);
  const uncachedIn = Math.max(0, totalIn - cachedIn);
  const outTok = Number(usage?.outputTokens ?? usage?.completion_tokens ?? 0);

  // Micro-dollars = USD * 1,000,000; rate is USD per 1,000,000 tokens -> micros = tokens * rate!
  const micros = Math.ceil(uncachedIn * inRate + cachedIn * cachedRate + outTok * outRate);
  return {
    micros,
    costSource: usage?.fromProvider ? 'provider_usage' : 'calibrated_estimate',
  };
}

// Strict HTTP RFC failure classification (Spec §2.3):
// NEVER classify HTTP 500/502/503/504 or post-write timeout/reset as provider_confirmed_unexecuted!
export function classifyTransportFailure(error, { bytesWrittenToSocket = true, supportsIdempotencyKey = false } = {}) {
  const httpStatus = Number.isInteger(error?.httpStatus) ? error.httpStatus : null;
  const errCode = error?.code ?? error?.cause?.code ?? null;
  const zeroBillConfirmed = error?.executed === false || error?.headers?.['x-billing-executed'] === 'false';

  // Case 1: Pre-write local / TCP refused / DNS error -> confirmed unexecuted
  if (!bytesWrittenToSocket || PRE_WRITE_NET_CODES.has(errCode)) {
    return {
      lifecycleState: 'provider_confirmed_unexecuted',
      retryEligibility: 'allow_send',
      httpStatus,
      errorCode: errCode || 'PRE_WRITE_NETWORK_ERROR',
      retryAfterMs: 2000,
    };
  }

  // Case 2: Explicit pre-execution HTTP rejection (400/401/402/403/404/422/429) or explicit zero-bill header
  if (zeroBillConfirmed || (httpStatus !== null && PRE_EXECUTION_HTTP_CODES.has(httpStatus))) {
    const isRateLimit = httpStatus === 429;
    const errorCode = isRateLimit
      ? 'HTTP_429_RATE_LIMIT'
      : httpStatus === 402
        ? 'HTTP_402_INSUFFICIENT_BALANCE'
        : `HTTP_${httpStatus ?? 'REJECTED'}`;
    return {
      lifecycleState: 'provider_confirmed_unexecuted',
      retryEligibility: isRateLimit ? 'allow_send' : 'done',
      httpStatus,
      errorCode,
      retryAfterMs: isRateLimit ? Math.max(1000, Number(error?.retryAfterMs) || 15_000) : null,
    };
  }

  // Case 3: HTTP 500/502/503/504 OR post-write timeout / connection reset / power cut -> dispatched_unconfirmed!
  return {
    lifecycleState: 'dispatched_unconfirmed',
    retryEligibility: supportsIdempotencyKey ? 'allow_idempotent_retry' : 'forbid_resend',
    httpStatus,
    errorCode: httpStatus && AMBIGUOUS_HTTP_CODES.has(httpStatus) ? `HTTP_${httpStatus}_UNCONFIRMED` : (errCode || 'DISPATCHED_UNCONFIRMED'),
    retryAfterMs: null,
  };
}

// Serialize outgoing messages cleanly while preserving DeepSeek same-turn `reasoning_content`
// and Gemini 3/4 OpenAI-compat `extra_content` / `thought_signature` on assistant tool-call turns
export function serializeProviderMessages(messages = [], provider = 'openai') {
  const preserveReasoning = provider === 'deepseek';
  const preserveGeminiSignatures = provider === 'gemini';
  return (messages ?? []).map((msg) => {
    const out = {
      role: msg.role,
      content: msg.content ?? '',
    };
    if (msg.role === 'assistant') {
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        out.tool_calls = preserveGeminiSignatures
          ? msg.tool_calls
          : msg.tool_calls.map((tc) => {
              if (!tc || typeof tc !== 'object' || !('extra_content' in tc)) return tc;
              const copy = { ...tc };
              delete copy.extra_content;
              return copy;
            });
      }
      const rc = typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : typeof msg.reasoningContent === 'string'
          ? msg.reasoningContent
          : null;
      if (preserveReasoning && rc !== null) {
        out.reasoning_content = rc;
      }
      if (preserveGeminiSignatures) {
        if (msg.extra_content && typeof msg.extra_content === 'object') {
          out.extra_content = msg.extra_content;
        } else if (typeof msg.thought_signature === 'string' && msg.thought_signature.length > 0) {
          out.extra_content = { google: { thought_signature: msg.thought_signature } };
        }
      }
    } else if (msg.role === 'tool') {
      out.tool_call_id = msg.tool_call_id;
      if (msg.name) out.name = msg.name;
      if (typeof out.content !== 'string') out.content = JSON.stringify(out.content);
    }
    return out;
  });
}

// Construct provider-adapted chat completions payload (DeepSeek-V4.1-Flash-1214 aware)
export function buildProviderRequestBody({
  profile,
  messages,
  tools = null,
  toolChoice = null,
  maxOutputTokens = null,
  thinking = null,
  reasoningEffort = null,
  responseFormat = null,
}) {
  const profileCap = Number.isInteger(profile?.maxOutputTokens) && profile.maxOutputTokens > 0
    ? profile.maxOutputTokens
    : 16384;
  const effectiveMaxTokens = maxOutputTokens != null
    ? Math.max(256, Math.min(profileCap, Number(maxOutputTokens)))
    : profileCap;

  const body = {
    model: profile.model,
    messages: serializeProviderMessages(messages, profile.provider),
    max_tokens: effectiveMaxTokens,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    if (toolChoice) {
      body.tool_choice = toolChoice;
    }
  } else if (responseFormat === 'json_object' || (responseFormat !== 'text' && profile.outputMode === 'json')) {
    body.response_format = { type: 'json_object' };
  }

  if (profile.provider === 'deepseek') {
    let effThinking = VALID_THINKING_MODES.has(thinking)
      ? thinking
      : reasoningEffort === 'none'
        ? 'disabled'
        : VALID_THINKING_MODES.has(profile.thinking)
          ? profile.thinking
          : null;

    if (reasoningEffort === 'none') {
      effThinking = 'disabled';
    }

    if (effThinking === 'disabled') {
      // Explicitly disable thinking so DeepSeek-V4.1-Flash-1214 does NOT default to effort=high!
      body.thinking = { type: 'disabled' };
    } else if (effThinking === 'enabled') {
      body.thinking = { type: 'enabled' };
      const effEffort = ['low', 'high', 'max'].includes(reasoningEffort)
        ? reasoningEffort
        : ['low', 'high', 'max'].includes(profile.reasoningEffort)
          ? profile.reasoningEffort
          : null;
      if (effEffort) {
        body.reasoning_effort = effEffort;
      }
    } else if (['low', 'high', 'max'].includes(reasoningEffort)) {
      body.reasoning_effort = reasoningEffort;
    }
  } else if (profile.provider === 'gemini') {
    const VALID_GEMINI_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
    const eff = VALID_GEMINI_EFFORTS.has(reasoningEffort)
      ? reasoningEffort
      : VALID_GEMINI_EFFORTS.has(profile.reasoningEffort)
        ? profile.reasoningEffort
        : null;
    if (eff) {
      body.reasoning_effort = eff;
    }
  }

  return body;
}

// Determine whether an HTTP/HTTPS proxy from env applies to `targetUrl` (respects NO_PROXY & Node 24 native flag)
export function resolveEnvProxyForUrl(targetUrl, env = process.env) {
  if (env.NODE_USE_ENV_PROXY === '1') return null; // Native undici already handles env proxy
  let parsed;
  try { parsed = new URL(targetUrl); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  const noProxy = String(env.NO_PROXY ?? env.no_proxy ?? '').trim();
  if (noProxy) {
    for (const rawRule of noProxy.split(',')) {
      const rule = rawRule.trim().toLowerCase();
      if (!rule) continue;
      if (rule === '*') return null;
      const cleanRule = rule.replace(/^\./, '').split(':')[0];
      if (host === cleanRule || host.endsWith(`.${cleanRule}`)) return null;
    }
  }
  const rawProxy = parsed.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || '');
  const trimmed = String(rawProxy).trim();
  if (!trimmed) return null;
  try {
    return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
}

// Pure Node stdlib HTTP/HTTPS POST over an HTTP proxy (CONNECT tunnel for https:, forward for http:)
function postJsonViaHttpProxy({ targetUrl, proxyUrl, headers, payload, timeoutMs, onBeforeWrite }) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const isHttps = target.protocol === 'https:';
    const targetPort = Number(target.port || (isHttps ? 443 : 80));
    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));
    const proxyAuth = proxyUrl.username || proxyUrl.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
      : null;

    let settled = false;
    let activeReq = null;
    let activeSocket = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { activeReq?.destroy(); } catch {}
        try { activeSocket?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('Request timeout'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    const payloadBuf = Buffer.from(payload, 'utf8');
    const reqHeaders = {
      ...headers,
      'Content-Length': String(payloadBuf.length),
    };

    const proxyMod = proxyUrl.protocol === 'https:' ? https : http;

    if (!isHttps) {
      const proxyHeaders = { ...reqHeaders, Host: target.host };
      if (proxyAuth) proxyHeaders['Proxy-Authorization'] = proxyAuth;
      const req = proxyMod.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method: 'POST',
        path: target.href,
        headers: proxyHeaders,
      }, (res) => {
        const chunks = [];
        res.on('error', (err) => finish(err));
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => finish(null, {
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: res.headers ?? {},
          text: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      activeReq = req;
      req.on('error', (err) => finish(err));
      onBeforeWrite?.();
      req.write(payloadBuf);
      req.end();
      return;
    }

    const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    const connectReq = proxyMod.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    activeReq = connectReq;
    connectReq.on('error', (err) => finish(err));
    connectReq.on('connect', (connectRes, socket) => {
      activeSocket = socket;
      if (connectRes.statusCode !== 200) {
        finish(Object.assign(new Error(`Proxy CONNECT failed with status ${connectRes.statusCode}`), { code: 'ECONNREFUSED' }));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      activeSocket = tlsSocket;
      tlsSocket.on('error', (err) => finish(err));
      // Wait for TLS handshake completion BEFORE firing onBeforeWrite so pre-TLS errors stay provider_confirmed_unexecuted!
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        const req = https.request({
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          headers: reqHeaders,
          createConnection: () => tlsSocket,
        }, (res) => {
          const chunks = [];
          res.on('error', (err) => finish(err));
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => finish(null, {
            status: res.statusCode ?? 0,
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            headers: res.headers ?? {},
            text: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        activeReq = req;
        req.on('error', (err) => finish(err));
        onBeforeWrite?.();
        req.write(payloadBuf);
        req.end();
      });
    });
    connectReq.end();
  });
}

// Default HTTP OpenAI-compatible transport (used ONLY in live production with real API key; tests inject deterministic mock transport)
export async function defaultHttpTransport({
  profile,
  apiKey,
  messages,
  tools = null,
  toolChoice = null,
  maxOutputTokens = null,
  thinking = null,
  reasoningEffort = null,
  responseFormat = null,
  idempotencyKey = null,
  timeoutMs = 120_000,
  onBeforeWrite,
}) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (idempotencyKey && profile.supportsIdempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const body = buildProviderRequestBody({
    profile,
    messages,
    tools,
    toolChoice,
    maxOutputTokens,
    thinking,
    reasoningEffort,
    responseFormat,
  });
  const payload = JSON.stringify(body);
  const fetchMocked = globalThis.fetch !== NATIVE_FETCH;
  const proxyUrl = fetchMocked ? null : resolveEnvProxyForUrl(profile.endpoint);

  let status;
  let ok;
  let respHeaders;
  let text;

  if (proxyUrl) {
    const proxied = await postJsonViaHttpProxy({
      targetUrl: profile.endpoint,
      proxyUrl,
      headers,
      payload,
      timeoutMs,
      onBeforeWrite,
    });
    status = proxied.status;
    ok = proxied.ok;
    respHeaders = proxied.headers;
    text = proxied.text;
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('Request timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    onBeforeWrite?.();
    try {
      const res = await fetch(profile.endpoint, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
      status = res.status;
      ok = res.ok;
      respHeaders = Object.fromEntries(res.headers.entries());
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  if (!ok) {
    const retryAfterSec = Number(respHeaders['retry-after']);
    throw Object.assign(new Error(`Provider HTTP ${status}: ${text.slice(0, 300)}`), {
      httpStatus: status,
      retryAfterMs: Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : null,
      headers: respHeaders,
    });
  }
  const json = JSON.parse(text);
  const firstChoice = json.choices?.[0] ?? {};
  const choice = firstChoice.message ?? {};
  const extraContent = choice.extra_content && typeof choice.extra_content === 'object' ? choice.extra_content : null;
  const thoughtSignature =
    typeof choice.thought_signature === 'string'
      ? choice.thought_signature
      : typeof extraContent?.google?.thought_signature === 'string'
        ? extraContent.google.thought_signature
        : null;
  return {
    providerRequestId: json.id ?? respHeaders['x-request-id'] ?? null,
    httpStatus: status,
    model: json.model ?? profile.model,
    systemFingerprint: json.system_fingerprint ?? null,
    finishReason: firstChoice.finish_reason ?? null,
    reasoningContent: typeof choice.reasoning_content === 'string' ? choice.reasoning_content : null,
    extraContent,
    thoughtSignature,
    raw: json,
    content: choice.content ?? '',
    toolCalls: Array.isArray(choice.tool_calls) ? choice.tool_calls : [],
    usage: (() => {
      const promptTok = json.usage?.prompt_tokens ?? 0;
      const rawCompTok = json.usage?.completion_tokens ?? 0;
      const totalTok = json.usage?.total_tokens ?? 0;
      const explicitReasoning = json.usage?.completion_tokens_details?.reasoning_tokens ?? null;
      // Gemini OpenAI-compat excludes thinking tokens from `completion_tokens` while including them in `total_tokens`
      // (and bills thinking tokens at the output rate). Reconcile so cost & telemetry reflect real upstream billing.
      const hiddenThinking = profile.provider === 'gemini' && totalTok > promptTok + rawCompTok
        ? totalTok - promptTok - rawCompTok
        : 0;
      const effectiveOutput = hiddenThinking > 0 ? rawCompTok + hiddenThinking : rawCompTok;
      const effectiveReasoning = explicitReasoning !== null
        ? explicitReasoning
        : hiddenThinking > 0
          ? hiddenThinking
          : null;
      return {
        inputTokens: promptTok,
        cachedInputTokens: json.usage?.prompt_tokens_details?.cached_tokens ?? json.usage?.prompt_cache_hit_tokens ?? 0,
        outputTokens: effectiveOutput,
        reasoningTokens: effectiveReasoning,
        fromProvider: Boolean(json.usage),
      };
    })(),
  };
}
