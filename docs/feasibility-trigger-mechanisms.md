# 触发下一轮机制可行性取证（t14）

> 作者：engineer。时间：2026-10-30 14:20 +0800。性质：t14 可行性取证（仅调查，零代码改动、零部署）。本文文件为 t14 唯一产出，未触碰他人文档及 lib/**、test/**、package.json、README*、CHANGELOG.md。
> 背景：为重试流程寻找比「notice 注入」更干净的触发机制。DSH 路径相对 deepseek-harness/；lib = dsh-session-robustness/lib/index.js。
> 引用前缀：AL=packages/core/agent-loop/src/agent.ts，IN=packages/core/agent-loop/src/inbox.ts，AR=packages/core/agent/src/index.ts，SD=packages/core/session/src/types.ts，SR=packages/core/session/src/surface.ts，SE=packages/core/session/src/index.ts，KT=packages/core/session/src/known-event-types.ts，UT=packages/client/ui-chat/src/client/，LR=packages/llm/llm-retry/src/index.ts，CB=packages/compaction/compaction-basic/src/index.ts，CX=packages/core/agent-loop/tests/cancel.spec.ts，CM=packages/api/session-controller/src/commands.ts，DX=packages/core/agent/src/runtime-types.ts，SH=packages/schedule/schedule/src/runtime.ts，GO=packages/goal/goal-round-driver/src/index.ts。

## 摘要（TL;DR）

| 机制 | 结论 |
| --- | --- |
| A. 零消息起一轮 | **不可行**：轮次续跑判据=inbox 有未决消息行（AL:427），preStep 空 claim 直接空轮终结（AL:353-358）——每条唤醒路径都强制 splice 一条 user/message 行，无唤醒旗标旁路。 |
| B. 注入消息不进模型上下文 | **不可行（不改 DSH 前提下）**：surface 仅 append/replace 两种落位，无 log-only 影子落位；deriveMessages 无任何 source.kind 过滤；user/message 一律进历史。仅 log-only 事件不进上下文，但 log-only 事件在 ui-chat 无消息呈现。 |
| C. 同轮人工放行 | **有条件可行（最优）**：agent/request-error 水花允许监听器挂起任意可取消等待后返回 {kind:'retry'}，官方 llm-retry 的 backoff、本插件 lib:795-853 的 L2 恢复同为此模式；重试时请求从当前派生历史重建（含原用户消息），天然「恢复最后一条、不重注入启动内容」。 |

推荐：**C 作为下一版触发机制**（与 captain 判定的「最有希望」一致），以现状 notice 为回退。条件清单见 §3.4。

## 1. A — 零消息起一轮是否有受支持路径 → 不可行

### 1.1 轮次续跑判据（精确行号）
- 单轮内是否继续跑：if (turnEnds && this.inbox.nextStep.length === 0) break（AL:395、AL:399）——next-step 消息续跑。
- kick 循环是否起下一轮：turns 结束时 if (!this.inbox.hasPending) return false（**AL:427**）——是否还有未决消息行。
- hasPending = state['next-turn'].length>0 || state['next-step'].length>0（IN:91-94），严格等于「存在未决消息行」。
- 空 claim 无法起一轮：preStep 的 inbox.claim(target, turn) 后进入 agent/pre-step 水花，fallback 决策 {kind:'enter', messages: claimed(可能为空)+context}（AL:287-306）；turn() 中 phase.step===0 && decision.messages.length===0 → turnEnds={kind:'completed'}、不发起模型调用即返回（**AL:356-358**）。即：无消息行时 wakeDriver 起的轮次是空轮，不消耗模型调用、不产生请求。

### 1.2 公开面：无 wake/kick/resume/continue/retryStep
- Agent（dsh-agent 接口）仅 readonly id（packages/core/agent/src/types.ts:16-19）。AgentRegistry extends Service 公开面：turnBoundaryOf(AR:306)、currentInitiator(:320)、requireInitiator(:333)、setFactory(:383)、register(:462)、enter(:484)、get(:591)、isOwnedBy(:603)、list(:611)、roots(:621)——**均无 wake/kick/resume/continue/retryStep**。
- ReactLoopAgent（agent-loop 具体实现）公开面：readonly inbox（AL:114，插件可直达 agent.inbox）、status getter（AL:156-158）、send/followup/steer/inject/cancel/whenIdle/runMaintenance（AL:170-220）。send(message, target, wakeup) **必须 splice 一条消息行**；wakeDriver（AL:230-251）为 private，且 wake 只与「已 splice 的消息」成对出现——不存在 wake 旗标不挂消息的路径。inbox.splice/append/prepend 公开，但重复 id 抛错（IN:211 "X" is already pending）。
- 工厂 AgentLoop：create/resume（agent-loop/src/index.ts）——resume 是「按持久化 session 重建新生命周期」，不是向既有 agent 推触发。
- 命令面（CM）：create/selectModel/rename/fork/prompt/attachment/updateQueue/cancel（CM:103/149/185/213/304/365/385/464）——无 retry/resume 命令。
- agent.inbox（public readonly，AL:114）确实可被插件访问；claim/splice/hasPending 均 public（IN:108-115/166-173/91-94）。但仍无「无消息的唤醒」。

### 1.3 无消息产生轮次的先例 → 不存在
全部先例都是「合成一条非 human 的 user/message 行 + followup」：
- 日程提醒：createUserMessage({content, source:{kind:'schedule'}}) + agent.followup(message)（SH:122-127，注释明言「followup synchronously appends the inbox splice」）。
- goal 续轮：createUserMessage({content, source:{kind:'goal',...}}) + agent.followup(message)（GO:192-208）——goal 续轮正是「继续上一目标、重注入目标提示」，与本项目想规避的「重新注入无关启动内容」同类。
- 其它：webhook（webhook/src/session.ts:131 kind:'webhook'）、agent-team（kind:'agent-message', form:'relay'）、subagent continuation（kind:'agent-message'）。工具触发（tool-jobs）、插件触发（cordis-host-runner）同源。
- 结论：**不存在「无消息起一轮」的先例或路径**；「零消息」在架构上即「无轮次」。

### 1.4 ui-chat turn-trigger 节点 = wake 型消息的呈现（确认 captain 论断）
- input-message 节点匹配：user/message 且 isAppendSurfaceEvent(e) && !isCompactionCheckpoint(e)（UT conversation-nodes/message.ts:85-91）。
- start()：source.kind !== 'user' 且该消息被 next-turn 当前 claim → {...contextMessage(...), waking: true}（UT message.ts:96-111）；buildViewNode：waking 时渲染 'turn-trigger' 节点（UT message.ts:137-153）。
- turnTriggerDetails：按 source.kind 出标题/图标（goal/schedule/webhook/agent-message/team-message/subagent-settled/tool-jobs/cordis-host-runner），未知 kind 走 default「custom sources remain visible」（UT chat/turn-trigger.ts:21-75）。
- **确认**：turn-trigger 是对「一条 wake 型 user/message（非 user source.kind、被 next-turn claim）」的呈现——本插件 current 机制注入的 kind:'session-robustness-retry' notice 行即走此呈现（default 分支可见）。

### 1.5 A 结论
**不可行**。轮次=消息行，无消息即无轮；ABI 无唤醒旗标；先例全部是合成消息。任何「触发」都必须先解决「注入什么消息」——这正是 B 的约束。

## 2. B — 注入的消息能否不进入模型上下文 → 不可行（不改 DSH 前提下）

### 2.1 SurfaceOp 值集与语义
- SurfaceOp = 'append' | { op:'replace', startSeq: SessionSeq, endSeq: SessionSeq }（SD:470-472）。surfaceOp 在消息产生型事件上**必须**提供、在 log-only 事件上**禁止**（SD:478-486 SurfaceIntent；SR:302-324 validateSurfaceMetadata：消息型无 surfaceOp 抛错、log-only 带 surfaceOp 抛错）。
- 落位只有「追加」与「整段替换（compaction 用）」两种；**不存在 log-only/shadow/非模型可见的 user/message 落位**。5 种 surface 事件类型：system/message、developer/message、user/message、assistant/message、tool/result（SD:447-452）——user/message 没有例外。

### 2.2 模型侧历史如何构建（deriveMessages + surface 投影）
- 模型历史 = session.deriveMessages()：对 surface.nodes 逐条 deriveEventMessage，增量缓存（SE:999-1020）。
- deriveEventMessage：user/message → 原样返回 event.data；system/developer/assistant/message 非空则返回 message、空则 null；tool/result 返回 message（SR:120-152）。**全程无 source.kind 过滤**：任何落在 surface 的 user/message 都进历史。
- 请求构建：request.messages = session.deriveMessages()（AL:728），随后 deepFreeze 后进 buildRequest。
- 投影机制（SessionMessageProjection）只对**自定义事件类型**生效：MESSAGE_PROJECTION_EVENT_TYPES = {'image/offload'}（KT:88-90；SR:523-531 planSurfaceEvent：有投影则 project，属该集合且无投影抛错，user/message 不属该集合→只能 append/replace）。**无法为 user/message 注册投影改写**。

### 2.3 source.kind 排除先例核查
- compact-checkpoint：isCompactionCheckpoint = event.type==='user/message' && isReplacementSurfaceEvent && source.kind==='compact-checkpoint'（UT message.ts:46-50）。它**在模型历史里**（replace 落位、derive 照常，这正是其压缩目的）；仅被排除出 ui-chat 的 input-message 呈现（UT message.ts:87），改由 compaction 行呈现。→ 「不呈现在 UI」≠「不进上下文」。
- system/message「排除」：仅由生产方 intent 控制（inHistory 是否进历史，AL:454-461），且这是系统提示词管线专属，不是通用过滤器。
- 真正不进上下文的先例只有 **log-only 事件**：model/selection（AR types.ts:118-121 明言「Log-only: it never enters derived model history」）、llm/retry/llm/retry-started（KT:47-48）、turn/step 边界、attempt 记录（SR:126-150 default→null）。**但 log-only 事件在 ui-chat 无独立消息呈现**（能呈现的只有 input-message/steering/turn-trigger 等 user/message 派生节点 + 各流程行如 model-retry/turn-error/compaction）。

### 2.4 B 结论
**不可行（不改 DSH）**：任何「模型可见的 UI 呈现」（notice/turn-trigger）都要求一条带 surfaceOp 的 user/message 行，而 user/message 必然进 deriveMessages。插件侧最小缓解（不改 DSH）仅有：
1. 内容最小化（现有 ≤120 字摘要 + 前 80 字前缀）；
2. 呈现与注入解耦：呈现走 log-only 事件（如复用 llm/retry 关联链）或 dock 栏 UI，注入行退化为最短占位（仍进上下文，但内容近乎无害）；
3. 接受「重试动作本身是用户意图、notice 行作为重试上下文的一部分进历史」的语义（当前 notice 做法）。
若必须「完全不进上下文」，只能改 DSH（为 user/message 引入 log-only 投影或影子 surface）——超出 t14 范围（t14 红线：不改 DSH）。

## 3. C — 同轮人工放行（最有希望）→ 有条件可行

### 3.1 机制与语义
- 现场：step() 内 while(true) 重试环（AL:444）。流 finish.kind==='error'/'aborted' → settle assistant/attempt（AL:543-547）→ await this.dispatch.waterfall('agent/request-error', { turn, step, provider, failure, retryPolicy, signal }, fallback=Promise.resolve(undefined))（**AL:548-558**）→ signal.throwIfAborted()（AL:559）→ 非 {kind:'retry'} 则 throw new LlmError(...)（AL:560-563），否则 continue（AL:563）重试本步。
- 水花 = agent 作用域 around-middleware，按注册序 in-order 组合（DX dispatch.ts:72-81）；**无内置超时**；返回长挂起 Promise 在语义上完全合法。
- 等待被挂起期间：phase.kind 保持 'running'；turn 未闭合（turn/end 只在 turn() 的 finally 写入，AL:419-426）；无 agent/status 过渡事件（setPhase 仅状态变化时发, AL:161-168）；调度器不会插入其它步骤（无超时、无轮询）。
- 人工放行后：监听器返回 {kind:'retry'} → continue → prepareRequest 刷新上下文（AL:445），firstAttempt=false 故 **claimed 消息与 context 不重复追加**（AL:463-477 仅 firstAttempt 追加）；请求从**当前派生历史**重建（AL:728）——其中已含失败轮次的原用户消息+上下文 → **恰好实现「恢复最后一条消息、不重注入无关启动内容」**，且不产生第二条用户消息行。
- 取消：agent.cancel() → phase.abort.abort(cause)（AL:191-197）→ 水花 signal aborted → 监听器必须与 signal 竞速；AL:559 throwIfAborted() 兜底 → turn/end reason='aborted'。
- **官方先例（同模式实跑）**：
  - dsh-llm-retry 自身就是 agent/request-error 监听器，backoff() 内 agent.session.append('llm/retry', eventData) → await cancellableDelay(delayMs, AbortSignal.any([signal, lifetime.signal])) → 成功后 append llm/retry-started → 返回 {kind:'retry'}（LR:146-188、83-96；注册 LR:240-249；dispose 时 abort lifetime 并 drain 活动集 LR:251-255）。**定时器驱动的长等待 + 可取消，与人工等待唯一差别是触发源**。
  - 本插件 L2 recover 已占同水花：ctx.on('agent/request-error', ...)（lib:870-873），cancellableDelay 后返回 {kind:'retry'}（lib:795-853）。C 方案是它的「人工版」分支（详见 §3.4 条件 2）。
  - compaction-basic 在同监听器内 await 真实模型压缩后再判定（CB:213-250）。
  - 取消落在线程内：CX:700-714 实测「cancellation lands while agent/request-error is in flight → turn ends aborted」（且断言失败流前缀不进 surface）。
  - 事件化重试状态：llm/retry、llm/retry-started 为 log-only 持久事件（KT:47-48），ui-chat model-retry 链按 retryId 关联呈现 scheduled→started，owner 边界关闭则 pending 变 cancelled（UT conversation-nodes/retry.ts:23-88）。

### 3.2 呈现复用
- ModelRetryItem（UT chat/MessageItem.tsx:63+）**只读倒计时、无手动交互**（t13 审计已确认）——只能作状态呈现。可复用 llm/retry 事件链让 ui-chat 原生渲染「等待中」行；按钮交互需另挂。
- 交互挂载点：conversation.input.dock 为 session 级 list 槽（ui-conversation/contract/slots.ts:290），已有注入先例：ui-goal 的 GoalBar（packages/client/ui-goal/src/client/index.ts:102-110 inject + register）。可挂「等待人工放行：重试 / 取消」条。
- 若用 llm/retry 伪装人工等待：注意 payload 语义为 provider 重试（retryId/turn/step/provider/policyKey/retry/maxRetries/delayMs/failure），以及 retry.ts:34-38——**owner 步/轮关闭会把 pending 记为 cancelled**：相同字段更贴切的是改挂自己的 dock 行而非伪造 llm/retry。结论：**Status 呈现复用 model-retry 链可行但语义有歧义；推荐 dock 栏自绘（含按钮），llm/retry 链仅作旁证**。

### 3.3 phase 卡 'running' 的连锁后果（逐项核查）
| 影响面 | 后果 | 处理 |
| --- | --- | --- |
| 本插件 idle 清理 | agent/status==='idle' 分支（lib:875-886 clearSession + retryDisposeSuppress）在挂起期间**不触发**；挂起结束（放行→继续跑；取消/超时→error 轮→idle）后才触发。 | 挂起态必须由 request-error 监听器自身维护 live 态（复用 setLive 语义），不依赖 idle 事件。 |
| agent/error | 放行后新尝试再失败会再进 request-error（可再次挂起=递归）；只有最终 error 轮才在 turn/end error 后发 agent/error（lib:888-891 setLive null）。 | 设计要防「无限人工挂起循环」：单轮最多人工放行 N 次后回落自动策略或终止。 |
| GUI | turn-process 持续转圈；stop 按钮= cancel 命令（CM:464）→ 正常中止。 | 需要在 dock 上明确「等待人工操作」视觉态，避免用户误以为卡死。 |
| cancel AbortSignal | cancel() 直接 abort 水花 signal（AL:191-197）；监听器必须 AbortSignal.any([turn.signal, lifetime.signal, pauseCtl.signal]) 竞速（同 LR:159、lib:832-836）。 | 中止时 return undefined → LlmError → turn/end aborted（CX 实证）。 |
| agent/disposed + 插件卸载 | registry 卸载 → fiber dispose → agent dispose；plugin effect 卸载需 abort lifetime 并 drain 活动监听（同 LR:251-255）。 | 监听器统一 fused signal；卸载即中止等待。 |
| 上游连接 | 失败已发生在流式响应阶段——provider 连接随失败终结（adapter 边界），**无额外持连**；等待期间不占用模型资源。 | 仅占用「一个挂起的 waterfall Promise」+ 可能一个 dock 状态。 |
| 会话持久化 | turn/end 未写，重开后会话停在上一轮 end（等待不落盘）；放行后新 attempt 正常落 assistant/message。中途崩溃=等待丢失，退化为普通失败轮。 | 可接受（与官方 backoff 中途崩溃一致，LR 同样不持久化等待本身）。 |

### 3.4 C 结论：有条件可行。条件清单
1. 监听器等待必须与 AbortSignal.any([turn.signal, lifetime.signal, pauseCtl.signal]) 竞速，中止即 return undefined（保持现有 L2 的 fused 模式，见 lib:832-836，只是把 cancellableDelay 换成「人工事件 + 超时」）。
2. **与水花顺序共存**：现有 L2 recover（lib:870-873）在官方 llm-retry 之后接管（t13 已审计：L1 官方 delegation 后 L2 才见）。人工放行应作为 recover 的一个新分支/新 mode（如 mode:'manual'），不新增独立监听器，避免与 L2 的 isRetryableFailure/maxRetries 判定打架（t13 已指出单点失效风险）。官方 mode:'always' 时永不 delegate（LR:205）→ 人工放行需在 mode:'always' 下**先于**官方或与之协作，需在注册序上用 prepend 或接受「always 提供方走官方重试、其余走人工」的分工。
3. 本插件 arm/ttl/notice 机制与 C 是**两套触发**：C 的 armed 态由 request-error 现场派生（不依赖 ttl 60s + notice 注入）；两者必须互斥启用（配置开关），避免 notice 与人工放行双触发。
4. 定义超时/放弃策略：等待上限（如 15min）与「放行后再次失败」的封顶（如每轮最多 1 次人工放行，之后回落现有 isRetryableFailure 自动策略或终止）。
5. UI 交付：conversation.input.dock 挂「等待人工放行」条 + 重试/取消按钮（仿 ui-goal GoalBar）；状态行建议 dock 自绘，不复用 llm/retry 链（语义歧义见 §3.2）。
6. 适用范围：仅 LLM/provider 失败（isRetryableFailure 门），工具失败/其他错误不挂起。
7. 并发/重入：同一 session 同一时刻至多一个挂起（复用现有 attempts/live 锁语义，POST /retry 的 RETRY_INFLIGHT lib:1082 模式可借鉴到挂起态）。

## 4. D — 满足度矩阵（6 维 × 3 机制）

| 维度 | 现状：notice 注入（t8/t11，v0.2.0） | A：零消息起轮 | C：同轮人工放行 |
| --- | --- | --- | --- |
| 不注入消息 | ✗ 注入一条 user/message（≤120 字） | ✓ 理想态 | ✓ 不注入：请求从现有历史重建（AL:728），原用户消息本就在历史中 |
| 不进模型上下文 | ✗ notice 行进 deriveMessages（SR:120-152 无过滤） | ✓（无需消息） | ✓ 无新行；重试上下文=失败轮既有的用户消息+system prompt+注入行（firstAttempt=false 不重追加，AL:463-477） |
| 不新增轮次 | ✗ 依赖 notice 行 claim 自己的下一轮（t10 机制） | —（不可行） | ✓ 同一 turn 同一步重试（AL:444 while(true)），无 turn/start 重复 |
| UI 可理解 | ~ 原生 turn-trigger 呈现（UT message.ts:137-153），符合非人工唤醒语义 | — | ✓ 原生 turn-process 保持 running + dock 放行条（自绘）；cancel/stop 语义清晰 |
| 实现代价 | 已落地（arm/ttl/gate/notice/状态报告） | — | 中：recover 加人工分支（复用水花+setLive）、dock 插件、超时/封顶策略、与 notice 互斥开关 |
| 风险 | 已知：notice 进上下文、defer 窗口（t10 §7.1）、ttl/arm 生命周期 | 架构不可行 | 低-中：挂起期间依赖 fused signal 竞速防泄漏；崩溃丢等待（可接受）；与水花顺序需按 §3.4.2 处理 |

**推荐：C（同轮人工放行）**——在「不注入消息、不进上下文、不新增轮次、UI 原生可理解」四个维度全绿，实现代价中，风险可控且与官方 llm-retry/本插件 L2 同构。落地顺序建议：① recover 增加人工分支（mode:'manual'，fused signal + dock 呈现 + 超时/封顶）→ ② 配置开关与 notice 机制互斥 → ③ 回归现有 smoke + qa 清单。现状 notice 机制保留为回退（C 关闭时行为不变）。

## 5. 附：关键证据行号

- AL:427 hasPending 判据；AL:353-358 空 claim 空轮；AL:170-189 send/followup/steer/inject；AL:230-251 wakeDriver private；AL:156-158 status；AL:161-168 setPhase；AL:191-197 cancel；AL:419-426 turn/end finally；AL:444/463-477/543-563 step 重试环与 request-error；AL:728 deriveMessages→request.messages。
- IN:91-94 hasPending；IN:108-115 claim；IN:166-173 splice；IN:211 重复 id。
- AR:252 AgentRegistry；AR:591-621 get/isOwnedBy/list/roots；AR:306/320/333/383/462/484 其余公开面；DX:149 RequestErrorAction；DX:389 request-error 水花签名；packages/core/agent/src/types.ts:16-19 Agent 接口；types.ts:118-121 model/selection log-only。
- SD:447-452 SurfaceEventType；SD:470-472 SurfaceOp；SD:478-486 SurfaceIntent；SR:120-152 deriveEventMessage；SR:302-324 validateSurfaceMetadata；SR:510-547 planSurfaceEvent；SE:999-1020 deriveMessages；KT:47-48 llm/retry 事件；KT:88-90 MESSAGE_PROJECTION_EVENT_TYPES。
- LR:83-96 cancellableDelay；LR:146-188 backoff；LR:240-249 监听注册；LR:251-255 卸载 drain。
- CB:213-250 compaction 在 request-error 内 await 模型工作。
- CX:700-714 取消落 request-error 窗口实证。
- CM:103-464 命令面。
- SH:122-127；GO:192-208 合成消息+followup 先例。
- UT message.ts:46-50/85-91/96-111/137-153；UT chat/turn-trigger.ts:21-75；UT conversation-nodes/retry.ts:23-88；ui-conversation/contract/slots.ts:290 dock 槽；ui-goal/src/client/index.ts:102-110 dock 注入先例。
- lib:795-853 L2 recover；lib:870-873 request-error 监听；lib:875-886 idle 分支；lib:888-891 agent/error；lib:893-899 disposed。