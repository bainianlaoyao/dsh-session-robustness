# human-approval-design.md — v0.3.0 人工放行（同轮重试）设计稿

作者：designer（t15，2026-10-30）。性质：**只出设计、不写代码**。依赖已读：t13 docs/design-audit-v0.3.md、t14 docs/feasibility-trigger-mechanisms.md（本稿引用其结论与行号，不重复搬运）。
引用前缀：LR=deepseek-harness/packages/llm/llm-retry/src/index.ts，AL=core/agent-loop/src/agent.ts，SR=core/session/src/surface.ts，CX=core/agent-loop/tests/cancel.spec.ts，CM=packages/api/session-controller/src/commands.ts，lib=dsh-session-robustness/lib/index.js，slot=packages/client/ui-chat/src/client/contract/slots.ts（:464/:476/:482），dock=ui-conversation/contract/slots.ts:290，GB=packages/client/ui-goal/src/client/index.ts。红线遵守：不改 lib/**、test/**、package.json、README*、CHANGELOG.md；不部署、不调 dev_*。

## 1. 目标与非目标

**目标**：把「轮次因可恢复性误判而结束」（t13 ①实证：英文词表漏判中文 422，lib:103/:109）变成「轮次挂起（held），等人工放行」。语义上 error 轮不再出现：失败 → held → 用户点「重试」→ 同一 turn 同一步重发（AL:444 while(true) 重试环 + AL:563 continue）。三项零：**零新消息**（不落任何 user/message 行）、**零上下文污染**（deriveMessages 无增量，SR:120-152）、**零新轮次**（无 turn/start）。
**非目标**：① 不动官方 5 次退避（LR normal 模式原样）；② 不改 surface 语义（不为 user/message 引入 log-only 投影——t14 §2.2：MESSAGE_PROJECTION_EVENT_TYPES 仅 {'image/offload'}，KT:88-90）；③ 不追求跨进程重启的挂起恢复（中途崩溃=等待丢失，退化为普通失败轮，t14 §3.3）。

## 2. 触发条件矩阵（核心）：isRetryableFailure 判「不可恢复」的四种情形

入口门（lib:266-274 isRetryableFailure）：NEVER_RETRY → false；网络码/网络 status（:69-83）→ true；retryableCodes → true；CATCHALL（:90-93）→ 交英文 transient-heuristic（:103/:109）。t13 ①实证：中文 422（PI_AI_ERROR，文案「请稍后重试」）双不中 → false → recover :808 next() → error 轮。人工放行对「false 面」逐类处置：

| 情形 | hold? | 判定依据 | 理由 |
| --- | --- | --- | --- |
| (i) 词表未覆盖语言（中文 422，已实证 TJ728） | **hold** | failure.message 非空 && isTransientMessage=false && code ∈ CATCHALL && message 含跨语言「重试/稍后」弱信号 | 码不可判但人可判（文案自明）；这是人工放行的首要价值场景。弱语义：仅做「非英文+非空」判断，不做翻译。 |
| (ii) NEVER_RETRY（AUTH/QUOTA/CONTEXT_WINDOW_EXCEEDED/NO_ADAPTER/ABORTED…，lib:54-62） | **不 hold** | code ∈ NEVER_RETRY → 直接 PASS（维持现状 error 轮）；error 轮按钮对该目标 disabled + 文案「配置或模板问题，重试无法解决」（t13 §2 实例 f6cad5ac No API key / 39abeda6 模板变量） | 人工放行必然再失败，按钮无意义即误导。 |
| (iii) 非网络状态码（422 等不在 lib:83 NETWORK_HTTP_STATUSES） | **hold** | failure.httpStatus 非空 && ∉ NETWORK_HTTP_STATUSES && code ∉ NEVER_RETRY → hold | HTTP 状态不可判时由人看内容最终裁决；422 已实证。 |
| (iv) 未知码非 catchall | **默认不 hold**（holdOnUnknown=false）；true → hold | code ∉ 任何已知表 | 零信息默认保守（维持现状，向后兼容）；用户显式开启后交人工兜底。唯一可配置分支（§4 holdOnUnknown）。 |

判定顺序固定：(ii) NEVER_RETRY 优先 PASS；其次 (iii) status 判；再 (iv) 未知码；最后 (i) 语言漏判。同一次失败最多命中一类。

## 3. 状态机

| 状态 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| 正常轮次 | turn/start | 流失败 → request-error（AL:548-558）；命中 hold 判定 → held；否则走现状（自动退避/error 轮） |
| 自动退避中 | isRetryableFailure=true 且官方 delegate（LR:212/:220）→ L2 recover cancellableDelay（lib:832-836） | 成功 → retry；耗尽/不可恢复 → 入 hold 判定 |
| **held（挂起待放行）** | recover 人工分支返回**未决 Promise**：与 AbortSignal.any([turn.signal, lifetime.signal, pauseCtl.signal, holdTimeout.signal]) 竞速（t14 §3.4.1：把 cancellableDelay 换成人工事件+超时，模式同 lib:832-836） | 放行 → {kind:'retry'} 同轮重发；超时 → return undefined → LlmError → error 轮（现状语义，t14 §3.4.4）；cancel → undefined → turn/end aborted（CX:692-714）；dispose → undefined |
| 放行后同轮重发 | {kind:'retry'} → AL:563 continue → 请求从当前派生历史重建（AL:728，firstAttempt=false 不重追加 AL:463-477）——原用户消息+上下文已在历史，天然「恢复最后消息、不重注入启动内容」 | 成功 → 正常轮次；再失败 → 再次 request-error（递归）→ 人工放行次数 ≥ maxManualApprovals → 回落 isRetryableFailure 自动策略/终止（t14 §3.3 agent/error 行防无限循环） |
| 超时自动放行 | holdTimeoutMs 到期（唯一无人决策路径） | 同取消：undefined → error 轮兜底 |
| 用户 cancel | GUI stop / API cancel（CM:464）→ phase.abort（AL:191-197）→ signal aborted | undefined → turn/end aborted（CX:692-714 实证：流不落盘） |
| 插件卸载 | fiber dispose → lifetime.abort（同 LR:251-255 模式，drain 活动监听） | undefined → error 轮 |
| 进程重启 | 挂起不跨进程（非目标 §1） | 等待丢失 → 普通失败轮 |

**可观测语义（held 必须可查询、多标签页可见）**：
- /status 新增 heldSessions: { sessionId, holdId, since, deadlineAt, mode, code, httpStatus, messagePreview, manualReleasesSoFar, maxManualApprovals }——服务端权威状态，任何标签页 GET 同源（lib /status :1001-1007 扩展，现有 armedSessions/pendingSessions 模式）。
- held 的 live 态由 **request-error 监听器自身维护**（复用 setLive 语义，lib:888-891 思路），不依赖 agent/status idle（t14 §3.3：挂起期间 idle 分支 lib:875-886 不触发）。
- GUI：turn-process 保持 running（原生转圈）+ dock「等待人工放行」条（含按钮与剩余超时）；明确「等待人工操作」视觉态，避免误判卡死（t14 §3.3 GUI 行）。

## 4. 配置面（向后兼容是硬要求）

新字段与默认值——**默认值保证现行为一个字符不差**：

| 字段 | 类型/默认 | 语义 | volatile? |
| --- | --- | --- | --- |
| manualApproval | boolean **false** | off=本稿全部分支退化为 0.2.0 现有 L2 recover 路径（零路径差异） | volatile |
| holdOnUnknown | boolean **false** | (iv) 未知码是否 hold | volatile |
| holdTimeoutMs | number **900_000**（15min，t14 §3.4.4 建议上限） | 0=不禁用超时（须 /status 告警 heldWithoutTimeout，用户离开页面=永久挂起风险，t13 §3(c)）；min 1 | volatile |
| maxManualApprovals | number **1** | 单轮人工放行次数封顶后回落自动策略/终止（防无限挂起循环） | volatile |

**正交性与冲突消解**：
- 与 paused：paused=true 时**禁止进入 held**（挂起但恢复暂停=死锁）；/pause 时若已 held → 立即按超时分支放行（undefined → error 轮兜底）并撤按钮。
- 与 maxRetries：maxRetries 仍是自动退避上限（L2 与官方同语义）；manualApproval 打开时「maxRetries=0 无限自动吞」只在 isRetryableFailure=true 的网络/码类发生（现状不变），CATCHALL 门（t13 ①）恰好把漏判者送进 held 而非无限循环——二者正交、无新冲突。
- 与 retrySuppressContext：该字段只过滤 v0.2.0 notice 轮注入行；held 零注入，互不触达。manualApproval=true 时 notice 路径停用（§5 互斥）。
- 持久化：全部新字段走 0.2.0 已确立的**本地 JSON 权威**（readLocalJson/writeLocalJson，lib:565-578/:703-731；路径 /status configSource.jsonPath 可见；settings 主路 settable=false 不可依赖——附录 6.5）。volatile 标记决定 settings UI 可否编辑（新增字段均建议 volatile；持久化失败不影响内存态，同现状 persistFields 容错）。

## 5. UI 契约

- **位置**：conversation.input.dock（session 级 list 槽，dock slots.ts:290；注入先例 ui-goal GoalBar：GB:102-110 ctx.slots.inject('conversation.input.dock',…)）。t14 §3.2：**dock 自绘（含按钮）**，不复用 llm/retry 链（payload 语义为 provider 重试且 retry.ts:34-38 owner 步/轮关闭会把 pending 记 cancelled——语义歧义）；llm/retry 链仅作旁证。备选 slot conversation.chat.turnTail（slots.ts:476）作尾行只读呈现，不承载交互。
- **held 态文案**：主按钮「重试」；副按钮「取消」；状态行「等待人工放行（已放行 N/maxManualApprovals）· 剩余 Xs · code/httpStatus」。
- **多标签页并发幂等**：放行=服务端原子状态迁移 held → releasing（一次点击=一次 {kind:'retry'}）；第二次点击/第二标签页 → **409 ALREADY_RELEASED**（借鉴 POST /retry RETRY_INFLIGHT 409，lib:1081-1083）；取消同构（已 releasing 后 → 409 NOT_HELD）。/status 为唯一事实源，各标签页渲染同一权威。
- **与 notice 兜底互斥——「按态」而非「按开关」**：held=轮次未结；notice=轮次已结。两态由状态机天然互斥：进入 held 时若该 session 有 armed 数据 → 清理；turn/end error 写入时 held 必已释放（超时/取消/放行失败后才落 error 轮）。held 期间 POST /retry → **409 CONFLICT_MODE**（通知 UI：轮次仍在进行，走 dock 放行，勿注入 notice）；轮次已结束 → notice 路径恢复（现状），held 不可能存在。manualApproval=true 只「默认停用 notice 注入」，不消灭「error 轮人工 notice 兜底」的既有能力——超时落 error 后按钮回到现状 notice 行为。

## 6. 词表根因的处置建议（仅设计输入，不决策）

t13 ①根因：TRANSIENT/PERMANENT 词表（lib:103/:109）英文-only，中文「请稍后重试」漏判。选项（**每项都改变自动重试行为，须单独取得用户同意，不得混进本次 v0.3 实现**）：
- O1 补中文与多语言短语：两词表加「请稍后重试/请重试」等 → 中文 422 自动退避（不再需要人工）。
- O2 状态码白名单扩充：NETWORK_HTTP_STATUSES 加 400/422 → 按 status 判、不依赖文案；风险=误伤永久 4xx（400 语义多为永久）。
- O3 上游 api_error 默认倾向：code=api_error/PI_AI_ERROR 默认可恢复（与 O1 组合）→ CATCHALL 反转为乐观重试；风险=maxRetries=0 时永久错误无限重试。
- O4 保守不猜、交人工（**默认推荐**）：维持现状判 false，仅靠 v0.3 人工放行兜底（即本稿 (i)/(iii) hold）。不改变自动行为。
标注：O1-O3 属独立决策项；本 v0.3 设计不内置任何 O1-O3。

## 7. 验收标准草案（供 qa 出任务书）

静态（lib 可审）：
- S1 manualApproval=false 时 recover 路径与 v0.2.0 等价（diff 仅新增分支，无行为改动）。
- S2 hold 判定四分支判定表有单元夹具：(i)(ii)(iii)(iv) 各一真/假例全过。
- S3 held 期间无 session.append / turn/start 调用（零消息零上下文 grep 断言）。
- S4 /status heldSessions 字段齐全；GET 幂等。
- S5 409 ALREADY_RELEASED / 409 NOT_HELD / 409 CONFLICT_MODE 路由测试。

运行期：
- R1 造 held：mock provider 返回 422 中文文案 + PI_AI_ERROR → 轮次不结束（phase running）、/status heldSessions 出现、dock 出「重试/取消」、会话无新 user/message 行。
- R2 点「重试」→ 同一轮 assistant 恢复输出（无 turn/start 重复），重试请求的派生历史含原用户消息且无注入行。
- R3 点「取消」/GUI stop → turn/end aborted，无 assistant/message 提交（CX:692-714 模式）。
- R4 超时：holdTimeoutMs=200ms → 自动放行 → error 轮兜底出现，按钮回 notice 态。
- R5 多标签页：两页同点重试 → 一个 200 releasing、另一 409 ALREADY_RELEASED；两页 /status 一致。
- R6 插件卸载/自重载期间 held → 中止并放行，无监听/定时器泄漏。
- R7 回归：manualApproval=false 下 v0.2.0 notice 全判据绿（复用 t12 §7.2 的 5/5 + NOT_LAST_TURN 行）。

## 8. 迁移与回滚

- **一键回 v0.2.0**：manualApproval=false（默认即回，无卸载）；持久化回滚=删新字段或置 false（校验不识别未知键→忽略，向前兼容）。升级前 readLocalJson 快照备份（操作手册条目，不入代码）。
- **配置升级顺序**：v0.3.0 发布（默认全关，零迁移）→ 用户逐部署开 manualApproval=true（新字段已入 JSON，settings schema 增量兼容）→ 若单独批准 O1-O3 再改词表/码表。
- **README 条目（仅列，不改文件）**：新增「v0.3 人工放行」节——功能与 held 语义说明、配置表（4 新字段默认值）、与 notice 互斥规则、超时/取消行为、迁移说明「v0.2.0 行为不变，开启方式」、词表选项 O1-O4 及「须用户同意」标注。
- **CHANGELOG 条目（仅列）**：v0.3.0——新增：同轮人工放行（状态机/配置面/dock UI）；行为：manualApproval=false 与 v0.2.0 一致；互斥：manualApproval=true 时 notice 注入停用；已知限制：挂起不跨进程重启。

## 附：全稿引用行号索引（供实现/QA 快速定位）
lib:54-62 NEVER_RETRY | 69-83 NETWORK/NETWORK_HTTP_STATUSES | 90-93 CATCHALL | 103/109 词表 | 113-131 ConfigSchema | 138 VOLATILE_KEYS | 266-274 isRetryableFailure | 565-578/703-731 JSON 权威 | 795-853 recover | 832-836 fused 等待 | 870-873 监听 | 875-886 idle 分支 | 888-891 agent/error setLive | 1001-1012 /status | 1081-1105 POST /retry（RETRY_INFLIGHT 409、arm/followup）
AL:156-166 status | 179 followup | 191-197 cancel/abort | 287-306 claim | 353-358 空轮 | 419-426 turn/end | 427 hasPending | 444 while(true) | 463-477 刷新上下文 firstAttempt | 543-563 request-error 水花/continue
SR:120-152 derive | t14 §2.2 投影（KT:88-90）| CX:692-714 | CM:464 | LR:146-188/205/212/220/240-255 | slots.ts:464/476/482 | dock slots.ts:290 | GB:102-110
## 9. 复核结论（t17，designer，2026-10-30 复核门 3）

方法：只读 code/测试/文档，逐条对照统一 hold 门裁定（t16 任务书）判符合性；不改任何实现文件。引用：lib=lib/index.js，cli=lib/client.js，smk=test/smoke-static.mjs（S1-S8 全部实测通过，exit 0）。
先决修正：本稿 §2 四分支表与 §4 的 holdOnUnknown 字段已被裁定作废——复核以此为准：统一门 = manualApproval 且 码不在 NEVER_RETRY 且（自动路径判否 或 自动预算耗尽）才挂起；holdOnUnknown 不存在（lib 全文无此标识）；O1-O4 未实现。

| # | 判定项 | 结论 | 证据（file:line） |
| --- | --- | --- | --- |
| 1 | 统一门判定顺序 | PASS | 门在 recover 水花内：先弹 lifetime/disabled/paused/signal-aborted 到 next()（lib:948-950）；NEVER_RETRY 优先排除（lib:963，S8 实测 QUOTA 不挂起 smk:914-919）；autoExhausted = 非自动可重试 或（maxRetries>0 且 previous>=maxRetries）（lib:963-966，S2(c-2) 预算耗尽才 hold smk:818-833）；manualApproval=false 分支不进入、行为与 v0.2.0 一致（lib:963 条件短路 + S1 委托等价 smk:776-792） |
| 2 | 挂起实现：fused 竞速、同水花、三路 undefined、无泄漏 | PASS | 无新监听器（沿用既有 agent/request-error 唯一监听，smk:242）；holdSession 内 AbortSignal.any([lifetime, pauseCtl, payloadSignal]) 且已中止即时放行（lib:787-796）；中止/超时/暂停/卸载全部 releaseHold(undefined, reason)（lib:793, 782, 1215, 1339, 1063），Promise 恒走 undefined 分支（lib:797-805）；listener once 且 settle 时移除（lib:733-735），timer unref 且 settle 时 clear（lib:781-784, 732），S6 超时与 S7b 暂停均清空（smk:934-951, 921-932） |
| 3 | 零注入断言 | PASS | held 期间与放行后均零 append/followup/notice（S3 实测调用数=0，smk:846-856）；放行=裸 retry 决策（lib:804），同轮走 agent-loop 重试环，请求从当前派生历史重建——无任何 user/message 追加 |
| 4 | 封顶与计数 | PASS | manualReleases 按 sid:turn 计数（lib:693, 718-720, 739），idle/disposed 时 clearSession 重置（lib:821-830，agent/status idle lib:1043-1044）；达到 maxManualApprovals 后回落现状（不再挂起→委托，lib:966 + S2(c-2) 第三失败委托 smk:833）；maxManualApprovals=0 永不挂起（lib:140, 966） |
| 5 | paused 死锁排除、teardown 释放、held 期 /retry 冲突 | PASS | paused 时门短路 next()（lib:949 + S7a smk:953-966）；/pause abort pauseCtl→fused→undefined（lib:1212-1219 + S7b smk:921-932）；teardown 先 release 全部 holds 再 abort lifetime（lib:1336-1340）；held 期间 POST /retry 在 BUSY 之前判 409 CONFLICT_MODE（lib:1282-1287 + S5 smk:905-910） |
| 6 | UI：dock 自绘、NEVER_RETRY 禁用、多标签页事实源 | PASS | dock 条自绘（cli:532-533 注入 conversation.input.dock；held 条 cli:445-462 调 POST /release），不碰 llm/retry 链；NEVER_RETRY（client 镜像 8 码 cli:36-39）→ 按钮 disabled+固定文案（cli:500, 513-518）；多标签页以 /status heldSessions 轮询为准、他页放行本页下一 tick 清除（cli:424-436, 445-449），双点幂等 409 ALREADY_RELEASED（S5 smk:891-904） |
| 7 | 与 v0.2.0 notice 互斥按态、不灭兜底 | PASS | host 权威：held 期 /retry 冲突（lib:1286），manualApproval=off 时 /release 冲突（lib:1242-1244）；UI 侧 held 时 running=true 使「继续上一轮」不渲染（cli:501），超时/取消落 error 轮后按钮恢复 notice 兜底（cli:496-501）——按态互斥，兜底能力保留 |
| 8 | 回归：v0.2.0 行为 | PASS | 同一 smoke 保留全部 v0.2.0 判据（notice 路径、持久化/配置源）+ S1 默认等价；VERSION=0.3.0 三处（lib/client/package）；字节对比与 node --check、check-pack 结果见 t16（本复核未复跑部署类验证） |

偏离清单（非 BLOCKER）：
- D1（低，建议修）：统一门与 client 的 NEVER_RETRY 判定用裸数组 includes（lib:963 / cli:500），而 isRetryableFailure 用经 normalizeCode 的 isNeverRetryCode（lib:254-257, 285）。对非规范拼写（小写 aborted、连字符 context-window-exceeded）gate 会误挂起。最小修复：门改 isNeverRetryCode(code)，client 同步归一化。生产网关码均规范大写，实际触发概率低。
- D2（信息）：NEVER_RETRY 补入 INVALID_CREDENTIAL_CODE（lib:61），相对 v0.2.0 对该码判定收紧（原 catchall+瞬态文案可能自动重试）。属语义同族加固（INVALID_CREDENTIAL 本就在表内），README 与 CHANGELOG 已文档化；非 O1-O4 范畴。
- D3（测试建议）：smoke 有 client input.right 静态检查（smk:638-640）但缺 dock 注入/重试-取消按钮文案/callHost(release) 静态断言，建议补一条（纯测试侧，不改本门结论）。

结论：门 3 通过（PASS）——统一 hold 门、fused 竞速挂起、零注入、封顶计数、paused/teardown/409 互斥、dock UI 与按态 notice 互斥全部符合裁定与 v0.2.0 兼容约束；无 BLOCKER。三条非阻塞项（D1 一行归一化修复建议；D2 已文档化；D3 测试建议）供 captain 决定是否排期。
