# Changelog

## 0.4.0

- **Notice visibility (继续提示词可见性, `retryNoticeVisibility`)**: the 继续上一轮 wake notice's model-facing text is now configurable in three tiers — `full` (default, byte-identical to 0.3.2: complete continue instruction), `minimal` (one short line: code + 请从中断处继续), `invisible` (the notice row's `content` is an empty array — the loop-trigger text never reaches the model; the DeepSeek Messages serializer drops empty user rows; the grey UI row and `source.summary` label survive). Goal: keep the 'continue' input that exists only to trigger the dsh loop out of model context.
- **Provider allowlist (`retryNoticeInvisibleProviders`, default empty = invisible never applies)**: an emptied user row is durable and re-enters EVERY future request, and only the DeepSeek Messages serializer drops it — OpenAI / Anthropic gateways 400 on `content: []`/`content: ''`, permanently breaking the session after a model switch. Provider ids are config-opaque (swift-domestic routes Anthropic-style), so `invisible` is honored only when `agent.model.current().provider` is explicitly allowlisted (trim + lowercase compare); unknown provider / unlisted / empty allowlist degrades to `minimal`. Visibility is resolved at the /retry route and frozen into the built message (`retryNoticeMessage(rpcId, code, summaryPrefix, visibility)`). Documented footgun: clear the allowlist before switching models.
- **Implementation**: config schema `z.union(const x3).default('full').volatile()` + `z.array(z.string()).default([]).volatile()`; `RETRY_NOTICE_VISIBILITIES` closed list; `normalizeStringList` (empty stays empty — unlike normalizeCodes, no fallback; non-string items dropped, dedupe/trim); `resolveConfig` invalid visibility → 'full'; `retryNoticeContentMinimal` / `resolveNoticeVisibility` / `retryNoticeMessage` exported; VOLATILE_KEYS now ten. Client: 「继续提示词可见性」 select + 「invisible 白名单 provider（逗号分隔）」 input in settings (form init + save payload).
- **Tests**: S14 block — 7 unit checks (allowlist case/space-insensitive, unlisted/unknown/empty-allowlist degrade to minimal, full/minimal pass-through, resolveConfig defaults + invalid + non-string filtering, content shapes per tier) + 5 route-level checks via `makeAgent(..., { model: { current: () => ({ provider }) } })` (invisible wake on allowlisted provider with empty content + surviving summary, degrade to minimal line on other/absent provider, pre-step keeps the empty-content notice row and still filters time-context, minimal tier end-to-end) + client static check. `npm test` all green.
- **Docs**: README zh/en visibility section + YAML keys + ten-volatile-field persistence paragraph; VERSION bumped to 0.4.0 (lib/index.js, lib/client.js, package.json). README.md line 60 duplicated fragment「等说明行）**永不过滤**。 removed.

## 0.3.2

- **Request-shape (protocol) failures never retry and never hold**: a `422` that rejects the request BODY (structural provider wording — `tool_use ids were found without tool_result blocks`, `messages.N.M` validation, `unexpected tool_use_id` — or `failure.status === 422`, or a message beginning `422:`) is now classified deterministically permanent. The gateway masks such a rejection behind retry-please text under catch-all `PI_AI_ERROR` (observed: `422: {"message":"模型请求失败，请稍后重试或更换模型。"}` from a history whose assistant message put a `text` block after a `tool-call`), so a same-turn retry rebuilds the identical rejected request — with `maxRetries:0` + `manualApproval:true` the session was held/released forever (incident 0b614b45). New `PROTOCOL_MESSAGE` regex + `PROTOCOL_HTTP_STATUSES=[422]` + `isProtocolFailure(failure)` (exported): vetoes `isTransientMessage`, short-circuits `isRetryableFailure` (after network/user codes, before the catch-all heuristic — HTTP 422 is a validation rejection, distinct from 429/5xx which stay network), and joins the hold-gate exclusion alongside `isNeverRetryCode` so a protocol failure ends its turn through the error path. Provider wording quotes identifiers (`` `tool_use` ``); `unquoteMessage` strips quoting chars before matching. Client mirrors the check on the turn-error `message` (no `message` field reached the button before): 继续上一轮 is disabled with 「请求被服务端拒绝，重试无法解决」.
- **Tests**: 6 classification checks (masked gateway 422, tool_use-without-tool_result, status 422, generic retry-please stays transient/overloaded stays retryable, network-code-wins, 429-not-protocol) + S13 (masked-422 and status-422 both delegate without holding, heldSessions empty). S4 repointed to status 400 (422 can no longer be held). `npm test` all green.
- **Docs**: README zh/en 裁定 1 bullet documents the protocol-failure exclusion; README.en.md line 45 duplicated `and similar directive rows) is never filtered.` fragment removed; pi-ai `closeOpenAICodexWebSocketSessions` non-public-API feature-detect/degrade documented in both READMEs' Codex paragraph. VERSION bumped to 0.3.2 (lib/index.js, lib/client.js, package.json).

## 0.3.1

- **/stop — the only real interrupt (t19)**: /pause only cancels OUR backoff wait. It cannot stop an in-flight LLM request — only that turn's phase.abort can (agent.cancel, the same call the GUI stop button makes, packages/acp/acp/src/session.ts) — and a paused turn, as a downstream waterfall listener, returns control to the official llm-retry, which keeps retrying (user log: 456/987/2177/4317/8212ms doubling). New route `POST /session-robustness/api/stop { sessionId }` → 400 MISSING_SESSION_ID | 409 NO_AGENT | 200 { ok:true, stopped:false, reason:'IDLE' } (idempotent) | 200 { ok:true, stopped:true } after `agent.cancel({kind:'user'})`, clearing our live / attempts / armed / hold (clearSession + retryDisarm + releaseHold). The auto-retry dock button becomes 「停止本轮」: clicks run pause then stop serially (a first-step failure still continues); the held dock「取消」keeps /release action=cancel and falls back to /stop on 409 NOT_HELD. /status holdEnds endReason gains `stop` (add-only). The user's live persisted paused:true state was NOT touched. Static smoke S12: 409/IDLE/stopped:true + cancel {kind:'user'} + hold/live cleared + endReason stop + client copy.
- **Docs**: README zh/en /stop route + pause-vs-stop semantics, CHANGELOG; VERSION bumped to 0.3.1 (lib/index.js, lib/client.js, package.json).

## 0.3.0

- **Manual approval (人工放行 / human-gated same-turn retry)**: off by default; behavior is byte-identical to 0.2.0 when disabled. When enabled, a failure the auto path would give up on — non-auto-retryable (message-heuristic PI_AI_ERROR / UNKNOWN etc.) or auto budget exhausted — **holds** the turn instead of ending it and waits for a human decision in a dock; the session stays running so it is never idle-cleaned.
- **Hold gate (裁定 1)**: hold iff manualApproval && code NOT in NEVER_RETRY && (not auto-retryable || auto budget exhausted), capped per turn by maxManualApprovals (default 1; 0 = never hold). NEVER_RETRY codes (AUTH / QUOTA / CONTEXT_WINDOW_EXCEEDED / …) never hold — the 继续上一轮 button is disabled for them with a "配置或模板问题，重试无法解决" tooltip. When manualApproval is off the hold branch never runs (v0.2.0 equality, verified by byte-comparison + static smoke t0/t2…/t9 + S-series).
- **Decision is a bare same-turn retry**: a retry release resolves the held step to {kind:'retry'} — the request is rebuilt by the host from the derived history, NOTHING is appended (zero followup, zero notice, no user bubble; S3 verifies zero appends before/after release). Cancel / timeout / abort / pause / teardown resolve undefined and the turn ends through its existing error path.
- **Routes** (host-routed, same handshake as /retry): POST /api/release { sessionId, action?: 'retry' | 'cancel' } (default retry) → 200 { ok, action } | 400 MISSING_SESSION_ID | 409 NOT_HELD | 409 ALREADY_RELEASED (double-click race); GET|POST /api/status now reports heldSessions: [{ sessionId, holdId, since, deadlineAt, code, httpStatus, messagePreview(≤120, bound), releasesSoFar, maxManualApprovals, heldWithoutTimeout? }]. While held, POST /api/retry → 409 CONFLICT_MODE (use the dock); with manualApproval off, POST /api/release → 409 CONFLICT_MODE.
- **Hold lifecycle**: holdTimeoutMs (default 180000 = 3 min — 15 min left the session stuck running while the user was away; 3 min is enough to click while watching, and the hold then auto-resolves to an error turn so the v0.2.0 notice path restores "继续上一轮"; 0 = no timeout, reported as deadlineAt:null + heldWithoutTimeout:true) times out as a cancel; /pause, payload abort and teardown release via the fused abort branch (settles the hold, clears the entry, un-disposes nothing). Release is immediate — the rebuilt request re-enters the normal auto path on its next failure (auto budget/backoff re-checked per release; cap exhausted → error turn).
- **Three new volatile config fields** (manualApproval, holdTimeoutMs, maxManualApprovals; settings + plugin-local JSON persisted + YAML keys added): volatile list is now **eight** fields. Route 409 bodies are the static HTTP JSON bridge with corpus-extracted error (last path segment) — the API surface is the client's contract.
- **Human takeover (人工接管即放行, t16)**: while held, a REAL queued user message (`user/message` with `source.kind === 'user'`) settles the hold as a cancel IMMEDIATELY (`endReason: 'takeover'`) so the queued message enters the next turn instead of waiting out the hold timeout — the user never sees "sent but no reaction" for up to 3 min. Our own retry notice (`session-robustness-retry`) and injected context rows (runtime-context / time-context / skill-catalog / agent-instructions / compact-checkpoint / plugin:*) never trigger it. /status gains bounded `holdEnds: [{ sessionId, holdId, endReason, at, code }]` (24, newest first; endReason ∈ released | cancelled | timeout | takeover | disposed | paused — add-only, nothing removed from the existing /status contract). Static smoke: S11 covers retry-notice-no-trigger, injected-row-no-trigger, real-message-immediate-settle, holdEnds takeover record, undefined resolution.
- **Docs**: README (zh/en) manual-approval sections, never-retry list adds INVALID_CREDENTIAL_CODE, CHANGELOG, VERSION bumped to 0.3.0 (lib/index.js, lib/client.js, package.json). Static smoke: 8 new S-series checks (S1-S8) covering defaults/delegation-equality, decision table, zero-append, /status projection, /release 409s, /retry-while-held CONFLICT_MODE, hold timeout, paused-never-holds.

## 0.2.0

- **Retry button is now a resume (notice), not a replay (t8)**: clicking it no longer re-sends the user's original text (v0.1.7 did, producing a duplicate user bubble and a model that saw the question twice). The host now wakes the agent with a one-shot **notice** — `role: user`, `source: { kind: 'session-robustness-retry', form: 'notice', summary, rpcId }` — via `agent.followup`; the new turn continues from the message end using the durable history (failure code from `turn/end reason.error.code`). UI renders a grey one-time hint row, never a user bubble.
- **Notice contract**: `summary` is bound to ≤120 chars (`CONTEXT_SUMMARY_MAX_CHARS` semantics, local `boundContextSummary`) as 「上一轮请求失败（错误码 code），已重试：从消息末尾继续（一次性提示）」, prefixed with the first 80 chars of the original text as a UI label when available; model-facing content is a one-shot continue instruction (no length limit, never carries the user's original text). `retryTargetMessage` keeps `NO_FAILED_TURN`; the `NO_TEXT_CONTENT` block is removed — attachments never block continue.
- **Idempotency**: the armed lock is set BEFORE followup and doubles as the in-flight gate — `RETRY_INFLIGHT` (409) hard-rejects a second POST while a notice is armed/unconsumed, so two notices can never stack in the inbox. The pre-step gate now matches `source.kind === 'session-robustness-retry'` + `rpcId` (previously `kind === 'user'`), consumes the arm on claim, and never filters the notice row (it is the turn's input); stale arms disarm without filtering. Error-code matrix (MISSING_SESSION_ID / NO_AGENT / NO_FAILED_TURN / BUSY / RETRY_INFLIGHT / FOLLOWUP_FAILED) and the four backoff fields are unchanged.
- Button renamed 重试上一条 → **继续上一轮** (en: continue the previous turn); tooltip and settings hint updated (不重复发送你的消息，从中断处继续；附件与启动上下文不会重放). README (zh/en), retry-button-design.md §7 and smoke tests updated; `VERSION` bumped to 0.2.0 in lib/index.js, lib/client.js and package.json.
## 0.1.8

- **Config read/write fixed** (broke since 0.1.0): the settings page and 暂停接管/启用/关闭 no longer persist anything and /update returns HTTP 500. Root cause: the bundle never exported a `Config` schema with volatile fields, so the settings service could not address the entry ("No configurable plugin entry"); and startup called a 3-arg `settings.register(ns, schema, opts)` API that does not exist (exception swallowed). Now: `Config` is exported with the five persistable fields marked `.volatile()`, the settings namespace is resolved from the profile entry id at startup, and startup reads the initial config via `settings.describe()`.
- **Memory-first semantics**: `POST /update`, `/pause`, `/resume` apply the change to the in-memory config immediately, then attempt persistence; persistence failure never 500s — the response is `200 { ok, config, persisted, persistError? }` and the settings page shows 已持久化 / 仅本次会话生效.
- Only volatile fields are persisted via the settings service (`enabled`, `paused`, `retryableCodes`, `extraRetryableCodes`, `retrySuppressContext`); backoff tuning (`initialDelayMs`/`maxDelayMs`/`jitterRatio`/`maxRetries`) stays memory-only, exactly as before.
- Plugin-local JSON fallback when the settings service is absent or the entry is not configurable: `<profile dir>/session-robustness.json` (or `$DSH_HOME`/`~/.dsh`), atomic tmp+rename write, re-read at startup.
- External edits via the native settings UI now resync the live config (a `settings/document-updated` listener); previously the watch was wired to the nonexistent register scope.
- **Storage-independent persistence (t6)**: persistence now uses `node:fs/promises` direct writes (tmp+rename) instead of the host `fs` service (which is scope-root-checked and unusable from a bundle fiber). The non-settable branch and the degrade branch are fully try/catch'd — any persistence failure returns `200 { ok, config, persisted:false, persistError }` with the config still effective; all failures log `err.stack`. `/status` and the three routes now report `configSource: { ns, settable, describeNsCount, via: 'settings'|'json'|'memory-only', jsonPath }`. Main-path investigation conclusion (see docs/retry-button-design.md appendix 6.5): under bundle+patch hot assembly the settings main path is not dependable, so the plugin-local JSON file is the authoritative config source.

## 0.1.7

- Retry button: after a turn ends in error, "重试上一条" reappears on the composer input line (idle only). One click replays the failed turn's first user text exactly as sent — attachments/images are not replayed.
- New unauthenticated endpoint `POST /session-robustness/api/retry` (`{ sessionId }` only; content always comes from the durable session log — localhost single-user assumption). 409 `NO_FAILED_TURN` / `NO_TEXT_CONTENT` / `BUSY` / `RETRY_INFLIGHT`, 500 `FOLLOWUP_FAILED`, 400 `MISSING_SESSION_ID`.
- Replay is idempotent per session (single in-flight `rpcId`; released on consume / stale / idle / disposed / 60s TTL) and never re-injects unrelated startup context.
- New setting `retrySuppressContext`: `lean` (default) drops `time-context` + `skill-catalog` rows from the replayed step; `full` also drops `runtime-context` and suppresses the whole retried turn; `off` resends raw. `agent-instructions` is NEVER filtered. Mode is frozen at arm time.
- `GET /status` now also reports `retry: { armedSessions, lastError }`.

## 0.1.6

- openai-codex only: after a failed stream, drop the pi-ai WebSocket continuation (`previous_response_id`) so the next attempt is a full-body request. A failed stream can still mint a `response.id`; retrying against that incomplete id never recovers even after the API is healthy.
- The drop also runs for the official 5 retries: `llm/stream` is observed (chunks forwarded unchanged) and the cache is cleared on error/abort/throw. Successful Codex streams keep their continuation. Other providers are untouched.

## 0.1.5

- Retry adapter-native `stream_read_error` / `STREAM_READ_ERROR` (shown as 本轮运行失败 `stream_read_error`).
- Retry catch-all `Upstream request failed` (gateway / proxy wording that pi-ai maps to `PI_AI_ERROR`).
- Treat unknown adapter codes as catch-all when the message or the code itself looks like a stream / upstream failure.

## 0.1.4

- Settings page: status card, official-vs-takeover steps, coverage columns, live takeover list.
- Composer dock copy: "官方 5 次已用完，正在接管第 N 次".
- Docs: official default is `maxRetries = 5` (UI `n/5`), not 2.

## 0.1.3

- Unconditional retry for capturable network codes that reach `agent/request-error`: `STREAM_CLOSED`, `MALFORMED_RESPONSE`, `STREAM`, HTTP 408 / 409 / 425 / 429 / 499 / 5xx.
- Pause uses a dedicated controller so pausing does not abort the plugin lifetime.

## 0.1.2

- Catch-all `PI_AI_ERROR` / `UNKNOWN` retry when the message is clearly transient (Codex overloaded, try again later, service unavailable).
- AUTH / QUOTA still win over the heuristic.

## 0.1.1

- HTTP JSON bridge `res.text()` parse so empty/auth bodies do not crash the settings page.

## 0.1.0

- Dual-half plugin: host waterfall after `@deepseek-ai/dsh-llm-retry`, client settings page and composer dock.
- Default: enabled, `maxRetries: 0` (unbounded after official budget).
