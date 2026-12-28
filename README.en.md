# dsh-session-robustness

Engineering-level session robustness for DeepSeek Harness.

When a turn's model request fails with a **transient API error** (timeout, transport, rate limit, 5xx, empty response, dropped SSE), do not let the official bounded retry (`maxRetries = 5`) close the turn. Keep retrying the **same open step** until success, user cancel, or pause.

This is not a client-side "continue" after the turn has already ended, and it does not switch models. It sits after official `dsh-llm-retry` and re-runs the same request on the still-open step.

## Why

`@deepseek-ai/dsh-llm-retry` is already mounted in `dsh-base`. Provider `retryPolicy` defaults to `mode: normal` with `maxRetries: 5` for `EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`. The UI shows `已重试模型请求 (n/5)`. After that budget the waterfall delegates, the loop treats the failure as terminal, and the session stops.

Official `mode: always` retries **every** failure including AUTH/QUOTA. This plugin does not: permanent errors cannot succeed by waiting.

From 0.1.3 every capturable network failure that reaches the request-recovery waterfall (`agent/request-error` on dsh ≤ 0.3, `agent/request-finish` from dsh 0.4.0-rc.1) is retried unconditionally: `STREAM_CLOSED`, `MALFORMED_RESPONSE`, `STREAM`, `HTTP_408` / `409` / `425` / `429` / `499` / `5xx`. From 0.1.5 that also includes adapter-native `stream_read_error` and gateway wording `Upstream request failed` (usually classified as catch-all `PI_AI_ERROR`). Catch-all `PI_AI_ERROR` / `UNKNOWN` / unknown adapter codes still use the message heuristic.

OpenAI Codex overloaded is a special case: pi-ai classifies

`Codex error: Our servers are currently overloaded. Please try again later.`

as catch-all `PI_AI_ERROR`, not `SERVER`. From 0.1.2 the plugin retries catch-all codes when the message is clearly transient (`overloaded`, `try again later`, `service unavailable`, …). AUTH / QUOTA still win over the heuristic.

Never retried: `AUTH`, `MISSING_CREDENTIAL`, `INVALID_CREDENTIAL`, `INVALID_CREDENTIAL_CODE`, `INVALID_API_KEY`, `QUOTA`, `CONTEXT_WINDOW_EXCEEDED`, `NO_ADAPTER`, `ABORTED`. Context overflow stays with official compaction. User Stop is not retried.

Failures that never enter that waterfall are out of scope: throws from `prepareCall`, title/summary `ctx.llm.stream()`, and tool failures. In-process subagents share the host waterfall; ACP / out-of-process subagents do not.

From 0.1.6, **openai-codex only**: a failed stream drops that session's WebSocket continuation (`previous_response_id`). pi-ai `websocket-cached` / `auto` can keep a failed stream's `response.id` as the next-request anchor, so later retries stay stuck even after the API is healthy. The drop also runs during the official 5 retries (`llm/stream` is observed, not retried in-stream). Successful Codex streams keep their continuation. Server-side prompt cache and the DSH session log are untouched. Other providers are not closed. The drop calls pi-ai's `closeOpenAICodexWebSocketSessions`, which is not a documented public API — the plugin feature-detects it (`typeof === 'function'`) and degrades to `{ dropped:false, reason:'not-loaded', tried }` (reported in `/status` codexDrop) if a pi-ai upgrade removes or renames it.

From As of 0.2.0, when a turn ends in error, a **"继续上一轮" (continue the previous turn) button** appears on the right of the composer input line (idle only). One click does **NOT re-send your message**: the host delivers a **one-shot notice** to the agent (`source.kind = 'session-robustness-retry'`, `form: 'notice'` — the UI renders a grey context row, never a user bubble), and the model **continues from the message end** — the failed turn's assistant steps / tool results stay in the durable session log, so the new turn naturally resumes; attachments and startup context are never replayed. The button is single-flight and host-side in-flight guarded: a second click or concurrent call returns `RETRY_INFLIGHT`, and a second notice is never queued while one is armed/unconsumed.

Resume goes through the host endpoint `POST /session-robustness/api/retry`, whose body only carries `{ sessionId }` — the error code and summary always come from the durable session log (localhost single-user assumption, so the endpoint needs no auth):

- `400 MISSING_SESSION_ID` / `409 NO_AGENT` / `409 BUSY` (agent running) / `409 NO_FAILED_TURN` (no turn ended in error) / `409 NOT_LAST_TURN` (a later turn followed the failed one — resume semantics do not apply) / `409 RETRY_INFLIGHT` (previous resume still in flight) / `500 FOLLOWUP_FAILED`
- **To end the current turn immediately use `POST /session-robustness/api/stop { sessionId }`** (v0.3.1): no agent → `409 NO_AGENT`; `agent.status === 'idle'` → `200 { ok:true, stopped:false, reason:'IDLE' }` (idempotent, not an error); otherwise `agent.cancel({ kind: 'user' })` → `200 { ok:true, stopped:true }`, and the plugin's per-session live / attempts / armed / hold state is cleared. **Semantics boundary**: `/pause` only stops the auto retry (cancels our backoff wait) — it cannot interrupt an in-flight request (only the turn's phase.abort can, via the same `agent.cancel` the GUI stop button calls), and a paused turn returns control to the official llm-retry, which keeps retrying. Use `/stop` (or the GUI 「停止本轮」 button) to end the turn now; use 「取消」 while a session is held (no in-flight request — the settle ends it).
- `GET /status` additionally reports `retry: { armedSessions, lastError }`

The notice message: `role: user`, `content` is a single continue instruction (carrying the failure code, asking to continue from the message end, not repeat completed steps, not wait for user input); `source.summary` ≤ 120 chars (truncated with an ellipsis when over): "上一轮请求失败（错误码 `code`，取自 `turn/end reason.error.code`），已重试：从消息末尾继续（一次性提示）", prefixed with the first 80 chars of the original text as a UI label when available.

Resume **never re-injects unrelated startup context** (contract `retrySuppressContext`, three modes, frozen at arm time; the notice row itself is the turn's input and is never filtered):

- `lean` (default): drops `time-context` / `skill-catalog` rows from the resumed step
- `full`: also drops `runtime-context` rows and suppresses the whole resumed turn's runtime-context snapshot (restored at turn end)
- `off`: keeps every injected row, no filtering

`agent-instructions` (AGENTS.md and similar directive rows) is **never filtered**.

Since 0.4.0, the **wake-notice text itself** is configurable (contract `retryNoticeVisibility`, three tiers, resolved against the current provider and frozen at /retry time) — the goal is keeping the loop-trigger "continue" text out of the model context as much as possible:

- `full` (default, byte-identical to v0.3.2): the complete continue instruction (failure code + resume from the message end + don't repeat finished steps + don't wait for the user)
- `minimal`: one short line (failure code + "please continue from where it stopped"), the detailed guidance dropped
- `invisible`: the notice row's `content` is **empty** — the trigger text never reaches the model; the DeepSeek Messages serializer drops empty user rows entirely. The grey UI row and its label (`source.summary`) stay as before.

`invisible` **only applies to allowlisted providers** (`retryNoticeInvisibleProviders`, comma-separated provider ids, empty by default = `invisible` never takes effect). Reason: an emptied user row is **persisted in the session log and replayed on every later request**, and only the DeepSeek Messages serializer drops empty rows — OpenAI / Anthropic gateways reject `content: []` / `content: ''` with a 400. Provider ids are opaque to configuration (e.g. `swift-domestic` actually routes Anthropic-style), so the user must declare the allowlist explicitly; the plugin compares against `agent.model.current()`. Unknown provider, provider not in the allowlist, or an empty allowlist **degrades to `minimal`** — a stray empty row can never 400 a later request. **Clear the allowlist before switching models**: once an invisible (emptied) row is committed, switching that session to a non-allowlisted (OpenAI / Anthropic-style) provider makes every subsequent request fail.

## Install

```bash
dsh plugin --profile web add dsh-session-robustness
```

or from GitHub:

```bash
dsh plugin --profile web add github:bainianlaoyao/dsh-session-robustness
```

Then restart the web profile. Settings → **会话鲁棒性**.

The package declares `dsh.bundle.patch` + `dsh.client`. `dsh plugin add` installs the package and appends it to `dsh.profile.bundles`.

Compatible with dsh `>=0.2.1-rc.2 <0.5.0-0`: dsh 0.2–0.3 listens on `agent/request-error`, dsh 0.4.0-rc.1+ listens on `agent/request-finish` (non-failure finishes delegate unchanged); the client 继续上一轮 button reads both the old Chat snapshot `legacy.nodes` and the 0.4 `order` + `nodes.get()` store.

## Usage

1. Open **Settings → 会话鲁棒性**
2. Enabled by default; extra-retry cap `0` means unbounded after the official 5
3. While official retry is in control you see `已重试模型请求 (n/5)` — this plugin has not taken over yet
4. After `5/5` a composer dock appears: "官方 5 次已用完，正在接管第 N 次". Pause from there or from Settings
5. Set a positive cap if you want a hard limit **after** the official 5

> **Config authority (0.1.9+)**: under bundle+patch hot assembly the settings main path is not dependable (investigation: [docs/retry-button-design.md](docs/retry-button-design.md) appendix 6.5) — **the plugin-local JSON file is the authoritative source**, its path printed in every `/status` response and in the three mutation routes as `configSource.jsonPath`. The settings service is still preferred when present and able to describe this entry (`configSource.via: "settings"`); otherwise the JSON store is used (`via: "json"`); when neither is available the change is effective for this session only (`via: "memory-only"`). Keys (same as YAML):

```yaml
session-robustness:
  enabled: true
  paused: false
  maxRetries: 0          # 0 = unbounded (after official 5)
  initialDelayMs: 1000
  maxDelayMs: 30000
  jitterRatio: 0.2
  retrySuppressContext: lean # lean | full | off (context suppression for the continue button)
  retryNoticeVisibility: full # full | minimal | invisible (how much of the wake notice reaches the model)
  retryNoticeInvisibleProviders: [] # invisible allowlist of provider ids (empty = invisible never applies)
  manualApproval: false   # human-gated retry: hold failures the auto path gives up on
  holdTimeoutMs: 180000   # hold timeout ms (default 3 min); 0 = no timeout
  maxManualApprovals: 1   # max releases per turn; 0 = never hold
  extraRetryableCodes: [] # e.g. INVALID_REQUEST; permanent codes are still refused
```

> **Persistence semantics (0.1.8+)**: `/update`, `/pause` and `/resume` apply the change in memory first, then try to persist; the response carries `persisted` — `true` = written to the profile patch (or the local JSON fallback), `false` = effective for this session only (with `persistError`). The Settings page shows 已持久化 or 已保存，仅本次会话生效 accordingly. Only the ten volatile fields — `enabled`, `paused`, `retryableCodes`, `extraRetryableCodes`, `retrySuppressContext`, `manualApproval`, `holdTimeoutMs`, `maxManualApprovals`, `retryNoticeVisibility`, `retryNoticeInvisibleProviders` — are written to the config; the four backoff knobs (`initialDelayMs` / `maxDelayMs` / `jitterRatio` / `maxRetries`) stay memory-only, as before. The plugin-local JSON store lives at `<profile>/session-robustness.json` (or `$DSH_HOME` / `~/.dsh`); writes are atomic (tmp+rename) and re-read at startup. Any persistence failure returns `200 { ok, config, persisted:false, persistError }` with the config still effective for the session (no HTTP 500 since 0.1.9).

## Manual approval (0.3.0+): human-gated same-turn retry

Optional, off by default — when disabled the plugin is byte-identical to 0.2.0. With `manualApproval: true`, a failure the auto path would give up on — a non-auto-retryable transient failure (message-heuristic PI_AI_ERROR / UNKNOWN), or the auto budget exhausted — is **held** instead of ending the turn, and a 「等待人工放行」 dock awaits a human decision (`releasesSoFar/maxManualApprovals`, time left, error code, `messagePreview` ≤ 120 chars) with two buttons:

- **Retry**: release and continue the SAME turn — equivalent to the auto path's `{kind: 'retry'}`: the host rebuilds the request from the current turn's derived history; NOTHING is appended (no message, no notice, no user bubble — S3 verifies zero appends before/after release). The auto budget is re-checked per release.
- **Cancel**: release as cancel; the turn ends through its existing error path.

Hold/release rules (裁定 1):

- Only failures the **auto path gives up on** are held: an in-flight auto retry never holds. `NEVER_RETRY` codes (AUTH / QUOTA / context overflow …) **never hold** — the 继续上一轮 button is disabled for them with a 「配置或模板问题，重试无法解决」 tooltip. From 0.3.2 a **request-shape (protocol) failure also never holds and never auto-retries**: structural provider wording (`tool_use ids were found without tool_result blocks`, `messages.N.M` validation, `unexpected tool_use_id`) or a `422` (`failure.status === 422`, or a message starting `422:` — the gateway masks a rejected body behind retry-please text). A same-turn release rebuilds the identical rejected request, so holding it is futile; the turn ends through its error path and the 继续上一轮 button is disabled with a 「请求被服务端拒绝，重试无法解决」 tooltip.
- At most `maxManualApprovals` releases per turn (default 1; 0 = never hold); past the cap the turn ends through its error path.
- Hold timeout `holdTimeoutMs` (default 180000 ms = 3 min; 0 = no timeout — that row reports `deadlineAt: null` and `heldWithoutTimeout: true`); timeout releases as cancel.
- While held the session stays running (never idle-cleaned). `/pause`, teardown (uninstall / hot reload) and payload abort all release as cancel.
- Typing a real message while held = auto-abandon the hold (human takeover): the hold settles as a cancel immediately (`endReason: 'takeover'`) and the queued message enters the next turn right away — no waiting out the hold timeout. Only real user messages (`user/message` with `source.kind === 'user'`) trigger it; our own retry notice (`session-robustness-retry`) and the injected context rows (runtime-context / time-context / skill-catalog / agent-instructions / compact-checkpoint / plugin:*) never do.
- Held vs continue are mutually exclusive: `POST /retry` while held → `409 CONFLICT_MODE` (use the dock); `POST /release` while `manualApproval` is off → `409 CONFLICT_MODE`.
- `GET|POST /status` now reports `heldSessions: [{ sessionId, holdId, since, deadlineAt, code, httpStatus, messagePreview (≤120), releasesSoFar, maxManualApprovals, heldWithoutTimeout? }]` and `holdEnds: [{ sessionId, holdId, endReason, at, code }]` (bounded at 24, newest first; `endReason` ∈ released | cancelled | timeout | takeover | disposed | paused | stop — add-only).
- `POST /release { sessionId, action?: 'retry' | 'cancel' }` (default retry; explicit value outside retry/cancel → `400 INVALID_ACTION`, validated before the hold lookup) → `200 { ok: true, action }` | `400 MISSING_SESSION_ID` | `400 INVALID_ACTION` | `409 NOT_HELD` | `409 ALREADY_RELEASED` (double-click race).

## Not this

- Not `dsh-client-auto-retry`: that sends "continue" after the turn has already ended
- Not `retryPolicy.mode: always`: that retries AUTH/QUOTA
- Not a patch of official npm packages: upgrades will not overwrite it
- Does not wrap `ctx.llm.stream()`: a raw stream cannot durably separate already-emitted chunks

## Uninstall

```bash
dsh plugin --profile web remove dsh-session-robustness
```

The `session-robustness` block stays in `<profile>/cordis.patch.yml` (or `$DSH_HOME/settings.yaml`); delete it manually if you no longer need it.

## Development

```bash
npm test   # static smoke: waterfall takeover, never-retry codes, HTTP JSON bridge, /retry replay + pre-step filtering
```

## Related plugins

Other dsh plugins by the same author, all listed in the
[dsh plugin market](https://awesome-dsh-plugin.com/):

- [`dsh-codex-mode`](https://github.com/bainianlaoyao/dsh-codex-harness) — a Codex-shaped
  coding mode for GPT-family models: `exec_command` / `write_stdin` / `apply_patch` /
  `view_image`, both OpenAI routes (Chat Completions and Responses), and graphical
  subagent types.
- [`dsh-llm-api-pool`](https://github.com/bainianlaoyao/dsh-llm-api-pool) — pool several
  OpenAI-compatible API keys and hot-switch by remaining balance.
- [`dsh-bash-on-windows`](https://github.com/bainianlaoyao/bash-on-windows) — make Git
  Bash the only, honestly named terminal tool on Windows.
- [`dsh-easy-archive`](https://github.com/bainianlaoyao/easy-archive) — two-step inline
  archiving from the workspace sidebar.

## License

MIT
