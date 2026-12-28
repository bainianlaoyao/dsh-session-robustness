# design-audit-v0.3 — 失败恢复职责边界与触发下一轮机制选型

> t13 系统哲学审查（2026-10-30，designer）。结论均带来源：〔读码〕= 依据 file:line；〔取证〕= 需 engineer 运行期定案。引用前缀：LR=deepseek-harness/packages/llm/llm-retry/src/index.ts，AL=core/agent-loop/src/agent.ts，IN=core/agent-loop/src/inbox.ts，SR=core/session/src/surface.ts，UT=client/ui-chat/src/client/，Sl=contract/slots.ts，lib=dsh-session-robustness/lib/index.js，ev=test/e2e-retry-evidence.mjs，qa=docs/qa-retry-checklist.md。

## 1. 三层恢复职责边界（是否合理）

三层：L1 官方 llm-retry（水花前序，llm-retry/src/index.ts:240-248 注册；未覆盖码→next :212-213，normal 耗尽→next :220，否则经 backoff 返回 {kind:'retry'} :237（always 模式 :197-211 采纳下游或自行无限退避）；持久事件 llm/retry :184、llm/retry-started :186；UI 只读倒计时 ModelRetryItem〔读码 UT Chat/MessageItem.tsx:63-129，无任何手动交互〕）→ L2 本插件 recover（同水花后序 lib:870-873；官方 delegate 后接管；isRetryableFailure 门 lib:266-274/:808；maxRetries=0=无限，守卫仅 :812 于 >0 时生效）→ L3 页面按钮（error 轮后人工兜底）。

判定：分层的「先机器后人工」方向合理；问题在判定器串联且判据不同，形成**单点失效与失效掩盖**：
- 抢活：L1 判据=provider retryPolicy.retryableCodes，L2 判据=插件码表+英文文本启发（lib:103/:109）。同一失败两层可能结论相反；provider mode='always' 时官方 settleDownstream 先行（:197-211）：L2 的 retry 决策被官方采纳、L2 的 undefined 被吞掉后官方自行退避（:220 耗尽守卫仅限 normal）→ L2 永远无法把失败交还 error 面，按钮冗余。
- 掩盖：L2 静默 delegate 即产生 error 轮（AL:560-562 throw LlmError）；L3 按钮对 error 轮无差别出现（不看可恢复性）→ 瞬时故障被塞给人工、永久故障人工白费。

**现场解释（turn #6/#7 PI_AI_ERROR 422 复发，maxRetries=0 仍 error 收尾+按钮出现）**：
机制：422 failure.message=「模型请求失败，请稍后重试或更换模型。」（实录 ev:9「gateway 422 may recur」，team 记录 TJ727-728）。code=PI_AI_ERROR ∈ CATCHALL_CODES（lib:90-92）→ isRetryableFailure 需 isTransientMessage(message) 放行（lib:272-273）；TRANSIENT_MESSAGE（:103）/PERMANENT_MESSAGE（:109）均为英文词表，中文「请稍后重试」双不中 → isTransientMessage=false → isRetryableFailure=false → recover 于 :808 return next()；官方对 PI_AI_ERROR 未覆盖 → LR212 next()；水花无 retry 决策 → AL:560-562 error → 按钮出现。maxRetries=0 仅约束 :812 的循环上限，**入口门 :808 先否决，无限循环从未启动**。点击重试→新轮→同一 422→#7 再 error。根因：**瞬时性判定依赖英文词表，非英文「稍后重试」被三层一致判为不可恢复**。〔读码+实录〕〔取证：engineer 抓该会话原始 failure.message 快照复核中文假设；若为其它文案按实际复核〕

## 2. 按钮对哪类错误有意义 / 误导

〔读码〕lib:40-51 DEFAULT（EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT/STREAM_*/MALFORMED）、:69-83 NETWORK（5xx/408/409/425/429/499）、:54-62 NEVER_RETRY（AUTH/MISSING_CREDENTIAL/INVALID_CREDENTIAL/QUOTA/CONTEXT_WINDOW_EXCEEDED/NO_ADAPTER/ABORTED）、:90-93 CATCHALL（PI_AI_ERROR/UNKNOWN）。
- **有意义**：NETWORK/DEFAULT 类——等待可自愈，按钮=人工加速（注意其 error 轮本就少见，多被 L2 吞掉）。
- **误导**：NEVER_RETRY 类必然再失败；更隐蔽的是两实例码均为 CATCHALL，但语义永久——qa:359 f6cad5ac：PI_AI_ERROR 文本「No API key for provider: aside-gateway-srd」（配置缺陷，语义=MISSING_CREDENTIAL，被 CATCHALL 伪装）；qa:360 39abeda6：UNKNOWN「unknown prompt variable "{{cwd}}"」（模板永久错误）。按钮条件仅「error 轮」，不看 isRetryableFailure → 永久缺陷被放行为可点。
- 推荐（行为优先）：① 按钮对 retryTargetMessage 命中失败做 isRetryableFailure(config,failure)（复用 lib:266），NEVER_RETRY 或 catch-all 非瞬态 → 禁用+文案「配置或模板问题，重试无法解决」；② 语义升级：PERMANENT_MESSAGE（:109）增 /no api key|not configured|unknown prompt variable|template/i，收窄 CATCHALL 误分类；③ 服务器 409 NOT_RETRYABLE 兜底。〔读码；①②实现与词表覆盖需取证校核〕

## 3. 三种触发下一轮机制矩阵

〔读码〕| 维度 | (a) notice 唤醒 v0.2.0 | (b) 零消息起轮 | (c) 同轮人工放行 |
|---|---|---|---|
| 注入消息 | 是：followup(retryNoticeMessage) lib:1099 → inbox next-turn（AL:179 零校验） | 无 | 无 |
| 进模型上下文 | **是**：claim 首位（AL:287/:297/:303），持久化为 user/message（SR:132-134 无 source.kind 过滤 → deriveMessages 含之，且后续真实轮残留 R4） | 判**不可能**（见下） | 否：轮未结束（turn/end 不发出 AL:422），同轮 continue AL:563 复用原 prompt |
| 新轮次 | 是（turn/start） | 是 | 否（同 turn/step） |
| UI 呈现 | 灰 notice 行+按钮 conversation.input.right（client.js:477-478） | — | 官方失败呈现旁放行按钮（ModelRetryItem/TurnErrorItem，UT MessageItem.tsx:63-146） |
| 实现代价 | 已实现（armed/rpcId/过滤/不堆叠，参考 retry-button-design §七） | agent-loop 核心改造 | 水花挂起返回未决 Promise（AL:548-558 无内置超时）；复用官方 llm/retry 事件呈现；与本插件 recover 同位置 lib:870-873 |
| 风险 | 上下文污染（重试指令入史）、跨轮延迟（inbox 每轮仅 1 head，IN:110）、armed 生命周期 | — | 见下「(c) 风险」 |

**(b) 不可能的依据**：IN:110 claim 只转移已存在的行，无行即无轮；空 content 的 user/message 仍投影为 user 历史（SR:132-134 不过滤空 user）→ 仍进上下文；turn-trigger 是 UI 幻影（UT conversation-nodes/message.ts:96-120），claim 不产生持久消息。即便核心支持空轮，无「继续」指令模型将无目标生成。→ 判「插件层不可达」，结论以 t14-A 为准，暂按不可能防误导。〔读码〕

**(c) 风险**：phase=running 长期挂起（agent/status 运行中 AL:156-166）；cancel/dispose 安全——挂起窗口内 cancel({kind:'user'}) → turn/end reason=aborted、失败流不落盘（AL tests cancel.spec.ts:692-714）；GUI 停止按钮即同路径 user cancel；用户离开页面 host 无感知 → 挂起无限 → **必须自带超时自动放行**（默认 return undefined=走现状 error 兜底，或 return next() 移交官方）；与 paused=true 冲突（挂起但按钮禁用=死锁）→ paused 时禁止挂起。〔读码+spec〕

## 4. 推荐方案与迁移代价

推荐 **(c) 为 v0.3 姿态**：最贴合用户命题（轮不结束、零注入、上下文零痕迹、复用官方 retry 语义）。语义定位：官方 bounded 耗尽后 → 人工许可一次同轮 retry，**非无限**。
- 迁移：recover（lib:795-853）保留于网络瞬时自动；(c) 挂起仅接管「官方 delegate 且规则可恢复」的失败，超时/取消/paused → undefined。
- 配置语义重定义：maxRetries=0 由「无限自动」改为「自动 0 次+人工放行」（或保留官方默认 5）；paused=true 时同时禁用 (c) 挂起，避免死锁。
- 按钮槽位：从 conversation.input.right（client.js:477-478）迁至 conversation.chat.assistant-actions（Sl:482，list/session，owner AssistantActionOwnerProps；register-node-renderers.ts:90 已注册）或 conversation.chat.turnTail（Sl:476；TurnTailNodeView.tsx:49/:56 兼渲染 assistant-actions）——即官方失败呈现同一处，贴近 ModelRetryItem/TurnErrorItem，无需新 contract。〔读码〕

## 5. 来源标注总表

| 结论 | 来源 |
|---|---|
| ① L1/L2 共享水花判据不同；always 模式吞掉 L2（LR205）；L2 静默 delegate → L3 无差别放行 | 读码（LR191-240/AL:548-563/lib:266-274/:870-873） |
| ① #6/#7 根因=英文瞬时词表漏中文「稍后重试」，三层一致判不可恢复，maxRetries=0 未启动 | 读码（lib:103/:109/:266-274/:808）+实录（ev:9/TJ728）；**取证**：原始 failure.message 快照复核 |
| ② 按钮误导主源=CATCHALL 伪装永久缺陷（f6cad5ac/39abeda6）；建议禁用+文案+词表扩展+409 | 读码+qa:359-360；**取证**：②词表实现校核 |
| ③(b) 插件层不可能（IN:110/SR:132-134/turn-trigger 幻影） | 读码；**取证**：以 t14-A 为准 |
| ③(c) 可行性（水花可挂起、cancel 安全、需超时） | 读码 AL:548-563 + cancel.spec:692-714；**取证**：超时策略取值 |
| ④ 推荐 (c)；槽位 assistant-actions/turnTail 已存在 | 读码 Sl:476/:482、register-node-renderers.ts:89-90、TurnTailNodeView.tsx:49/:56 |
