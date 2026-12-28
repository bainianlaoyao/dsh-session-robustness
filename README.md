# dsh-session-robustness

工程级会话鲁棒：当一次 turn 的模型请求因 **超时 / 传输 / 限流 / 5xx / 空响应 / SSE 断流** 失败时，不要在官方默认的「再试五次」之后把会话掐死，而是 **继续重试直到成功、你取消、或你暂停**。

这不是客户端发「继续」续跑，也不是换模型。它接在官方 `dsh-llm-retry` 后面，在同一个打开的 step 上重跑同一条请求。

## 为什么需要它

DSH 已经有官方重试执行器 `@deepseek-ai/dsh-llm-retry`：

- 挂在 host 组合里（`dsh-base` 已启用）
- 策略写在每个 provider 的 `retryPolicy` 上
- **省略时是 `mode: normal`，默认 `maxRetries = 5`**
- 合格 code：`EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT`（官方）；本插件额外无条件覆盖 `STREAM_CLOSED` / `MALFORMED_RESPONSE` / `STREAM` / `HTTP_408` / `HTTP_409` / `HTTP_425` / `HTTP_429` / `HTTP_499` / `HTTP_5xx`

所以一次 TIMEOUT 通常是：界面「已重试模型请求 (n/5)」，5/5 之后请求恢复 waterfall（dsh 0.4.0-rc.1 起是 `agent/request-finish`，旧版是 `agent/request-error`）不再返回 `{ kind: 'retry' }`，loop 把失败当成终态，turn 结束。

官方也有 `retryPolicy.mode: always`（无次数上限、连 AUTH/QUOTA 也会一直重）。本插件 **不走那条路**：永久错误等也没用，无限重试会把会话挂死并烧钱。本插件只覆盖瞬时 API 失败。

## 行为

```
adapter 流失败
  → agent/request-finish (dsh 0.4+) / agent/request-error (dsh ≤ 0.3) waterfall
    → compaction（只处理 CONTEXT_WINDOW_EXCEEDED）
    → dsh-llm-retry（normal：合格 code 最多 5 次）
    → 本插件（官方预算耗尽后，瞬时失败继续重试）
```

- 每次重试都在 **同一个打开的 turn / 同一个 step** 上重跑，失败分片不会进入模型可见历史
- 退避：指数 + 抖动；提供方 `Retry-After` 在上限内优先
- 用户点 Stop / 取消 turn：立即停止
- 设置页可暂停 / 关闭，不必卸插件
- 父会话和 in-process 子 agent 共用 host 上的请求恢复 waterfall（dsh 0.4.0-rc.1 起是 `agent/request-finish`，旧版是 `agent/request-error`），都会接管。进程外 / ACP 子 agent 不会。

永不重试：`AUTH`、`MISSING_CREDENTIAL`、`INVALID_CREDENTIAL`、`INVALID_CREDENTIAL_CODE`、`INVALID_API_KEY`、`QUOTA`、`CONTEXT_WINDOW_EXCEEDED`、`NO_ADAPTER`、`ABORTED`。上下文溢出仍交给官方 compaction。用户 Stop 不会被重试。

0.1.3 起，能进请求恢复 waterfall（`agent/request-error` / `agent/request-finish`）的**网络失败一律无条件重试**，不再依赖文案：SSE 对端关闭（`STREAM_CLOSED`，例如 `ended without [DONE]`）、半截 JSON（`MALFORMED_RESPONSE`）、Responses 未识别流失败（`STREAM`）、HTTP 408/409/425/429/499/5xx。0.1.5 起还包括适配器原样透传的 `stream_read_error`，以及网关文案 `Upstream request failed`（pi-ai 常落成 `PI_AI_ERROR`）。`PI_AI_ERROR` / `UNKNOWN` / 未知码仍用文案启发式（Codex overloaded、Upstream request failed 等）。`HTTP_400` / `INVALID_REQUEST` / `CONTENT_FILTER` 仍不重试。

进不了 waterfall 的失败本插件也接不到：`prepareCall` 抛错、标题/摘要走的 `ctx.llm.stream()`、工具调用失败。

0.1.6 起，**只对 openai-codex**：流失败后丢掉该会话的 WebSocket 续写（`previous_response_id`）。pi-ai 的 `websocket-cached` / `auto` 会把失败流上的 `response.id` 当成续写锚点，API 已经恢复也会一直钉在那个不完整的响应上。官方那 5 次重试也会清（只观察 `llm/stream`，不在流内重试）。成功回合的续写保留；服务端 prompt cache 和会话历史不受影响。其它 provider 不动。丢弃调用的是 pi-ai 未公开的 `closeOpenAICodexWebSocketSessions`——插件先做 `typeof === 'function'` 探测，若 pi-ai 升级删除或改名该导出，则降级为 `{ dropped:false, reason:'not-loaded', tried }`（在 /status 的 codexDrop 中可见）。

0.2.0 起，回合以失败收尾后，composer 输入行右侧出现 **「继续上一轮」** 按钮（仅 idle 时显示）。点一下**不会重发你的消息**：宿主向 agent 投递一条**一次性提示（notice）**（`source.kind = 'session-robustness-retry'`，`form: 'notice'`，UI 渲染为灰色提示行、不产生用户气泡），由模型**从消息末尾继续**未完成的工作——失败回合的助手步骤 / 工具结果都在持久会话记录里，新回合自然接续；附件与启动上下文不会重放。按钮自带单飞与 in-flight 锁：重复点击或并发调用只会得到 `RETRY_INFLIGHT`，notice 已投未消费时不会追加第二条。

继续走宿主新端点 `POST /session-robustness/api/retry`，请求体只要 `{ sessionId }`——错误码与摘要一律取自会话记录（localhost 单用户假设，端点无需鉴权）：

- `400 MISSING_SESSION_ID` / `409 NO_AGENT` / `409 BUSY`（agent 正在运行）/ `409 NO_FAILED_TURN`（没有以 error 收尾的回合）/ `409 NOT_LAST_TURN`（失败回合之后会话已继续前进，继续语义不成立）/ `409 RETRY_INFLIGHT`（上一次继续还在途）/ `500 FOLLOWUP_FAILED`
- **要立刻结束本轮请用 `POST /session-robustness/api/stop { sessionId }`**（v0.3.1）：无 agent → `409 NO_AGENT`；`agent.status === 'idle'` → `200 { ok:true, stopped:false, reason:'IDLE' }`（幂等不报错）；否则 `agent.cancel({ kind: 'user' })` → `200 { ok:true, stopped:true }`，并顺带清空本插件该会话的 live / attempts / armed / hold。**语义边界**：`/pause` 只停止自动重试（取消我们的退避等待）——它既中断不了已在飞的请求（只有该轮的 phase.abort 能中断，GUI 停止按钮同款调用 agent.cancel），也拦不住下游官方 llm-retry 对已交回回合的继续重试（456/987/2177/4317/8212ms 倍增序列）；挂起（held）态用「取消」（无在飞请求，settle 即结束）
- `GET /status` 额外返回 `retry: { armedSessions, lastError }`

notice 消息：`role: user`，`content` 为一条继续指令（含失败错误码、提示从消息末尾继续、不重复已完成步骤、不等待用户补充）；`source.summary` ≤120 字（超出截断加省略号）：「上一轮请求失败（错误码 `code`，取自 `turn/end reason.error.code`），已重试：从消息末尾继续（一次性提示）」，并带原文前 80 字作 UI 标签（取不到则省略）。

继续时**不重复注入无关启动上下文**（契约 `retrySuppressContext`，三态，arm 时冻结；notice 行本身是本轮输入、永不过滤）：

- `lean`（默认）：继续进入 step 时滤掉 `time-context` / `skill-catalog` 行
- `full`：再滤 `runtime-context` 行，并在本次 turn 内整体抑制运行时上下文快照（turn 结束自动恢复）
- `off`：保留全部注入行，不过滤

`agent-instructions`（AGENTS.md 等说明行）**永不过滤**。

0.4.0 起，「继续上一轮」投递的**一次性提示文本本身**也可控（契约 `retryNoticeVisibility`，三档，在 /retry 时按当前 provider 解析冻结）——目的是尽量不让「为触发 dsh loop 而输入的 continue」占用模型上下文：

- `full`（默认，与 v0.3.2 逐字节一致）：完整继续指令（错误码 + 从消息末尾继续 + 不重复已完成步骤 + 不等待用户补充）
- `minimal`：缩成一行短提示（仅错误码 + 「请从中断处继续」），省掉细则
- `invisible`：notice 行的 `content` **置空**——模型侧完全不进这段触发文本，DeepSeek Messages 序列化器会整行丢弃空 user 行；UI 灰条与标签（`source.summary`）照常保留

`invisible` **只对白名单 provider 生效**（`retryNoticeInvisibleProviders`，逗号分隔的 provider id，默认为空 = `invisible` 从不生效）。原因：置空的 user 行会**持久留在会话记录里**并在之后每个请求重放，而只有 DeepSeek Messages 序列化会丢弃空行——OpenAI / Anthropic 网关会对 `content: []` / `content: ''` 报 400。provider 命名对配置不透明（`swift-domestic` 实际走 Anthropic 形状等），所以只能由用户显式声明，插件从 `agent.model.current()` 取当前 provider 比对；取不到 provider、provider 不在白名单、或白名单为空时**自动降级为 `minimal`**，绝不让一条空行有机会 400 后续请求。**切换模型前请先清空白名单**：一条 invisible 置空的行一旦落库，之后切到非白名单（OpenAI / Anthropic 形状）provider 会让该会话后续请求持续被拒。

0.3.0 起，可选 **人工放行（同轮重试）**：manualApproval 为 true 时，自动退避路径**放弃**的失败（不可自动重试的瞬态失败，或自动次数上限用尽）不再直接结束回合，而是 **挂起等待人工决定**——聊天里出现「等待人工放行」栏（releasesSoFar/maxManualApprovals、剩余时间、错误码、messagePreview ≤120 字），两个按钮：

- **重试**：放行并按**同轮继续**处理——等效自动路径的 {kind:'retry'}：宿主由当前回合的派生历史重建请求，**不追加任何消息 / notice / 用户气泡**（零追加，S3 验证）；自动预算按每次放行重新检查
- **取消**：放行后按取消处理，回合走原错误路径收尾

挂起/放行规则（裁定 1）：

- 只对**自动路径放弃**的失败生效：还在自动重试中的瞬时失败不会挂起；NEVER_RETRY 码（AUTH / QUOTA / 上下文溢出等）**永不挂起**——「继续上一轮」按钮对这类失败禁用并提示「配置或模板问题，重试无法解决」。**请求结构（协议）失败从 0.3.2 起也永不挂起、永不自动重试**：结构化报错文案（`tool_use ids were found without tool_result blocks`、`messages.N.M` 校验、`unexpected tool_use_id`）或 `422`（`failure.status === 422`，或消息以 `422:` 开头——网关会把被拒的请求体伪装成「请稍后重试」文案）。同轮放行只会用同一份被拒请求体重建请求，挂起毫无意义；该回合作为错误路径结束，「继续上一轮」按钮对这类失败禁用并提示「请求被服务端拒绝，重试无法解决」
- 每轮最多放行 maxManualApprovals 次（默认 1；0 = 永不挂起），超限后本轮不再挂起、按原错误路径结束
- 挂起超时 holdTimeoutMs（默认 180000ms=3 分钟；0 = 不限时，/status 中该条 deadlineAt 为 null 且 heldWithoutTimeout 为 true）；超时按取消处理
- 挂起期间会话保持 running（不会 idle 清理）；/pause、卸载 / 热重载（teardown）、payload 中止都会放行并按取消结束
- 挂起期间直接发新消息 = 自动放弃放行（人工接管即放行）：hold 立即按取消结算（endReason = takeover），排队消息马上进入下一轮——只认 source.kind === 'user' 的真实用户消息；本插件的重试 notice（session-robustness-retry）与各类上下文注入（runtime-context / time-context / skill-catalog / agent-instructions / compact-checkpoint / plugin:*）均不触发
- 挂起与「继续上一轮」互斥：挂起期间 POST /retry → 409 CONFLICT_MODE（请用放行栏）；manualApproval 关闭时 POST /release → 409 CONFLICT_MODE
- GET|POST /status 新增 heldSessions: [{ sessionId, holdId, since, deadlineAt, code, httpStatus, messagePreview(≤120), releasesSoFar, maxManualApprovals, heldWithoutTimeout? }] 与 holdEnds: [{ sessionId, holdId, endReason, at, code }]（有界 24 条、最新在前；endReason ∈ released | cancelled | timeout | takeover | disposed | paused | stop，只增不删）
- POST /release { sessionId, action?: 'retry' | 'cancel' }（默认 retry；显式传值且 ∉ retry/cancel → 400 INVALID_ACTION，校验先于挂起查找）→ 200 { ok:true, action } | 400 MISSING_SESSION_ID | 400 INVALID_ACTION | 409 NOT_HELD | 409 ALREADY_RELEASED（双击竞态）
- **默认关闭**（manualApproval: false 与 v0.2.0 逐字节一致；新配置项 manualApproval / holdTimeoutMs / maxManualApprovals 加入 volatile 持久化，共八个字段）

### Codex overloaded 为什么也要覆盖

`openai-codex` 走 pi-ai。上游 SSE 事件 `error` / `response.failed` 会变成：

`Codex error: Our servers are currently overloaded. Please try again later.`

pi-ai 的 `classifyPiAiError()` 只认 HTTP 状态码和少数关键词，**不认 `overloaded`**，于是失败码落成兜底的 `PI_AI_ERROR`。官方 `dsh-llm-retry` 只重试那 5 个标准码，本插件原先也只看码表，所以这条瞬时失败会直接变成「本轮运行失败」。

0.1.2 起：`PI_AI_ERROR` / `UNKNOWN` 若文案明显是瞬时故障（overloaded、try again later、service unavailable 等），也会继续重试。AUTH / QUOTA 等永久码仍优先，即使文案里写了 try again。

## 安装

```bash
dsh plugin --profile web add dsh-session-robustness
```

或从 GitHub：

```bash
dsh plugin --profile web add github:bainianlaoyao/dsh-session-robustness
```

包声明了 `dsh.bundle.patch` + `dsh.client`。安装后重启 web profile，设置页会出现 **会话鲁棒性**。

兼容 dsh `>=0.2.1-rc.2 <0.5.0-0`：dsh 0.2–0.3 监听 `agent/request-error`，dsh 0.4.0-rc.1 起监听 `agent/request-finish`（非失败 finish 原样放行）；客户端「继续上一轮」同时读取旧 Chat 快照 `legacy.nodes` 与 0.4 的 `order` + `nodes.get()`。

本地开发（本仓库）：

```bash
dsh plugin --profile web add D:/Data/DEV/dsh/dsh-session-robustness
```

## 使用

1. 打开 **设置 → 会话鲁棒性**
2. 默认已启用、次数上限 0（无限）
3. 官方还在重试时，聊天里是「已重试模型请求 (n/5)」——这时还没轮到本插件
4. 5/5 之后 composer 上方会出现「官方 5 次已用完，正在接管第 N 次」，可当场暂停
5. 需要硬上限时把「次数上限」改成正整数（这是 **官方 5 次之后** 的额外次数）

> **配置权威来源（0.1.9 起）**：bundle+patch 热装配下 settings 主路不可依赖（调查结论见 [docs/retry-button-design.md](docs/retry-button-design.md) 附录 6.5）——**插件本地 JSON 文件是权威来源**，路径打印在每个 `/status` 与三路由响应的 `configSource.jsonPath`。settings 服务在场且能描述本条目时仍优先走 settings（`configSource.via: "settings"`），否则走 JSON（`via: "json"`）；两者皆不可用时仅本次会话生效（`via: "memory-only"`）。键名如下（与 YAML 一致）：

```yaml
session-robustness:
  enabled: true
  paused: false
  maxRetries: 0          # 0 = 无限（官方 5 次之后）
  initialDelayMs: 1000
  maxDelayMs: 30000
  jitterRatio: 0.2
  retrySuppressContext: lean # lean | full | off（继续上一轮时的上下文抑制）
  retryNoticeVisibility: full # full | minimal | invisible（继续提示文本进上下文的程度）
  retryNoticeInvisibleProviders: [] # invisible 白名单 provider id（空 = invisible 从不生效）
  manualApproval: false   # 人工放行：on 时自动路径放弃的失败挂起等人工决定
  holdTimeoutMs: 180000   # 挂起超时 ms；0 = 不限时（默认 3 分钟）
  maxManualApprovals: 1   # 每轮最多放行次数；0 = 永不挂起
  extraRetryableCodes: [] # 例如 INVALID_REQUEST；永久错误仍会被拒绝
```

> **持久化语义（0.1.8 起）**：`/update`、`/pause`、`/resume` 先内存生效、再尝试持久化；响应带 `persisted` — `true` = 已写入配置权威文件（本地 JSON），`false` = 仅本次会话生效（附 `persistError`）。设置页会显示「已持久化」或「已保存，仅本次会话生效」。只有 `enabled` / `paused` / `retryableCodes` / `extraRetryableCodes` / `retrySuppressContext` / `manualApproval` / `holdTimeoutMs` / `maxManualApprovals` / `retryNoticeVisibility` / `retryNoticeInvisibleProviders` 十个 volatile 字段会写入配置；四项退避参数（initialDelayMs / maxDelayMs / jitterRatio / maxRetries）保持仅内存生效。写入为原子 tmp+rename、启动时读回；任何持久化失败均返回 `200 { ok, config, persisted:false, persistError }`，配置仍在本次会话生效（0.1.9 起不再 HTTP 500）。

## 不是什么

- 不是 `dsh-client-auto-retry`：那个在 turn **已经结束** 后自动发「继续」
- 不是 `retryPolicy.mode: always`：那个会重试 AUTH/QUOTA
- 不是改官方 npm 包：升级不会被覆盖
- 不包装 `ctx.llm.stream()`：原始流无法持久区分已发出的分片

## 卸载

```bash
dsh plugin --profile web remove dsh-session-robustness
```

设置里的 `session-robustness` 段会留在 profile 的 `cordis.patch.yml`（或 `$DSH_HOME/settings.yaml`）；不需要了就手动删。

## 开发与测试

```bash
npm test   # 静态冒烟：waterfall 接管、永不重试码、HTTP JSON 桥、/retry 重放与 pre-step 过滤
```

## 相关插件

同一作者的其它 dsh 插件，均已收录于 [dsh 插件市场](https://awesome-dsh-plugin.com/)：

- [`dsh-codex-mode`](https://github.com/bainianlaoyao/dsh-codex-harness) —— 面向 GPT 系模型的 Codex 形状编码预设：`exec_command` / `write_stdin` / `apply_patch` / `view_image`、OpenAI Chat Completions 与 Responses 两条路由，外加图形化子代理类型。
- [`dsh-llm-api-pool`](https://github.com/bainianlaoyao/dsh-llm-api-pool) —— 聚合多个 OpenAI 兼容 API key，按余额热切换。
- [`dsh-bash-on-windows`](https://github.com/bainianlaoyao/bash-on-windows) —— 让 Git Bash 成为 Windows 上唯一且名副其实的终端工具。
- [`dsh-easy-archive`](https://github.com/bainianlaoyao/easy-archive) —— 工作区侧边栏行内两步归档会话。

## License

MIT
