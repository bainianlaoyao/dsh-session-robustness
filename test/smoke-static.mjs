#!/usr/bin/env node
// Static-package smoke: load lib/index.js against a mocked ctx and drive
// the agent/request-error waterfall plus /session-robustness/api routes.
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const routes = [];
// Each apply resolves its plugin-local JSON store from profileContext.dir;
// point it at a unique tmp dir so JSON-fallback tests never touch a real
// profile or $HOME. lastStoreDir lets a 'restart' apply reuse the same dir.
let storeCounter = 0;
let lastStoreDir = null;
function uniqueStoreDir() {
  storeCounter += 1;
  return join(tmpdir(), 'dsh-session-robustness-smoke-' + process.pid + '-' + storeCounter);
}
const listeners = new Map();
const settingsState = { ns: null, value: {}, revision: 0, registerCalls: 0, failUpdate: false };

function makeAbort() {
  const c = new AbortController();
  return c;
}

function makeCtx(extra) {
  // Per-apply state: the mock settings service mirrors one profile entry whose
  // id comes from the fiber entry (resolved at apply time). The plugin under
  // test must NOT call a 3-arg register — the real SettingsForms has none —
  // so `register` is a trap that records the call and never returns a scope.
  settingsState.ns = (extra && extra.entryId) || 'session-robustness';
  settingsState.value = (extra && extra.entryConfig && typeof extra.entryConfig === 'object') ? { ...extra.entryConfig } : {};
  settingsState.revision = 0;
  settingsState.registerCalls = 0;
  settingsState.failUpdate = !!(extra && extra.failUpdate);
  const storeDir = (extra && extra.storeDir) || uniqueStoreDir();
  lastStoreDir = storeDir;
  const svc = {
    // Plugin-local JSON store resolver: no ctx.get('fs') dependency (t6).
    profileContext: { dir: storeDir },
    settings: extra && extra.settings === false ? undefined : {
        register() { settingsState.registerCalls += 1; },
        describe() {
          // LIVE mock of settings.describe(): re-read state each call, like the
          // real service (a stale snapshot here makes the document-updated
          // resync clobber current back to defaults).
          if (extra && extra.describeEntries === 'other') return [{ ns: 'some-other-ns', value: { retryableCodes: ['X'] }, revision: 0, autoGenerate: true }];
          if (!settingsState.ns) return [];
          return [{ ns: settingsState.ns, value: { ...settingsState.value }, revision: settingsState.revision, autoGenerate: true }];
        },
        update: async (ns, patch) => {
          if (ns !== settingsState.ns) throw new Error('unknown ns ' + ns);
          if (settingsState.failUpdate) throw new Error('simulated persist failure');
          settingsState.value = { ...settingsState.value, ...patch };
          settingsState.revision += 1;
          await emitEvent('settings/document-updated', ns);
        },
      },
    webServer: {
      register: (opts) => { routes.push(opts); return () => {}; },
    },
  };
  if (extra && extra.agents) svc.agents = extra.agents;
    const ctx = {
      get: (k) => svc[k],
      on(event, fn, options) {
        const list = listeners.get(event) || [];
        if (options && options.prepend) list.unshift(fn);
        else list.push(fn);
        listeners.set(event, list);
        return () => {
          const cur = listeners.get(event) || [];
          listeners.set(event, cur.filter((x) => x !== fn));
        };
      },
    effect(fn) {
      const d = fn();
      return typeof d === 'function' ? d : () => {};
    },
  };
  if (extra && extra.settings !== false) {
    ctx.fiber = {
      entry: {
        options: {
          id: settingsState.ns,
          config: { ...settingsState.value },
        },
      },
    };
  }
  return ctx;
}

function waterfall(event, payload, inner) {
  const cbs = [...(listeners.get(event) || [])];
  const next = () => {
    const cb = cbs.shift();
    if (!cb) return inner();
    return cb(payload, next);
  };
  return next();
}

function fakeRes() {
  const r = { status: 0, body: '' };
  r.writeHead = (s) => { r.status = s; };
  r.end = (b) => { r.body = b; };
  return r;
}

function post(route, path, body) {
  const req = new Readable({ read() {} });
  req.url = path;
  req.method = 'POST';
  req.push(JSON.stringify(body ?? {}));
  req.push(null);
  const res = fakeRes();
  return route.handler(req, res).then(() => ({ status: res.status, body: res.body ? JSON.parse(res.body) : null }));
}

function getJson(route, path) {
  const req = new Readable({ read() {} });
  req.url = path;
  req.method = 'GET';
  const res = fakeRes();
  return route.handler(req, res).then(() => ({ status: res.status, body: res.body ? JSON.parse(res.body) : null }));
}

// agent/status & agent/disposed are EMIT events in the runtime: every listener
// is invoked (no next chain). waterfall() would stop at the first listener that
// ignores next, so dispatch these directly like the real emitter does.
async function emitEvent(event, ...args) {
  for (const cb of listeners.get(event) || []) {
    try { await cb(...args, () => {}); } catch (e) { console.error('emitEvent ' + event + ' error: ' + e); }
  }
}

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('  PASS  ' + name);
  else { failures++; console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}

const {
  apply, name, VERSION, inject,
  DEFAULT_RETRYABLE, NEVER_RETRY, NETWORK_CODES,
  resolveConfig, isRetryable, isRetryableFailure, isProtocolFailure, isNetworkCode, computeDelay,
  dropCodexContinuation, wrapCodexStream, isCodexProvider,
  resolveNoticeVisibility, retryNoticeMessage, retryNoticeContentMinimal, RETRY_NOTICE_VISIBILITIES,
} = await import('../lib/index.js');

const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
check('exports name/version/inject (version from package.json)', name === pkgMeta.name && VERSION === pkgMeta.version && inject.includes('webServer'), `${name}@${VERSION} inject=${JSON.stringify(inject)}`);
check('default retryable includes TIMEOUT and STREAM_CLOSED', DEFAULT_RETRYABLE.includes('TIMEOUT') && DEFAULT_RETRYABLE.includes('TRANSPORT') && DEFAULT_RETRYABLE.includes('RATE_LIMIT') && DEFAULT_RETRYABLE.includes('STREAM_CLOSED') && DEFAULT_RETRYABLE.includes('MALFORMED_RESPONSE') && DEFAULT_RETRYABLE.includes('STREAM_READ_ERROR'), JSON.stringify(DEFAULT_RETRYABLE));
check('never-retry includes AUTH/QUOTA/CONTEXT/ABORTED', NEVER_RETRY.includes('AUTH') && NEVER_RETRY.includes('QUOTA') && NEVER_RETRY.includes('CONTEXT_WINDOW_EXCEEDED') && NEVER_RETRY.includes('NO_ADAPTER') && NEVER_RETRY.includes('ABORTED'), JSON.stringify(NEVER_RETRY));
check('NETWORK_CODES covers stream drop codes', NETWORK_CODES.includes('STREAM_CLOSED') && NETWORK_CODES.includes('MALFORMED_RESPONSE') && NETWORK_CODES.includes('STREAM'), JSON.stringify(NETWORK_CODES));

const cfg = resolveConfig({});
check('resolveConfig defaults: enabled, unbounded', cfg.enabled === true && cfg.paused === false && cfg.maxRetries === 0 && cfg.initialDelayMs === 1000 && cfg.maxDelayMs === 30000, JSON.stringify(cfg));
check('isRetryable TIMEOUT yes', isRetryable(cfg, 'TIMEOUT') === true);
check('isRetryable AUTH no', isRetryable(cfg, 'AUTH') === false);
check('isRetryable QUOTA no even if extra listed', isRetryable(resolveConfig({ extraRetryableCodes: ['QUOTA'] }), 'QUOTA') === false);
check('isRetryable extra INVALID_REQUEST yes', isRetryable(resolveConfig({ extraRetryableCodes: ['INVALID_REQUEST'] }), 'INVALID_REQUEST') === true);
check('Codex overloaded PI_AI_ERROR is retryable', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: 'Codex error: Our servers are currently overloaded. Please try again later.' }) === true);
check('PI_AI_ERROR without transient text is not retryable', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: 'pi-ai deferred response is not supported' }) === false);
check('AUTH still not retryable even with overloaded text', isRetryableFailure(cfg, { code: 'AUTH', message: 'overloaded, try again later' }) === false);
check('quota text on catch-all is not retryable', isRetryableFailure(cfg, { code: 'UNKNOWN', message: 'insufficient_quota, try again later' }) === false);
check('STREAM_CLOSED without keyword is network retry', isRetryableFailure(cfg, { code: 'STREAM_CLOSED', message: 'SSE stream ended without [DONE]' }) === true && isNetworkCode('STREAM_CLOSED') === true);
check('stream_read_error as adapter-native code is network retry', isRetryableFailure(cfg, { code: 'stream_read_error', message: 'stream_read_error' }) === true && isNetworkCode('stream_read_error') === true);
check('STREAM_READ_ERROR uppercase is network retry', isRetryableFailure(cfg, { code: 'STREAM_READ_ERROR', message: '' }) === true);
check('PI_AI_ERROR Upstream request failed is retryable', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: 'Upstream request failed' }) === true);
check('Upstream request failed as code is retryable', isRetryableFailure(cfg, { code: 'Upstream request failed', message: 'Upstream request failed' }) === true);
check('empty code with Upstream request failed message is retryable', isRetryableFailure(cfg, { code: '', message: 'Upstream request failed' }) === true);
// v0.3.2 request-shape (protocol 422) classification: waiting and same-turn
// release rebuild the identical rejected request (the 0b614b45 incident: the
// gateway masked `tool_use ids were found without tool_result blocks` behind a
// retry-please 422 body under PI_AI_ERROR, then held/retried it forever).
check('masked gateway 422 is protocol, not transient', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: '422: {"message":"模型请求失败，请稍后重试或更换模型。","type":"api_error"}' }) === false && isProtocolFailure({ message: '422: {"message":"模型请求失败，请稍后重试或更换模型。","type":"api_error"}' }) === true);
check('tool_use-without-tool_result wording is protocol', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: '400 messages.1111.2: `tool_use` ids were found without `tool_result` blocks immediately after' }) === false && isProtocolFailure({ message: '`tool_use` ids were found without `tool_result` blocks' }) === true);
check('failure.status 422 is protocol', isProtocolFailure({ code: 'PI_AI_ERROR', message: 'x', status: 422 }) === true && isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: 'opaque body', status: 422 }) === false);
check('generic retry-please without 422 stays transient', isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: '服务暂时不可用，请稍后重试' }) === false && isRetryableFailure(cfg, { code: 'PI_AI_ERROR', message: 'Engine is overloaded, please retry.' }) === true);
check('network code wins over protocol-looking message', isRetryableFailure(cfg, { code: 'STREAM_CLOSED', message: '422 stream ended mid-flight' }) === true);
check('429 is not a protocol status', isProtocolFailure({ message: '', status: 429 }) === false && isProtocolFailure({ message: 'HTTP_422 something', status: 0 }) === false);
{
  const closed = [];
  const drop = await dropCodexContinuation('sess-codex', {
    close: (id) => { closed.push(id); },
    via: 'test',
  });
  check('dropCodexContinuation closes injected websocket cache', drop.dropped === true && closed[0] === 'sess-codex', JSON.stringify({ drop, closed }));
  const missing = await dropCodexContinuation('');
  check('dropCodexContinuation no-session is a no-op', missing.dropped === false && missing.reason === 'no-session', JSON.stringify(missing));
}
check('isCodexProvider matches openai-codex only', isCodexProvider('openai-codex') === true && isCodexProvider('openai-codex/gpt') === true && isCodexProvider('aiwnawugrok') === false && isCodexProvider('openai') === false);
{
  const closed = [];
  const closer = { close: (id) => { closed.push(id); }, via: 'test' };
  async function* okStream() {
    yield { type: 'delta', text: 'hi' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
  const kept = [];
  for await (const chunk of wrapCodexStream(okStream(), 'sess-ok', closer)) kept.push(chunk);
  check('successful Codex stream keeps continuation', closed.length === 0 && kept[1].reason.kind === 'stop', JSON.stringify({ closed, kinds: kept.map((c) => c.type) }));

  async function* failStream() {
    yield { type: 'start' };
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } } };
  }
  for await (const _chunk of wrapCodexStream(failStream(), 'sess-fail', closer)) { /* drain */ }
  check('failed Codex finish drops continuation', closed.length === 1 && closed[0] === 'sess-fail', JSON.stringify(closed));

  async function* boomStream() {
    yield { type: 'start' };
    throw new Error('websocket reset');
  }
  let threw = false;
  try {
    for await (const _chunk of wrapCodexStream(boomStream(), 'sess-boom', closer)) { /* drain */ }
  } catch {
    threw = true;
  }
  check('thrown Codex stream drops continuation and rethrows', threw === true && closed.includes('sess-boom'), JSON.stringify({ threw, closed }));
}
check('MALFORMED_RESPONSE is network retry', isRetryableFailure(cfg, { code: 'MALFORMED_RESPONSE', message: 'malformed SSE payload: {' }) === true);
check('STREAM default text is network retry', isRetryableFailure(cfg, { code: 'STREAM', message: 'model response failed' }) === true);
check('HTTP_408 is network retry', isRetryableFailure(cfg, { code: 'HTTP_408', message: 'request timeout' }) === true);
check('HTTP_499 is network retry', isRetryableFailure(cfg, { code: 'HTTP_499' }) === true);
check('HTTP_502 is network retry', isRetryableFailure(cfg, { code: 'HTTP_502', message: 'bad gateway' }) === true);
check('HTTP_400 is not network retry', isRetryableFailure(cfg, { code: 'HTTP_400', message: 'bad request' }) === false);
check('ABORTED is never retry', isRetryableFailure(cfg, { code: 'ABORTED', message: 'user cancelled' }) === false);
check('CONTENT_FILTER is not retry', isRetryableFailure(cfg, { code: 'CONTENT_FILTER', message: 'model stopped: content_filter' }) === false);
check('network still retries after user trimmed retryableCodes', isRetryableFailure(resolveConfig({ retryableCodes: ['TIMEOUT'] }), { code: 'STREAM_CLOSED', message: 'ended without done' }) === true);

const d1 = computeDelay({ initialDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0 }, 1, {}, () => 0.5);
const d2 = computeDelay({ initialDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0 }, 2, {}, () => 0.5);
const d3 = computeDelay({ initialDelayMs: 1000, maxDelayMs: 4000, jitterRatio: 0 }, 8, {}, () => 0.5);
check('backoff exponential then cap', d1 === 1000 && d2 === 2000 && d3 === 4000, `${d1},${d2},${d3}`);
const after = computeDelay({ initialDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0 }, 1, { providerRetryAfterMs: 2500 }, () => 0.5);
check('honors Retry-After inside cap', after === 2500, String(after));

const closedSessions = [];
await apply(makeCtx(), {
  codexCloser: {
    close: (id) => { closedSessions.push(id); },
    via: 'test',
  },
});
check('settings 3-arg register NEVER called (API does not exist)', settingsState.registerCalls === 0, 'registerCalls=' + settingsState.registerCalls);
check('settings ns resolved from profile entry id', settingsState.ns === 'session-robustness', String(settingsState.ns));
check('api route mounted', routes.length === 1 && routes[0].path === '/session-robustness/api', JSON.stringify(routes.map((r) => r.path)));
check('listens agent/request-error', (listeners.get('agent/request-error') || []).length === 1);
check('listens llm/stream', (listeners.get('llm/stream') || []).length === 1);

const route = routes[0];
const st = await post(route, '/session-robustness/api/status', {});
check('status → enabled unbounded', st.status === 200 && st.body.ok && st.body.config.enabled === true && st.body.config.maxRetries === 0, JSON.stringify(st.body.config));

await post(route, '/session-robustness/api/update', { initialDelayMs: 40, maxDelayMs: 40, jitterRatio: 0 });

const abort = makeAbort();
const agent = { id: 'sess-1', session: { id: 'sess-1' } };

const timeoutPayload = {
  agent, turn: 1, step: 1, provider: 'aiwnawugrok',
  failure: { code: 'TIMEOUT', message: 'request timed out' },
  signal: abort.signal,
};

const t0 = Date.now();
const timeoutDecision = await waterfall('agent/request-error', timeoutPayload, () => Promise.resolve(undefined));
const elapsed = Date.now() - t0;
check('TIMEOUT after official budget → retry', timeoutDecision && timeoutDecision.kind === 'retry', JSON.stringify(timeoutDecision));
check('non-codex TIMEOUT retry does not drop Codex cache', closedSessions.length === 0, JSON.stringify(closedSessions));
check('TIMEOUT waited the configured delay', elapsed >= 20 && elapsed < 800, 'elapsed=' + elapsed);

const live = await post(route, '/session-robustness/api/status', {});
check('status shows active retry row', live.body.active && live.body.active.length === 1 && live.body.active[0].code === 'TIMEOUT' && live.body.active[0].attempt === 1, JSON.stringify(live.body.active));

const authDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 2, provider: 'aiwnawugrok',
  failure: { code: 'AUTH', message: '401' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('AUTH delegates (never retry)', authDecision && authDecision.delegated === true, JSON.stringify(authDecision));

const quotaDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 3, provider: 'aiwnawugrok',
  failure: { code: 'QUOTA', message: 'out of credits' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('QUOTA delegates', quotaDecision && quotaDecision.delegated === true, JSON.stringify(quotaDecision));

const overflowDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 4, provider: 'aiwnawugrok',
  failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('CONTEXT_WINDOW_EXCEEDED delegates to compaction', overflowDecision && overflowDecision.delegated === true, JSON.stringify(overflowDecision));

const overloadedDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 5, provider: 'openai-codex',
  failure: { code: 'PI_AI_ERROR', message: 'Codex error: Our servers are currently overloaded. Please try again later.' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('Codex overloaded PI_AI_ERROR → retry', overloadedDecision && overloadedDecision.kind === 'retry', JSON.stringify(overloadedDecision));
check('Codex overloaded retry drops websocket continuation', closedSessions.includes('sess-1'), JSON.stringify(closedSessions));

const catchallPermanent = await waterfall('agent/request-error', {
  agent, turn: 1, step: 6, provider: 'openai-codex',
  failure: { code: 'PI_AI_ERROR', message: 'pi-ai deferred response is not supported' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('non-transient PI_AI_ERROR delegates', catchallPermanent && catchallPermanent.delegated === true, JSON.stringify(catchallPermanent));

const closedDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 7, provider: 'openai-codex',
  failure: { code: 'STREAM_CLOSED', message: 'SSE stream ended without [DONE]' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('STREAM_CLOSED → retry', closedDecision && closedDecision.kind === 'retry', JSON.stringify(closedDecision));

const malformedDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 8, provider: 'cc-switch',
  failure: { code: 'MALFORMED_RESPONSE', message: 'malformed SSE payload: {' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('MALFORMED_RESPONSE → retry', malformedDecision && malformedDecision.kind === 'retry', JSON.stringify(malformedDecision));

const http408Decision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 9, provider: 'aiwnawugrok',
  failure: { code: 'HTTP_408', message: 'timeout' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('HTTP_408 → retry', http408Decision && http408Decision.kind === 'retry', JSON.stringify(http408Decision));

const http400Decision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 10, provider: 'aiwnawugrok',
  failure: { code: 'HTTP_400', message: 'bad request' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('HTTP_400 delegates', http400Decision && http400Decision.delegated === true, JSON.stringify(http400Decision));

const streamReadDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 11, provider: 'aiwnawugrok',
  failure: { code: 'stream_read_error', message: 'stream_read_error' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('stream_read_error → retry', streamReadDecision && streamReadDecision.kind === 'retry', JSON.stringify(streamReadDecision));

const upstreamDecision = await waterfall('agent/request-error', {
  agent, turn: 1, step: 12, provider: 'aiwnawugrok',
  failure: { code: 'PI_AI_ERROR', message: 'Upstream request failed' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('Upstream request failed → retry', upstreamDecision && upstreamDecision.kind === 'retry', JSON.stringify(upstreamDecision));

{
  const before = closedSessions.length;
  async function* okCodex() {
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
  for await (const _chunk of waterfall('llm/stream', { provider: 'openai-codex', sessionId: 'sess-ok-stream' }, () => okCodex())) { /* drain */ }
  check('successful openai-codex llm/stream keeps continuation', closedSessions.length === before, JSON.stringify(closedSessions.slice(before)));

  async function* failCodex() {
    yield { type: 'start' };
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED' } } };
  }
  for await (const _chunk of waterfall('llm/stream', { provider: 'openai-codex', sessionId: 'sess-stream-fail' }, () => failCodex())) { /* drain */ }
  check('failed openai-codex llm/stream drops continuation', closedSessions.includes('sess-stream-fail'), JSON.stringify(closedSessions));

  async function* otherProvider() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } } };
  }
  const beforeOther = closedSessions.length;
  for await (const _chunk of waterfall('llm/stream', { provider: 'aiwnawugrok', sessionId: 'sess-other' }, () => otherProvider())) { /* drain */ }
  check('non-codex llm/stream does not drop continuation', closedSessions.length === beforeOther, JSON.stringify(closedSessions.slice(beforeOther)));
}

const pause = await post(route, '/session-robustness/api/pause', {});
check('pause persists', pause.status === 200 && pause.body.config.paused === true && pause.body.persisted === true, JSON.stringify(pause.body));

const pausedDecision = await waterfall('agent/request-error', {
  agent, turn: 2, step: 1, provider: 'aiwnawugrok',
  failure: { code: 'TIMEOUT', message: 'request timed out' },
  signal: abort.signal,
}, () => Promise.resolve({ delegated: true }));
check('paused TIMEOUT delegates', pausedDecision && pausedDecision.delegated === true, JSON.stringify(pausedDecision));

const resume = await post(route, '/session-robustness/api/resume', {});
check('resume clears pause', resume.status === 200 && resume.body.config.paused === false && resume.body.config.enabled === true && resume.body.persisted === true, JSON.stringify(resume.body));

await post(route, '/session-robustness/api/update', { maxRetries: 1, initialDelayMs: 50, maxDelayMs: 50, jitterRatio: 0 });
const boundedAbort = makeAbort();
const p = {
  agent: { id: 'sess-2', session: { id: 'sess-2' } },
  turn: 9, step: 1, provider: 'x',
  failure: { code: 'TRANSPORT', message: 'reset' },
  signal: boundedAbort.signal,
};
const first = await waterfall('agent/request-error', p, () => Promise.resolve({ delegated: true }));
const second = await waterfall('agent/request-error', p, () => Promise.resolve({ delegated: true }));
check('maxRetries=1: first TRANSPORT retries', first && first.kind === 'retry', JSON.stringify(first));
check('maxRetries=1: second TRANSPORT delegates', second && second.delegated === true, JSON.stringify(second));

const cancelAbort = makeAbort();
const waiting = waterfall('agent/request-error', {
  agent: { id: 'sess-3', session: { id: 'sess-3' } },
  turn: 3, step: 1, provider: 'x',
  failure: { code: 'SERVER', message: '502' },
  signal: cancelAbort.signal,
}, () => Promise.resolve({ delegated: true }));
await delay(10);
cancelAbort.abort();
const cancelled = await waiting;
check('abort during backoff does not retry', cancelled === undefined, JSON.stringify(cancelled));

// Simulate official llm-retry sitting OUTER (registered first, Cordis
// shift-first): it retries twice then delegates. Our plugin is INNER
// (registered later) and must retry after that budget is gone.
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
settingsState.ns = null;
settingsState.value = null;
routes.length = 0;

function officialRetry() {
  let n = 0;
  return (payload, next) => {
    const code = payload.failure && payload.failure.code;
    if (!['TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'SERVER', 'EMPTY_RESPONSE'].includes(code)) return next();
    n += 1;
    if (n <= 2) return Promise.resolve({ kind: 'retry', from: 'official', n });
    return next();
  };
}

const ctx2 = makeCtx();
ctx2.on('agent/request-error', officialRetry());
await apply(ctx2);
await post(routes[0], '/session-robustness/api/update', { initialDelayMs: 40, maxDelayMs: 40, jitterRatio: 0, maxRetries: 0 });

const pOff = {
  agent: { id: 'sess-4', session: { id: 'sess-4' } },
  turn: 1, step: 1, provider: 'x',
  failure: { code: 'TIMEOUT', message: 'timed out' },
  signal: makeAbort().signal,
};
const r1 = await waterfall('agent/request-error', pOff, () => Promise.resolve(undefined));
const r2 = await waterfall('agent/request-error', pOff, () => Promise.resolve(undefined));
const r3 = await waterfall('agent/request-error', pOff, () => Promise.resolve(undefined));
check('official attempt 1 still owned by official', r1 && r1.from === 'official' && r1.n === 1, JSON.stringify(r1));
check('official attempt 2 still owned by official', r2 && r2.from === 'official' && r2.n === 2, JSON.stringify(r2));
check('after official budget, plugin retries', r3 && r3.kind === 'retry' && r3.from !== 'official', JSON.stringify(r3));

// ---- retry button: POST /retry + agent/pre-step suppression (contracts A1-A5) ----
const retryEntries = new Map();
function ev(type, data, seq) { return { type, data, seq }; }
function makeAgent(id, events, opts) {
  const calls = [];
  const agent = {
    id,
    status: (opts && opts.status) || 'idle',
    session: { id, snapshotEvents: () => events },
    followup: (msg) => { calls.push(msg); return undefined; },
    ctx: (opts && opts.ctx) || { systemPrompt: {} },
  };
  if (opts && opts.model) agent.model = opts.model;
  return { agent, calls };
}
const failEvents = [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'please retry me' }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'boo' } } }, 3),
];

// Fresh apply: isolate the pre-step listener from the earlier applies.
listeners.set('agent/pre-step', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ agents: { get: (id) => retryEntries.get(id) } }));
const retryRoute = routes[routes.length - 1];

check('resolveConfig default retrySuppressContext=lean', resolveConfig({}).retrySuppressContext === 'lean', JSON.stringify(resolveConfig({})));
check('resolveConfig full/off accepted, unknown falls back to lean', resolveConfig({ retrySuppressContext: 'full' }).retrySuppressContext === 'full' && resolveConfig({ retrySuppressContext: 'off' }).retrySuppressContext === 'off' && resolveConfig({ retrySuppressContext: 'nope' }).retrySuppressContext === 'lean', '');

const q0 = await post(retryRoute, '/session-robustness/api/retry', {});
check('retry missing sessionId -> 400 MISSING_SESSION_ID', q0.status === 400 && q0.body && q0.body.error === 'MISSING_SESSION_ID', JSON.stringify(q0.body));
const q1 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'nope' });
check('retry unknown session -> 409 NO_AGENT', q1.status === 409 && q1.body && q1.body.error === 'NO_AGENT', JSON.stringify(q1.body));

const busy = makeAgent('sess-busy', [], { status: 'running' });
retryEntries.set('sess-busy', busy.agent);
const q2 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-busy' });
check('retry running agent -> 409 BUSY', q2.status === 409 && q2.body && q2.body.error === 'BUSY', JSON.stringify(q2.body));

const ok = makeAgent('sess-ok', [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3),
]);
retryEntries.set('sess-ok', ok.agent);
const q3 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-ok' });
check('retry no failed turn -> 409 NO_FAILED_TURN', q3.status === 409 && q3.body && q3.body.error === 'NO_FAILED_TURN', JSON.stringify(q3.body));

const img = makeAgent('sess-img', [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', image: { file: 'x.png' } }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT' } } }, 3),
]);
retryEntries.set('sess-img', img.agent);
const q4 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-img' });
check('retry attachment-containing failed turn -> 200 (attachments never block continue)', q4.status === 200 && q4.body && q4.body.ok === true, JSON.stringify(q4.body));
check('attachment turn notice: session-robustness-retry + form notice; keeps text prefix, no user content', img.calls.length === 1 && img.calls[0].source && img.calls[0].source.kind === 'session-robustness-retry' && img.calls[0].source.form === 'notice' && img.calls[0].source.summary.includes('「see」') && !JSON.stringify(img.calls[0].content).includes('see'), JSON.stringify(img.calls[0]));

const fail = makeAgent('sess-fail', failEvents);
retryEntries.set('sess-fail', fail.agent);
const q5 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-fail', text: 'ignored' });
check('retry success -> 200 + rpcId', q5.status === 200 && q5.body && q5.body.ok === true && /^session-robustness-retry-/.test(String(q5.body.rpcId || '')), JSON.stringify(q5.body));
check('retry wakes with notice — user original NEVER re-sent, body.text ignored', fail.calls.length === 1 && fail.calls[0] && fail.calls[0].role === 'user' && Array.isArray(fail.calls[0].content) && fail.calls[0].content.length === 1 && fail.calls[0].content[0].type === 'text' && !fail.calls[0].content[0].text.includes('please retry me') && !fail.calls[0].content[0].text.includes('ignored') && fail.calls[0].content[0].text.includes('TIMEOUT') && fail.calls[0].content[0].text.includes('从消息末尾继续'), JSON.stringify(fail.calls[0]));
check('notice source: kind session-robustness-retry, form notice, rpcId, bound summary with code + prefix', fail.calls[0] && fail.calls[0].source && fail.calls[0].source.kind === 'session-robustness-retry' && fail.calls[0].source.form === 'notice' && fail.calls[0].source.rpcId === q5.body.rpcId && typeof fail.calls[0].source.summary === 'string' && fail.calls[0].source.summary.length <= 120 && fail.calls[0].source.summary.includes('TIMEOUT') && fail.calls[0].source.summary.includes('please retry me'), JSON.stringify(fail.calls[0] && fail.calls[0].source));
const noCode = makeAgent('sess-nocode', [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'x' } } }, 3),
]);
retryEntries.set('sess-nocode', noCode.agent);
const qnc = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-nocode' });
check('error without code -> code UNKNOWN in content + summary', qnc.status === 200 && noCode.calls[0] && noCode.calls[0].content && noCode.calls[0].content[0].text.includes('UNKNOWN') && noCode.calls[0].source && noCode.calls[0].source.summary.includes('UNKNOWN'), JSON.stringify(noCode.calls[0] && { c: noCode.calls[0].content, s: noCode.calls[0].source }));
const longOrig = makeAgent('sess-longorig', [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'P'.repeat(200) }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT' } } }, 3),
]);
retryEntries.set('sess-longorig', longOrig.agent);
const qlo = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-longorig' });
check('notice summary prefix capped at first 80 chars of the original', qlo.status === 200 && longOrig.calls[0] && longOrig.calls[0].source && longOrig.calls[0].source.summary.includes('P'.repeat(80) + '」') && !longOrig.calls[0].source.summary.includes('P'.repeat(81)), JSON.stringify(longOrig.calls[0] && longOrig.calls[0].source && longOrig.calls[0].source.summary));

const longCode = makeAgent('sess-longcode', [
  ev('turn/start', { turn: 1 }, 1),
  ev('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, 2),
  ev('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'E'.repeat(100) } } }, 3),
]);
retryEntries.set('sess-longcode', longCode.agent);
const qlc = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-longcode' });
check('notice summary bounded to CONTEXT_SUMMARY_MAX_CHARS=120 with ellipsis', qlc.status === 200 && longCode.calls[0] && longCode.calls[0].source && typeof longCode.calls[0].source.summary === 'string' && longCode.calls[0].source.summary.length === 120 && longCode.calls[0].source.summary.endsWith('…'), JSON.stringify(longCode.calls[0] && longCode.calls[0].source && longCode.calls[0].source.summary));

const q6 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-fail' });
check('retry in-flight -> 409 RETRY_INFLIGHT', q6.status === 409 && q6.body && q6.body.error === 'RETRY_INFLIGHT', JSON.stringify(q6.body));

const decision0 = await waterfall('agent/pre-step', { agent: fail.agent, turn: 2, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
  kind: 'enter',
  messages: [
    { id: fail.calls[0].id, role: 'user', content: fail.calls[0].content, source: fail.calls[0].source },
    { id: 'tc1', role: 'user', content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context', name: 'time-context' } },
    { id: 'sk1', role: 'user', content: [{ type: 'text', text: 'skills' }], source: { kind: 'skill-catalog', name: 'skill-catalog' } },
    { id: 'ai1', role: 'user', content: [{ type: 'text', text: 'AGENTS.md' }], source: { kind: 'agent-instructions', path: 'AGENTS.md' } },
  ],
}));
check('pre-step lean filters time-context/skill-catalog; keeps the wake notice + agent-instructions', decision0.messages.length === 2 && decision0.messages.map((m) => m.source && m.source.kind).join(',') === 'session-robustness-retry,agent-instructions', JSON.stringify(decision0.messages.map((m) => m.source && m.source.kind)));

const q7 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-fail' });
check('retry allowed again after pre-step consumed arm', q7.status === 200 && q7.body && q7.body.ok === true, JSON.stringify(q7.body));

// t11-④: a failed turn no longer at the message end -> NOT_LAST_TURN.
const movedOn = makeAgent('sess-movedon', [...failEvents, ev('turn/start', { turn: 2 }, 4), ev('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }, 5), ev('turn/end', { turn: 2, reason: { kind: 'completed' } }, 6)]);
retryEntries.set('sess-movedon', movedOn.agent);
const qm = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-movedon' });
check('failed turn followed by a completed turn -> 409 NOT_LAST_TURN', qm.status === 409 && qm.body && qm.body.error === 'NOT_LAST_TURN', JSON.stringify(qm.body));

const stale = makeAgent('sess-stale', failEvents);
retryEntries.set('sess-stale', stale.agent);
const qs = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-stale' });
check('retry stamps sess-stale', qs.status === 200, JSON.stringify(qs.body));
const staleDecision = await waterfall('agent/pre-step', { agent: stale.agent, turn: 2, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
  kind: 'enter',
  messages: [
    { id: 'new-user', role: 'user', content: [{ type: 'text', text: 'newer' }], source: { kind: 'user' } },
    { id: 'tcX', role: 'user', content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context', name: 'time-context' } },
  ],
}));
// t11-①: a preempting step does NOT disarm — the arm is deferred and kept.
check('preempting step (notice not claimed) passes through and keeps the arm (defer, never disarm)', staleDecision.messages.length === 2, JSON.stringify(staleDecision.messages && staleDecision.messages.map((m) => m.source && m.source.kind)));
const stRetry = await getJson(retryRoute, '/session-robustness/api/status');
check('status: no ARMED_STALE; pendingSessions lists the deferred arm', stRetry.status === 200 && stRetry.body && stRetry.body.retry && stRetry.body.retry.lastError === undefined && Array.isArray(stRetry.body.retry.pendingSessions) && stRetry.body.retry.pendingSessions.includes('sess-stale') && stRetry.body.retry.armedSessions.includes('sess-stale'), JSON.stringify(stRetry.body && stRetry.body.retry));
const qs2 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-stale' });
check('deferred arm still blocks a second notice (RETRY_INFLIGHT, no stacking)', qs2.status === 409 && qs2.body && qs2.body.error === 'RETRY_INFLIGHT', JSON.stringify(qs2.body));
// The pending notice finally claims its own later turn: the gate still filters
// per the mode frozen at arm time (lean here).
const staleClaim = await waterfall('agent/pre-step', { agent: stale.agent, turn: 3, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
  kind: 'enter',
  messages: [
    { id: 'notice1', role: 'user', content: [{ type: 'text', text: 'notice' }], source: { kind: 'session-robustness-retry', form: 'notice', rpcId: qs.body.rpcId } },
    { id: 'tcY', role: 'user', content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context', name: 'time-context' } },
    { id: 'skY', role: 'user', content: [{ type: 'text', text: 'skills' }], source: { kind: 'skill-catalog', name: 'skill-catalog' } },
    { id: 'aiY', role: 'user', content: [{ type: 'text', text: 'AGENTS.md' }], source: { kind: 'agent-instructions', path: 'AGENTS.md' } },
  ],
}));
check('deferred arm: notice claims a later turn and the original-mode filter still applies (lean)', staleClaim.messages.length === 2 && staleClaim.messages.map((m) => m.source && m.source.kind).join(',') === 'session-robustness-retry,agent-instructions', JSON.stringify(staleClaim.messages && staleClaim.messages.map((m) => m.source && m.source.kind)));
const stRetry2 = await getJson(retryRoute, '/session-robustness/api/status');
check('status: consumed arm leaves pendingSessions/armedSessions', stRetry2.status === 200 && stRetry2.body && stRetry2.body.retry && !stRetry2.body.retry.pendingSessions.includes('sess-stale') && !stRetry2.body.retry.armedSessions.includes('sess-stale'), JSON.stringify(stRetry2.body && stRetry2.body.retry));

const updF = await post(retryRoute, '/session-robustness/api/update', { retrySuppressContext: 'full' });
check('update accepts retrySuppressContext=full', updF.status === 200 && updF.body && updF.body.config && updF.body.config.retrySuppressContext === 'full', JSON.stringify(updF.body && updF.body.config));

let suppressed = 0;
let disposed = 0;
const full = makeAgent('sess-full', failEvents, { ctx: { systemPrompt: { suppressRuntimeContext: () => { suppressed += 1; return () => { disposed += 1; }; } } } });
retryEntries.set('sess-full', full.agent);
const qf = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-full' });
check('retry under full mode -> 200', qf.status === 200 && qf.body && qf.body.ok === true, JSON.stringify(qf.body));
const fullDecision = await waterfall('agent/pre-step', { agent: full.agent, turn: 2, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
  kind: 'enter',
  messages: [
    { id: full.calls[0].id, role: 'user', content: full.calls[0].content, source: full.calls[0].source },
    { id: 'rt1', role: 'user', content: [{ type: 'text', text: 'runtime' }], source: { kind: 'runtime-context', name: 'runtime-context' } },
    { id: 'ai2', role: 'user', content: [{ type: 'text', text: 'AGENTS.md' }], source: { kind: 'agent-instructions', path: 'AGENTS.md' } },
  ],
}));
check('pre-step full filters runtime-context too; wake notice survives', fullDecision.messages.length === 2 && fullDecision.messages.map((m) => m.source && m.source.kind).join(',') === 'session-robustness-retry,agent-instructions', JSON.stringify(fullDecision.messages.map((m) => m.source && m.source.kind)));
check('full mode took suppressRuntimeContext disposable', suppressed === 1, 'suppressed=' + suppressed);
await emitEvent('agent/status', { agent: full.agent, status: 'idle' });
check('idle disposes full suppression', disposed === 1, 'disposed=' + disposed);

const updO = await post(retryRoute, '/session-robustness/api/update', { retrySuppressContext: 'off' });
check('update accepts retrySuppressContext=off', updO.status === 200 && updO.body && updO.body.config && updO.body.config.retrySuppressContext === 'off', JSON.stringify(updO.body && updO.body.config));
const off = makeAgent('sess-off', failEvents);
retryEntries.set('sess-off', off.agent);
const qo = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-off' });
check('retry under off mode -> 200', qo.status === 200 && qo.body && qo.body.ok === true, JSON.stringify(qo.body));
const offDecision = await waterfall('agent/pre-step', { agent: off.agent, turn: 2, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
  kind: 'enter',
  messages: [
    { id: off.calls[0].id, role: 'user', content: off.calls[0].content, source: off.calls[0].source },
    { id: 'tcO', role: 'user', content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context', name: 'time-context' } },
  ],
}));
check('pre-step off leaves time-context intact (notice + time-context)', offDecision.messages.length === 2 && offDecision.messages.map((m) => m.source && m.source.kind).join(',') === 'session-robustness-retry,time-context', JSON.stringify(offDecision.messages && offDecision.messages.map((m) => m.source && m.source.kind)));

const disp = makeAgent('sess-disp', failEvents);
retryEntries.set('sess-disp', disp.agent);
const qd1 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-disp' });
check('retry stamps sess-disp', qd1.status === 200, JSON.stringify(qd1.body));
await emitEvent('agent/disposed', { agent: disp.agent });
const qd2 = await post(retryRoute, '/session-robustness/api/retry', { sessionId: 'sess-disp' });
check('agent/disposed releases retry arm', qd2.status === 200 && qd2.body && qd2.body.ok === true, JSON.stringify(qd2.body));

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
check('client registers conversation.input.right::session-retry with 继续上一轮 label', clientSrc.includes('"conversation.input.right"') && clientSrc.includes('"session-retry"') && clientSrc.includes('"继续上一轮"') && !clientSrc.includes('"重试上一条"'), '');
check('client tooltip: continue without replaying user text', clientSrc.includes('从中断处继续') && clientSrc.includes('不重复发送你的消息') && !clientSrc.includes('原样重发'), '');
check('client retry button calls host /retry with sessionId', clientSrc.includes('callHost("retry", { sessionId })'), '');
check('client shows persisted / memory-only outcome after save', clientSrc.includes('已持久化') && clientSrc.includes('仅本次会话生效'), '');

// ---- t4: config persistence contract (memory-first, never 500) ----
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx());
const pRoute = routes[routes.length - 1];

const st0 = await post(pRoute, '/session-robustness/api/status', {});
check('default retrySuppressContext=lean served by /status', st0.status === 200 && st0.body.config.retrySuppressContext === 'lean', JSON.stringify(st0.body.config));

const u1 = await post(pRoute, '/session-robustness/api/update', { retrySuppressContext: 'off' });
check('update persists volatile field via settings service', u1.status === 200 && u1.body.ok && u1.body.persisted === true && settingsState.value.retrySuppressContext === 'off' && u1.body.config.retrySuppressContext === 'off', JSON.stringify(u1.body));
const st1 = await post(pRoute, '/session-robustness/api/status', {});
check('status roundtrips persisted retrySuppressContext', st1.body.config.retrySuppressContext === 'off', JSON.stringify(st1.body.config));

const u2 = await post(pRoute, '/session-robustness/api/update', { initialDelayMs: 123, maxDelayMs: 456, jitterRatio: 0 });
check('backoff-only update: 200, memory-only persist, settings untouched', u2.status === 200 && u2.body.ok && u2.body.persisted === true && u2.body.config.initialDelayMs === 123 && !('initialDelayMs' in settingsState.value) && !('jitterRatio' in settingsState.value), JSON.stringify(u2.body));

settingsState.failUpdate = true;
const u3 = await post(pRoute, '/session-robustness/api/update', { retrySuppressContext: 'full' });
check('settings.update throws -> /update 200, config effective, persisted:false', u3.status === 200 && u3.body.ok && u3.body.config.retrySuppressContext === 'full' && u3.body.persisted === false && typeof u3.body.persistError === 'string', JSON.stringify(u3.body));
const st2 = await post(pRoute, '/session-robustness/api/status', {});
check('memory-first config visible in /status despite persist failure', st2.body.config.retrySuppressContext === 'full', JSON.stringify(st2.body.config));
settingsState.failUpdate = false;

// external edit through the native settings UI -> document-updated resync
settingsState.value = { ...settingsState.value, retrySuppressContext: 'off' };
settingsState.revision += 1;
await emitEvent('settings/document-updated', 'session-robustness');
const st3 = await post(pRoute, '/session-robustness/api/status', {});
check('external settings edit resyncs current', st3.body.config.retrySuppressContext === 'off', JSON.stringify(st3.body.config));

// restart re-reads the profile entry
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx({ entryConfig: { retrySuppressContext: 'full' } }));
const st4 = await post(routes[routes.length - 1], '/session-robustness/api/status', {});
check('startup reads initial config from profile entry', st4.body.config.retrySuppressContext === 'full', JSON.stringify(st4.body.config));

// settings service absent -> plugin-local JSON persistence + restart read
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx({ settings: false }));
await apply(makeCtx({ settings: false }));
const jStore = lastStoreDir;
const j1 = await post(routes[routes.length - 1], '/session-robustness/api/update', { retrySuppressContext: 'off' });
const jsonPath = join(jStore, 'session-robustness.json');
check('settings-less update persists to local JSON (node:fs store)', j1.status === 200 && j1.body.ok && j1.body.persisted === true && j1.body.via === 'json' && readFileSync(jsonPath, 'utf8').includes('"retrySuppressContext": "off"'), JSON.stringify({ status: j1.status, persisted: j1.body && j1.body.persisted, via: j1.body && j1.body.via, file: jsonPath }));
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx({ settings: false, storeDir: jStore }));
const stJ = await post(routes[routes.length - 1], '/session-robustness/api/status', {});
check('restart re-reads local JSON config', stJ.body.config.retrySuppressContext === 'off', JSON.stringify(stJ.body.config));
check('restart configSource -> via json, settable false, real jsonPath', stJ.body.configSource && stJ.body.configSource.via === 'json' && stJ.body.configSource.settable === false && stJ.body.configSource.ns === 'session-robustness' && stJ.body.configSource.describeNsCount === 0 && stJ.body.configSource.jsonPath === jsonPath, JSON.stringify(stJ.body.configSource));

// ---- t6 (0.1.9): storage-independent persistence — no path may 500 ----
// describe() WITHOUT our ns -> settable=false -> JSON is the authority.
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx({ describeEntries: 'other' }));
const ndRoute = routes[routes.length - 1];
const nd0 = await getJson(ndRoute, '/session-robustness/api/status');
check('describe w/o our ns -> configSource.settable=false, via=memory-only', nd0.body.configSource && nd0.body.configSource.settable === false && nd0.body.configSource.via === 'memory-only' && nd0.body.configSource.ns === 'session-robustness' && nd0.body.configSource.describeNsCount === 1 && nd0.body.configSource.jsonPath === join(lastStoreDir, 'session-robustness.json'), JSON.stringify(nd0.body.configSource));
const ndJsonPath = join(lastStoreDir, 'session-robustness.json');
const nd1 = await post(ndRoute, '/session-robustness/api/update', { retrySuppressContext: 'off' });
check('no-ns describe -> update 200, persisted via JSON', nd1.status === 200 && nd1.body.ok && nd1.body.persisted === true && nd1.body.via === 'json' && nd1.body.config.retrySuppressContext === 'off' && readFileSync(ndJsonPath, 'utf8').includes('"retrySuppressContext": "off"'), JSON.stringify(nd1.body));
const nd2 = await getJson(ndRoute, '/session-robustness/api/status');
check('after JSON persist -> configSource.via=json (file is authority)', nd2.body.configSource && nd2.body.configSource.via === 'json' && nd2.body.config.retrySuppressContext === 'off', JSON.stringify(nd2.body.configSource));
const nd3 = await post(ndRoute, '/session-robustness/api/pause', {});
check('pause under JSON authority -> 200 persisted:true', nd3.status === 200 && nd3.body.persisted === true && nd3.body.config.paused === true, JSON.stringify(nd3.body));

// describe() WITH our ns -> settings path: configSource.via=settings.
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx());
const sRoute = routes[routes.length - 1];
const s0 = await getJson(sRoute, '/session-robustness/api/status');
check('describe with ns -> configSource.settable=true, via=settings', s0.body.configSource && s0.body.configSource.settable === true && s0.body.configSource.via === 'settings' && s0.body.configSource.describeNsCount === 1 && typeof s0.body.configSource.jsonPath === 'string', JSON.stringify(s0.body.configSource));
const s1 = await post(sRoute, '/session-robustness/api/update', { retrySuppressContext: 'full' });
check('settings update -> 200 persisted via settings + configSource.via=settings', s1.status === 200 && s1.body.persisted === true && s1.body.via === 'settings' && s1.body.configSource.via === 'settings' && settingsState.value.retrySuppressContext === 'full', JSON.stringify(s1.body));

// REAL durable failure (store parent is a regular file -> mkdir ENOTDIR):
// /update must still 200 with persisted:false and config effective.
const badParent = join(tmpdir(), 'dsh-session-robustness-smoke-parent-' + process.pid);
writeFileSync(badParent, 'not a directory');
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
await apply(makeCtx({ settings: false, storeDir: join(badParent, 'profiles/web') }));
const bRoute = routes[routes.length - 1];
const b1 = await post(bRoute, '/session-robustness/api/update', { retrySuppressContext: 'off' });
check('durable write failure -> /update 200 persisted:false + config effective', b1.status === 200 && b1.body.ok && b1.body.persisted === false && typeof b1.body.persistError === 'string' && b1.body.config.retrySuppressContext === 'off' && b1.body.configSource.via === 'memory-only', JSON.stringify(b1.body));
const b2 = await getJson(bRoute, '/session-robustness/api/status');
check('config effective in /status despite write failure', b2.body.config.retrySuppressContext === 'off' && b2.body.configSource.via === 'memory-only', JSON.stringify({ config: b2.body.config, cs: b2.body.configSource }));
rmSync(badParent, { force: true });

// ---- v0.3.0 manual approval (人工放行, 同轮重试): S1-S8 ----
// Unified hold gate (裁定 1): hold iff manualApproval && code NOT in NEVER_RETRY
// && (not auto-retryable || auto budget exhausted), capped per turn by
// maxManualApprovals. A retry release is a same-turn {kind:'retry'}: NOTHING is
// appended (S3 zero-append: no followup, no notice). Cancel/timeout/abort/pause
// resolve undefined and the turn ends through its existing error path.
// NOTE: hold state (holds/manualReleases/released) is PER-APPLY — a waterfall's
// recover listener and the route handlers must come from the SAME apply().
function mkProbe(id) {
  const calls = [];
  const agent = { id, session: { id }, followup: (m) => { calls.push(m); return undefined; } };
  return { agent, calls };
}
function heldPayload(agent, over) {
  return Object.assign({
    agent,
    turn: 1,
    step: 1,
    provider: 'pi-ai',
    failure: { code: 'PI_AI_ERROR', message: '该请求包含违规内容或参数错误（中文 422 非瞬时文案）。' },
    signal: new AbortController().signal,
  }, over || {});
}
const delayMs = (ms) => new Promise((r) => setTimeout(r, ms));

// S1 — manualApproval=false (default, 裁定 2): byte-equivalent to v0.2.0 —
// the hold branch never runs; non-retryable failures still delegate.
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: false } }));
const s1Route = routes[routes.length - 1];
let inner1 = 0;
const s1p = mkProbe('s1-no-hold');
const sr1 = await waterfall('agent/request-error', heldPayload(s1p.agent), () => { inner1 += 1; return { delegated: true }; });
check('S1 manualApproval=false: non-retryable failure delegates (v0.2.0 equivalent, no hold)', sr1 && sr1.delegated === true && inner1 === 1 && s1p.calls.length === 0, JSON.stringify(sr1));
const sst1 = await getJson(s1Route, '/session-robustness/api/status');
check('S1 defaults: manualApproval=false, holdTimeoutMs=180000, maxManualApprovals=1, heldSessions always present', sst1.body.config.manualApproval === false && sst1.body.config.holdTimeoutMs === 180000 && sst1.body.config.maxManualApprovals === 1 && Array.isArray(sst1.body.heldSessions) && sst1.body.heldSessions.length === 0, JSON.stringify({ c: sst1.body.config, h: sst1.body.heldSessions }));
const sr1b = await post(s1Route, '/session-robustness/api/release', { sessionId: 's1-no-hold' });
check('S1 /release with manualApproval off -> 409 CONFLICT_MODE', sr1b.status === 409 && sr1b.body && sr1b.body.error === 'CONFLICT_MODE', JSON.stringify(sr1b.body));

// S2 — decision table (裁定 1) with manualApproval=true, fast backoff.
const hProbes = new Map();
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: true }, agents: { get: (id) => hProbes.get(id) } }));
const hRoute = routes[routes.length - 1];
await post(hRoute, '/session-robustness/api/update', { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 });

// S2 (b): NEVER_RETRY (AUTH) never holds.
let innerAuth = 0;
const s2a = mkProbe('s2-auth');
const rAuth = await waterfall('agent/request-error', heldPayload(s2a.agent, { failure: { code: 'AUTH', message: 'bad key' } }), () => { innerAuth += 1; return { delegated: true }; });
check('S2 (b) NEVER_RETRY AUTH never holds (delegates to error turn)', rAuth && rAuth.delegated === true && innerAuth === 1, JSON.stringify(rAuth));
let stAuth = await getJson(hRoute, '/session-robustness/api/status');
check('S2 (b) heldSessions empty after AUTH', stAuth.body.heldSessions.length === 0, JSON.stringify(stAuth.body.heldSessions));

// S2 (c-1): retryable + unbounded budget -> auto retry, never held.
const s2t = mkProbe('s2-timeout');
const rT = await waterfall('agent/request-error', heldPayload(s2t.agent, { failure: { code: 'TIMEOUT', message: 'timed out' } }), () => Promise.resolve({ delegated: true }));
check('S2 (c-1) retryable + unbounded budget: auto retry, never held', rT && rT.kind === 'retry', JSON.stringify(rT));

// S2 (c-2): auto budget exhausted (maxRetries=1): attempt 1 auto, attempt 2 holds.
await post(hRoute, '/session-robustness/api/update', { maxRetries: 1 });
const s2e = mkProbe('s2-exhausted');
const ePayload = heldPayload(s2e.agent, { failure: { code: 'TIMEOUT', message: 'timed out again' } });
const rE1 = await waterfall('agent/request-error', ePayload, () => Promise.resolve({ delegated: true }));
check('S2 (c-2) budget left: attempt 1 auto retries', rE1 && rE1.kind === 'retry', JSON.stringify(rE1));
const rE2P = waterfall('agent/request-error', ePayload, () => Promise.resolve({ delegated: true }));
await delayMs(25);
let stE = await getJson(hRoute, '/session-robustness/api/status');
check('S2 (c-2) budget exhausted: hold entered (heldSessions contains s2-exhausted)', stE.body.heldSessions.some((h) => h.sessionId === 's2-exhausted'), JSON.stringify(stE.body.heldSessions));
const relE = await post(hRoute, '/session-robustness/api/release', { sessionId: 's2-exhausted', action: 'retry' });
check('S2 (c-2) release 200 action=retry', relE.status === 200 && relE.body.ok === true && relE.body.action === 'retry', JSON.stringify(relE.body));
const rE2 = await rE2P;
check('S2 (c-2) held release resolves same-turn retry', rE2 && rE2.kind === 'retry', JSON.stringify(rE2));
const rE3 = await waterfall('agent/request-error', ePayload, () => Promise.resolve({ delegated: true }));
check('S2 (c-2) after maxManualApprovals release, next failure delegates (cap reached, no re-hold)', rE3 && rE3.delegated === true, JSON.stringify(rE3));

// S2 (c-3): non-retryable failure holds directly; cancel resolves undefined.
const s2n = mkProbe('s2-nonretryable');
const rNP = waterfall('agent/request-error', heldPayload(s2n.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
let stN = await getJson(hRoute, '/session-robustness/api/status');
check('S2 (c-3) non-retryable failure holds directly', stN.body.heldSessions.some((h) => h.sessionId === 's2-nonretryable'), JSON.stringify(stN.body.heldSessions));
const relN = await post(hRoute, '/session-robustness/api/release', { sessionId: 's2-nonretryable', action: 'cancel' });
check('S2 (c-3) cancel release 200 action=cancel', relN.status === 200 && relN.body.action === 'cancel', JSON.stringify(relN.body));
const rN = await rNP;
check('S2 (c-3) cancel resolves undefined (error turn)', rN === undefined, JSON.stringify(rN));

// S3 — held + after release: ZERO followup/appends; the decision is a bare
// {kind:'retry'}, the host loop rebuilds the request from the derived history.
const s3 = mkProbe('s3-zero-append');
const r3P = waterfall('agent/request-error', heldPayload(s3.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
check('S3 zero append while held', s3.calls.length === 0, 'calls=' + s3.calls.length);
const rel3 = await post(hRoute, '/session-robustness/api/release', { sessionId: 's3-zero-append', action: 'retry' });
check('S3 release 200', rel3.status === 200, JSON.stringify(rel3.body));
const sr3 = await r3P;
await delayMs(10);
check('S3 zero append after release (retry decision only, no followup/notice)', sr3 && sr3.kind === 'retry' && s3.calls.length === 0, 'decision=' + JSON.stringify(sr3) + ' calls=' + s3.calls.length);

// S4 — heldSessions full field set; messagePreview <= 120; POST /status too.
// status 400 (not 422): a 422 is a request-shape rejection the hold gate must
// refuse (covered by S13); 400 still exercises the httpStatus field.
const s4 = mkProbe('s4-fields');
const r4P = waterfall('agent/request-error', heldPayload(s4.agent, { failure: { code: 'PI_AI_ERROR', message: 'x'.repeat(300), status: 400 } }), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const sst4 = await getJson(hRoute, '/session-robustness/api/status');
const h4 = (sst4.body.heldSessions || []).find((h) => h.sessionId === 's4-fields');
check('S4 heldSessions field set complete', h4 && typeof h4.holdId === 'string' && h4.holdId.startsWith('hold-') && typeof h4.since === 'number' && typeof h4.deadlineAt === 'number' && h4.deadlineAt >= h4.since && h4.code === 'PI_AI_ERROR' && h4.httpStatus === 400 && typeof h4.messagePreview === 'string' && h4.releasesSoFar === 0 && h4.maxManualApprovals === 1, JSON.stringify(h4));
check('S4 messagePreview bounded to 120 chars', h4 && h4.messagePreview.length === 120 && h4.messagePreview.endsWith('…'), JSON.stringify(h4 && h4.messagePreview));
const st4p = await post(hRoute, '/session-robustness/api/status', {});
check('S4 POST /status also reports heldSessions', st4p.body.heldSessions.some((h) => h.sessionId === 's4-fields'), '');
await post(hRoute, '/session-robustness/api/release', { sessionId: 's4-fields', action: 'cancel' });
await r4P;

// S4b — holdTimeoutMs=0 -> deadlineAt null + heldWithoutTimeout:true (裁定 2).
// This apply ALSO carries the agents service so S5/S7b can use its routes: a
// waterfall's recover listener and the release/pause/retry routes must share
// one apply (hold state is per-apply).
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: true, holdTimeoutMs: 0 }, agents: { get: (id) => hProbes.get(id) } }));
const s0Route = routes[routes.length - 1];
const s4n = mkProbe('s4-notimeout');
const r4nP = waterfall('agent/request-error', heldPayload(s4n.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const sst4n = await getJson(s0Route, '/session-robustness/api/status');
const h4n = (sst4n.body.heldSessions || []).find((h) => h.sessionId === 's4-notimeout');
check('S4b holdTimeoutMs=0: deadlineAt null + heldWithoutTimeout:true', h4n && h4n.deadlineAt === null && h4n.heldWithoutTimeout === true, JSON.stringify(h4n));
await post(s0Route, '/session-robustness/api/release', { sessionId: 's4-notimeout', action: 'cancel' });
await r4nP;

// S5 — 409 universe on s0Route: NOT_HELD, ALREADY_RELEASED (double-click race),
// and POST /retry while held -> CONFLICT_MODE (the UI must use the dock).
const s5a = await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-unknown' });
check('S5 /release unknown session -> 409 NOT_HELD', s5a.status === 409 && s5a.body.error === 'NOT_HELD', JSON.stringify(s5a.body));
const s5 = mkProbe('s5-double');
const r5P = waterfall('agent/request-error', heldPayload(s5.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const rel51 = await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-double', action: 'retry' });
check('S5 first release 200', rel51.status === 200 && rel51.body.action === 'retry', JSON.stringify(rel51.body));
await r5P;
const rel52 = await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-double', action: 'retry' });
check('S5 second release (double-click race) -> 409 ALREADY_RELEASED', rel52.status === 409 && rel52.body.error === 'ALREADY_RELEASED', JSON.stringify(rel52.body));
const s5b = await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-double' });
check('S5 third release still ALREADY_RELEASED', s5b.status === 409 && s5b.body.error === 'ALREADY_RELEASED', JSON.stringify(s5b.body));
const s5h = mkProbe('s5-held');
hProbes.set('s5-held', s5h.agent);
const r5hP = waterfall('agent/request-error', heldPayload(s5h.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const rt = await post(s0Route, '/session-robustness/api/retry', { sessionId: 's5-held' });
check('S5 POST /retry while held -> 409 CONFLICT_MODE (use dock)', rt.status === 409 && rt.body.error === 'CONFLICT_MODE', JSON.stringify(rt.body));
// S10 — captain final fix: /release validates action BEFORE any hold lookup.
const rbogus = await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-held', action: 'bogus' });
check('S10 /release unknown action while held -> 400 INVALID_ACTION', rbogus.status === 400 && rbogus.body.error === 'INVALID_ACTION', JSON.stringify(rbogus.body));
const rnb = await post(s0Route, '/session-robustness/api/release', { sessionId: 'never-held-xyz', action: 'bogus' });
check('S10 INVALID_ACTION precedes NOT_HELD (no hold required)', rnb.status === 400 && rnb.body.error === 'INVALID_ACTION', JSON.stringify(rnb.body));
await post(s0Route, '/session-robustness/api/release', { sessionId: 's5-held', action: 'cancel' });
await r5hP;

// S11 — human takeover (人工接管即放行, t16): while held, a REAL queued user
// message (user/message + source.kind 'user') settles the hold as undefined
// IMMEDIATELY so the queued message enters the next turn; our own retry notice
// (session-robustness-retry) and injected context rows never trigger it.
const s11h = mkProbe('s11-held');
hProbes.set('s11-held', s11h.agent);
const r11P = waterfall('agent/request-error', heldPayload(s11h.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const sst11a = await getJson(s0Route, '/session-robustness/api/status');
check('S11 hold live before takeover', (sst11a.body.heldSessions || []).some((h) => h.sessionId === 's11-held'), JSON.stringify(sst11a.body.heldSessions));
emitEvent('session/event', { id: 's11-held' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'session-robustness-retry' } } });
const sst11b = await getJson(s0Route, '/session-robustness/api/status');
check('S11 own retry notice does NOT settle the hold', (sst11b.body.heldSessions || []).some((h) => h.sessionId === 's11-held'), JSON.stringify(sst11b.body.heldSessions));
emitEvent('session/event', { id: 's11-held' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'runtime-context' } } });
const sst11c = await getJson(s0Route, '/session-robustness/api/status');
check('S11 injected context row does NOT settle the hold', (sst11c.body.heldSessions || []).some((h) => h.sessionId === 's11-held'), JSON.stringify(sst11c.body.heldSessions));
emitEvent('session/event', { id: 's11-held' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } });
const sst11d = await getJson(s0Route, '/session-robustness/api/status');
check('S11 real user message settles the hold immediately (takeover)', !(sst11d.body.heldSessions || []).some((h) => h.sessionId === 's11-held'), JSON.stringify(sst11d.body.heldSessions));
const he11 = (sst11d.body.holdEnds || []).find((e) => e.sessionId === 's11-held');
check('S11 /status holdEnds records endReason takeover', !!he11 && he11.endReason === 'takeover' && typeof he11.at === 'number' && typeof he11.code === 'string', JSON.stringify(sst11d.body.holdEnds || null));
const r11 = await r11P;
check('S11 takeover settles undefined (error turn, queued message next)', r11 === undefined, JSON.stringify(r11));

// S12 — /stop 真中断 (v0.3.1, t19): /pause only cancels OUR backoff wait — it
// cannot interrupt an in-flight LLM request (only the turn's phase.abort can,
// via agent.cancel({kind:'user'}), the same call the GUI stop button makes)
// and a paused turn, as a downstream waterfall listener, returns control to
// the official llm-retry which keeps retrying. /stop = real interrupt +
// clears our live/attempts/armed/hold. Three states: no agent -> 409 NO_AGENT;
// idle -> 200 stopped:false reason IDLE; otherwise cancel -> 200 stopped:true.
const st12a = await post(s0Route, '/session-robustness/api/stop', { sessionId: 's12-ghost' });
check('S12 /stop no agent -> 409 NO_AGENT', st12a.status === 409 && st12a.body.error === 'NO_AGENT', JSON.stringify(st12a.body));
const s12idle = { id: 's12-idle', session: { id: 's12-idle' }, status: 'idle' };
hProbes.set('s12-idle', s12idle);
const st12b = await post(s0Route, '/session-robustness/api/stop', { sessionId: 's12-idle' });
check('S12 /stop idle -> 200 stopped:false reason IDLE', st12b.status === 200 && st12b.body.ok === true && st12b.body.stopped === false && st12b.body.reason === 'IDLE', JSON.stringify(st12b.body));
const s12calls = [];
const s12run = { ...mkProbe('s12-run').agent, status: 'running', cancel: (cause) => { s12calls.push(cause); } };
hProbes.set('s12-run', s12run);
const s12holdP = waterfall('agent/request-error', heldPayload(s12run), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const st12c0 = await getJson(s0Route, '/session-robustness/api/status');
check('S12 running session held before /stop', (st12c0.body.heldSessions || []).some((h) => h.sessionId === 's12-run'), JSON.stringify(st12c0.body.heldSessions));
const st12c = await post(s0Route, '/session-robustness/api/stop', { sessionId: 's12-run' });
check('S12 /stop running -> 200 stopped:true', st12c.status === 200 && st12c.body.ok === true && st12c.body.stopped === true, JSON.stringify(st12c.body));
check('S12 agent.cancel received {kind:"user"}', s12calls.length === 1 && s12calls[0] && s12calls[0].kind === 'user', JSON.stringify(s12calls));
const st12d = await getJson(s0Route, '/session-robustness/api/status');
check('S12 /stop clears hold (no heldSessions row for s12-run)', !(st12d.body.heldSessions || []).some((h) => h.sessionId === 's12-run'), JSON.stringify(st12d.body.heldSessions));
check('S12 /stop clears live (no active row for s12-run)', !(st12d.body.active || []).some((a) => a.sessionId === 's12-run'), JSON.stringify(st12d.body.active));
const he12 = (st12d.body.holdEnds || []).find((e) => e.sessionId === 's12-run');
check('S12 holdEnds records endReason stop', !!he12 && he12.endReason === 'stop', JSON.stringify(he12 || null));
const r12 = await s12holdP;
check('S12 /stop settles the held turn undefined (error path ends it)', r12 === undefined, JSON.stringify(r12));
// client static: dock 停止本轮 = pause then stop (serial, first failure
// continues); held 取消 falls back to /stop on NOT_HELD; tooltip copy.
const clientSrc12 = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
check('S12 client dock button 停止本轮 + pause->stop serial', clientSrc12.includes('停止本轮') && clientSrc12.includes('callHost("pause", {}).catch') && clientSrc12.includes('callHost("stop", { sessionId })'), '');
check('S12 client tooltip 停止自动重试并结束本轮（不会重发你的消息）', clientSrc12.includes('停止自动重试并结束本轮（不会重发你的消息）'), '');
check('S12 held cancel falls back to /stop on NOT_HELD', clientSrc12.includes('action !== "cancel"') && clientSrc12.includes('callHost("stop", { sessionId })'), '');

// S8 — NEVER_RETRY QUOTA never holds even with manualApproval on (hRoute config;
// delegated outcome robust to which listener ran the gate).
let inner8 = 0;
const s8 = mkProbe('s8-quota');
const r8 = await waterfall('agent/request-error', heldPayload(s8.agent, { failure: { code: 'QUOTA', message: 'budget exhausted' } }), () => { inner8 += 1; return { delegated: true }; });
check('S8 QUOTA (NEVER_RETRY) never holds with manualApproval on', r8 && r8.delegated === true && inner8 === 1, JSON.stringify(r8));

// S7b — /pause while held releases via the fused abort (R6) -> undefined. The
// hold and the pause route must share one apply: s0Route.
const s7b = mkProbe('s7-abort');
const r7bP = waterfall('agent/request-error', heldPayload(s7b.agent), () => Promise.resolve({ delegated: true }));
await delayMs(25);
const st7a = await getJson(s0Route, '/session-robustness/api/status');
check('S7 held before pause', st7a.body.heldSessions.some((h) => h.sessionId === 's7-abort'), '');
await post(s0Route, '/session-robustness/api/pause', {});
const r7b = await r7bP;
check('S7 /pause during hold releases undefined (fused abort)', r7b === undefined, JSON.stringify(r7b));
const st7b = await getJson(s0Route, '/session-robustness/api/status');
check('S7 hold cleared after pause', st7b.body.heldSessions.length === 0, '');

// S6 — holdTimeoutMs small -> resolves undefined (error turn), hold cleared.
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: true, holdTimeoutMs: 60 } }));
const s6Route = routes[routes.length - 1];
const s6 = mkProbe('s6-timeout');
const r6P = waterfall('agent/request-error', heldPayload(s6.agent), () => Promise.resolve({ delegated: true }));
// The hold timer is unref'd (host keeps the loop alive; tests may not) — hold
// a ref'd keepalive so the 60ms timeout actually fires while we await.
const keepalive6 = setInterval(() => {}, 100);
const r6 = await r6P; // resolves via the 60ms hold timer
clearInterval(keepalive6);
check('S6 hold timeout resolves undefined (error turn)', r6 === undefined, JSON.stringify(r6));
const st6 = await getJson(s6Route, '/session-robustness/api/status');
check('S6 hold cleared after timeout', st6.body.heldSessions.length === 0, JSON.stringify(st6.body.heldSessions));

// S7a — paused: never held (gate short-circuits before the hold branch).
listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: true, paused: true } }));
const s7Route = routes[routes.length - 1];
let inner7 = 0;
const s7 = mkProbe('s7-paused');
const r7 = await waterfall('agent/request-error', heldPayload(s7.agent), () => { inner7 += 1; return { delegated: true }; });
check('S7 paused: never held (delegates to error turn)', r7 && r7.delegated === true && inner7 === 1, JSON.stringify(r7));
const st7 = await getJson(s7Route, '/session-robustness/api/status');
check('S7 heldSessions empty while paused', st7.body.heldSessions.length === 0, JSON.stringify(st7.body.heldSessions));

// S9 — D1 regression: NON-canonical NEVER_RETRY spellings never hold (normalized
// via isNeverRetryCode; invalid_api_key covered by the INVALID_API_KEY entry).listeners.set('agent/request-error', []);
listeners.set('agent/request-finish', []);
listeners.set('agent/pre-step', []);
listeners.set('llm/stream', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({ entryConfig: { manualApproval: true } }));
const s9Route = routes[routes.length - 1];
let inner9 = 0;
const s9a = mkProbe('s9-auth-lower');
const r9a = await waterfall('agent/request-error', heldPayload(s9a.agent, { failure: { code: 'auth', message: 'lowercase auth variant' } }), () => { inner9 += 1; return { delegated: true }; });
check('S9 lowercase NEVER_RETRY spelling never holds (delegates)', r9a && r9a.delegated === true && inner9 === 1, JSON.stringify(r9a));
let inner9b = 0;
const s9b = mkProbe('s9-invalid-key');
const r9b = await waterfall('agent/request-error', heldPayload(s9b.agent, { failure: { code: 'invalid_api_key', message: 'No API key for provider' } }), () => { inner9b += 1; return { delegated: true }; });
check('S9 invalid_api_key (credential family) never holds (delegates)', r9b && r9b.delegated === true && inner9b === 1, JSON.stringify(r9b));
const st9 = await getJson(s9Route, '/session-robustness/api/status');
check('S9 heldSessions empty after both spellings', st9.body.heldSessions.length === 0, JSON.stringify(st9.body.heldSessions));

// S13 — v0.3.2: a request-shape (protocol 422) failure never enters the human
// hold: a same-turn release rebuilds the identical rejected body (the
// 0b614b45 futile-release loop). It also must not auto-retry; it delegates
// straight to the error turn, where the client disables 继续上一轮 (message
// mirror). Same apply as S9 (manualApproval=true, maxManualApprovals=1).
let inner13 = 0;
const s13a = mkProbe('s13-protocol');
const r13a = await waterfall('agent/request-error', heldPayload(s13a.agent, { failure: { code: 'PI_AI_ERROR', message: '422: {"message":"模型请求失败，请稍后重试或更换模型。","type":"api_error"}' } }), () => { inner13 += 1; return { delegated: true }; });
check('S13 masked 422 delegates without holding', r13a && r13a.delegated === true && inner13 === 1, JSON.stringify(r13a));
let inner13b = 0;
const s13b = mkProbe('s13-status-422');
const r13b = await waterfall('agent/request-error', heldPayload(s13b.agent, { failure: { code: 'PI_AI_ERROR', message: 'opaque gateway body', status: 422 } }), () => { inner13b += 1; return { delegated: true }; });
check('S13 failure.status 422 delegates without holding', r13b && r13b.delegated === true && inner13b === 1, JSON.stringify(r13b));
const st13 = await getJson(s9Route, '/session-robustness/api/status');
check('S13 heldSessions empty after both protocol failures', st13.body.heldSessions.length === 0, JSON.stringify(st13.body.heldSessions));

// S14 — v0.4.0: retryNoticeVisibility three tiers. The wake notice may keep the
// full continue instruction ('full', default = byte-identical to v0.3.2), shrink
// to one line ('minimal'), or carry NO content block at all ('invisible', the
// loop-trigger text never reaching the model) — the last only when the agent's
// current provider is explicitly allowlisted (empty user rows 400 on OpenAI /
// Anthropic serializers; only the DeepSeek Messages serializer drops them).
{
  const visCfg = { retryNoticeVisibility: 'invisible', retryNoticeInvisibleProviders: ['deepseek-official', ' Aside-Gateway-1 '] };
  check('S14 resolveNoticeVisibility: allowlisted provider (case/space-insensitive) stays invisible',
    resolveNoticeVisibility(visCfg, 'DeepSeek-Official') === 'invisible' && resolveNoticeVisibility(visCfg, 'aside-gateway-1') === 'invisible', '');
  check('S14 resolveNoticeVisibility: unlisted provider degrades to minimal',
    resolveNoticeVisibility(visCfg, 'codex') === 'minimal' && resolveNoticeVisibility(visCfg, 'claude-code') === 'minimal', '');
  check('S14 resolveNoticeVisibility: unknown provider (empty) degrades to minimal',
    resolveNoticeVisibility(visCfg, '') === 'minimal' && resolveNoticeVisibility(visCfg, undefined) === 'minimal', '');
  check('S14 resolveNoticeVisibility: empty allowlist never yields invisible',
    resolveNoticeVisibility({ retryNoticeVisibility: 'invisible', retryNoticeInvisibleProviders: [] }, 'deepseek-official') === 'minimal', '');
  check('S14 resolveNoticeVisibility: full/minimal pass through regardless of provider',
    resolveNoticeVisibility({ retryNoticeVisibility: 'full', retryNoticeInvisibleProviders: [] }, 'x') === 'full'
    && resolveNoticeVisibility({ retryNoticeVisibility: 'minimal', retryNoticeInvisibleProviders: ['x'] }, 'x') === 'minimal', '');
  check('S14 resolveConfig default retryNoticeVisibility=full, invalid falls back',
    resolveConfig({}).retryNoticeVisibility === 'full' && resolveConfig({ retryNoticeVisibility: 'bogus' }).retryNoticeVisibility === 'full'
    && resolveConfig({ retryNoticeVisibility: 'invisible' }).retryNoticeVisibility === 'invisible', '');
  check('S14 resolveConfig default retryNoticeInvisibleProviders=[], non-strings dropped',
    Array.isArray(resolveConfig({}).retryNoticeInvisibleProviders) && resolveConfig({}).retryNoticeInvisibleProviders.length === 0
    && resolveConfig({ retryNoticeInvisibleProviders: ['a', 3, null, 'a'] }).retryNoticeInvisibleProviders.join(',') === 'a', '');
  check('S14 RETRY_NOTICE_VISIBILITIES is the closed three-tier list',
    RETRY_NOTICE_VISIBILITIES.join(',') === 'full,minimal,invisible', JSON.stringify(RETRY_NOTICE_VISIBILITIES));
  const fullMsg = retryNoticeMessage('rpc-a', 'TIMEOUT', 'hi', 'full');
  const minMsg = retryNoticeMessage('rpc-b', 'TIMEOUT', 'hi', 'minimal');
  const invMsg = retryNoticeMessage('rpc-c', 'TIMEOUT', 'hi', 'invisible');
  check('S14 retryNoticeMessage full: one text block with the detailed instruction',
    fullMsg.content.length === 1 && fullMsg.content[0].text.includes('从消息末尾继续'), JSON.stringify(fullMsg.content));
  check('S14 retryNoticeMessage minimal: one short line, code kept, detail dropped',
    minMsg.content.length === 1 && minMsg.content[0].text.includes('TIMEOUT') && minMsg.content[0].text.includes('请从中断处继续') && !minMsg.content[0].text.includes('不要重复已完成步骤'), JSON.stringify(minMsg.content));
  check('S14 retryNoticeMessage invisible: empty content array, source label survives',
    Array.isArray(invMsg.content) && invMsg.content.length === 0 && invMsg.role === 'user'
    && invMsg.source.kind === 'session-robustness-retry' && invMsg.source.form === 'notice' && invMsg.source.summary.includes('TIMEOUT'), JSON.stringify(invMsg));
}
listeners.set('agent/pre-step', []);
routes.length = 0;
settingsState.ns = null; settingsState.value = null;
await apply(makeCtx({
  entryConfig: { retryNoticeVisibility: 'invisible', retryNoticeInvisibleProviders: ['dp-route'] },
  agents: { get: (id) => retryEntries.get(id) },
}));
const visRoute = routes[routes.length - 1];
{
  const visFail = makeAgent('sess-vis-fail', failEvents, { model: { current: () => ({ provider: 'dp-route', model: 'deepseek-chat' }) } });
  retryEntries.set('sess-vis-fail', visFail.agent);
  const qv = await post(visRoute, '/session-robustness/api/retry', { sessionId: 'sess-vis-fail' });
  check('S14 route invisible: allowlisted provider wakes with EMPTY content', qv.status === 200 && visFail.calls.length === 1
    && Array.isArray(visFail.calls[0].content) && visFail.calls[0].content.length === 0
    && visFail.calls[0].source.kind === 'session-robustness-retry' && visFail.calls[0].source.summary.includes('TIMEOUT'), JSON.stringify(visFail.calls[0]));

  const visOther = makeAgent('sess-vis-other', failEvents, { model: { current: () => ({ provider: 'codex', model: 'gpt-5' }) } });
  retryEntries.set('sess-vis-other', visOther.agent);
  const qvo = await post(visRoute, '/session-robustness/api/retry', { sessionId: 'sess-vis-other' });
  check('S14 route degrade: non-allowlisted provider wakes with the minimal line', qvo.status === 200 && visOther.calls.length === 1
    && visOther.calls[0].content.length === 1 && visOther.calls[0].content[0].text.includes('请从中断处继续'), JSON.stringify(visOther.calls[0]));

  const visNoModel = makeAgent('sess-vis-nomodel', failEvents);
  retryEntries.set('sess-vis-nomodel', visNoModel.agent);
  const qvn = await post(visRoute, '/session-robustness/api/retry', { sessionId: 'sess-vis-nomodel' });
  check('S14 route degrade: agent without model.current wakes with the minimal line', qvn.status === 200 && visNoModel.calls.length === 1
    && visNoModel.calls[0].content.length === 1 && visNoModel.calls[0].content[0].text.includes('请从中断处继续'), JSON.stringify(visNoModel.calls[0]));

  // The invisible notice still claims the arm at pre-step under lean filtering:
  // an empty-content row is the turn's input and is never filtered. Keep the
  // visRoute apply's pre-step listener registered (it is the one under test).
  const visDecision = await waterfall('agent/pre-step', { agent: visFail.agent, turn: 2, step: 1, signal: makeAbort().signal }, () => Promise.resolve({
    kind: 'enter',
    messages: [
      { id: visFail.calls[0].id, role: 'user', content: visFail.calls[0].content, source: visFail.calls[0].source },
      { id: 'tc1', role: 'user', content: [{ type: 'text', text: 'clock' }], source: { kind: 'time-context', name: 'time-context' } },
    ],
  }));
  check('S14 pre-step keeps the invisible (empty-content) notice row, filters time-context',
    visDecision.messages.length === 1 && visDecision.messages[0].source.kind === 'session-robustness-retry' && visDecision.messages[0].content.length === 0,
    JSON.stringify(visDecision.messages && visDecision.messages.map((m) => m.source && m.source.kind)));

  // minimal tier end-to-end via entryConfig.
  listeners.set('agent/pre-step', []);
  routes.length = 0;
  settingsState.ns = null; settingsState.value = null;
  await apply(makeCtx({ entryConfig: { retryNoticeVisibility: 'minimal' }, agents: { get: (id) => retryEntries.get(id) } }));
  const minRoute = routes[routes.length - 1];
  const minFail = makeAgent('sess-min-fail', failEvents, { model: { current: () => ({ provider: 'dp-route' }) } });
  retryEntries.set('sess-min-fail', minFail.agent);
  const qmin = await post(minRoute, '/session-robustness/api/retry', { sessionId: 'sess-min-fail' });
  check('S14 route minimal tier: short line regardless of provider', qmin.status === 200 && minFail.calls.length === 1
    && minFail.calls[0].content.length === 1 && minFail.calls[0].content[0].text.includes('请从中断处继续') && !minFail.calls[0].content[0].text.includes('不要重复已完成步骤'), JSON.stringify(minFail.calls[0]));
}

// ---- S15 dsh 0.4.0-rc.1 — agent/request-finish + new Chat snapshot ----
// dsh 0.4.0-rc.1 replaces agent/request-error with agent/request-finish: the
// event fires for every finished attempt and carries `reason` (error/aborted
// failures) plus `config.provider`. The client RetryButton also reads the new
// ChatSnapshot order/nodes store instead of the removed legacy.nodes slice.
{
  listeners.set('agent/request-error', []);
  listeners.set('agent/request-finish', []);
  listeners.set('agent/pre-step', []);
  listeners.set('llm/stream', []);
  routes.length = 0;
  settingsState.ns = null; settingsState.value = null;
  await apply(makeCtx());
  const fRoute = routes[routes.length - 1];
  check('S15 listens on both agent/request-finish and agent/request-error',
    (listeners.get('agent/request-finish') || []).length === 1 && (listeners.get('agent/request-error') || []).length === 1);
  await post(fRoute, '/session-robustness/api/update', { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 });

  const fAbort = makeAbort();
  const fAgent = { id: 'sess-rf-1', session: { id: 'sess-rf-1' } };
  const finishPayload = (over) => Object.assign({
    agent: fAgent, turn: 2, step: 1, attemptId: 'att-1',
    config: { provider: 'pi-ai-rf', model: 'm' },
    reason: { kind: 'stop' },
    startTime: 1, endTime: 2,
    signal: fAbort.signal,
  }, over || {});

  let innerStop = 0;
  const stopDecision = await waterfall('agent/request-finish', finishPayload(), () => { innerStop += 1; return Promise.resolve(undefined); });
  check('S15 request-finish non-failure (stop) delegates unchanged',
    stopDecision === undefined && innerStop === 1, JSON.stringify(stopDecision));

  const retryDecision = await waterfall('agent/request-finish', finishPayload({
    reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'request timed out' } },
  }), () => Promise.resolve('inner'));
  check('S15 request-finish error TIMEOUT → retry (reads reason.failure)',
    retryDecision && retryDecision.kind === 'retry', JSON.stringify(retryDecision));
  const fSt = await getJson(fRoute, '/session-robustness/api/status');
  check('S15 request-finish provider comes from config.provider',
    fSt.body.active.some((r) => r.sessionId === 'sess-rf-1' && r.provider === 'pi-ai-rf' && r.code === 'TIMEOUT'), JSON.stringify(fSt.body.active));
  await emitEvent('agent/status', { agent: fAgent, status: 'idle' });

  let innerAuth = 0;
  const authDecision = await waterfall('agent/request-finish', finishPayload({
    agent: { id: 'sess-rf-auth', session: { id: 'sess-rf-auth' } },
    reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } },
  }), () => { innerAuth += 1; return Promise.resolve({ delegated: true }); });
  check('S15 request-finish AUTH delegates',
    authDecision && authDecision.delegated === true && innerAuth === 1, JSON.stringify(authDecision));

  const abortedAbort = makeAbort();
  abortedAbort.abort();
  let innerAbort = 0;
  const abortedDecision = await waterfall('agent/request-finish', finishPayload({
    agent: { id: 'sess-rf-abort', session: { id: 'sess-rf-abort' } },
    reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'user cancelled' } },
    signal: abortedAbort.signal,
  }), () => { innerAbort += 1; return Promise.resolve({ delegated: true }); });
  check('S15 request-finish aborted finish with aborted signal delegates',
    abortedDecision && abortedDecision.delegated === true && innerAbort === 1, JSON.stringify(abortedDecision));

  let inner422 = 0;
  const protocolDecision = await waterfall('agent/request-finish', finishPayload({
    agent: { id: 'sess-rf-422', session: { id: 'sess-rf-422' } },
    reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: '422: rejected body' } },
  }), () => { inner422 += 1; return Promise.resolve({ delegated: true }); });
  check('S15 request-finish protocol 422 delegates (never retried)',
    protocolDecision && protocolDecision.delegated === true && inner422 === 1, JSON.stringify(protocolDecision));

  // manualApproval hold through the request-finish payload.
  listeners.set('agent/request-error', []);
  listeners.set('agent/request-finish', []);
  listeners.set('agent/pre-step', []);
  listeners.set('llm/stream', []);
  routes.length = 0;
  settingsState.ns = null; settingsState.value = null;
  await apply(makeCtx({ entryConfig: { manualApproval: true } }));
  const hfRoute = routes[routes.length - 1];
  const holdProbe = mkProbe('sess-rf-hold');
  const holdP = waterfall('agent/request-finish', finishPayload({
    agent: holdProbe.agent,
    config: { provider: 'pi-ai', model: 'm' },
    reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'opaque provider rejection' } },
  }), () => Promise.resolve({ delegated: true }));
  await delayMs(25);
  const hfSt = await getJson(hfRoute, '/session-robustness/api/status');
  check('S15 request-finish failure enters manualApproval hold',
    hfSt.body.heldSessions.some((h) => h.sessionId === 'sess-rf-hold' && h.code === 'PI_AI_ERROR'), JSON.stringify(hfSt.body.heldSessions));
  const hfRel = await post(hfRoute, '/session-robustness/api/release', { sessionId: 'sess-rf-hold', action: 'retry' });
  const holdDecision = await holdP;
  check('S15 held request-finish release resolves same-turn retry',
    hfRel.status === 200 && holdDecision && holdDecision.kind === 'retry', JSON.stringify({ rel: hfRel.body, holdDecision }));
}

// D3 — client static assertions: held dock rendered with copy, and the client
// never touches the llm/retry event chain (held is decided via /release, not a
// retry event — state-machine mutual exclusion).
{
  const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  check('D3 client.js renders the held dock', clientSrc.includes('sr-dock held') && clientSrc.includes('held.messagePreview'), 'held dock');
  check('D3 client.js dock copy 等待人工放行 / 重试 / 取消', clientSrc.includes('等待人工放行') && clientSrc.includes('重试') && clientSrc.includes('取消'), 'dock copy');
  check('D3 client.js has no llm/retry event-chain reference', !clientSrc.includes('model-retry') && !clientSrc.includes('llm/retry'), 'no retry event');
  check('S14 client.js settings expose visibility select + invisible allowlist',
    clientSrc.includes('retryNoticeVisibility') && clientSrc.includes('retryNoticeInvisibleProviders')
    && clientSrc.includes('不进模型上下文') && clientSrc.includes('invisible 白名单 provider'), 'settings fields');
  check('S15 client.js reads 0.4 Chat snapshot order/nodes, skips turn-tail, keeps legacy fallback',
    clientSrc.includes('chatSnapshot.order') && clientSrc.includes('chatSnapshot.nodes') && clientSrc.includes('chatSnapshot.legacy')
    && clientSrc.includes('"turn-tail"'), 'client chat snapshot');
  check('S15 client.js turn-error data payload supported (tailInfo.code)',
    clientSrc.includes('tailInfo') && clientSrc.includes('tailInfo.code'), 'client turn-error data');
}

console.log(failures === 0 ? '\nsmoke: ALL GREEN' : `\nsmoke: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
