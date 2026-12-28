# 重试按钮设计决策记录（t1）

> 范围：页面「重试」按钮——请求终态失败后一键重发上一条用户消息（纯文本），且不重复注入无关启动内容。本记录含 D1–D8 八条已拍板决策的复核结论与承重前提证据，供 engineer 直接落地。DSH 路径均相对 `deepseek-harness/`。

> **版本注记（v0.2.0）**：本文档第一至六节对应 v0.1.7「重发上一条用户消息」语义，**已被 v0.2.0 语义取代**（用户实机反馈 2026-10-30：不应再次把上一轮用户输入放进去，应从 message end 直接开始）。v0.2.0 决策见文末第七节；前六节仅作背景保留。

## 一、承重前提复核（全部成立，证据如下）

### P1：座位 `conversation.input.right` 成立（渲染点 + 零占用）
- 渲染点：`packages/client/ui-conversation/src/client/skeleton/InputBar.tsx:520` → `renderSlot('conversation.input.right', {})`（submit/model 控件之前；:518-521 有 input/sessionId 空值守卫）。
- 目录：`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts:1530-1584` — kind `list`、scope `session`、**occupants: [] (:1581)、replaceRisk: 'none' (:1582)**、ownerProps 空、registerOptions 仅 `{id 必填, order 可选, label 可选}` (:1535-1553)。
- 声明：`ui-conversation/src/client/contract/slots.ts:298`「Compact controls before the composer submit action.」。标准 props 白送 `sessionId/useChat/useInput/inputActions/useSession/useProjection/useSessions`（catalog :1557-1576）→ 按钮零接线。

### P2：`agent.ts:475-477` 会绕过 pre-step 过滤重追加 runtime-context —— 成立，双管齐下必要
- 驱动方每 attempt 重算快照：`agent-loop/src/agent.ts:450` `context = runtimeContext.project(joinContextSections(sections), sections)`（在 while 循环内，重试 continue 时再算）。
- `:463-473` 仅 firstAttempt 遍历 `decision.messages` 追加（runtime-context 行特殊处理、置 `contextAdmitted`）；**:475-477** `if (context !== undefined && !contextAdmitted) append('user/message', context, {surfaceOp:'append'})` 每个 attempt 都执行——pre-step 里从 `decision.messages` 过滤掉的 runtime-context 行会被此处在决策水流之后再次 append。→ 单独 pre-step 过滤不能硬保证，必须叠加 `suppressRuntimeContext()`（`core/system-prompt/src/index.ts:535-541`，消费点 refreshContext :589-597、assemble :622-623）让 `project()` 返回 undefined。
- **实现必须知道的三个副作用/细节**：
  1. `runtime-context.ts:20` CLEARED 常量；`project` (:157-168) 在 `current.length===0` 时快照取 CLEARED，若 `retained.text !== CLEARED` 仍返回一条 CLEARED 消息 → :475-477 会 append 一条小行（「当前运行时上下文:无」类文本）。即 suppress 把「变化的全长新快照」换成「一条 CLEARED 小行」，不是零行。
  2. 常态（快照文本未变）`project` 直接 undefined（:160 `retained?.text===snapshot`）→ 零注入，**suppress 在常态下无必要**。建议实现为独立开关 `autoSuppressRuntimeContext`（默认 false），先只靠 pre-step 过滤。
  3. `suppressRuntimeContext` 只删 `required!==true` 的 context；required provider 存活（system-prompt :591/:596/:599-605）。
- **过滤命中条件**：pre-step 过滤必须校验该轮 claimed 消息中含本次重试的 rpcId（见状态机），否则会误过滤用户重试前自己新发的消息。

### P3：终态错误轮后用 `followup`（非 steer）—— 成立
- `agent-loop/src/agent.ts:179-181` `followup(input)=send(input,'next-turn',true)`；`:183-185` `steer(input)=send(input,'next-step',true)`；`:170-177` send() 按 target 插入 inbox（waking 且非 idle 时转为 next-turn）。
- 终态错误轮已闭合：`turn/end {reason:{kind:'error'}}` 落盘（agent.ts:422；`core/session/src/types.ts:218`），轮内 stepping 已结束、phase=idle（agent.ts:156-158/:268-281 finally）。steer 的 next-step 语义是「继续当前轮」，对已关闭的失败轮不成立；重发同一消息 = 新的一轮 → **followup 正确**。

## 二、决策记录 D1–D8（复核维持）

| # | 决策 | 复核要点 |
|---|---|---|
| D1 | 座位 `conversation.input.right`（list，id `session-retry`，order 靠后；`ctx.slots.inject` 包裹、register 不传 priority） | P1 成立；无新 npm require，服务在 ROOT ctx 解析（client 侧 `cannot get property without inject` 风险）；`guard.ts:22-24/56-64` 允许动态半边能力、拒绝返回 cordis Context |
| D2 | 新增 `POST /session-robustness/api/retry`，body `{sessionId}` | 路由表只增不删（:565-637 现有 status/update/pause/resume 不动）；handler 闭包持 apply 里的 ctx |
| D3 | 上一条用户消息用 `session.deriveMessages()`（`core/session/src/index.ts:999-1020`）过滤 `source.kind==='user'`；仅重放 text（`llm/src/types.ts:69-72` TextBlock）；含 image/file（:86-109）→ `409 NO_TEXT_CONTENT` | RPC 提交的 source.kind 确为 'user'（session-controller/src/index.ts:482-487, commands.ts:329）；附件重放需重新 admission（commands.ts:307-310）→ 不重放，文案注明 |
| D4 | `ctx.agents.get(sid).followup(createUserMessage({content, source:{kind:'user',rpcId}}))`；无 agent→`409 NO_AGENT`，running→`409 BUSY` | P3 成立；agent.id===sessionId（commands.ts:330-336）；幂等见状态机 |
| D5 | 抑制位 = pre-step 按 source.kind 过滤 `runtime-context/time-context/skill-catalog/agent-instructions` + `suppressRuntimeContext()` disposable；消费即复位 + 60s TTL + idle/disposed 复位；按 sessionId 隔离 | P2 成立 → 双管必要；见第三节状态机与副作用 |
| D6 | 显示条件 `!running && (末节点 turn-error || promptError) && 有 user 节点` | records.ts:133-149（TurnErrorNode）；turn-error.ts:36-51 endFailure 仅 error/aborted-signed-out/interrupted。host 侧再加 `NO_FAILED_TURN` 兜底防「上一条其实成功」 |
| D7 | 文案「重试上一条」；不含附件；VERSION 0.1.7；status 新增 `retry.armedSessions`（只增） | 双语 README + CHANGELOG |
| D8 | 扩展 `test/smoke-static.mjs` 静态断言，`npm test` 与 `pack:check` 0，不 commit | — |

## 三、抑制状态机（D5 落地细则）

- 状态：`armed = Map<sessionId, {rpcId, expiresAt}>`（TTL 60s），置于 host apply 闭包。
- 置位：POST retry 校验通过后、`followup` 前写入；同时记录本次 rpcId。
- 消费：该 session 下一次 `agent/pre-step`（插件 `ctx.on('agent/pre-step')`；driver 入口 agent.ts:283-306）：claimed 中含 `source.rpcId===armed.rpcId` 的用户消息 → 过滤 `decision.messages` 中 source.kind∈{runtime-context,time-context,skill-catalog,agent-instructions}（skill-invocation/user 保留），并按需 apply `suppressRuntimeContext()` disposable；随即删除 armed 项。
- 复位/销毁：①消费即删 armed（suppression disposable 延至该轮 `turn/end` 再 dispose，监听 `agent/status`/`turn/end`）；②TTL 超时；③`agent/disposed` 清理对应项；④用户抢发新消息：pre-step 命中条件（rpcId）不满足 → 不过滤，armed 项仅随 TTL 过期，不影响用户消息。
- 与 requestId 去重：本方案直调 `agent.followup`，不经 `SessionCommands.prompt`，`hasPromptRequest`（commands.ts:542-554）不生效 → 幂等 = client 单飞（按钮在请求期间禁用） + host 每 session 在途锁（armed 未消费前重复 POST → `409 RETRY_INFLIGHT`）+ 每次成功的 retry 生成唯一 rpcId 兜底。
- 降级：arm 成功而 followup 抛错 → armed 项随 TTL 过期；arm 失败但发送成功 → 走普通 diff 门控路径（常态下同样零注入），打日志。

## 四、可观测判据（QA 可照测）

- 事件层（durable）：对 retry 后的新 turn，取其 `turn/start` 至首个 `step/start` 窗口，断言该窗口内 `user/message` 事件中 `source.kind∈{runtime-context,time-context,skill-catalog,agent-instructions}` 的行数=0；且窗口内无新增 `system/message`（node 0 未被重写）。
- 操作法：dsh web 打开会话 → 制造终态失败（断 LLM 通道 + 插件 maxRetries 耗尽）→ 点击「重试上一条」→ 以 session-query / 事件投递核对上述计数；观察 status 的 `retry.armedSessions` 置位与消费后消失。
- 静态：smoke-static.mjs 断言新路由、pre-step 监听注册、armed 状态字段存在。

## 五、待用户拍板（2 项）

1. **HTTP 鉴权**：现状 `/session-robustness/api/*` 免鉴权（GET status 200 / `/` 401）。建议维持免鉴权 + 仅允许注入操作（同现有 update/pause/resume 一致），重试属会话内幂等操作风险可控；如工程侧有 wsToken 通道可后续加。
2. **suppressRuntimeContext 开关默认值**：默认 false（常态已零注入，且避免 CLEARED 小行副作用）；true 时接受「变化快照→CLEARED 小行、次轮正常提交恢复全长快照」语义。另外 pre-step 对 `agent-instructions` 的过滤有合规风险（AGENTS.md 更新却被压掉）——建议保留不滤或仅滤 time-context/skill-catalog 两行，由 engineer 按 D5 权衡。
## 六、附录：配置读写链路修复（0.1.8）

### 6.1 故障与根因（0.1.0 起，非 0.1.7 回归）

- 症状：设置页保存 / 暂停接管 / 启停一律不持久化；`POST /session-robustness/api/update` 回 **HTTP 500** `{"ok":false,"error":"No configurable plugin entry \"session-robustness\""}`。
- 根因（两处叠加）：
  1. **schema undefined**：插件从未导出 `Config`（loader 用模块导出 `Config` 作运行时 schema，deepseek-harness/vendor/loader/src/index.ts:117）。settings 服务 `write()` 对 entry undefined 与 schema undefined 共用同一错误串 `No configurable plugin entry "${ns}"`（deepseek-harness/packages/settings/settings/src/index.ts:383-385），掩盖了真因。实测部署 profile（cordis.yml:1605-1606）entry id 实为 `session-robustness`，与硬编码 NS 一致 —— entry id 并非 500 真因。
  2. **调用不存在的 API**：启动代码调 `settings.register(ns, schema, {base, applies})` 三参 API；SettingsForms 并无 register（开放面 = configure/describe/update/replace/mutate，deepseek-harness/packages/settings/settings/src/index.ts）。异常被 try/catch 吞掉 → 启动从未读到 profile 配置，`persist()` 也从未写入。且 `persist()` 里 `await settings.update(NS, patch)` 抛在 `current = next` 之前 → 内存生效也丢失。
- 附带：pause/resume 走同一 persist 路径，同样全坏；`snapshotEvents()` 不属此故障。

### 6.2 「可配置条目」真正条件（file:line 证据）

1. **模块导出 schemastery `Config` 且带 volatile 字段**：`settings.schema(entry)` = `entry.fiber?.runtime?.Config`（deepseek-harness/packages/settings/settings/src/index.ts:426-430），要求 `'toJSON' in schema`；describe() 里 `volatileForm(schema)` undefined → 返回 `[]`（:302-317，不抛）。
2. **entry id 匹配**：describe()/update 按 ns 找行（:302 `find(r => r.ns === ns)`）；`configEditor.entries()` 只遍历 `entry.parent.tree.ctx.fiber.entry?.id === 'include'` 的根 Include 树（deepseek-harness/packages/boot/config-editor/src/index.ts:59-64）。
3. **只写 volatile 子字段**：`update()` → `validatePaths` 对非 volatile patch 键抛 `Config field "x" is not volatile`；volatileForm undefined 抛 `Plugin entry "x" has no volatile fields`（deepseek-harness/packages/settings/settings/src/schema.ts:74 isVolatilePath、:37 volatileForm）。
4. `.volatile()` 由 vendored schemastery 提供（deepseek-harness/vendor/schemastery/src/index.ts:480 `Schema.prototype.volatile`）。

### 6.3 修复方案（0.1.8）

- 导出 `Config`（= ConfigSchema）；五个持久化字段标 `.volatile()`：`enabled` / `paused` / `retryableCodes` / `extraRetryableCodes` / `retrySuppressContext`；退避四字段保持非 volatile（纯内存，与 0.1.0-0.1.7 一致）。
- settings 命名空间不硬编码：启动时 `resolveEntryId(ctx)` 取 `ctx.fiber.entry.options.id`（先例 deepseek-harness/packages/speech-to-text/src/index.ts:49、plugin-market src/index.ts:136/:214）。
- 启动初值：`settings.describe()` 命中 row → `row.value`（schema 默认 + profile 覆盖）；未命中 → 读本地 JSON 回退（`readLocalJson`，readText + JSON.parse，损坏记日志取 {}）。
- 三路由 memory-first：`current = next` 先于 persist；`persistFields(next, keys)` 只送 keys ∩ VOLATILE_KEYS 子集；settings.update 抛错 → 不 500，回 `200 { ok, config, persisted:false, persistError }`；错误匹配 `No configurable plugin entry|not volatile` 自动降级本地 JSON。
- 本地 JSON 回退：`<profile>/session-robustness.json`（profileContext.dir/home，不硬编码 profile 名）→ `$DSH_HOME`/`~/.dsh` → TMPDIR；tmp+rename 原子写（无 rename 直接覆写）。settings 服务缺失时启用，/update、/pause、/resume 同样 memory-first。
- 外部编辑 resync：`ctx.on('settings/document-updated')`（settings/src/index.ts:317，仅 revision 变化才 emit，persist 未写不触发）→ describe 重读 → `JSON.stringify` 比对变化才替换 current。
- 删除三参 register 调用与 `ctx.inject` 晚绑定分支；`recover()` 与退避四字段逻辑零改动。

### 6.4 snapshotEvents 迁移方案（captain 指认，随 0.1.8 注释入码）

- 现状：`retryTargetMessage()` 用 `session.snapshotEvents()` 同步读日志定位失败轮（deprecated；QA 论证无可用非 deprecated 同步等价；宿主自身仍用：deepseek-harness/packages/core/session/src/index.ts:1409，oxlint disable "Existing fork snapshot read; migration deferred."）。
- 迁移方向：自建反应式投影 —— 经 `ctx.sessionProjections.register`（或等价反馈式索引）在 `turn/end {reason:{kind:'error'}}` 时记录 `{sessionId, lastFailedTurnStartText}`；retry 直接查投影，不再同步扫快照。
- 验收等价：投影与快照倒扫结果一致（同一会话同一失败轮产出同一重放文本）。


### 6.5 主路（profile document）为何 settable=false（t6 调查结论：主路不可依赖 → JSON 权威）

**结论**：在 bundle+patch 热装配形态下，settings 主路不可依赖；本地 JSON 文件是配置权威来源（路径经 `/status.configSource.jsonPath` 打印）。

**静态链（理论上应满足）**：
- `registry.plugin()` 只保留 `runtime = { name, callback, fibers, Config: plugin.Config }`（cordis lib/index.js:1623-1632）→ 插件导出 Config 即可被 schema 读取（lib/index.js 已导出 `Config`，含 `volatile()` 五字段）。
- loader `unwrapExports()` 无 default 导出时保留全部 named exports（cordis-plugin-loader lib/index.js:736-741）→ `Config` 落在 runtime 上。
- settings.schema 取 `entry.fiber?.runtime?.Config` 且要求 schema 含 `'toJSON' in schema`（packages/settings/settings/src/index.ts:426-430，schema.ts:37-47 volatileForm 递归取 `.volatile()` 字段）。
- describe() 过滤：schema 非 undefined、fiber 定义、runtime 非 null、state ACTIVE、volatileForm 非 undefined（settings/src/index.ts:302-317）。
- config-editor.entries() 只收 `parent.tree.ctx.fiber.entry?.id === 'include'`（packages/boot/config-editor/src/index.ts:36-38）；根 include id='include'（packages/boot/app-boot/src/index.ts:778-782）。

**实机断点（t6 实测）**：
1. `loadProfileDirectory('dsh', '/home/ict/.dsh/profiles/web', undefined)` 实测 `layers=0, patches=17`——patches 中**无** session-robustness / config-editor / settings / include 行：基础 profile 行（cordis.yml 根级列表，含 `- id: session-robustness` 部署条目）不在 profile「layers」组合内，configuration() 只 compose patch 层。条目行经 loader 树枚举保留（inherited/override 均 {}），configuration() 不排除本 ns，但 describe() 实机不吐本 ns 行。
2. 运行期仅剩两处外部不可观测断点：(a) loader update 在条目 name 不变时**复用旧 runtime**（cordis-plugin-loader lib/index.js:455-456 `diff.includes("name") ? unwrapExports(import(...)) : previous.runtime.callback`），叠加 dsh-hmr 忽略 /node_modules/（packages/boot/hmr/src/index.ts:75,531）→ 文件替换+重载可能留着无 Config 的旧 runtime；(b) config-editor src/index.ts:37 的 include 过滤在运行树里求值 ≠ 'include'（bundle+patch 装配路径下 entry 树结构与静态期望不符，无法程序化观测）。

**判定**：静态满足 + 运行期双断点不可外部观测 → bundle+patch 热装配下主路不可依赖。0.1.8 起配置权威来源 = 本地 JSON 文件（`<profile>/session-robustness.json`，路径打印于 `GET /status` 与三路由响应的 `configSource.jsonPath`）；settings 服务仍在场时优先走 settings，持久化失败降级 JSON；任何持久化失败均 200 + `persisted:false + persistError`（0.1.9 修复，见 6.1/6.2 追加段落）。

## 七、v0.2.0 语义修订：重试 = notice 唤醒的「从 message end 继续」（替代 D3/D4/D5 重发语义）

**需求变更**（用户实机反馈 2026-10-30）：「不应该再次把上一轮用户输入放进去，而是应该从 message end 直接开始」。v0.1.7 重发用户原文 → 页面再冒用户气泡、模型收到重复提问。自本节起：D3（重发原文）、D4（followup 用户消息）、D5（按原文 rpcId 过滤）语义作废，改为下列机制。

- **新语义**：点击「重试」＝ `ctx.agents.get(sid).followup(createUserMessage({content:[{type:'text',text:提示文案}], source:{kind:'session-robustness-retry', form:'notice', summary: boundContextSummary(s), rpcId}}))`，**完全不带用户原文**；失败轮 assistant 步骤/工具结果已在 durable 历史，新轮次自然从 message end 继续。
- **文案**：content（模型可见，不限长）＝「上一轮请求失败（错误码 {code}），历史完整保留。本轮由重试触发：请从消息末尾继续未完成的工作，不要重复已完成步骤，不要等待用户补充。本行仅为一次性提示，后续对话无需再依据本行回应。」；summary（UI 一行，≤120，超限 boundContextSummary 截断加 …）＝「上一轮请求失败(code)，已重试：从消息末尾继续（一次性提示）」。

**证据复核（captain 取证全部成立；个别行号微调）**：
| 证据 | 结论 |
|---|---|
| ui-chat .../conversation-nodes/message.ts:96-120 | ✅ :96 kind!=='user'→contextMessage；:110 waking=`nextTurn.currentClaimed.has(id)`；:149 kind=waking?'turn-trigger':kind |
| 同文件 :146-148 注释 | ⚠️ 实际 **:142-143**（语义一致） |
| llm/llm/src/message.ts:55-96 | ✅ ContextForm 'notice' :63（须带 summary :95-99）；:122 CONTEXT_SUMMARY_MAX_CHARS=120；:129-133 boundContextSummary；MessageSourceMap merge-extensible :110-115 |
| working-directory/src/index.ts:192-204 | ✅ createUserMessage+source{kind:'working-directory'}+inject（形状同款；inject=next-step 不唤醒，我们用 followup=next-turn 唤醒） |
| tool-goal:307 / action-cards:250 / webhook session.ts:136 | ✅ 实际 :305-309 / :249-252（pre-step 内 append notice 进 decision.messages——同类过滤位置）/ :130-139；均为 form:'notice'+boundContextSummary |
| ui-chat .../chat/ContextBody.tsx:569 | ✅ case 'notice'→NoticeBody |
| agent-loop/src/agent.ts:170-181 | ✅ followup=send(msg,'next-turn',true)，零校验 |

**四风险结论**：
1. **notice 必进 decision.messages（R1 ✅）**：inbox claim 无 source.kind 闸门——inbox.ts:108-113 取全部 next-step + next-turn 头 1 条；agent.ts:287 claimed → :296-306 decision.messages 基线。rpcId 过滤仍有效；注意 **notice 行不可被滤**（它是轮次唯一触发），只滤启动行。幂等注意：hasPromptRequest（commands.ts:542-554）只匹配 kind==='user'，对本 notice 无效——重复防护只靠 armed 锁。
2. **next-turn claim → waking=true → turn-trigger（R2 ✅）**：message.ts:110 查客户端 inbox 折叠的 currentClaimed——来源 ui-chat/src/client/conversation-nodes/inbox.ts:38/:97/:120-133：事件类型 `inbox-${target}`（target='next-turn'→inbox-next-turn，match 于 durable agent/inbox/spliced，:124/:128），claim 批（removedCount>0）把被认领消息 id 写入 currentClaimed（:97），且 claim 事件先于轮内 user/message 落盘（:78-83 注释：entered claim logs its complete message batch before another claim）→ 渲染时 nextTurn.currentClaimed 必含 notice id，waking=true 可靠；firstClaimedHuman 只认 kind==='user'（:99），故纯 notice 轮 firstClaimedHuman=undefined（对应 message.ts:103-106 idleSteer 特例不误伤）。host 侧 claim 产生 splice（agent-loop inbox.ts:108-113/:26-64）。UI：灰行 NoticeBody，groupTree 'input' 留在当前 exchange（message.ts:152/:142-143）。
3. **双 notice 不堆叠（R3 ✅ 有纪律前提）**：claim 每轮只取 1 条（inbox.ts:110），两条 notice 会跨轮触发→须在入口挡。纪律：① armed=Map<sid,{rpcId,expiresAt}> **先置位后 followup**；② 仅 消费(rpcId 命中 pre-step)/TTL 60s/agent-disposed 三处移除；③ 客户端 fetch 期间禁用。armed 存活期重复 POST→409 RETRY_INFLIGHT。用户消息已 pending 时先用户后 notice（头 1 条），TTL 兜底：不堆叠、只延迟，可接受。
4. **notice 常驻历史（R4 ✅ 风险可控）**：claim 后经 agent.ts:463-473 else 分支落盘 user/message；请求历史=session.deriveMessages()（agent.ts:728-742）**无 source.kind 过滤**（session/src/index.ts:999-1019）→ 后续真实用户轮模型仍见该行。缓解：文案内置「本行仅为一次性提示」+ 过去式事实表述；与 wd/tool-goal/webhook 既有 notice 常驻先例一致；彻底剔除需历史改写，v0.2.0 不做（记未来项）。

**engineer 落地对照**：D3 弃用（不再取/重发原文）；D4 保留 followup 但投 notice；D5 过滤闸门保留、白名单化——仅滤 runtime-context/time-context/skill-catalog/agent-instructions 启动行，notice 行按 rpcId 消费 armed；D6 显示条件不变；VERSION 0.2.0。可观测判据：重试轮 turn/start→首个 step/start 窗口，新增 user/message 恰 1 条（source.kind='session-robustness-retry'），启动四类行数=0，无新增 system/message；UI 灰行 turn-trigger、无用户气泡。


### 7.1 复核结论（t10 设计复核门，2026-10-30）

对 t8 的 v0.2.0 实现逐条比对 §七，file:line 均相对 `dsh-session-robustness/lib/index.js`：

| 判据 | 结论 | 证据 |
|---|---|---|
| 1 notice 形状 | ✅ | :352 RETRY_NOTICE_KIND；:375-390 消息 {role:'user', content:[text], source:{kind, form:'notice', summary, rpcId}}；form 恒为 'notice'（:385）→ 无气泡路径（判据 message.ts:96 kind!=='user'→contextMessage）；content 绝无用户原文（:360-362 仅固定文案+错误码）；summary 前缀仅取原文前 80 字（:296/:343）且经 boundContextSummary ≤120+省略号（:350-358，与 llm/message.ts:129-133 逐字符等价，smoke :526/:535 固化） |
| 2 过滤闸门 | ✅ | 匹配=kind+rpcId（:894-896）；监听注册 {prepend:true}（:883/:926）=最外层，能见全部注入行；claimed 在数组首位系构造保证（agent.ts:297-298 先 claimed 后 context），find() 还更宽松；notice 自身不在过滤集（RETRY_FILTER_KINDS_FULL :100 仅 time/skill/runtime，lean :99 仅 time/skill）；agent-instructions 不在白名单（:128 注释+smoke :549 断言） |
| 3 armed 锁 | ❌ **BLOCKER** | 先置位后 followup（:1059-1066）✓；RETRY_INFLIGHT 409（:1048-1050）✓；同批两条不可能（inbox.ts:110 每轮仅 1 条 next-turn 头，注释 :1062-1063）✓。但移除点超 §七「仅 consumed/TTL/disposed」：turn/end→'idle'（:861）与 pre-step 未命中→'stale'（:897-901）会提前 disarm——notice 仍在队内、稍后无 armed 裸发（lean/full 过滤丢失、ARMED_STALE 误报 :900、锁提前释放→60s 内二次点击可再投 notice 造成跨轮双 notice）；smoke :555-567 把 ARMED_STALE 固化为 PASS，未覆盖后续裸发轮 |
| 4 R4 文案 | ✅ | :361 逐字含「历史完整保留 / 从消息末尾继续 / 不要重复已完成步骤 / 不要等待用户补充 / 本行仅为一次性提示」全部限定；按钮文案/悬浮提示无重发暗示（client.js:456/:458） |
| 5 §七 偏离 | 1 BLOCKER + 0 其余 | 见判据 3 |

**BLOCKER 最小修复**：① :897-901 stale 分支**不 disarm**（notice 仍排队必被消费），撤掉 `retryDisarm(sid,'stale')` + ARMED_STALE 上报，改 entry 一次性标记（如 `deferredReported`）供观测；② :861 turn/end 改 `retryDisposeSuppress(sid)` 保留抑制释放、但**不 disarm**（consumed 条目已删，剩余条目=未消费，留给 TTL 60s 兜底）；③ smoke :567 断言相应改为「用户消息抢占后 armed 保留、后续 notice 轮仍过滤」。

**给 qa t9 的判据修正**：活体复验**不要断言 ARMED_STALE**（修复后该状态不再产生）；改断言：点击重试 → /status retry.armedSessions 含该会话 → 随后某轮 claimed=本 rpcId notice 且窗口内启动四行=0（lean）→ armedSessions 清空（消费）。用户消息抢占场景：修复后应断言 notice 延迟一轮仍带过滤触发（此轮不注入启动四行）；修复落地前暂不测该场景。

### 7.2 复核 2（t12 复核门，2026-10-30）

t11 修复后按 §7.1 逐条复验，5/5 PASS。file:line 均相对 `dsh-session-robustness/lib/index.js`：

| 判据 | 结论 | 证据（t11 后行号） |
|---|---|---|
| 1 notice 形状 | ✅ | 不变：:391-407 source{kind 'session-robustness-retry', form:'notice'(:403), summary:boundContextSummary≤120(:368/:373-376/:404), rpcId(:405)}；content 仅固定指令+错误码(:379)，绝无用户原文；summary 前缀仍 ≤80 字（:296/:343） |
| 2 闸门匹配与 claim 首位 | ✅ | 不变：kind+rpcId(:917-919)；{prepend:true} 最外层(:953)；claimed 首位系构造保证（agent.ts:297-298），find() 更宽松；notice 不在过滤集（LEAN :98 / FULL :100 均无本 kind） |
| 3 armed 三处移除纪律 | ✅ **修复确认** | 移除点现仅 consumed(:932)/TTL 60s(:664)/disposed(:897)（+followup-error :1105 的通知未入队清理、teardown :1128，均非纪律违反）。② idle(:878-885) 仅 retryDisposeSuppress、不 disarm（注释引 §7.1）；① stale(:920-928) 不 disarm、不报 ARMED_STALE，仅 entry.deferredReported 一次性标记(:927)，notice 留队稍后自领轮仍按冻结 mode 过滤；④ 新增强化：retryTargetMessage 要求失败轮必为最后一轮(:313-315/:340-350)，否则 409 NOT_LAST_TURN（README zh/en + e2e 码同步，smoke :554-558）。不堆叠：RETRY_INFLIGHT(:1081-1083) + inbox 每轮仅 1 条 next-turn 头；smoke :576 断言延迟武装仍拦二次投递 |
| 4 R4 文案 | ✅ | :379 逐字含「历史完整保留/从消息末尾继续/不要重复已完成步骤/不要等待用户补充/本行仅为一次性提示」，即最终文案 |
| 5 偏离列表 | 无违反项 | t11 ④ NOT_LAST_TURN 系一致性强化（通知语义=从消息末尾继续，仅当失败处即消息末尾成立），非偏离；pendingSessions 可观测项按 §7.1 建议落地(:1001-1007，lastError 已整体移除，全仓 0 命中非注释残留) |

**给 qa t9 的判据（更新版，覆盖 t11）**：点击重试 → /status retry.armedSessions 含该会话 → 随后某轮 claimed=本 rpcId notice 且窗口内启动四行=0（lean）→ armedSessions/pendingSessions 清空(消费)；用户消息抢占场景：armedSessions 保留且 pendingSessions 列出该 sid，notice 延迟一轮仍带原模式过滤触发；失败轮非最后一轮（其后已有新轮）→ 409 NOT_LAST_TURN。
