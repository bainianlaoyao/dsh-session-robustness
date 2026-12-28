import os from 'node:os';
import { readFile as fsReadFile, writeFile as fsWriteFile, rename as fsRename, mkdir as fsMkdir } from 'node:fs/promises';
import { dirname as fsDirname } from 'node:path';
import z from '@deepseek-ai/schemastery';

/**
 * dsh-session-robustness host half.
 *
 * Rides AFTER the shipped `@deepseek-ai/dsh-llm-retry` executor on the
 * request-recovery waterfall (`agent/request-error` on dsh <= 0.3,
 * `agent/request-finish` from dsh 0.4.0-rc.1). Official normal mode retries a
 * bounded set of codes (default maxRetries=5) then delegates; this plugin keeps
 * retrying every capturable network / transport failure until success,
 * user cancel, pause, or dispose: timeout, transport, rate-limit, 5xx,
 * empty response, dropped SSE (`STREAM_CLOSED`), malformed SSE
 * (`MALFORMED_RESPONSE`), unclassified stream (`STREAM`), adapter-native
 * stream-read failures (`stream_read_error` / `STREAM_READ_ERROR`), and
 * HTTP 408 / 409 / 425 / 429 / 499 / 5xx.
 *
 * Adapters do not always map transient upstream text onto that code set.
 * OpenAI Codex overloaded arrives as `PI_AI_ERROR` with
 * "Codex error: Our servers are currently overloaded. Please try again later."
 * Gateway wording such as `Upstream request failed` is the same shape.
 * Catch-all / unknown adapter codes still use a message heuristic.
 * Permanent failures (AUTH / QUOTA / abort / missing or invalid
 * credentials / context overflow / no adapter) are never retried.
 *
 * Recovery stays on the open-step loop boundary so each retry re-runs
 * the same step over the same durable history. `llm/stream` is wrapped
 * only to observe a failed openai-codex finish and drop the pi-ai
 * WebSocket continuation (`previous_response_id`); chunks are forwarded
 * unchanged and the stream is never retried from inside the wrap.
 */

const name = 'dsh-session-robustness';
const inject = ['webServer'];
const VERSION = '0.4.0';
const NS = 'session-robustness';
const API_PREFIX = '/session-robustness/api';

const DEFAULT_RETRYABLE = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'MALFORMED_RESPONSE',
  'STREAM',
  'STREAM_READ_ERROR',
  'STREAM_READ',
]);

/** Failures that waiting cannot fix. Extra codes still cannot override these. */
const NEVER_RETRY = Object.freeze([
  'AUTH',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'QUOTA',
  'CONTEXT_WINDOW_EXCEEDED',
  'NO_ADAPTER',
  'INVALID_CREDENTIAL_CODE',
  'INVALID_API_KEY',
  'ABORTED',
]);

/**
 * Network / transport codes retried even when the user trimmed
 * `retryableCodes`. HTTP 5xx and a few 4xx timeouts are matched by prefix.
 */
const NETWORK_CODES = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'MALFORMED_RESPONSE',
  'STREAM',
  'STREAM_READ_ERROR',
  'STREAM_READ',
]);

/** HTTP statuses that are load / timeout / disconnect, not a bad request. */
const NETWORK_HTTP_STATUSES = Object.freeze([408, 409, 425, 429, 499]);

/**
 * Catch-all adapter codes that mix transient and permanent. Official
 * llm-retry never retries these; we only do when the message looks like
 * a network / overload failure.
 */
const CATCHALL_CODES = Object.freeze([
  'PI_AI_ERROR',
  'UNKNOWN',
]);

/** Retry-button context-suppression modes (POST /retry one-shot resume). */
const RETRY_SUPPRESS_MODES = Object.freeze(['off', 'lean', 'full']);
/** 'lean': drop these sourced rows from the resumed step (real startup noise). */
const RETRY_FILTER_KINDS_LEAN = Object.freeze(['time-context', 'skill-catalog']);
/** 'full': 'lean' plus the per-attempt runtime-context snapshot row. */
const RETRY_FILTER_KINDS_FULL = Object.freeze(['time-context', 'skill-catalog', 'runtime-context']);

/** v0.4.0 notice visibility tiers (see Config.retryNoticeVisibility). */
const RETRY_NOTICE_VISIBILITIES = Object.freeze(['full', 'minimal', 'invisible']);

/** Codex / gateway / transport wording that waiting can recover. */
const TRANSIENT_MESSAGE = /overloaded|try again later|please try again|try your request again|you can retry|please retry|service.?unavailable|temporarily unavailable|server.?error|internal.?error|too many requests|upstream.?connect|upstream.?request|upstream.?fail|bad gateway|gateway.?timeout|stream[_ ]?read|read.?error|connection.?refused|reset before headers|stream ended|ended without|ended before|malformed SSE|no response body|websocket|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|premature close|other side closed|HTTP2 request did not get a response|fetch failed|network.?error|connection.?error|connection.?lost|connection.?reset|timed? out|timeout|terminated|ResourceExhausted|provider.?returned.?error/i;

/** Adapter-native codes that are stream / transport, not a DSH standard code. */
const NETWORK_CODE_RE = /stream[_ ]?read|stream[_ ]?closed|stream[_ ]?error|read[_ ]?error|sock[_ ]?hang|und_err|econnreset|enotfound|eai_again|upstream/i;

/** Wording that waiting cannot recover, even if mixed with "try again". */
const PERMANENT_MESSAGE = /insufficient_quota|out of budget|quota exceeded|GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|invalid.?api.?key|missing.?credential|unauthorized|forbidden|context.?length|maximum context|context window/i;

/**
 * Request-shape (protocol) wording the provider rejects deterministically: a
 * rebuilt history reproduces it, so retry and human release cannot fix it. The
 * gateway's masked `422: ...` status prefix counts here even when its body
 * carries retry-please text (`请稍后重试`).
 */
const PROTOCOL_MESSAGE = /^\s*422(?![0-9])|tool_use ids? were found without|without\s+tool_result|tool_result blocks?\b|each\s+tool_use\b|unexpected\s+tool_use_id|tool_use_id\s+(?:was\s+)?not\s+found|invalid_request_error|messages?\s*[.\[]\s*\d+/i;

/** HTTP status whose body the server rejected on validation; retry rebuilds the
 *  same rejected body (422 Unprocessable Entity). Distinct from 429/5xx. */
const PROTOCOL_HTTP_STATUSES = Object.freeze([422]);

/** Provider wording quotes identifiers (`tool_use`, `tool_result`); strip the
 *  quoting characters so the phrase patterns above match contiguously.
 *  @param {string} text
 *  @returns {string} */
function unquoteMessage(text) {
  return text.replace(/[`"']/g, '');
}

/** @param {string} text @returns {boolean} request-shape rejection wording */
function testProtocolMessage(text) {
  return PROTOCOL_MESSAGE.test(unquoteMessage(text));
}

const MAX_TIMER_DELAY_MS = 2147483647;

const ConfigSchema = z.object({
  enabled: z.boolean().default(true).volatile(),
  paused: z.boolean().default(false).volatile(),
  retryableCodes: z.array(z.string()).default([...DEFAULT_RETRYABLE]).volatile(),
  extraRetryableCodes: z.array(z.string()).default([]).volatile(),
  // Deliberately NOT volatile: backoff tuning stays memory-only (see
  // VOLATILE_KEYS). Marking these volatile would change 0.1.0-0.1.7 semantics.
  initialDelayMs: z.number().default(1000),
  maxDelayMs: z.number().default(30_000),
  jitterRatio: z.number().default(0.2),
  /** 0 = unbounded (keep retrying until success / cancel / pause). */
  maxRetries: z.number().step(1).min(0).default(0),
  /** Retry-button resume suppression: 'off'=keep all injected rows;
   * 'lean'=drop time-context/skill-catalog; 'full'=also drop runtime-context
   * and suppress runtime context for the whole resumed turn.
   * 'agent-instructions' is NEVER filtered. The wake notice row itself is
   * never filtered either — it is the turn's input. */
  retrySuppressContext: z.union([z.const('off'), z.const('lean'), z.const('full')]).default('lean').volatile(),
  // v0.3.0 manual approval (人工放行, 同轮重试): when on, a failure the auto
  // path would give up on (not auto-retryable, or auto budget exhausted)
  // suspends the turn and shows a held bar — the user releases it (retry /
  // cancel). NEVER_RETRY codes never hold. Default off = byte-equivalent to
  // v0.2.0 (the hold branch never runs).
  manualApproval: z.boolean().default(false).volatile(),
  /** 0 = no timeout (heldWithoutTimeout:true in /status); otherwise ms. */
  holdTimeoutMs: z.number().min(0).default(180_000).volatile(),
  /** Per-turn cap on human retry releases; 0 = never hold (auto path only). */
  maxManualApprovals: z.number().step(1).min(0).default(1).volatile(),
  /* v0.4.0 notice visibility — how much of the wake-notice text reaches the
   * model. 'full' = the whole continue instruction (v0.2.0-0.3.x behavior).
   * 'minimal' = one short placeholder sentence: still model-visible (every
   * route accepts it) but a fraction of the tokens. 'invisible' = empty
   * content: ONLY safe on a provider whose serializer drops empty user rows
   * (the DeepSeek Messages adapter, serialize.ts:123) — pi-ai/OpenAI/Anthropic
   * reject empty content, and a durable empty user/message row would 400 on
   * EVERY later request after a model switch. So 'invisible' applies only when
   * the agent's current provider is listed in retryNoticeInvisibleProviders;
   * otherwise it degrades to 'minimal' at arm time. The UI label comes from
   * source.summary either way, so the notice row stays readable in the chat. */
  retryNoticeVisibility: z.union([z.const('full'), z.const('minimal'), z.const('invisible')]).default('full').volatile(),
  /** Provider ids whose adapter drops empty user rows; gate for 'invisible'.
   * Explicit > implicit: empty (default) = 'invisible' never takes effect. */
  retryNoticeInvisibleProviders: z.array(z.string()).default([]).volatile(),
});

/** Subset of the config the settings service can address. The settings UI
 * edits only `.volatile()` fields (volatileForm/isVolatilePath,
 * deepseek-harness/packages/settings/settings/src/schema.ts:37/:74); persisting
 * any other field is rejected server-side ("not volatile"). The four backoff
 * fields are kept out of this set on purpose: memory-only, as in 0.1.0-0.1.7. */
const VOLATILE_KEYS = Object.freeze(['enabled', 'paused', 'retryableCodes', 'extraRetryableCodes', 'retrySuppressContext', 'manualApproval', 'holdTimeoutMs', 'maxManualApprovals', 'retryNoticeVisibility', 'retryNoticeInvisibleProviders']);

const Config = ConfigSchema;

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeCodes(list, fallback) {
  if (!Array.isArray(list) || list.length === 0) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const code = String(item || '').trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out.length > 0 ? out : [...fallback];
}

/** Like normalizeCodes but an empty / missing list stays empty (no fallback):
 *  retryNoticeInvisibleProviders must allow "no providers" so 'invisible'
 *  never silently matches a provider.
 *  @param {unknown} list @returns {string[]} */
function normalizeStringList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const v = item.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function resolveConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const retryableCodes = normalizeCodes(src.retryableCodes, DEFAULT_RETRYABLE);
  const extraRetryableCodes = normalizeCodes(src.extraRetryableCodes, []);
  const initialDelayMs = clampNumber(src.initialDelayMs, 1000, 1, MAX_TIMER_DELAY_MS);
  let maxDelayMs = clampNumber(src.maxDelayMs, 30_000, 1, MAX_TIMER_DELAY_MS);
  if (initialDelayMs > maxDelayMs) maxDelayMs = initialDelayMs;
  const jitterRatio = clampNumber(src.jitterRatio, 0.2, 0, 1);
  const maxRetries = Math.max(0, Math.trunc(clampNumber(src.maxRetries, 0, 0, Number.MAX_SAFE_INTEGER)));
  const retrySuppressContext = RETRY_SUPPRESS_MODES.includes(src.retrySuppressContext)
    ? src.retrySuppressContext
    : 'lean';
  const manualApproval = src.manualApproval === true;
  const holdTimeoutMs = Math.max(0, Math.trunc(clampNumber(src.holdTimeoutMs, 180_000, 0, MAX_TIMER_DELAY_MS)));
  const maxManualApprovals = Math.max(0, Math.trunc(clampNumber(src.maxManualApprovals, 1, 0, Number.MAX_SAFE_INTEGER)));
  const retryNoticeVisibility = RETRY_NOTICE_VISIBILITIES.includes(src.retryNoticeVisibility)
    ? src.retryNoticeVisibility
    : 'full';
  const retryNoticeInvisibleProviders = normalizeStringList(src.retryNoticeInvisibleProviders);
  return {
    enabled: src.enabled !== false,
    paused: src.paused === true,
    retryableCodes,
    extraRetryableCodes,
    initialDelayMs,
    maxDelayMs,
    jitterRatio,
    maxRetries,
    retrySuppressContext,
    manualApproval,
    holdTimeoutMs,
    maxManualApprovals,
    retryNoticeVisibility,
    retryNoticeInvisibleProviders,
  };
}

function eligibleCodes(config) {
  const set = new Set([...config.retryableCodes, ...config.extraRetryableCodes]);
  for (const code of NEVER_RETRY) set.delete(code);
  return set;
}

function localDelay(config, retry, random) {
  const exponent = Math.min(Math.max(retry, 1) - 1, 1024);
  const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs);
  const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random();
  return Math.min(exponential * jitter, config.maxDelayMs);
}

function computeDelay(config, retry, failure, random) {
  const after = failure && failure.providerRetryAfterMs;
  if (after !== undefined && Number.isFinite(after) && after > 0) {
    if (after > config.maxDelayMs) return localDelay(config, retry, random);
    return after;
  }
  return localDelay(config, retry, random);
}

function isRetryable(config, code) {
  if (!code || NEVER_RETRY.includes(code)) return false;
  return eligibleCodes(config).has(code);
}

function isTransientMessage(message) {
  const text = message == null ? '' : String(message);
  if (!text) return false;
  if (PERMANENT_MESSAGE.test(text)) return false;
  if (testProtocolMessage(text)) return false;
  return TRANSIENT_MESSAGE.test(text);
}

/**
 * Request-shape failure that neither waiting nor a same-turn release can fix:
 * structural provider wording, a leading 422 status in the message (the gateway
 * masks `tool_use ids were found without tool_result blocks` behind a
 * retry-please 422 body), or `failure.status === 422`.
 * @param {{ message?: unknown, status?: number }} failure
 * @returns {boolean}
 */
function isProtocolFailure(failure) {
  if (!failure) return false;
  const message = failure.message == null ? '' : String(failure.message);
  if (message && testProtocolMessage(message)) return true;
  return PROTOCOL_HTTP_STATUSES.includes(failure.status);
}

function httpStatusOf(code, failure) {
  if (failure && Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599) {
    return failure.status;
  }
  const m = /^HTTP_(\d{3})$/.exec(code || '');
  return m ? Number(m[1]) : 0;
}

function isNetworkHttpStatus(status) {
  if (!status) return false;
  if (status >= 500 && status <= 599) return true;
  return NETWORK_HTTP_STATUSES.includes(status);
}

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase().replace(/[-\s]+/g, '_');
}

function isNeverRetryCode(code) {
  if (!code) return false;
  return NEVER_RETRY.includes(code) || NEVER_RETRY.includes(normalizeCode(code));
}

function isNetworkCode(code) {
  if (!code || isNeverRetryCode(code)) return false;
  const upper = normalizeCode(code);
  if (NETWORK_CODES.includes(code) || NETWORK_CODES.includes(upper)) return true;
  if (NETWORK_CODE_RE.test(code) || NETWORK_CODE_RE.test(upper)) return true;
  return isNetworkHttpStatus(httpStatusOf(code, null)) || isNetworkHttpStatus(httpStatusOf(upper, null));
}

function isCatchallCode(code) {
  if (!code) return true;
  const upper = normalizeCode(code);
  if (CATCHALL_CODES.includes(code) || CATCHALL_CODES.includes(upper)) return true;
  if (isNeverRetryCode(code) || isNetworkCode(code)) return false;
  if (/^HTTP_\d{3}$/.test(upper)) return false;
  if (upper === 'INVALID_REQUEST' || upper === 'CONTENT_FILTER') return false;
  return true;
}

/**
 * Unconditional retry for capturable network / transport failures.
 * Permanent codes still win. Catch-all codes (`PI_AI_ERROR` / `UNKNOWN`)
 * only retry when the message is clearly a network or overload failure.
 */
function isRetryableFailure(config, failure) {
  const code = failure && failure.code ? String(failure.code) : '';
  const message = failure && failure.message != null ? String(failure.message) : '';
  if (isNeverRetryCode(code)) return false;
  if (isNetworkCode(code) || isNetworkHttpStatus(httpStatusOf(code, failure))) return true;
  if (code && (isRetryable(config, code) || isRetryable(config, normalizeCode(code)))) return true;
  if (isProtocolFailure(failure)) return false;
  if (!isCatchallCode(code)) return false;
  return isTransientMessage(message) || isTransientMessage(code);
}

function sessionKey(agent) {
  const id = agent && (agent.id || (agent.session && agent.session.id));
  return id == null ? '' : String(id);
}

/**
 * Normalize one request-recovery waterfall payload across harness lines.
 * dsh <= 0.3 spells the event `agent/request-error` and delivers failed
 * attempts only (`failure`, `provider`). dsh >= 0.4.0-rc.1 spells it
 * `agent/request-finish`, fires for every finished attempt, and nests the
 * failure under `reason` (`error` / `aborted`) with the provider in `config`.
 * Non-failure finishes normalize to null so the listener delegates unchanged.
 * @param {object} payload raw waterfall payload
 * @returns {null | { agent: unknown, turn: unknown, step: unknown, provider: string, failure: object | undefined, signal: AbortSignal | undefined }}
 */
function normalizeRecoveryPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(payload, 'reason')) {
    const reason = payload.reason;
    if (!reason || (reason.kind !== 'error' && reason.kind !== 'aborted')) return null;
    const config = payload.config && typeof payload.config === 'object' ? payload.config : null;
    return {
      agent: payload.agent,
      turn: payload.turn,
      step: payload.step,
      provider: config && config.provider != null ? String(config.provider) : '',
      failure: reason.failure,
      signal: payload.signal,
    };
  }
  return {
    agent: payload.agent,
    turn: payload.turn,
    step: payload.step,
    provider: payload.provider != null ? String(payload.provider) : '',
    failure: payload.failure,
    signal: payload.signal,
  };
}

// ---- retry-target resolution (POST /retry) ----
// Replay ONLY the first user-role, user-source message of the LAST turn that
// ended with reason.kind === 'error' (captain contract A3). Text is taken from
// the durable session log only — the HTTP body never carries message content
// (localhost single-user assumption keeps the API unauthenticated).

/** Extract the failed turn's starter text as a UI-only notice summary prefix
 *  (first 80 chars). Resume notices carry NO user content, so non-text blocks
 *  (images/files) never block continuation — they are simply skipped. */
function retryTextOf(content) {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text.trim().slice(0, 80);
}

// snapshotEvents() is a deprecated synchronous session-log read, but the
// repository has NO usable non-deprecated replacement for a synchronous
// snapshot read — the shipped SessionStore itself still calls it
// (deepseek-harness/packages/core/session/src/index.ts:1409, oxlint-disabled
// "migration deferred"). Keep this usage. Future migration: a reactive
// projection tracking the last failed turn's starting user message via
// ctx.sessionProjections.register (see docs/retry-button-design.md appendix).
/** Locate the last error-ending turn (NO_FAILED_TURN semantics unchanged) and
 *  the data a resume notice needs: the failure code from
 *  turn/end reason.error.code (LlmFailure facts verbatim, or the flattened
 *  {message, code} form) and the turn-starter's text as a UI-only summary
 *  prefix (first 80 chars). Attachments never block continuation — a notice
 *  carries no user content, so an attachment-only failed turn still resumes
 *  from the message end; summaryPrefix is '' when nothing usable exists.
 *  The failed turn must also be the LAST one — if any turn/start or turn/end
 *  followed it, the conversation has moved on past the failure site and a
 *  resume notice would mislead the model: NOT_LAST_TURN.
 *  @returns {null|{error:string}|{turn:number,code:string,summaryPrefix:string}} */
function retryTargetMessage(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return { error: 'NO_FAILED_TURN' };
  let events;
  try { events = session.snapshotEvents(); } catch { return { error: 'NO_FAILED_TURN' }; }
  if (!Array.isArray(events) || events.length === 0) return { error: 'NO_FAILED_TURN' };

  // Newest-first scan for the last error-ending turn; keep its failure code
  // and the index of its turn/end.
  let failedTurn = -1;
  let failedEndIdx = -1;
  let code = 'UNKNOWN';
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === 'turn/end' && ev.data && ev.data.reason && ev.data.reason.kind === 'error') {
      failedTurn = ev.data.turn;
      failedEndIdx = i;
      const err = ev.data.reason.error;
      if (err && typeof err === 'object' && err.code !== undefined && err.code !== null) code = String(err.code);
      break;
    }
  }
  if (failedTurn < 0) return { error: 'NO_FAILED_TURN' };

  // The failed turn must be the LAST turn: the notice says "continue from the
  // message end", which only makes sense when the message end IS the failure
  // site. If any turn/start or turn/end happened after it, the session has
  // moved on (real sample session-0b614b45: failed turn 40-44 followed by a
  // completed turn) -> 409 NOT_LAST_TURN.
  let lastBoundary = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const t = events[i] && events[i].type;
    if (t === 'turn/start' || t === 'turn/end') { lastBoundary = i; break; }
  }
  if (lastBoundary > failedEndIdx) return { error: 'NOT_LAST_TURN' };

  // First user/message whose source.kind === 'user' inside the failed turn:
  // user/message events carry the message itself (no turn field), so the
  // running turn counter tracks turn/start boundaries. Text is UI-only.
  let currentTurn = -1;
  for (const ev of events) {
    if (ev && ev.type === 'turn/start' && ev.data) currentTurn = Number(ev.data.turn);
    if (ev && ev.type === 'user/message' && ev.data
        && currentTurn === failedTurn
        && ev.data.source && ev.data.source.kind === 'user') {
      return { turn: failedTurn, code, summaryPrefix: retryTextOf(ev.data.content) };
    }
  }
  return { turn: failedTurn, code, summaryPrefix: '' };
}

/** Bound for a 'notice' summary: CONTEXT_SUMMARY_MAX_CHARS (llm/src/message.ts:122). */
const NOTICE_SUMMARY_MAX_CHARS = 120;
/** The wake-notice source kind; the pre-step gate matches kind + rpcId. */
const RETRY_NOTICE_KIND = 'session-robustness-retry';
/** Bound one 'notice' summary to the cap, ellipsizing when it overflows
 *  (same semantics as llm's boundContextSummary). */
function boundContextSummary(summary) {
  const s = String(summary || '');
  return s.length <= NOTICE_SUMMARY_MAX_CHARS ? s : s.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1) + '…';
}
/** Model-facing one-shot continue instruction (the ONLY content block). */
function retryNoticeContent(code) {
  return '上一轮请求失败（错误码 ' + code + '），历史完整保留。本轮由重试触发：请从消息末尾继续未完成的工作，不要重复已完成步骤，不要等待用户补充。本行仅为一次性提示，后续对话无需再依据本行回应。';
}
/** 'minimal' visibility: one short continue line. Still model-visible on every
 *  route (an empty row would 400 on OpenAI / Anthropic) but a fraction of the
 *  tokens of the full instruction; the detailed "don't repeat / don't wait"
 *  guidance is dropped since a healthy resume rarely needs it.
 *  @param {string} code @returns {string} */
function retryNoticeContentMinimal(code) {
  return '上一轮请求失败（错误码 ' + code + '），请从中断处继续。';
}
/** Resolve the EFFECTIVE notice visibility for one wake. 'invisible' is honored
 *  only when the agent's current provider is in the user-declared allowlist
 *  (the provider whose serializer drops empty user rows); otherwise it degrades
 *  to 'minimal' so a durable empty row can never 400 a later request.
 *  @param {{ retryNoticeVisibility: string, retryNoticeInvisibleProviders: string[] }} config
 *  @param {string} provider the agent's current provider id ('' when unknown)
 *  @returns {'full'|'minimal'|'invisible'} */
function resolveNoticeVisibility(config, provider) {
  if (config.retryNoticeVisibility !== 'invisible') return config.retryNoticeVisibility;
  const p = String(provider || '').trim().toLowerCase();
  if (!p) return 'minimal';
  const allowed = (config.retryNoticeInvisibleProviders || [])
    .map((x) => String(x || '').trim().toLowerCase());
  return allowed.includes(p) ? 'invisible' : 'minimal';
}
/** UI one-line notice summary: failure code + optional original-text prefix. */
function retryNoticeSummary(code, summaryPrefix) {
  const base = '上一轮请求失败（' + code + '）'
    + (summaryPrefix ? '「' + summaryPrefix + '」' : '')
    + '，已重试：从消息末尾继续（一次性提示）';
  return boundContextSummary(base);
}
/** Build the wake notice: source.kind='session-robustness-retry', form
 *  'notice' with the bound summary, rpcId gates the pre-step filter. The
 *  message NEVER carries the user's original text: the failed turn's assistant
 *  steps/tool results stay in the durable log, so the next turn resumes from
 *  the message end. UI renders it as a grey context row, not a user bubble.
 *  `visibility` (already route-resolved by resolveNoticeVisibility) sizes the
 *  model-facing content block: 'full' = whole instruction, 'minimal' = one line,
 *  'invisible' = NO content block (provider allowlisted to drop empty user
 *  rows). source.summary always carries the human-readable label, so the chat
 *  row stays readable even when the model sees nothing.
 *  @param {string} rpcId @param {string} code @param {string} summaryPrefix
 *  @param {'full'|'minimal'|'invisible'} visibility */
function retryNoticeMessage(rpcId, code, summaryPrefix, visibility) {
  const id = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : 'sr-' + rpcId;
  const content = visibility === 'invisible'
    ? []
    : [{ type: 'text', text: visibility === 'minimal' ? retryNoticeContentMinimal(code) : retryNoticeContent(code) }];
  return {
    id,
    role: 'user',
    content,
    source: {
      kind: RETRY_NOTICE_KIND,
      form: 'notice',
      summary: retryNoticeSummary(code, summaryPrefix),
      rpcId,
    },
  };
}

function isCodexProvider(provider) {
  const p = String(provider || '').trim().toLowerCase();
  return p === 'openai-codex' || p.startsWith('openai-codex/');
}

/**
 * openai-codex (pi-ai websocket-cached / auto) stores lastResponseId on the
 * reused WebSocket. A failed stream can still mint a response.id; the next
 * retry then sends previous_response_id against that incomplete response,
 * so recovery never happens even after the API is healthy.
 *
 * Only openai-codex is closed. A successful stream keeps its continuation.
 * Official bounded retries never reach recover(), so llm/stream also drops
 * after a failed finish / throw.
 */
const CODEX_WS_SPECS = Object.freeze([
  '@earendil-works/pi-ai/api/openai-codex-responses.js',
  '@earendil-works/pi-ai/api/openai-codex-responses',
  '@earendil-works/pi-ai',
]);

let cachedCodexCloser;

async function loadCodexCloser() {
  if (cachedCodexCloser && typeof cachedCodexCloser.close === 'function') {
    return cachedCodexCloser;
  }
  const tried = [];
  for (const spec of CODEX_WS_SPECS) {
    try {
      const mod = await import(spec);
      tried.push(spec);
      if (typeof mod.closeOpenAICodexWebSocketSessions === 'function') {
        cachedCodexCloser = {
          close: (sessionId) => {
            mod.closeOpenAICodexWebSocketSessions(sessionId);
            if (typeof mod.resetOpenAICodexWebSocketDebugStats === 'function') {
              mod.resetOpenAICodexWebSocketDebugStats(sessionId);
            }
          },
          via: spec,
        };
        return cachedCodexCloser;
      }
    } catch (err) {
      tried.push(spec + ':' + String(err && err.code || err && err.message || err));
    }
  }
  return { close: null, via: '', tried };
}

async function dropCodexContinuation(sessionId, closer) {
  if (!sessionId) return { dropped: false, reason: 'no-session' };
  const loaded = closer || await loadCodexCloser();
  if (!loaded || typeof loaded.close !== 'function') {
    return { dropped: false, reason: 'not-loaded', tried: loaded && loaded.tried };
  }
  loaded.close(sessionId);
  return { dropped: true, via: loaded.via || 'injected' };
}

function wrapCodexStream(inner, sessionId, closer) {
  return (async function* () {
    let failed = false;
    try {
      for await (const chunk of inner) {
        if (chunk && chunk.type === 'finish') {
          const kind = chunk.reason && chunk.reason.kind;
          if (kind === 'error' || kind === 'aborted') failed = true;
        }
        yield chunk;
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (failed) {
        try { await dropCodexContinuation(sessionId, closer); }
        catch { /* drop is best-effort; retry still proceeds */ }
      }
    }
  })();
}

function cancellableDelay(delayMs, signal) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk)));
    });
    req.on('end', () => {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
      resolve(new TextDecoder().decode(merged));
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
  res.end(JSON.stringify(body));
}

function publicActive(entry) {
  if (!entry) return null;
  return {
    sessionId: entry.sessionId,
    turn: entry.turn,
    step: entry.step,
    provider: entry.provider,
    code: entry.code,
    message: entry.message,
    attempt: entry.attempt,
    delayMs: entry.delayMs,
    startedAt: entry.startedAt,
    nextAt: entry.nextAt,
    waiting: entry.waiting,
    ...entry.codexDrop ? { codexDrop: entry.codexDrop } : {},
  };
}

function resolveEntryId(ctx) {
  // The settings service addresses configurable entries by the *entry id* the
  // profile patch inserted (configEditor.entries() filters rows on
  // options.id, deepseek-harness/packages/boot/config-editor/src/index.ts:59-64),
  // NOT by a hardcoded namespace. Resolve the real id at startup; fall back to
  // the bundle name only when the fiber isn't observable yet. Precedent:
  // deepseek-harness/packages/speech-to-text/src/index.ts:49,
  // deepseek-harness/packages/plugin-market/src/index.ts:136.
  try {
    const entry = ctx && ctx.fiber && ctx.fiber.entry;
    const id = entry && entry.options && entry.options.id;
    if (typeof id === 'string' && id) return id;
  } catch { /* degraded ctx */ }
  return NS;
}

function localStorePath(ctx) {
  // Plugin-local fallback used ONLY when the settings service is absent or the
  // entry is not configurable. Prefer the active profile dir (never hardcode a
  // profile name), else $DSH_HOME, else ~/.dsh — durable and outside any web
  // workspace.
  try {
    const pc = ctx && ctx.get ? ctx.get('profileContext') : undefined;
    const dir = pc && (pc.dir || pc.home);
    if (dir) return dir + '/session-robustness.json';
  } catch { /* profileContext is optional */ }
  const home = process.env.DSH_HOME || (typeof os.homedir === 'function' ? os.homedir() : '');
  if (home) return home + '/.dsh/session-robustness.json';
  return (process.env.TMPDIR || '/tmp') + '/dsh-session-robustness.json';
}

async function apply(ctx) {
  // ---- config source (see docs/retry-button-design.md appendix) ----
  // 1) If the settings service can describe our profile entry, its row.value is
  //    the live validated config (schema defaults + profile overrides): read it
  //    once at startup and keep it authoritative.
  // 2) Otherwise fall back to the plugin-local JSON store (persistLocalJson).
  // There is NO `settings.register(ns, schema, opts)` on SettingsForms
  // (packages/settings/settings/src/index.ts) — 0.1.0 called a 3-arg register
  // that never existed; the throw was swallowed, so startup never read the
  // profile and persist() never wrote it. The real surface is describe/update
  // plus the Config schema exported below.
  const settingsNs = resolveEntryId(ctx);
  const settingsSvc = ctx.get('settings');
  let settable = false;
  // Config source authority, reported at /status as configSource.via:
  // 'settings' (live profile entry) | 'json' (plugin-local file) |
  // 'memory-only' (nothing durable reachable). Persistence never gates the
  // in-memory config, but the source is the single statement of authority.
  let via = 'memory-only';
  let describeNsCount = 0;
  let initial = {};
  if (settingsSvc && typeof settingsSvc.describe === 'function') {
    try {
      const rows = settingsSvc.describe() || [];
      describeNsCount = rows.length;
      const row = rows.find((r) => r && r.ns === settingsNs);
      if (row && row.value && typeof row.value === 'object') {
        settable = true;
        via = 'settings';
        initial = row.value;
      }
    } catch (err) {
      console.error('[dsh-session-robustness] settings describe failed, using defaults: ' + (err && err.stack || err));
    }
  }
  if (!settable) {
    const read = await readLocalJson(ctx);
    if (read.fromFile) via = 'json';
    initial = read.value;
  }
  let current = resolveConfig(initial);
  const lifetime = new AbortController();
  let pauseCtl = new AbortController();
  const activeOps = new Set();
  const attempts = new Map();
  const live = new Map();
  const random = Math.random;
  const listeners = [];
  const internals = arguments[1] && typeof arguments[1] === 'object' ? arguments[1] : {};
  const injectedCloser = internals.codexCloser;

  // ---- retry-button one-shot resume state (POST /retry) ----
  // armed: sessionId -> { rpcId, mode, timer, armedAt, deferredReported }.
  // The single in-flight gate: a second POST for the same session -> 409
  // RETRY_INFLIGHT. An arm is removed ONLY at consumed (the rpcId'd message
  // entered a step), TTL (60s) or disposed (designer t10 §7.1 discipline:
  // "仅 consumed/TTL/disposed 三处移除"). A preempting step must NEVER
  // disarm: the pending notice still claims its own later turn, and the gate
  // must be armed when it does (defer, never stack).
  const armed = new Map();
  // sessionId -> disposable from systemPrompt.suppressRuntimeContext() for a
  // 'full' replay. Lives until turn end / dispose — NOT tied to the TTL, so a
  // long retried turn stays suppressed.
  const suppressDisposables = new Map();

  function retryDisposeSuppress(sessionId) {
    const dispose = suppressDisposables.get(sessionId);
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* suppression disposal is best-effort */ }
    }
    suppressDisposables.delete(sessionId);
  }

  function retryDisarm(sessionId, reason) {
    const entry = armed.get(sessionId);
    if (entry) {
      clearTimeout(entry.timer);
      armed.delete(sessionId);
    }
    retryDisposeSuppress(sessionId);
    return entry;
  }

  function retryArm(sessionId, rpcId, mode) {
    const timer = setTimeout(() => retryDisarm(sessionId, 'ttl'), 60_000);
    if (typeof timer.unref === 'function') timer.unref();
    armed.set(sessionId, { rpcId, mode, timer, armedAt: Date.now(), deferredReported: false });
  }

  // ---- v0.3.0 manual-approval hold state (人工放行, 同轮重试) ----
  // holds: sessionId -> hold entry suspended on a failure the auto path gave
  // up on. One hold per session at a time: the held turn's step loop is itself
  // suspended inside the request-error waterfall, so no second request-error
  // for the session can arrive until this hold resolves.
  const holds = new Map();
  // sessionId:turn -> human retry releases granted so far this turn (per-turn
  // cap maxManualApprovals; reset with attempts by clearSession on idle/dispose).
  const manualReleases = new Map();
  // Diagnostic append-only record of the last released hold per session: the
  // /release route answers NOT_HELD for never-held sessions and
  // ALREADY_RELEASED for sessions whose hold was already released (client
  // double-click racing the settle). Same spirit as pendingSessions: only
  // ever grows for a session, dropped on dispose/teardown.
  const released = new Map();
  let holdSeq = 0;
  // Bounded, add-only observability: how each hold ended (endReason, newest
  // last). The live entry leaves heldSessions on settle, so this keeps the
  // settle reason visible on /status (cap 24; teardown keeps the record — the
  // apply closure owns it).
  const holdEnds = [];

  function publicHold(entry) {
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      holdId: entry.holdId,
      since: entry.since,
      deadlineAt: entry.deadlineAt,
      code: entry.code,
      httpStatus: entry.httpStatus,
      messagePreview: entry.messagePreview,
      releasesSoFar: entry.releasesSoFar,
      maxManualApprovals: entry.maxManualApprovals,
      ...(entry.deadlineAt == null ? { heldWithoutTimeout: true } : {}),
    };
  }

  function holdsCount(sessionId, turn) {
    return manualReleases.get(sessionId + ':' + String(turn)) || 0;
  }

  // Map a settle reason to the public endReason enum exposed on /status
  // holdEnds: released | cancelled | timeout | takeover | disposed | paused | stop.
  // 'abort' (pause / teardown / payload abort) and 'teardown' both read as
  // 'paused' — the fused branch they settle through is the pause family.
  function endReasonOf(reason) {
    if (reason === 'release:retry') return 'released';
    if (reason === 'release:cancel') return 'cancelled';
    if (reason === 'timeout') return 'timeout';
    if (reason === 'takeover') return 'takeover';
    if (reason === 'disposed') return 'disposed';
    if (reason === 'stop') return 'stop';
    return 'paused';
  }

  // Settle a hold with a decision ({kind:'retry'} on human retry, undefined on
  // cancel / timeout / abort / pause / teardown). Idempotent: only the first
  // settle wins — the /release route re-checks the map, so a racing second
  // POST sees ALREADY_RELEASED, never a double decision. NEVER appends a
  // message: retry is a same-turn {kind:'retry'}, the loop rebuilds the
  // request from the derived history (S3 zero-append contract).
  function releaseHold(sessionId, decision, reason) {
    const entry = holds.get(sessionId);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.holdTimer);
    if (entry.fused && entry.abortListener) {
      try { entry.fused.removeEventListener('abort', entry.abortListener); } catch { /* best-effort */ }
    }
    if (typeof entry.offUser === 'function') {
      try { entry.offUser(); } catch { /* best-effort */ }
      entry.offUser = null;
    }
    holds.delete(sessionId);
    const wasRetry = !!(decision && decision.kind === 'retry');
    if (wasRetry) {
      manualReleases.set(sessionId + ':' + String(entry.turn), holdsCount(sessionId, entry.turn) + 1);
    }
    released.set(sessionId, { holdId: entry.holdId, action: wasRetry ? 'retry' : String(reason || 'release'), endReason: endReasonOf(reason), at: Date.now() });
    holdEnds.push({ sessionId, holdId: entry.holdId, endReason: endReasonOf(reason), at: Date.now(), code: entry.code });
    if (holdEnds.length > 24) holdEnds.splice(0, holdEnds.length - 24);
    entry.settle(decision);
    return true;
  }

  // Enter manual hold. Resolves to {kind:'retry'} on a human retry release,
  // undefined on cancel / timeout / abort / pause / teardown. Fused race
  // signals (same pattern as the auto-backoff wait): payload turn signal,
  // plugin lifetime, pause controller. /status heldSessions projects this
  // map; POST /release decides it; /pause, teardown and payload abort settle
  // it through the timeout branch so the turn ends via its error path.
  function holdSession(sessionId, agent, turn, step, failure, code, signal) {
    const holdId = 'hold-' + Date.now().toString(36) + '-' + (++holdSeq).toString(36);
    const since = Date.now();
    const timeoutMs = current.holdTimeoutMs;
    const deadlineAt = timeoutMs > 0 ? since + timeoutMs : null;
    const httpStatus = Number.isInteger(failure && failure.status)
      && failure.status >= 100 && failure.status <= 599
      ? failure.status : 0;
    const messagePreview = boundContextSummary(
      failure && failure.message ? String(failure.message) : code,
    );
    let settle;
    const held = new Promise((resolve) => { settle = resolve; });
    const entry = {
      holdId,
      sessionId,
      turn,
      step,
      code,
      httpStatus,
      messagePreview,
      since,
      deadlineAt,
      releasesSoFar: holdsCount(sessionId, turn),
      maxManualApprovals: current.maxManualApprovals,
      holdTimer: null,
      settled: false,
      offUser: null,
      settle,
    };
    if (deadlineAt != null) {
      const timer = setTimeout(() => releaseHold(sessionId, undefined, 'timeout'), deadlineAt - since);
      if (typeof timer.unref === 'function') timer.unref();
      entry.holdTimer = timer;
    }
    // Human takeover (人工接管即放行): while held, a REAL queued user message
    // (user/message whose source.kind === 'user') means the user typed instead
    // of deciding -> settle the hold as undefined immediately (same path as
    // timeout / pause) so the queued message enters the next turn instead of
    // waiting out the hold. Our own injected rows never match: the retry
    // notice (source.kind 'session-robustness-retry') and the context rows
    // (runtime-context / time-context / skill-catalog / agent-instructions /
    // compact-checkpoint / plugin:*) all carry a different kind. Idempotent:
    // releaseHold's settled flag arbitrates the race with /release and the
    // timeout timer — only the first settle wins.
    entry.offUser = ctx.on('session/event', (session, ev) => {
      if (entry.settled) return;
      const s = session
        ? (session.id != null ? session.id : session.sessionId != null ? session.sessionId : session.sid)
        : undefined;
      if (String(s) !== String(sessionId)) return;
      if (!ev || ev.type !== 'user/message') return;
      if (!(ev.data && ev.data.source && ev.data.source.kind === 'user')) return;
      releaseHold(sessionId, undefined, 'takeover');
    });
    holds.set(sessionId, entry);
    const fusedSources = [lifetime.signal, pauseCtl.signal];
    if (signal) fusedSources.push(signal);
    const fused = (typeof AbortSignal.any === 'function')
      ? AbortSignal.any(fusedSources)
      : (signal || lifetime.signal);
    entry.fused = fused;
    const abortListener = () => releaseHold(sessionId, undefined, 'abort');
    entry.abortListener = abortListener;
    if (fused.aborted) releaseHold(sessionId, undefined, 'abort');
    else fused.addEventListener('abort', abortListener, { once: true });
    return held.then((decision) => {
      // Belt-and-braces: releaseHold already deleted the entry; this only
      // catches a settle racing a recovery continuation.
      if (holds.get(sessionId) === entry) {
        clearTimeout(entry.holdTimer);
        holds.delete(sessionId);
      }
      if (decision && decision.kind === 'retry') return { kind: 'retry' };
      return undefined;
    });
  }

  function track(operation) {
    const tracked = operation.finally(() => activeOps.delete(tracked));
    activeOps.add(tracked);
    return tracked;
  }

  function setLive(sessionId, entry) {
    if (!sessionId) return;
    if (entry) live.set(sessionId, entry);
    else live.delete(sessionId);
  }

  function clearSession(sessionId) {
    if (!sessionId) return;
    live.delete(sessionId);
    for (const key of [...attempts.keys()]) {
      if (key.startsWith(sessionId + ':')) attempts.delete(key);
    }
    for (const key of [...manualReleases.keys()]) {
      if (key.startsWith(sessionId + ':')) manualReleases.delete(key);
    }
  }

  function attemptKey(sessionId, turn, step) {
    return sessionId + ':' + String(turn) + ':' + String(step);
  }

  /**
   * Read the plugin-local JSON config store with node:fs/promises (built-in,
   * zero new runtime dependencies). The DSH host `fs` service validates paths
   * against a workspace scope root, which a bundle fiber has none of: its
   * internal `startsWith` check crashed with a TypeError whenever the JSON
   * fallback wrote (t4/t6 root cause). Missing or malformed files are
   * tolerated; anything unexpected is logged WITH THE FULL STACK (message-only
   * logs were what made 0.1.8's failure look like a silent no-op).
   * @returns {{value: object, fromFile: boolean}} parsed store + real-file flag.
   */
  async function readLocalJson(callerCtx) {
    const file = localStorePath(callerCtx);
    try {
      const text = await fsReadFile(file, 'utf8');
      const value = JSON.parse(text);
      return { value: value && typeof value === 'object' ? value : {}, fromFile: true };
    } catch (err) {
      // ENOENT = first run, not an error; anything else is logged.
      if (!(err && err.code === 'ENOENT')) {
        console.error('[dsh-session-robustness] local config read failed (' + file + '): ' + (err && err.stack || err));
      }
      return { value: {}, fromFile: false };
    }
  }

  /**
   * Persist the plugin-local JSON config store (node:fs/promises, atomic
   * tmp+rename). Callers (persistFields) ALWAYS wrap this in try/catch: a
   * durable-store failure must never fail the HTTP route — it is reported as
   * { persisted:false, persistError } instead.
   */
  async function persistLocalJson(next) {
    const file = localStorePath(ctx);
    const tmp = file + '.tmp';
    const body = JSON.stringify(next, null, 2);
    await fsMkdir(fsDirname(file), { recursive: true });
    await fsWriteFile(tmp, body, 'utf8');
    await fsRename(tmp, file);
  }

  /** Re-count settings.describe() rows used by /status.configSource. */
  function refreshDescribeNs() {
    try {
      if (settingsSvc && typeof settingsSvc.describe === 'function') {
        describeNsCount = (settingsSvc.describe() || []).length;
      }
    } catch { /* describe can be transient while entries settle */ }
  }

  /** Debug fields added by t6: the resolved config authority, reported at /status. */
  function configSource() {
    return { ns: settingsNs, settable, describeNsCount, via, jsonPath: localStorePath(ctx) };
  }

  /**
   * Persist a config change without ever failing the caller: the routes apply
   * `current` memory-first; here we persist only the volatile,
   * settings-addressable subset of the changed keys. Every durable-store
   * call site is try/catch-wrapped so a storage failure is reported as
   * { persisted:false, persistError } and NEVER escapes as a 500.
   * @returns {{persisted:boolean, via?:string, persistError?:string}}
   */
  async function persistFields(next, keys) {
    const subset = {};
    for (const key of keys) {
      if (VOLATILE_KEYS.includes(key)) subset[key] = next[key];
    }
    if (Object.keys(subset).length === 0) return { persisted: true, via: 'memory-only' };
    if (!settable) {
      // JSON fallback is the authority in this deployment shape; a file
      // failure must still 200 the request with persisted:false.
      try {
        await persistLocalJson(next);
        via = 'json';
        return { persisted: true, via: 'json' };
      } catch (err) {
        console.error('[dsh-session-robustness] JSON persist failed: ' + (err && err.stack || err));
        return { persisted: false, persistError: err && err.message || String(err) };
      }
    }
    try {
      await settingsSvc.update(settingsNs, subset);
      via = 'settings';
      refreshDescribeNs();
      return { persisted: true, via: 'settings' };
    } catch (err) {
      const message = err && err.message || String(err);
      // Entry vanished / no longer configurable mid-flight: degrade to the
      // plugin-local JSON store rather than failing the request.
      if (/No configurable plugin entry|not volatile/.test(message)) {
        try {
          await persistLocalJson(next);
          via = 'json';
          return { persisted: true, via: 'json' };
        } catch (jsonError) {
          console.error('[dsh-session-robustness] JSON degrade persist failed: ' + (jsonError && jsonError.stack || jsonError));
          return { persisted: false, persistError: jsonError && jsonError.message || String(jsonError) };
        }
      }
      return { persisted: false, persistError: message };
    }
  }
  async function recover(rawPayload, next) {
    const payload = normalizeRecoveryPayload(rawPayload);
    if (!payload) return next();
    const failure = payload.failure;
    const code = failure && failure.code ? String(failure.code) : '';
    const signal = payload.signal;
    const agent = payload.agent;
    const sid = sessionKey(agent);
    const turn = payload.turn;
    const step = payload.step;
    const provider = payload.provider;

    if (lifetime.signal.aborted) return next();
    if (!current.enabled || current.paused) return next();
    if (signal && signal.aborted) return next();

    // v0.3.0 人工放行 — unified hold gate (裁定 1). Condition (a) (LLM/provider
    // failure) is inherent: this listener only runs on the request-recovery
    // waterfall (failed attempts only). Hold iff manualApproval is on, the
    // failure is neither in NEVER_RETRY nor a request-shape (protocol 422)
    // failure — auth/quota/
    // context/config and rejected-body problems cannot be fixed by waiting nor
    // by a same-turn release (the loop rebuilds the identical rejected request)
    // — and the auto path has no budget left for THIS failure: it is not
    // auto-retryable, or maxRetries>0 and the budget is exhausted. Moving the
    // key/previous/retryable computation up is pure — the auto branch below
    // keeps the exact v0.2.0 decisions.
    const retryable = isRetryableFailure(current, failure);
    const key = attemptKey(sid, turn, step);
    const previous = attempts.get(key) || 0;
    if (current.manualApproval && !isNeverRetryCode(code) && !isProtocolFailure(failure)) {
      const autoExhausted = !retryable
        || (current.maxRetries > 0 && previous >= current.maxRetries);
      if (autoExhausted && !holds.has(sid) && holdsCount(sid, turn) < current.maxManualApprovals) {
        // Hold suspends the turn (the waterfall promise stays pending) until
        // the user releases it. Retry = same-turn {kind:'retry'}, the loop
        // rebuilds the request from the CURRENT derived history — NOTHING is
        // appended (S3 zero-append: no followup, no notice). Cancel / timeout /
        // abort / pause / teardown resolve undefined and the turn ends through
        // its existing error path.
        // 裁定 3 mutual exclusion (human-approval-design §互斥): a hold means
        // the turn is NOT ended, so any armed v0.2.0 notice for this session
        // must be cleaned before suspending — defensive; the pre-step claim
        // normally consumes the arm first.
        if (armed.has(sid)) retryDisarm(sid, 'held');
        return holdSession(sid, agent, turn, step, failure, code, signal);
      }
    }
    if (!retryable) return next();
    if (current.maxRetries > 0 && previous >= current.maxRetries) return next();
    const retry = previous + 1;
    attempts.set(key, retry);

    const delayMs = computeDelay(current, retry, failure, random);
    const startedAt = Date.now();
    setLive(sid, {
      sessionId: sid,
      turn,
      step,
      provider,
      code,
      message: failure && failure.message ? String(failure.message) : code,
      attempt: retry,
      delayMs,
      startedAt,
      nextAt: startedAt + delayMs,
      waiting: true,
    });

    const fusedSources = [lifetime.signal, pauseCtl.signal];
    if (signal) fusedSources.push(signal);
    const fused = (typeof AbortSignal.any === 'function')
      ? AbortSignal.any(fusedSources)
      : (signal || lifetime.signal);
    const waited = await cancellableDelay(delayMs, fused);
    const stillLive = live.get(sid);
    if (stillLive && stillLive.startedAt === startedAt) {
      stillLive.waiting = false;
    }
    if (!waited || lifetime.signal.aborted || (signal && signal.aborted)) {
      if (stillLive && stillLive.startedAt === startedAt) live.delete(sid);
      return undefined;
    }
    if (isCodexProvider(provider)) {
      const drop = await dropCodexContinuation(sid, injectedCloser);
      if (stillLive && stillLive.startedAt === startedAt) {
        stillLive.codexDrop = drop;
      }
    }
    return { kind: 'retry' };
  }

  listeners.push(ctx.on('llm/stream', (options, next) => {
    if (!isCodexProvider(options && options.provider)) return next();
    const sid = options && options.sessionId != null ? String(options.sessionId) : '';
    if (!sid) return next();
    try {
      return wrapCodexStream(next(), sid, injectedCloser);
    } catch (err) {
      return (async function* () {
        try { await dropCodexContinuation(sid, injectedCloser); }
        catch { /* ignore */ }
        throw err;
      })();
    }
  }));

  const onRequestFailure = (payload, next) => {
    if (lifetime.signal.aborted) return next();
    return track(recover(payload, next));
  };
  // dsh >= 0.4.0-rc.1 delivers every finished attempt as agent/request-finish;
  // older dsh delivers failed attempts only as agent/request-error. One event
  // exists per harness line, so listening to both never double-handles.
  listeners.push(ctx.on('agent/request-finish', onRequestFailure));
  listeners.push(ctx.on('agent/request-error', onRequestFailure));

  listeners.push(ctx.on('agent/status', (payload) => {
    const sid = sessionKey(payload && payload.agent);
    if (!sid) return;
    if (payload && payload.status === 'idle') {
      clearSession(sid);
      // Release a 'full'-mode runtime-context suppression at turn end, but do
      // NOT disarm: an unconsumed notice may still claim its own turn later.
      // t10 §7.1 — only consumed/TTL/disposed may remove an arm; disarming
      // here would drop the filter gate and reopen the double-notice window.
      retryDisposeSuppress(sid);
    }
  }));

  listeners.push(ctx.on('agent/error', (payload) => {
    const sid = sessionKey(payload && payload.agent);
    if (sid) setLive(sid, null);
  }));

  listeners.push(ctx.on('agent/disposed', (payload) => {
    const sid = sessionKey(payload && payload.agent);
    if (sid) {
      clearSession(sid);
      retryDisarm(sid, 'disposed');
      releaseHold(sid, undefined, 'disposed');
    }
  }));

  // Retry notice filter. prepend=true makes this the OUTERMOST agent/pre-step
  // listener: context providers (time-context, skill-catalog, agent-instructions)
  // append their sourced rows AFTER delegating (post-await next()), so an inner
  // listener can never see them. The rpcId gate keeps every other step on the
  // hot path untouched — no arm, no filtering, plain pass-through.
  listeners.push(ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    if (signal && signal.aborted) return decision;
    const sid = sessionKey(agent);
    const entry = sid ? armed.get(sid) : undefined;
    if (!entry) return decision;
    // The claimed wake notice (kind 'session-robustness-retry') IS the turn's
    // input — it must reach the model and is never filtered (captain R1:
    // agent.ts:297-298 claimed rows come first, before injected rows). The
    // gate matches kind + rpcId so a newer user message cannot trigger it.
    const claimed = (decision.messages || []).find(
      (msg) => msg && msg.source && msg.source.kind === RETRY_NOTICE_KIND && msg.source.rpcId === entry.rpcId,
    );
    if (!claimed) {
      // The wake notice is NOT in this step's claimed batch — a newer user
      // message or a next-step transition claimed the turn first (agent.ts:288
      // claims rows on every step). The notice is still pending in the inbox
      // and will claim its own turn later; KEEP the arm so the gate filters
      // per the mode frozen at arm time when it does (t10 §7.1: defer, never
      // disarm — no ARMED_STALE, no lock release). Record the deferral once.
      entry.deferredReported = true;
      return decision;
    }
    // The wake notice IS entering the step; release the in-flight lock and
    // filter the injected startup rows per the mode frozen at arm time.
    retryDisarm(sid, 'consumed');
    if (entry.mode === 'off') return decision;
    const kinds = entry.mode === 'full' ? RETRY_FILTER_KINDS_FULL : RETRY_FILTER_KINDS_LEAN;
    const filtered = (decision.messages || []).filter(
      (msg) => !(msg && msg.source && kinds.includes(msg.source.kind)),
    );
    if (entry.mode === 'full') {
      // The loop re-appends the runtime-context snapshot on every attempt
      // (agent-loop step(): project + append when not admitted), so the row
      // filter alone is not enough: suppress the per-agent runtime context
      // for the remainder of this turn. Dispose happens at turn end / dispose.
      try {
        const sc = agent && agent.ctx && agent.ctx.systemPrompt;
        if (sc && typeof sc.suppressRuntimeContext === 'function') {
          const dispose = sc.suppressRuntimeContext();
          if (typeof dispose === 'function') suppressDisposables.set(sid, dispose);
        }
      } catch { /* suppression is best-effort */ }
    }
    if (filtered.length === (decision.messages || []).length) return decision;
    return { ...decision, messages: filtered };
  }, { prepend: true }));

  // Live resync of third-party edits. Editing the profile entry through the
  // native settings UI does NOT remount this fiber; the settings service emits
  // 'settings/document-updated' (deepseek-harness/packages/settings/settings/src
  // /index.ts:317) whenever the described bag changes, so re-read it into
  // `current`. Our own /update already applied memory-first; this only
  // reconciles external writes.
  if (settable && settingsSvc && typeof settingsSvc.describe === 'function') {
    const stopResync = ctx.on('settings/document-updated', (ns) => {
      if (ns !== settingsNs) return;
      try {
        const rows = settingsSvc.describe() || [];
        describeNsCount = rows.length;
        const row = rows.find((r) => r && r.ns === settingsNs);
        if (!row || !row.value || typeof row.value !== 'object') return;
        const next = resolveConfig(row.value);
        if (JSON.stringify(next) !== JSON.stringify(current)) current = next;
      } catch (err) {
        console.error('[dsh-session-robustness] resync describe failed: ' + (err && err.stack || err));
      }
    });
    listeners.push(stopResync);
  }

  const webServer = ctx.get('webServer') || ctx.webServer;
  if (!webServer || typeof webServer.register !== 'function') {
    throw new Error('dsh-session-robustness: webServer is required to expose /session-robustness/api');
  }
  ctx.effect(() => webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
      const m = /^\/session-robustness\/api\/([a-z]+)$/.exec(pathname);
      const method = m ? m[1] : null;
      const httpMethod = String(req.method || 'GET').toUpperCase();
      if (!method) {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      if (httpMethod === 'GET' && method === 'status') {
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          config: current,
          neverRetry: [...NEVER_RETRY],
          active: [...live.values()].map(publicActive),
          heldSessions: [...holds.values()].map(publicHold),
          holdEnds: [...holdEnds].reverse(),
          retry: {
            armedSessions: [...armed.keys()],
            // sids whose arm was deferred by a preempting step at least once
            // and is still unconsumed; the list only ever grows for a session,
            // leaving when the arm is removed at consumed/TTL/disposed.
            pendingSessions: [...armed.entries()].filter((pair) => pair[1].deferredReported).map((pair) => pair[0]),
          },
          configSource: configSource(),
        });
        return;
      }
      if (httpMethod !== 'POST') {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      let args = {};
      try {
        const text = await readBody(req);
        if (text) args = JSON.parse(text);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      try {
        if (method === 'status') {
          sendJson(res, 200, {
            ok: true,
            version: VERSION,
            config: current,
            neverRetry: [...NEVER_RETRY],
            active: [...live.values()].map(publicActive),
            heldSessions: [...holds.values()].map(publicHold),
            holdEnds: [...holdEnds].reverse(),
            configSource: configSource(),
          });
          return;
        }
        if (method === 'update') {
          const patch = args && typeof args === 'object' ? args : {};
          const next = resolveConfig({ ...current, ...patch });
          current = next; // memory first: persistence must never gate the setting
          const p = await persistFields(next, Object.keys(patch));
          sendJson(res, 200, { ok: true, config: current, persisted: p.persisted, via: p.via, ...(p.persistError ? { persistError: p.persistError } : {}), configSource: configSource() });
          return;
        }
        if (method === 'pause') {
          const patch = { paused: true };
          current = resolveConfig({ ...current, ...patch });
          if (!pauseCtl.signal.aborted) pauseCtl.abort();
          const p = await persistFields(current, Object.keys(patch));
          sendJson(res, 200, { ok: true, config: current, persisted: p.persisted, via: p.via, ...(p.persistError ? { persistError: p.persistError } : {}), configSource: configSource(), note: 'paused; in-flight backoff aborted, later failures are no longer retried until resume.' });
          return;
        }
        if (method === 'resume') {
          const patch = { paused: false, enabled: true };
          current = resolveConfig({ ...current, ...patch });
          if (pauseCtl.signal.aborted) pauseCtl = new AbortController();
          const p = await persistFields(current, Object.keys(patch));
          sendJson(res, 200, { ok: true, config: current, persisted: p.persisted, via: p.via, ...(p.persistError ? { persistError: p.persistError } : {}), configSource: configSource() });
          return;
        }
        if (method === 'release') {
          // v0.3.0 人工放行: human decision for a held session. action 'retry'
          // (default) settles the hold as a same-turn {kind:'retry'} — the loop
          // rebuilds the request from the CURRENT derived history, NOTHING is
          // appended (S3). 'cancel' settles it as a plain stop: the turn ends
          // through its existing error path. Unknown explicit action ->
          // 400 INVALID_ACTION (validated BEFORE the hold lookup); 409 universe:
          // CONFLICT_MODE (manualApproval off — auto/notice path applies),
          // NOT_HELD (no hold), ALREADY_RELEASED (a human release for this
          // session already happened — double-click racing the settled hold).
          const sid = args && typeof args.sessionId === 'string' ? args.sessionId : '';
          if (!sid) {
            sendJson(res, 400, { ok: false, error: 'MISSING_SESSION_ID' });
            return;
          }
          // action validated BEFORE any hold lookup: omitted -> retry; explicit
          // value outside {retry, cancel} is a client bug -> 400 INVALID_ACTION
          // (never silently treated as retry).
          const action = args && typeof args.action === 'string' ? args.action : '';
          if (action !== '' && action !== 'retry' && action !== 'cancel') {
            sendJson(res, 400, { ok: false, error: 'INVALID_ACTION', note: "action must be 'retry' | 'cancel' (omitted = retry)" });
            return;
          }
          const mode = action === 'cancel' ? 'cancel' : 'retry';
          if (!current.manualApproval) {
            sendJson(res, 409, { ok: false, error: 'CONFLICT_MODE', note: 'manualApproval is off; auto retry / notice path applies' });
            return;
          }
          if (released.has(sid) && !holds.has(sid)) {
            sendJson(res, 409, { ok: false, error: 'ALREADY_RELEASED' });
            return;
          }
          if (!holds.has(sid)) {
            sendJson(res, 409, { ok: false, error: 'NOT_HELD' });
            return;
          }
          // releaseHold is idempotent: a concurrent double-click that lost the
          // race gets false -> ALREADY_RELEASED, never a second 200 decision.
          const settled = releaseHold(sid, mode === 'retry' ? { kind: 'retry' } : undefined, 'release:' + mode);
          if (!settled) {
            sendJson(res, 409, { ok: false, error: 'ALREADY_RELEASED' });
            return;
          }
          sendJson(res, 200, { ok: true, action: mode });
          return;
        }
        if (method === 'retry') {
          // One-shot RESUME of the last failed turn: wake the agent with a
          // notice (source.kind 'session-robustness-retry') — NO user content
          // is replayed; the next turn continues from the message end. Body
          // is { sessionId } ONLY — code + summary prefix always come from
          // the durable session log, never from the client.
          const sid = args && typeof args.sessionId === 'string' ? args.sessionId : '';
          if (!sid) {
            sendJson(res, 400, { ok: false, error: 'MISSING_SESSION_ID' });
            return;
          }
          const agents = ctx.get('agents');
          const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : undefined;
          if (!agent) {
            sendJson(res, 409, { ok: false, error: 'NO_AGENT' });
            return;
          }
          // v0.3.0: a held session is decided via the dock (POST /release) —
          // the notice button competes with it, so it is hard-rejected here.
          // Checked BEFORE BUSY so a held session reports CONFLICT_MODE, not BUSY.
          if (holds.has(sid)) {
            sendJson(res, 409, { ok: false, error: 'CONFLICT_MODE', note: 'session held for manual approval — use the held bar (POST /release)' });
            return;
          }
          if (agent.status === 'running') {
            sendJson(res, 409, { ok: false, error: 'BUSY' });
            return;
          }
          if (armed.has(sid)) {
            sendJson(res, 409, { ok: false, error: 'RETRY_INFLIGHT' });
            return;
          }
          const target = retryTargetMessage(agent.session);
          if (target.error) {
            sendJson(res, 409, { ok: false, error: target.error });
            return;
          }
          const rpcId = 'session-robustness-retry-' + Date.now() + '-'
            + Math.floor(random() * 0x100000000).toString(36);
          // v0.4.0 freeze the EFFECTIVE notice visibility now: the durable row
          // is written once at the next turn's first attempt, so the provider
          // that decides whether 'invisible' is safe is the agent's CURRENT
          // selection. agent.model.current() returns { provider } or undefined
          // (deepseek-harness packages/core/agent/src/model-selection.ts:105).
          let noticeProvider = '';
          try {
            const sel = agent.model && typeof agent.model.current === 'function'
              ? agent.model.current() : undefined;
            if (sel && typeof sel.provider === 'string') noticeProvider = sel.provider;
          } catch { /* unknown provider -> resolveNoticeVisibility degrades to minimal */ }
          const visibility = resolveNoticeVisibility(current, noticeProvider);
          // Arm BEFORE followup: the inbox turn starts asynchronously; the arm
          // doubles as the in-flight lock — while a notice is armed/unconsumed,
          // a same-session second POST is hard-rejected (409 RETRY_INFLIGHT),
          // so two notices can never stack in the inbox (inbox claims one row
          // per turn; both would be swallowed by the same claim).
          retryArm(sid, rpcId, current.retrySuppressContext);
          try {
            agent.followup(retryNoticeMessage(rpcId, target.code, target.summaryPrefix, visibility));
          } catch (err) {
            // followup is synchronous queueing; a throw leaves the message
            // unqueued — nothing is pending in the inbox, so dropping the arm
            // here is NOT a preemption deferral (t10 §7.1 constrains only arms
            // whose notice is still in flight). Report; the user can retry.
            retryDisarm(sid, 'followup-error');
            console.error('[dsh-session-robustness] retry followup failed: ' + (err && err.message || err));
            sendJson(res, 500, { ok: false, error: 'FOLLOWUP_FAILED' });
            return;
          }
          sendJson(res, 200, { ok: true, rpcId });
          return;
        }
        if (method === 'stop') {
          // v0.3.1 真中断：/pause 只取消我们自己的退避等待 — (a) 已发出的 LLM
          // 请求还在飞，只有该轮的 phase.abort 能中断它（agent.cancel ->
          // phase.abort.abort，packages/acp/acp/src/session.ts 的 GUI 停止
          // 按钮同款调用 agent.cancel({kind:'user'})）；(b) 作为水花下游监听
          // 器，paused 时 return next() 把控制权交回官方 llm-retry，它照样
          // 再重试（456/987/2177/4317/8212ms 倍增序列）。所以「停止本轮」=
          // 先 /pause 停我们的等待，再 /stop 真中断在飞请求。idle 幂等：
          // 没有在飞请求就是无事可做，200 stopped:false（不是错误）。
          const sid = args && typeof args.sessionId === 'string' ? args.sessionId : '';
          if (!sid) {
            sendJson(res, 400, { ok: false, error: 'MISSING_SESSION_ID' });
            return;
          }
          const stopAgents = ctx.get('agents');
          const agent = stopAgents && typeof stopAgents.get === 'function' ? stopAgents.get(sid) : undefined;
          if (!agent) {
            sendJson(res, 409, { ok: false, error: 'NO_AGENT' });
            return;
          }
          if (agent.status === 'idle') {
            sendJson(res, 200, { ok: true, stopped: false, reason: 'IDLE' });
            return;
          }
          if (typeof agent.cancel === 'function') {
            try { agent.cancel({ kind: 'user' }); } catch (err) {
              console.error('[dsh-session-robustness] /stop: agent.cancel failed: ' + (err && err.message || err));
            }
          }
          // 顺带清掉我们对该 sid 的全部状态，复用既有路径：live 行 + attempts
          // (+ manualReleases) 走 clearSession，armed notice + runtime-context
          // 抑制走 retryDisarm，挂起的 hold 走 releaseHold（幂等，无 hold 时
          // 返回 false，无事发生）。
          clearSession(sid);
          retryDisarm(sid, 'stop');
          releaseHold(sid, undefined, 'stop');
          sendJson(res, 200, { ok: true, stopped: true });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
      }
    },
  }), 'dsh-session-robustness: /session-robustness/api');

  ctx.effect(() => async () => {
    for (const dispose of listeners) {
      try { dispose(); } catch { /* ignore */ }
    }
    // v0.3.0 R6: release every outstanding hold BEFORE aborting lifetime so
    // the fused waiters settle through the undefined branch (releaseHold is
    // idempotent; the abort listeners that do fire are belt-and-braces).
    for (const sid of [...holds.keys()]) releaseHold(sid, undefined, 'teardown');
    if (!lifetime.signal.aborted) lifetime.abort();
    await Promise.allSettled([...activeOps]);
    live.clear();
    attempts.clear();
    manualReleases.clear();
    released.clear();
    holds.clear();
    for (const sid of [...armed.keys()]) retryDisarm(sid, 'teardown');
  }, 'dsh-session-robustness: abort and drain');

  console.log('[dsh-session-robustness] ready v' + VERSION + ' enabled=' + current.enabled + ' paused=' + current.paused);
}

export {
  apply,
  inject,
  name,
  VERSION,
  NS,
  DEFAULT_RETRYABLE,
  NEVER_RETRY,
  resolveConfig,
  isRetryable,
  isRetryableFailure,
  isTransientMessage,
  isProtocolFailure,
  resolveNoticeVisibility,
  retryNoticeMessage,
  retryNoticeContent,
  retryNoticeContentMinimal,
  RETRY_NOTICE_VISIBILITIES,
  isNetworkCode,
  CATCHALL_CODES,
  NETWORK_CODES,
  computeDelay,
  dropCodexContinuation,
  loadCodexCloser,
  isCodexProvider,
  wrapCodexStream,
  Config,
  ConfigSchema,
};
