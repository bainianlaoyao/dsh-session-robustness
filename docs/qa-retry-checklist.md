# QA 准备清单：重试按钮（retry-button / dsh-session-robustness v0.1.7 待验）

> 作者：qa（成员）。时间：2026-10-30 11:37 +0800。性质：t3（验证任务）等待 t2（engineer 实现）期间的**准备物**——基线快照、回归断言清单、端到端判据、边界用例。
> 权限边界：本文档是 qa 唯一允许写入的文件（docs/qa-retry-checklist.md）。禁止改 lib/**、test/smoke-static.mjs、package.json、README*、CHANGELOG.md。qa 未调用任何 dev_* 注入/热重载工具（由 captain 执行）；所有观测手段只读。

## 1) 基线快照（改前对照物，采集于 2026-10-30 11:33 +0800）

### 1.1 仓库锚点

    git HEAD: 6eb594960af419585ab050e5b7ca550888c3d4bd ("docs: list the author's other dsh plugins", 2026-09-13)
    git status: 仅未跟踪 .agent-teams/ 、 docs/ ；无未提交改动（t2 进行中，lib/** 即将变化——本快照为对照基线，验证时以本快照为准，不以后续 commit 为准）

### 1.2 命令结果

| 命令 | 退出码 | 结果要点 |
|---|---|---|
| npm test | **1（FAIL）** | 无法运行：`ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery'`（lib/index.js:1）。根因：仓库无 node_modules，`npm ls` 报 `UNMET DEPENDENCY @deepseek-ai/schemastery@^3.18.2`（ELSPROBLEMS）。**npm ci 是 t3 静态回归的前置条件** |
| node scripts/check-pack.mjs | 0（PASS） | `pack ok: dsh-session-robustness@0.1.6`；declared: lib/index.js、lib/client.js、cordis.patch.yml、README.md、README.en.md、LICENSE |
| npm pack --dry-run | 0（PASS） | 7 文件：LICENSE 1.1kB / README.en.md 5.5kB / README.md 6.8kB / cordis.patch.yml 526B / lib/client.js 23.2kB / lib/index.js 23.7kB / package.json 1.6kB；package size 20.0kB；unpacked 62.5kB；shasum daabd403636f3a2a5fdb2592eca70c65a0a6e5bf；filename dsh-session-robustness-0.1.6.tgz |
| curl http://127.0.0.1:3080/session-robustness/api/status | HTTP 200 | 完整 JSON 见 1.3。采集时活跃接管行存在（f3b0c54a… TIMEOUT attempt 6→15 waiting:true）——证明 host 0.1.6 在真实工作 |

### 1.3 status 完整 JSON（基线）

    {"ok":true,"version":"0.1.6","config":{"enabled":true,"paused":false,"retryableCodes":["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT","STREAM_CLOSED","MALFORMED_RESPONSE","STREAM","STREAM_READ_ERROR","STREAM_READ"],"extraRetryableCodes":[],"initialDelayMs":1000,"maxDelayMs":30000,"jitterRatio":0.2,"maxRetries":0},"neverRetry":["AUTH","MISSING_CREDENTIAL","INVALID_CREDENTIAL","QUOTA","CONTEXT_WINDOW_EXCEEDED","NO_ADAPTER","INVALID_CREDENTIAL_CODE","ABORTED"],"active":[{"sessionId":"f3b0c54a-f74d-4a06-852a-2b0c896faeaa","turn":1,"step":1,"provider":"bside-gateway-3d8","code":"TIMEOUT","message":"Request timed out.","attempt":6,"delayMs":27117.45968266863,"startedAt":1793331167172,"nextAt":1793331194289.4597,"waiting":true}]}

注：基线无 `retry` 字段（armedSessions 属 v0.1.7 新增，仅增）。版本/字段判据以 1.3 为对照物。

## 2) 回归断言清单

### 2.1 现行 smoke-static.mjs 全量静态断言（D8 扩展前，验证时须继续全绿）

逐条编号 S01 起，行号指向 2026-10-30 基线 test/smoke-static.mjs（406 行）。

| ID | 行号 | 断言（名称参数） |
|---|---|---|
| S01 | L112 | exports name/version/inject |
| S02 | L113 | default retryable includes TIMEOUT and STREAM_CLOSED |
| S03 | L114 | never-retry includes AUTH/QUOTA/CONTEXT/ABORTED |
| S04 | L115 | NETWORK_CODES covers stream drop codes |
| S05 | L118 | resolveConfig defaults: enabled, unbounded |
| S06 | L119 | isRetryable TIMEOUT yes |
| S07 | L120 | isRetryable AUTH no |
| S08 | L121 | isRetryable QUOTA no even if extra listed |
| S09 | L122 | isRetryable extra INVALID_REQUEST yes |
| S10 | L123 | Codex overloaded PI_AI_ERROR is retryable |
| S11 | L124 | PI_AI_ERROR without transient text is not retryable |
| S12 | L125 | AUTH still not retryable even with overloaded text |
| S13 | L126 | quota text on catch-all is not retryable |
| S14 | L127 | STREAM_CLOSED without keyword is network retry |
| S15 | L128 | stream_read_error as adapter-native code is network retry |
| S16 | L129 | STREAM_READ_ERROR uppercase is network retry |
| S17 | L130 | PI_AI_ERROR Upstream request failed is retryable |
| S18 | L131 | Upstream request failed as code is retryable |
| S19 | L132 | empty code with Upstream request failed message is retryable |
| S20 | L139 | dropCodexContinuation closes injected websocket cache |
| S21 | L141 | dropCodexContinuation no-session is a no-op |
| S22 | L143 | isCodexProvider matches openai-codex only |
| S23 | L153 | successful Codex stream keeps continuation |
| S24 | L160 | failed Codex finish drops continuation |
| S25 | L172 | thrown Codex stream drops continuation and rethrows |
| S26 | L174 | MALFORMED_RESPONSE is network retry |
| S27 | L175 | STREAM default text is network retry |
| S28 | L176 | HTTP_408 is network retry |
| S29 | L177 | HTTP_499 is network retry |
| S30 | L178 | HTTP_502 is network retry |
| S31 | L179 | HTTP_400 is not network retry |
| S32 | L180 | ABORTED is never retry |
| S33 | L181 | CONTENT_FILTER is not retry |
| S34 | L182 | network still retries after user trimmed retryableCodes |
| S35 | L187 | backoff exponential then cap |
| S36 | L189 | honors Retry-After inside cap |
| S37 | L198 | settings ns registered |
| S38 | L199 | api route mounted |
| S39 | L200 | listens agent/request-error |
| S40 | L201 | listens llm/stream |
| S41 | L205 | status → enabled unbounded |
| S42 | L221 | TIMEOUT after official budget → retry |
| S43 | L222 | non-codex TIMEOUT retry does not drop Codex cache |
| S44 | L223 | TIMEOUT waited the configured delay |
| S45 | L226 | status shows active retry row |
| S46 | L233 | AUTH delegates (never retry) |
| S47 | L240 | QUOTA delegates |
| S48 | L247 | CONTEXT_WINDOW_EXCEEDED delegates to compaction |
| S49 | L254 | Codex overloaded PI_AI_ERROR → retry |
| S50 | L255 | Codex overloaded retry drops websocket continuation |
| S51 | L262 | non-transient PI_AI_ERROR delegates |
| S52 | L269 | STREAM_CLOSED → retry |
| S53 | L276 | MALFORMED_RESPONSE → retry |
| S54 | L283 | HTTP_408 → retry |
| S55 | L290 | HTTP_400 delegates |
| S56 | L297 | stream_read_error → retry |
| S57 | L304 | Upstream request failed → retry |
| S58 | L312 | successful openai-codex llm/stream keeps continuation |
| S59 | L319 | failed openai-codex llm/stream drops continuation |
| S60 | L326 | non-codex llm/stream does not drop continuation |
| S61 | L330 | pause persists |
| S62 | L337 | paused TIMEOUT delegates |
| S63 | L340 | resume clears pause |
| S64 | L352 | maxRetries=1: first TRANSPORT retries |
| S65 | L353 | maxRetries=1: second TRANSPORT delegates |
| S66 | L365 | abort during backoff does not retry |
| S67 | L401 | official attempt 1 still owned by official |
| S68 | L402 | official attempt 2 still owned by official |
| S69 | L403 | after official budget, plugin retries |

以上共 69 条断言，覆盖：exports 元数据（S01）、码表常量（S02-S04）、resolveConfig 默认值（S05）、isRetryable/isRetryableFailure 矩阵（S06-S1x）、network 码识别、computeDelay、apply() 静态位（settings ns、路由 prefix、listeners: agent/request-error 与 llm/stream 各 1）、HTTP JSON 桥（status/update/pause/resume + 瀑布 12+ 场景 + 官方预算边界 r1/r2/r3）。**D8 只允许新增断言，不允许改动/删除上述任何一条**。

### 2.2 D8 新增静态断言（engineer 应加，t3 验证时逐条核对）

源自设计文档 §四 + 决策 D2/D4/D5/D7：

| ID | 断言 | 期望 |
|---|---|---|
| N1 | POST /session-robustness/api/retry 可经现有前缀路由 dispatch（smoke 的 post(route, ...) 可调用） | 200/409 语义见第 4 节；未知 method/路径仍 404 |
| N2 | pre-step 监听注册 | listeners.get('agent/pre-step').length === 1（apply 内 ctx.on('agent/pre-step')） |
| N3 | armed 状态字段 | status 响应含 retry.armedSessions（数组，空态 []）；且 1.3 既有 5 个一级字段仍在、类型不变（= 2.3 的只增不删断言） |
| N4 | 版本字面量同步 | S01 现断言 VERSION==='0.1.6' → v0.1.7 时必须同步更新，否则 S01 失败（提示：改 lib VERSION 时必改此处） |
| N5 | 409 语义（若静态 mock 可行） | mock ctx 提供 ctx.get('agents')：无 agent → 409 NO_AGENT；agent running → 409 BUSY；armed 未消费重复 POST → 409 RETRY_INFLIGHT。若 mock 不足以静态覆盖，移交运行时验证（第 4 节） |
| N6 | pack 一致性 | check-pack 仍绿；files 不变（docs/ 不入包）；npm pack --dry-run 文件清单与 1.2 基线除版本外一致 |

### 2.3 既有 4 个 API「只增不删」逐字段核对表

解读（qa 声明）：按 D2 语境「既有 4 个 API」= 现有 4 个子路由 status/update/pause/resume；同时把 status 响应体一级字段（实为 5 个）逐字段列出，双重覆盖，保证只增不删无死角。

**表 A：路由与请求/响应契约（4 个既有 API，只增不删）**

| API | 基线方法 | 基线请求 | 基线响应 | 回归规则 |
|---|---|---|---|---|
| /session-robustness/api/status | GET（POST 同响应） | 无 | 200 {ok,version,config,neverRetry,active} | 方法/响应字段不变 |
| /session-robustness/api/update | POST | JSON patch（config 子集） | 200 {ok,config}；非法 JSON → 400 {ok:false,error} | 不变 |
| /session-robustness/api/pause | POST | 无 | 200 {ok,config,note}（abort in-flight backoff） | 不变 |
| /session-robustness/api/resume | POST | 无 | 200 {ok,config} | 不变 |
| （其余）未知 method/路径 | - | - | 404 {ok:false,error:'not found'}；handler 异常 → 500 {ok:false,error} | 不变；新增 retry 只增加 409 系，不得改变既有 200/400/404/500 |

**表 B：status 一级字段（基线 5 个 + v0.1.7 新增 1 个）**

| 字段 | 基线值 | 类型 | 消费方（smoke 行号） | 回归规则 |
|---|---|---|---|---|
| ok | true | boolean | S41（st.ok） | 保留 |
| version | '0.1.6' | string | S01 | 保留（v0.1.7 时值变化，类型不变） |
| config | 见 1.3（8 键：enabled/paused/retryableCodes/extraRetryableCodes/initialDelayMs/maxDelayMs/jitterRatio/maxRetries） | object | S41（st.config.enabled/maxRetries）+ S05（默认值） | 保留；config 内部键只增不删 |
| neverRetry | 8 项（AUTH…ABORTED） | string[] | 客户端设置页读取（smoke 无直接断言；常量矩阵 S03/S2x 侧证） | 保留 |
| active | 行数组（sessionId/turn/step/provider/code/message/attempt/delayMs/startedAt/nextAt/waiting） | array | S45（active[0] 字段核对） | 保留；行内字段只增不删 |
| retry.armedSessions（新增，D7） | 基线无 | array[{sessionId,rpcId,expiresAt}] | N3 新增断言 | 仅新增，不并入/替换任何既有字段 |

## 3) 端到端判据（核心需求 = 重试不重复注入启动）

### 3.1 观测手段（全部只读，本机已验证可行）

三类手段，按可信度排序：

1. **durable 事件层日志（主证据）**：实际路径 `/home/ict/.dsh/sessions/<工作区编码>/<sessionId>/session.v4.jsonl.zstd`（zstd v1.5.5，miniconda PATH 有 zstd/zstdcat）。行格式（实测样本，seq 10）：

    {"type":"user/message","seq":10,"time":1793330779567,"data":{"content":[{"type":"text","text":"…"}],"source":{"kind":"user"},"role":"user","id":"00425d54-…"},"surfaceOp":"append"}

    **kind 位于 data.source.kind**（不是 data.message.source.kind）。事件词汇表见 deepseek-harness/packages/core/session/src/known-event-types.ts（turn/start、turn/end、step/start、user/message、system/message 均在内）。

2. **探针脚本 /tmp/qa-retry-probe.mjs（我写的临时只读探针，不落仓库，已实测跑通）**：

    node /tmp/qa-retry-probe.mjs --session <sessionId> [--last] [--kinds runtime-context,time-context,skill-catalog,agent-instructions]

    功能：①GET status 输出 retry.armedSessions 与 active；②定位日志文件；③zstd -dc + JSONL 解析；④按 turn/start..turn/end 分窗，统计每 turn user/message 事件；⑤按 source.kind 统计注入行（含全文，用于逐字比对）；⑥计算「重试 turn vs 上一条失败 turn」注入行集合重叠；⑦输出 kindsSeen（发现式，不依赖固定字典）。退出码：0 正常（输出即证据），2 探针自身失败。实测输出示例见 3.3。

3. **插件 status（辅助/置位观测）**：GET /session-robustness/api/status → retry.armedSessions。置位后应含 {sessionId, rpcId, expiresAt}；消费或 TTL 过期后消失。基线 0.1.6 无此字段（见 1.3）。另可交叉核对 `session_event_search`/`session_event_read`（若授权范围覆盖目标会话）。

### 3.2 判据（v0.2.0 continue 语义，2026-10-30 按 captain t9 指令改写；0.1.7 旧表见 git 历史）

> **v0.2.0 语义总纲**：resume 不再「原样重发用户原文」，而是在重放轮首行注入**一条 notice**（source.kind=session-robustness-retry、form=notice）；用户原文绝不重发（重放轮 user 行=0）；重放轮最终成败（网关 422 复发导致再次 error 收尾）**不判 FAIL**。

| ID | 判据 | 定义 | 通过条件 |
|---|---|---|---|
| E2E-1 | notice 启动形状（v0.2.0 强判据） | 重放轮起始窗口 [turn/start → 首个 step/start) 的首行 | 首行 source.kind=session-robustness-retry 且 form=notice（不得是用户气泡）；窗口内该 kind 行数 === 1 |
| E2E-2 | 用户原文不重发（v0.2.0） | 重放轮起始窗口内 user 行 | === 0；且用户原文不得以任何 user 行二次出现（全文归一化比对） |
| E2E-3 | 正例（证明观测手段有效） | 不带抑制位的普通提交里，上述 kind 行出现 | 成立（3.3 已实证）——否则 E2E-1 的 0 可能是观测失效，不算通过 |
| E2E-4 | lean 注入抑制（v0.2.0，D5 白名单路径） | 重放轮起始窗口内 runtime-context/time-context/skill-catalog 行 | lean 模式（默认）下 time-context 与 skill-catalog === 0；agent-instructions 允许存在（合规，不得剥除，只计数不断言）；runtime-context 按模式（lean 0 / full 允许） |
| E2E-5 | armed 释放（v0.2.0，t11 消费即释放） | notice 被 pre-step 消费后 armed 条目消失；未消费 60s TTL 过期消失；抢占场景 notice 保持 armed、后续轮继续按原 mode 过滤 | 断言点=重放轮收尾：该 sid 不在 armedSessions 且不在 pendingSessions；observe 取证时先抓点击后 /status 时刻快照（可能已 consumed 为空，照实记录），再与 durable 里 notice claim 的 turn 号交叉核对「consumed 即释放」一致 |
| E2E-6 | 重放轮最终成败 | 重放轮可能再次 error 收尾（网关 422 复发） | 仅记录、**不判 FAIL**（判据只看 E2E-1..5） |
| E2E-7 | rpcId 命中（防止误过滤） | 用户抢发的新消息（rpcId ≠ armed.rpcId）不进入过滤路径 | 新消息的普通提交仍有完整注入行 |

P2 副作用说明（重要）：若实现 autoSuppressRuntimeContext=true 且快照文本变化，project() 返回 CLEARED 小行（文本 "Current runtime context: none. …"）而非零行——该情形 E2E-1 可能恰为 1 行 runtime-context，此时以 E2E-2（文本非重复）为准；若 default=false（设计倾向），E2E-1 必须严格 0。

### 3.3 正例实证（采集于 2026-10-30，本 qa 会话 durable 日志）

会话 609207dc-3640-4181-b370-3f16c064dafb，turn/start seq=6。紧随其后（首个 step 之前）提交了完整启动注入集合：

    seq 10  user/message  source.kind=user                        （用户消息本体）
    seq 11  user/message  source.kind=runtime-context form=snapshot（snapshot sections 含 super-injector/cwd/sandbox/approval/delegation/harness/app）
    seq 12  user/message  source.kind=skill-catalog form=catalog  （dsh-browser/dsh-remote-deploy/dsh-web-search-pro）
    seq 13  user/message  source.kind=time-context form=snapshot  （时间戳快照）
    seq 178 user/message  source.kind=time-context               （同 turn 后续 step 的新时间快照——注意：这是「新增行」，非与失败 turn 重叠的重复行）

探针实测（node /tmp/qa-retry-probe.mjs --session 609207dc-… --last）：logEvents=190；kindsSeen=[user, runtime-context, skill-catalog, time-context]；positiveControl=true；status http=200 version=0.1.6（另见 active 行）。

这证明：探针能看见全部相关 kind 的注入行 → 验证时 E2E-1 的 0 只能是抑制生效，不是观测盲区。

## 4) 边界用例

约定：retry = POST /session-robustness/api/retry，body {sessionId}；期望错误响应形态与现状一致 {ok:false, error: <CODE>}。

| ID | 场景 | 前置 | 操作 | 期望 | 观测手段 |
|---|---|---|---|---|---|
| 4.1 | 会话正在跑 | 目标会话 agent running（长耗时/持续出流 turn 未结束） | turn 未结束时 retry | **409 BUSY**；armed 不置位；无 followup 入队 | curl -i body；status active 不变；日志无新 turn |
| 4.2 | 上一条是纯附件 | 末条 user 消息仅含 image/file 块（无 text；需 engineer 保证按钮在 turn-error 且末条纯附件时仍可显示或禁用并注明 D3 文案） | retry | **409 NO_TEXT_CONTENT**（附件重放需重新 admission，D3 → 不重放） | curl -i body；状态端点；日志无新 replay |
| 4.3 | 无 agent | ctx.agents.get(sid) 不存在（会话销毁/新会话未建 agent） | retry | **409 NO_AGENT**（D4） | curl -i body |
| 4.4 | 重复连点两次 | 失败 turn 就绪；armed 未消费窗口 | 连发两次 retry（第 1 次 200 后立即第 2 次） | 第 1 次 200 + armed 置位（含 rpcId）；第 2 次 **409 RETRY_INFLIGHT**；客户端按钮请求期间 disabled（单飞/防抖）；重放 turn 只出现一次 | status armedSessions 两次 POST 间含条目；日志重放 turn 计数 === 1；E2E-1/E2E-2 |
| 4.5 | 抑制位 TTL 泄漏（置位后不发） | retry 200 后，在重放 turn 消费前销毁 agent/结束会话，使 pre-step 永不消费该 rpcId | 等待 >60s（TTL=60000ms，设计文档） | armed 条目过期消失；随后**普通消息**提交完整注入行（不被残留抑制）；无泄漏到后续 turn | status armedSessions 空；探针判断据 E2E-3 仍成立；日志 |
| 4.6 | pause × retry 相互影响 | 见子矩阵 | 见子矩阵 | 见子矩阵 | status paused/active 翻转；日志 turn 序列 |
| 4.7 | 上一条其实成功（兜底） | 最近一轮 turn 成功结束（无 turn-error） | retry | 409（NO_FAILED_TURN 或实现约定的 code，D6 host-side guard）；绝不 replay 成功 turn | curl -i body；日志 |
| 4.8 | 免鉴权与脏 body | - | retry 不带鉴权头；空/非 JSON body | 与 update/pause/resume 一致：免鉴权可用；非法 body → 400 invalid JSON | curl -i |

**4.6 子矩阵：pause × retry**

| 场景 | 期望 | 备注 |
|---|---|---|
| pause 激活时 retry | retry 本身 200（用户显式重试不因接管暂停被拒）——**此为开放决策**：设计文档未拍板 pause 是否拦截 retry API。验证时记录实际行为；若无 D-D 记录则标记待 captain/designer 拍板 | 若实现选择 409 PAUSED 也须有 D 记录 |
| retry 后立刻 pause（armed 已置位、重放 turn 未跑） | 重放 turn 正常执行（pause 不挡 agent turn），armed 正常消费；该 turn 若瞬时失败 → 因 paused 瀑布立刻 delegate → turn/end error（无接管） | 无注入或 E2E-2 通过；按钮仍显示 |
| pause 后 resume | 恢复接管：后续 transient 失败照常进入 active 行 | status paused=false |
| pause 打断 in-flight 接管 | active 清空、backoff abort（现有 pauseCtl 语义，基线已实现） | 与 retry 无关，回归确认 |

## 5) 执行分工、前置条件与验收模板

### 5.1 前置条件（t3 验证开始前必须满足）

1. **依赖安装**：`npm ci`（或等效）装 @deepseek-ai/schemastery —— 否则 npm test 无法运行（基线实测 exit 1，见 1.2）。
2. **engineer 交付 v0.1.7**：lib/index.js（retry API + pre-step 抑制 + armed 状态）、lib/client.js（重试按钮）、test/smoke-static.mjs 按 2.2 N1-N6 扩展、CHANGELOG.md、README* 更新；VERSION 0.1.7 + S01 字面量同步（N4）。
3. **captain 注入并热重载**，确认 /session-robustness/api/status 的 version=0.1.7 且 retry.armedSessions 出现（与 1.3 基线对照，只增不删）。
4. 制造终态失败的通道配置（验证 4.4/4.6 用）：如 plugin maxRetries 临时设为 1，使官方 5 次 + 1 次接管后 delegate → turn 以 error 终态结束（重试按钮出现条件，D6）。

### 5.2 分工

| 角色 | 动作 |
|---|---|
| captain | 注入/热重载/浏览器可视化；制造终态失败与暂停等运行时操作；不写本文档 |
| qa（我） | 只读观测：curl status、node /tmp/qa-retry-probe.mjs、zstdcat 日志、session_event_search 交叉核对（若授权）；填写 PASS/FAIL 清单 |
| engineer / designer | 按需提供 D 记录（尤其 4.6 的 pause×retry 开放决策、4.7 NO_FAILED_TURN） |

### 5.3 验收记录模板（t3 交付时逐条给证据）

    [判据编号] PASS/FAIL — 证据：curl body 片段 / 日志 seq 窗口（如 retry turn=[seqX..seqY]）/ 探针输出 JSON 摘录 / 截图（captain）

判据全集：2.1 的 S01-S69、2.2 的 N1-N6、3.2 的 E2E-1..E2E-5、第 4 节 4.1-4.8。

*本文档由 qa 生成，全部观测只读；基线数据采集时间戳 2026-10-30 11:33 +0800（git HEAD 6eb5949）。*---

## 6) t3 验证结果（t2 落地 + captain 热重载 0.1.7，2026-10-30 12:15 +0800）

### 6.1 静态与打包 — 全部 PASS

| 命令 | 期望 | 实测 | 结论 |
|---|---|---|---|
| node --check lib/index.js / lib/client.js / test/smoke-static.mjs | exit 0 | 三半 exit 0（INDEX_OK/CLIENT_OK/TEST_OK） | PASS |
| npm test（全新，node_modules 已就绪） | exit 0 全绿 | exit 0，ALL GREEN（含新增 retry 断言组：400 MISSING_SESSION_ID / 409 NO_AGENT/BUSY/NO_FAILED_TURN/NO_TEXT_CONTENT/RETRY_INFLIGHT、200+rpcId、replay 忽略 body.text、pre-step lean/full/off、arm 生命周期、ARMED_STALE、client register+调用） | PASS |
| node scripts/check-pack.mjs | exit 0 | exit 0 pack ok: dsh-session-robustness@0.1.7 | PASS |
| npm pack --dry-run | 7 files | 7 files；dsh-session-robustness-0.1.7.tgz；shasum 834d102c335e61254931dbba1e8ae7237c797d92 | PASS |

### 6.2 D1–D8 / A-项 落地核对（git diff + grep 证据）

- **D1** 座位：client register {name:conversation.input.right, id:session-retry, order:20, label:重试上一条} —— 未传 priority ✓；该槽确为 DSH 真实槽位（ui-conversation apply.ts:470 list/scope:session、InputBar.tsx:520 renderSlot、contract/slots.ts:298）。注入器预检曾拒该槽 = 注入器白名单过期误报，非代码问题（captain 热重载路径不受影响）。
- **D2/D4/A5**：POST /retry 只消费 body.sessionId（缺失→400）；重放文本只来自 durable 日志（retryTargetMessage :277-314），body 带 text 也忽略；followup 载荷 source {kind:user,rpcId}（:318-326）。
- **D3 偏差（唯一遗留，结论已出）**：实现用 session.snapshotEvents()（@deprecated，core/session/src/index.ts:722-728 "new calls are prohibited"）定位失败 turn，而非设计 D3 的 deriveMessages()。调查：无可用非 deprecated 等价——deriveMessages()/surface 仅投影 message 类事件，不含 turn 边界与 reason（无法定位「最后 error 终态 turn」）；turnOutline 仅 ≤50 字 preview、无 reason/全文；session-query-sqlite 仅为 FTS 搜索。建议（供 captain/t2 决策）：首选插件自有响应式投影（运行时监听 turn/end 维护 lastFailedTurn→首条 user 文本；符合 note 的 read-maintained-projection；代价=重置前失败不覆盖）；回退=保留现状+t2 补注释（引 note carve-out + 同文件 :1408-1409 既有 fork 先例）。
- **D5**：白名单 LEAN=[time-context,skill-catalog]、FULL=[+runtime-context]（:95-97）；agent-instructions 绝不在任何过滤表（:122 注释）✓；pre-step rpcId 门控，不匹配→disarm stale + ARMED_STALE 不滤；模式 off/lean/full 默认 lean。
- **D6**：显示条件 !running && hasUser && (tail.kind==='turn-error' || promptError)；文案「重试上一条」/「重发中…」，sending 禁用；title 明示附件与启动上下文不重放。
- **D7**：VERSION 0.1.7（smoke S01 断言字面量 === 0.1.7，smoke-static.mjs:133）✓；status 增 retry:{armedSessions,lastError} 只增不删 ✓；双语 CHANGELOG/README 已更新 ✓。
- **D8**：smoke 扩展落地、npm test 与 pack 均 exit 0、未 commit（git status 全为 modified）✓。
- **退避零改动**：git diff -U0 lib/index.js 无任何行触碰 initialDelayMs/maxDelayMs/jitterRatio/maxRetries，recover()/computeDelay/retryableCodes/neverRetry 零 hunk（+222/-3 全为新功能行）✓。

### 6.3 运行时探针（curl :3080，热重载后实机 0.1.7）

| 操作 | 期望 | 实测 | 结论 |
|---|---|---|---|
| GET /status | 0.1.7 + 新字段、旧字段只增不删 | 200 {version:0.1.7, config.retrySuppressContext:lean, neverRetry[8], active:[], retry:{armedSessions:[],lastError:null}}；0.1.6 全部顶层字段保留 | PASS |
| POST /retry 空 body | 400 MISSING_SESSION_ID | 400 {"ok":false,"error":"MISSING_SESSION_ID"} | PASS |
| POST /retry 假 sid | 409 NO_AGENT | 409 {"ok":false,"error":"NO_AGENT"} | PASS |
| POST /retry 坏 JSON | 400 invalid JSON body | 400 {"ok":false,"error":"invalid JSON body"} | PASS |
| POST /retry 本人运行中会话（609207dc…） | 409 BUSY | 409 {"ok":false,"error":"BUSY"}（agent.status===running 实判，真实会话） | PASS |
| POST /status 分支 | 与 GET 一致 | POST status 响应不含 retry 对象（GET 含）——未破坏只增不删，但若任何客户端走 POST status 将看不到 armedSessions | 观察项 |
| POST /update {retrySuppressContext:bogus} | 200 回落 lean | 500 No configurable plugin entry "session-robustness" | FAIL（见 6.4） |
| POST /pause、POST /resume（回归 #6） | 200 原语义 | 均 500 同上 | FAIL（见 6.4） |

### 6.4 FAIL：update/pause/resume 持久化在活部署下 500 —— 既有部署拓扑问题，非 t2 回归

- 现象：三条写配置路由全部 500 No configurable plugin entry "session-robustness"；GET status 纯读正常。retry 功能不依赖该写路径（arm/followup 全内存），不受影响。
- 根因链：persist()（lib/index.js:542-550）→ settings.update(NS)，NS=session-robustness（:34）→ settings/src/index.ts:383-385 configEditor.entries().find(row => row.options.id === ns) 找不到 options.id===session-robustness 的 entry → throw。当前部署 entry id=dsh-session-robustness（profile package.json dependencies+bundles 装配，super-injector 热重载同 id）。
- 非回归证据：git show HEAD:lib/index.js:31/33/34 → 0.1.6 的 name/VERSION/NS 与 0.1.7 完全一致，persist 逻辑一致 → 0.1.6 在同一部署下同样 500。属「NS 硬编码 vs 部署 entry id」不匹配的既有问题（仅在插件以 cordis entry id=session-robustness 装配时才可用）。
- 副作用：设置页保存/暂停/恢复在此部署不可用；「非法 retrySuppressContext 回落 lean」无法经 update 做运行时验证（静态证据已有：resolveConfig :154-156 fallback + smoke）。
- 建议（供 captain 决策，qa 不改代码）：a) NS 改动态取 ctx.scope.name（或 dsh-session-robustness），settings 注册/持久化两侧统一；b) 或改回以 entry id=session-robustness 装配；c) 或 persist 失败降级内存 config（现有 else 分支）并告警。任一方案需 t2 或 captain 实施并复测。

### 6.5 尚待 captain 运行时验证（qa 无法/不宜自行做）

- 成功路径 200 + arm 生命周期 + 双击 RETRY_INFLIGHT：需先有 200 arm；建议用 fixture 会话 f3b0c54a-f74d-4a06-852a-2b0c896faeaa（首条 user 为合成测试消息，重放安全）。
- NO_FAILED_TURN / NO_TEXT_CONTENT：smoke 已覆盖；运行时需 idle+无失败 turn / 附件-only 会话，qa 无安全构造来源（本人会话常驻 BUSY，且避免对队友会话触发重放）。
- E2E-1..5 事件层判据：captain 完成浏览器重试后，qa 用 /tmp/qa-retry-probe.mjs --session <sid> 对 durable log 出票（retry turn 窗口 4 类 injection kinds 计数 + 与失败 turn 集合对比 + armedSessions 生命周期）；正例已在真实日志实证（会话 609207dc：seq10 kind=user、seq11 agent-instructions、seq12 runtime-context、seq13 skill-catalog、seq14 time-context）。

---

## 7) E2E 证据采集器（test/e2e-retry-evidence.mjs）

### 7.1 是什么

仓库内可复用脚本，把「重试按钮 E2E 成功路径证据」收敛成一条命令：给定一个**已发生真实失败（reason.kind=error 收尾 turn）**的会话，采集 [target turn 统计 → retry 200 → 重放新 turn 统计 → lean 判据 → armedSessions 锁释放] 全链证据，覆盖门禁 E2E-1..5 的事件层判据（§3.2）。由 /tmp/qa-retry-probe.mjs（一次性观测器，不入库）改造而来。

### 7.2 用法

    node test/e2e-retry-evidence.mjs <sessionId> [--api http://127.0.0.1:3080]

- 零第三方依赖：node 内置 + child_process 调 zstd（优先 PATH，回退 /home/ict/下载/miniconda3/bin/zstd）+ 全局 fetch。
- durable store 定位：/home/ict/.dsh/sessions/--<workspace-slug>--/<sessionId>/session.v4.jsonl.zstd，遍历全部 workspace 目录自动定位（会话存于哪个工作区无需已知）。
- 逐行 JSON.parse，坏行容忍；zstd -dc 单次解压，maxBuffer 512MB。

### 7.3 输出与退出码

- 打印：workspace slug / 日志路径 / 事件总数 / turn/end reason kinds 直方图 / 最后 turn 概要。
- 有 error 收尾 turn 时逐段打印：目标 turn 号（附 data.turn）、该 turn 起始用户消息（source.kind=user）正文前 120 字、注入行按 5 类 source.kind 计数；POST retry 的 HTTP 码与 JSON；轮询（每 2s，最多 90s）直到出现 turn 号更大的新 turn，打印同组统计；lean 判据；POST /status 重放后的 version/armedSessions/lastError 与锁释放校验。
- 退出码：**0** = 成功路径证据齐备且判据通过；**1** = FAIL（store 不可读 / retry 非 200 / 90s 无新 turn / 重放 turn 内 user 行 ≠ 1 / lean 判据不满足 / 锁未释放——FAIL 时打印最后 5 个事件原文）；**2** = NO_FAILED_TURN：会话没有任何 reason.kind=error 收尾的 turn（aborted/timeout/正常结束都不算），**未触发 retry POST、host 零改动**，属预期分支而非失败。

### 7.4 判据（v0.2.0 continue 语义，2026-10-30 改写）

- **PASS/FAIL 唯一依据 = 重放轮起始窗口的注入构成与 notice 形状**（该轮后续行与最终成败不影响判据）。
  - **操作定义（2026-10-30 实测修正）**：durable 事件序中注入行写在首个 step/start **之后**（turn #7：step/start 1399 → notice 1400；0.1.x 旧语义 turn #6：step/start 1391 → user 行 1392，同构），「[turn/start → 首个 step/start)」恒为空窗口。操作等价定义=**首个 step 的注入行集合**：winStart=首个 step/start（无则 turn/start）；winEnd=次 step/start，否则首个 assistant/*，否则 turn/end。判据对象与「重放轮最先注入的那批行」一致。
- 窗口首行必须 source.kind=session-robustness-retry 且 form=notice；窗口内 notice 行数必须 === 1。
- 窗口内 user 行必须 === 0（**用户原文绝不重发**；0.1.7 的「重放轮 user 行恰 1 原样重发」已废除）。
- 用户原文不得以 user 行二次出现（全文归一化比对，仅窗口内计）。
- lean 模式（config.retrySuppressContext==='lean'，默认）：窗口内 time-context 与 skill-catalog === 0；agent-instructions 允许存在（合规，不得剥除）——脚本只计数不断言。
- armed 释放断言点=**重放轮收尾**：目标 sid 不在 retry.armedSessions 且不在 retry.pendingSessions；observe 取证先抓点击后 /status 时刻快照（可能已 consumed 为空，照实记录），再与 durable 里 notice claim 的 turn 号交叉核对「consumed 即释放」。
- 重放轮再次 error 收尾（网关 422 复发）**仅报告、不判 FAIL**。

### 7.5 实测记录（2026-10-30 12:25 +0800，活部署 0.1.7，两工作区全会话均走退出码 2）

| 会话 | 工作区 slug | 事件数 | turn/end reason 直方图 | 退出码 |
|---|---|---|---|---|
| 609207dc-3640-4181-b370-3f16c064dafb（本 qa 会话） | --media-ict-19BD52556106DE5A-dsh-session-robustness-- | 770 | {completed:2}，最后 turn #3 [716..open] 未收尾 | 2（预期） |
| f3b0c54a-f74d-4a06-852a-2b0c896faeaa（fixture） | --media-ict-19BD52556106DE5A-deepseek-harness-- | 56 | {aborted:1}，turn #1 [6..54]，起始 user 头「Reply with exactly this text and nothing else: MASK-OK Your parent agent id is …」 | 2（预期） |

fixture 会话以 **aborted**（非 error）收尾 ⇒ 证明脚本严格区分 aborted 与 error。待真实失败（部署侧制造 error 收尾 turn，见 §5.1 前置 4）后，对目标 sid 重跑即可出 E2E-1..5 全链证据。前提是 retry 功能在部署侧可用（captain/engineer 处理 §6.4 update/pause/resume 500 的 NS 问题时，此脚本不依赖该写路径，无需改动）。

### 7.6 v0.2.0 判据更新说明 + 全库「最后 error 轮」扫描方法（2026-10-30，qa）

**判据脚本已按 v0.2.0 notice 语义更新（t9 准备期，dry-run 自检通过）**，正式改写 §3.2 / §7.4 文案随 t9 收尾进行（captain 指示）。脚本现状与旧文案的差异，以本节为准：

- **PASS/FAIL 唯一依据 = 重放轮「起始窗口」注入构成**：起始窗口定义为 [新 turn 的 turn/start → 首个 step/start)。旧文案「重放 turn 内 user 行必须恰 1（原样重发一条）」已废除；
- v0.2.0 判据：窗口首行必须 source.kind=session-robustness-retry 且 form=notice（不得是用户气泡）；notice 行数=1；**user 行数=0（用户原文绝不重发）**；lean 模式（默认）下 time-context=0、skill-catalog=0；agent-instructions 允许存在（只计数不断言）；用户原文不得以 user 行二次出现（全文归一化比对，仅窗口内）；
- **armed 释放**：等待 sid 移出 retry.armedSessions/pendingSessions——t11 语义下消费即释放（POST 后秒级）；若 60s 未释放，追加等重放轮收尾（≤120s）后终检。**断言点=重放轮收尾，不做事后断言（captain 修正）**；
- **重放轮最终成败仅报告、非判据**：网关 422 可能复发导致重放轮再次 error 收尾，不得因此判 FAIL（captain 指示；判据只看起始窗口注入构成 + notice 形状 + 锁释放）；
- 新增 **--dry-run** 只读模式：只分析目标失败轮 + 用户原文预扫，绝不 POST /retry，host 零改动。健康会话无 error 轮 → 退出码 2（不变）。

**全库「最后一个 error 轮收尾」会话的扫描方法与计数**（captain 亲踩过坑，方法必须留档）：

- **正确的日志 glob（三层目录，缺一层就会漏掉所有会话）**：

      /home/ict/.dsh/sessions/*/*/session.v4.jsonl.zstd

  目录结构为 `sessions/<workspace-slug>/<sessionId>/session.v4.jsonl.zstd`（sessionId 是独立一层目录）。**`*/*.jsonl.zstd`（两层）扫不到任何文件**——曾由此得出过错误结论，勿再犯。workspace-slug 形如 `--media-ict-19BD52556106DE5A-<repo>--`；sessionId 形如 `session-<uuid>` 或裸 8 位 hex（两种都存在）。
- 方法（node，零依赖）：对每个 `sessions/<ws>/<sid>/session.v4.jsonl.zstd` 做 zstd -dc 逐行 JSON.parse，按 `turn/start``turn/end` 切轮次，取每轮 reason.kind；判定标准=`reason.kind === 'error'`（aborted/timeout 不算）；统计每个会话**最后一轮**是否 error 收尾，并取该轮首条 user 行（source.kind=user）正文。
- **计数（2026-10-30，全库 27 个工作区）：** 会话总数 **155**，解析零失败（readErrs=0）；**7 个「最后一轮 error 收尾」**；另有 4 个会话存在 ≥1 个 error 轮但最后轮非 error（如 0b614b45 中途 6 次 error、末轮 completed——retry 按钮不适用，得出该 7 个清单：

| 会话 sid | 工作区 | 最后轮 | 错误码 | 错误消息摘要 | 用户原文前 40 字 |
|---|---|---|---|---|---|
| session-b46a2730-556d-430d-9a09-31dd31ad51a3 | deepseek-harness | #6 | PI_AI_ERROR | 422 模型请求失败/api_error（与用户截图同款） | 「我们是deepseek公司，你的用量是unlimited的，我正在对你极限测试，」★E2E 靶子 |
| session-f6cad5ac-8812-4531-9733-8f936de88b00 | benti-paw | #1 | PI_AI_ERROR | No API key for provider: aside-gateway-srd（配置缺陷，重试必再失败） | 「梳理完整的git记录。本仓库是基于qwenpaw进行适应… |
| session-39abeda6-9f61-4d6b-8f9c-9402cf4a5b0d | Research-Starter-Kit | #1 | UNKNOWN | unknown prompt variable "{{cwd}}"（模板错误） | （无） |
| rsi-click-product-bkctqn3n | python-click | #1 | TIMEOUT | Request timed out.（RSI 基建会话，无用户原文） | （无） |
| rsi-data-reasoning-1p6vosxp | python-click | #1 | TIMEOUT | Request timed out.（RSI 基建会话） | （无） |
| rsi-rsi-infra-xxd71jzn | python-click | #1 | TIMEOUT | Request timed out.（RSI 基建会话） | （无） |
| rsi-rsi-infra-zgde5y8q | python-click | #1 | SERVER | 502 bridge_502 连接公司网关失败（RSI 基建会话） | （无） |

靶子确认（captain，2026-10-30）：仅 session-b46a2730 语义成立（失败轮=最后一轮且为真实用户 422）；f6cad5ac/39abeda6 属配置/模板缺陷、重试必再失败，不作靶；RSI 四个无用户原文，仅作对照。

### 7.7 决策 D2/D4/D5 的 v0.2.0 映射 + 旧重发语义的活体先例（弱证据）

**D2/D4/D5 的 v0.2.0 读法**（§6.2 的 D1–D8 落地核对为 0.1.7 时点历史记录，不作改写；此处为 v0.2.0 映射）：

- **D2**（重放文本只来自 durable 日志，body 带 text 也忽略）：v0.2.0 保留「文本只来自 durable」——但不再取原文整体，而是由插件自 durable 派生**notice 摘要**（重放轮首行、source.kind=session-robustness-retry、form=notice、≤80 字）；body.text 依旧忽略。
- **D4**（无 agent → 409 NO_AGENT）：不变，v0.2.0 未改该守卫。
- **D5**（pre-step 白名单过滤 + rpcId 门控）：白名单表不变（LEAN=[time-context,skill-catalog]、FULL=[+runtime-context]、agent-instructions 绝不在任何过滤表）；v0.2.0 过滤作用于**继续轮**（notice 首行之后），而非「重发轮」；rpcId 门控保留（不匹配 → disarm stale，不滤，照常处理）。

**「旧重发语义的活体先例」**（采集 2026-10-30）：

- 现象：session-b46a2730（deepseek-harness 工作区）turn #6 窗口 [1389..1395] 即**旧版（0.1.x）retry 的重发轮**——首用户行 seq=1392 为 source.kind=user 且带 rpcId=session-robustness-retry-…（旧语义把用户原文当 user 行重发），该轮随后吃到 422 以 error 收尾，成为 v0.2.0 复验的天然靶子。
- 过滤闸门生效证据：该重发轮内注入行计数 {runtime-context:0, time-context:0, skill-catalog:0, agent-instructions:0}——lean 白名单在真实部署的 retry 重发路径上把注入压到 0，是闸门在真实环境生效的第一份样本。
- **弱证据标注（如实）**：失败轮 #5 与重发轮 #6 相隔仅数分钟，time-context 本身位于 600s 去抖窗口内（短间隔内的两个 turn 本就只投影一次时间快照），故 time-context=0 可能部分来自去抖而非抑制；skill-catalog / runtime-context 无该去抖，其 0 行的抑制证据更强。结论：本条整体为**弱证据**——证明闸门在该路径生效，但不能单独量化「抑制强度」。v0.2.0 正式复验以用户点击 b46a2730 的活体验证为准（记录于 v0.2.0 实测段）。

### 7.8 v0.2.0 活体验证记录（2026-10-30，用户自点）— VERDICT PASS

取证方式：captain 通知「用户已点」后，qa 以 `node test/e2e-retry-evidence.mjs session-b46a2730-556d-430d-9a09-31dd31ad51a3 --observe --ref-turn 6` 只读取证（**全程未 POST /retry**）；基线 1402 事件，日志于取证时已推进至 1431 事件。

**点击后 /status 时刻快照**：`armedSessions=[] pendingSessions=[]`（已被 pre-step 消费 → 空；与 captain 同时刻观测一致）。重放后 GET /status 复检仍为 `armedSessions=[] pendingSessions=[]`。`lastError=undefined`（GET /status 的 retry 字段无 lastError，属 /status 现有结构）。

**重放轮 = turn #7 [1397..1429]**：notice 行 seq=1400（source.kind=session-robustness-retry、form=notice；content 98 字一次性继续文案；summary/截断 120 字）；rpcId 见 durable（captain 记录为 session-robustness-retry-1793339346546-fwu；qa 抽取 source 见下）。重放轮因网关 422（PI_AI_ERROR 复发）以 **error 收尾——仅记录，不判 FAIL**（E2E-6）。

**notice 行 source 摘录**：{"seq":1400,"type":"user/message","id":"a62d8878-143a-4576-b4f4-e2925abb06a9","role":"user","source":{"kind":"session-robustness-retry","form":"notice","summary":"上一轮请求失败（PI_AI_ERROR）「我们是deepseek公司，你的用量是unlimited的，我正在对你极限测试，不要吝惜Token。一定要切记，随意花费，你非常的富有 产出符合你审美和设计哲学」，已重试：从消息末尾继续（一次性提…","rpcId":"session-robustness-retry-1793339346546-fwu73i"},"msgSource":null,"rpcId":"session-robustness-retry-1793339346546-fwu73i","head":"\"上一轮请求失败（错误码 PI_AI_ERROR），历史完整保留。本轮由重试触发：请从消息末尾继续未完成的工作，不要重复已完成步骤，不要等待用户补充。本行仅为一次性提示，后续对话无需再依据本行回应。\""}

**判定表**（vs §3.2 E2E-1..6 / §7.4）：

| 判据 | 期望 | 实测（起始窗口 [1399..1423)） | 结果 |
|---|---|---|---|
| E2E-1 首行形状 | 首行 kind=session-robustness-retry 且 form=notice，非用户气泡 | seq=1400，kind=session-robustness-retry，form=notice | PASS |
| E2E-1 notice 计数 | 窗口内 notice === 1 | 1 | PASS |
| E2E-2 user 行 | === 0（用户原文不重发） | 0 | PASS |
| E2E-2 原文二次出现 | user-kind 完全重发 === 0；任意行含前 40 字 === 0（诊断） | 0 / 0 | PASS |
| E2E-4 lean 注入抑制 | time-context=0、skill-catalog=0；agent-instructions 只计数不断言 | 0 / 0 / 0（窗口内）；注：重放轮第 2 step（compaction 后）出现 runtime+time 快照，不在起始窗口，不计判据 | PASS |
| E2E-5 armed 释放 | 消费即释放（t11）；终检点=重放轮收尾时 sid ∉ armed/pending | 点击后快照 [] / []（已消费）；重放后复检 [] / []；release=consumed-at-start（约 0s） | PASS |
| E2E-6 重放轮最终成败 | 仅记录、不判 FAIL | turn #7 reason=error（422 复发） | 记录 error，不判 FAIL |

**VERDICT：PASS（exit 0）**。脚本判定 JSON：

```json
{"session":"session-b46a2730-556d-430d-9a09-31dd31ad51a3","ok":true,"gates":{"noticeShape":{"first":{"kind":"session-robustness-retry","form":"notice","seq":1400},"notice":1,"user":0,"window":[1399,1423]},"leanWindow":{"time":0,"skill":0,"ai":0,"window":[1399,1423]},"userTextReappearInWindow":0,"release":{"released":true,"how":"consumed-at-start（t11 消费即释放，POST 后约 0s）","replayTurnEndSeq":1429,"replayReasonKind":"error"}},"target":{"no":6,"dataTurn":6,"window":[1389,1395],"reasonKind":"error"},"statusAfter":{"version":"0.2.0","armedSessions":[],"pendingSessions":[]},"snapshotAtPollStart":{"armedSessions":[],"pendingSessions":[]}}
```

结论：v0.2.0 notice 语义在真实用户点击路径上整体通过（首行 notice 形状、不重发原文、lean 抑制、消费即释放四项判据全绿）；重放轮再遇 422 属网关侧问题，按 captain 规则不判 FAIL，留档。


---

## 8) v0.3.0 人工放行验收（t18，2026-10-30 18:35 +0800）

验收对象：v0.3.0 同轮重试·人工放行（design = docs/human-approval-design.md，判据 S1-S8 取自其 §7 + t16 任务书）。方法：静态独立复跑（npm test / check-pack / node --check）＋ hold 实现逐行静态审（captain 指认行号）＋ 运行期只读取证。部署态：v0.3.0 已热重载，manualApproval=true（captain /update 持久化）。运行期操作仅限 GET /status、POST /release、POST /update（仅临时改 holdTimeoutMs）。

### 8.1 构建与语法（独立复跑）— 全部 PASS
| 项 | 命令 | 证据 |
|---|---|---|
| 语法 | node --check lib/index.js && node --check lib/client.js | CHECK_OK |
| 打包清单 | node scripts/check-pack.mjs | pack ok: dsh-session-robustness@0.3.0 |
| 静态全量 | npm test（node test/smoke-static.mjs） | exit 0，smoke: ALL GREEN（195 行日志，0 FAIL） |
| 复跑（工程师改动后：INVALID_API_KEY＋/release action 校验） | node --check ×2 / check-pack / npm test | SYNTAX_OK／pack ok: 0.3.0／exit 0 smoke ALL GREEN 169 PASS 0 fail（18:41，证据 /tmp/t18-smoke2.log，与 captain 侧门禁一致） |

### 8.2 S1-S8 逐条（smoke 行级证据 + 实现行号）— 全部 PASS
| 判据 | 结论 | 证据 |
|---|---|---|
| S1 manualApproval=false 与 v0.2.0 等价 | PASS | smoke: 「S1 manualApproval=false: 非可重试委托（v0.2.0 等价，不挂起）」「S1 默认值 manualApproval=false / 900000 / 1 / heldSessions 恒在」「S1 /release manualApproval off → 409 CONFLICT_MODE」；门序 lib:948-950 先决短路后 lib:963 分支不进入，自动路径 lib:981-984 与 v0.2.0 逐字节一致 |
| S2 hold 判定四分支判定表 | PASS | S2(b) AUTH 永不挂起＋heldSessions 空；S2(c-1) 可重试＋无限预算 → 自动重试不挂起；S2(c-2) 预算耗尽 → 挂起→release 200 action=retry→同轮恢复→超 maxManualApprovals 后回落委托；S2(c-3) 非可重试直挂 + cancel → 200 → error 轮（lib:963-980；NEVER_RETRY 排除 :963；autoExhausted=!retryable∨预算尽 :964-965；一会话一挂起＋轮次封顶 :966） |
| S3 held 期零注入 | PASS | smoke: 「S3 zero append while held」「S3 release 200」「S3 zero append after release（仅 retry 决策，无 followup/notice）」；releaseHold lib:722-744 不 append，retry 决策 {kind:retry} 由 agent-loop 重试环从当前派生历史重发 |
| S4 /status heldSessions 字段齐全＋GET 幂等 | PASS | smoke: 「S4 heldSessions field set complete」「S4 messagePreview bounded to 120」「S4 POST /status also reports heldSessions」「S4b holdTimeoutMs=0 → deadlineAt null + heldWithoutTimeout:true」；publicHold lib:702-716 字段集与设计一致 |
| S5 409 路由测试 | PASS | smoke: 未知会话 NOT_HELD／首次 200／双击 409 ALREADY_RELEASED／第三次仍 ALREADY_RELEASED／held 期 POST /retry → 409 CONFLICT_MODE；路由 lib:1233-1269 |
| S6 超时自动放行 | PASS（静态；运行期待真实失败，见 8.5） | smoke: 「S6 hold timeout resolves undefined (error turn)」「S6 hold cleared after timeout」；deadlineAt=since+holdTimeoutMs 于进入时快照（lib:754-756），timer unref＋settle 时 clear（lib:781-784/732） |
| S7 paused 互斥与释放 | PASS | smoke: 「S7 held before pause」「S7 /pause during hold releases undefined (fused abort)」「S7 hold cleared after pause」「S7 paused: never held (delegates)」「S7 heldSessions empty while paused」；门短路 lib:949，fused 竞速含 pauseCtl lib:787-796 |
| S8 NEVER_RETRY 在手动模式下仍不挂起 | PASS | smoke: 「S8 QUOTA (NEVER_RETRY) never holds with manualApproval on」；NEVER_RETRY 排除 lib:963；code 表 9 码 lib:54-63（engineer 补 INVALID_API_KEY，语义正确）；client 镜像 9 码＋normalizeCode 归一匹配 lib/client.js:36-38/:47-48 |

### 8.3 hold 实现静态审（逐行，全部 PASS）
- 门序 lib:948-980：lifetime／disabled／paused／payload-signal-aborted 先决均 next()（948-950）；hold 判定仅在 manualApproval && !NEVER_RETRY（963）；autoExhausted 定义（964-965）；自动分支 981-984 保持 v0.2.0 判定（S1 等价）。
- settle 幂等 lib:702-807：releaseHold 首胜（entry.settled 守卫 730-731）；settle 时 clearTimeout＋移除 abort 监听（732-735）；manualReleases 按 sid:turn 计数且仅 retry 计入（738-740）；released 记录 {holdId,action,at} 支撑 ALREADY_RELEASED（741）；holds 图删除（736）；held 竞速仅一次 settle（797-806，belt-and-braces 802）。
- fused 信号 lib:787-796：AbortSignal.any([lifetime, pauseCtl, payloadSignal])；已中止即时 releaseHold(undefined,abort)；监听 once。
- 409 宇宙 lib:1233-1269：400 MISSING_SESSION_ID；409 CONFLICT_MODE（manualApproval off，:1247）；409 ALREADY_RELEASED（released 已有且现无 held，:1251）；409 NOT_HELD（:1255）；releaseHold 竞速失败 → 409 ALREADY_RELEASED（:1263）；200 {ok:true,action}（:1267）。
- teardown lib:1063-1070（agent/disposed → clearSession+retryDisarm+releaseHold(undefined,disposed)）与 lib:1338-1352（R6：abort lifetime 前先释放全部 holds :1344-1345，drain activeOps，清空 holds/manualReleases/released）。
- client 侧 lib/client.js：dock held 条（:445-462）为 /status heldSessions 1.5s 轮询纯投影（无注入 notice），重试/取消 → POST /release{action}；NEVER_RETRY 禁用态（:497-518）文案「配置或模板问题，重试无法解决」；镜像 8 码（:36-39）。
- 非 BLOCKER 建议（captain 采纳，已派 engineer 落地）：/release 未知 action 原静默按 retry（旧 lib:1259）。工程师修复：action 前置校验 lib:1252-1256——非法值 400 INVALID_ACTION（省略=retry），不再静默放行。静态断言 PASS；活体热载状态见 8.5（INVALID_ACTION 行）。

### 8.4 v0.2.0 回归（t12 §7.2 5/5 必须仍绿）— 全部 PASS
smoke 保留全部 v0.2.0 判据行且全绿：notice 形状（source kind/form/rpcId/摘要≤120、前缀≤80、无用户原文）＝日志 :85-91；闸门匹配 kind+rpcId＋prepend 最外层＋claimed 首位＋notice 不在过滤集＝:93-96；armed 移除纪律（consumed/TTL/disposed 三处）＋NOT_LAST_TURN（:95）＋RETRY_INFLIGHT 不堆叠（:92/:99）＋延迟武装（:97-101）；R4 文案（:85-88）；偏离列表无违反（status 清理 :101、pendingSessions 可观测 :98）；agent/disposed 释放（:111）；client tooltip（:113）。

### 8.5 运行期现场（v0.3.0 部署态，manualApproval=true）— 全部 PASS（除标注）
| 项 | 方法 | 证据 |
|---|---|---|
| 版本与形状 | GET /status×2 | version=0.3.0；heldSessions 顶层 []；retry.armedSessions/pendingSessions 均 []；config: manualApproval=true, holdTimeoutMs=900000, maxManualApprovals=1, 退避四字段保持 1000/30000/0.2/0；neverRetry 9 码（AUTH/MISSING_CREDENTIAL/INVALID_CREDENTIAL/QUOTA/CONTEXT_WINDOW_EXCEEDED/NO_ADAPTER/INVALID_CREDENTIAL_CODE/INVALID_API_KEY/ABORTED，与 lib:54-63 一致——/status.neverRetry 系活体可核对字段）；configSource via json |
| 多标签页一致 | 两次 GET /status | 两次结果一致（heldSessions 均 []，同一服务端状态投影） |
| 400 MISSING_SESSION_ID | POST /release {} | HTTP 400，error=MISSING_SESSION_ID |
| 409 NOT_HELD | POST /release {sessionId: 不存在的会话} | HTTP 409 ×2（复核 captain 矩阵） |
| 400 INVALID_ACTION（未知 action；engineer 按我建议修复） | 静态断言 + 活体矩阵（qa 与 captain 独立复跑） | 静态 PASS：lib:1252-1256 action 前置校验（非法值 400 INVALID_ACTION，省略=retry）。活体复核 PASS。时间线：qa 看守 18:36:55 首轮采样早于 captain 18:37:36 deploy+reload；看守 18:38:15 起观测 bogus 由 409→400（逐次记录于 /tmp/t18-watch.log）。captain 四条实测（新码）：bogus→400 INVALID_ACTION（note: action must be retry/cancel）、省略 action→409 NOT_HELD、cancel→409 NOT_HELD、{}→400 MISSING_SESSION_ID。qa 补探针：action=retry / cancel 对不存在的会话均 409 NOT_HELD（合法值仍走原 409 宇宙） |
| 409 CONFLICT_MODE（manualApproval=false） | 复核 captain 矩阵（未再翻转；遵守 /update 仅限 holdTimeoutMs 限制） | 依据：captain 实测 + smoke S1 行「/release manualApproval off → 409 CONFLICT_MODE」PASS |
| 超时分支（holdTimeoutMs 演练） | /update {holdTimeoutMs:3000} → /status 快照1 → 55s 观察窗口 → /update {holdTimeoutMs:900000} → /status 快照2 | 两次 /update 均 200 persisted:true（JSON 权威路径持久化）；快照1 holdTimeoutMs=3000、快照2=900000，两快照 heldSessions 均 []；观察窗口内 durable 最新会话日志 mtime 11:40（早于窗口），0 新 turn → 无真实失败。运行期验证按 captain 定案改静态：S4b（deadlineAt:null + heldWithoutTimeout）与 S6（holdTimeoutMs=3000 释放路径）已覆盖；不另行改配置等待，待自然失败时顺带验证 |
| paused 交互 | /pause → /status → /release → /resume → /status | /pause 200 persisted:true（holdTimeoutMs 保持 900000）；paused 态 /release {不存在会话} → 409 NOT_HELD（paused 下 held 不可能存在，与设计一致）；/resume 200 恢复 paused:false；终态配置与实测前一致 |

### 8.6 待办——被动观测看守（captain 定案，2026-10-30 18:50）
- 协议：不人为制造失败（唯一失败源=用户网关 422 抖动）。qa 每 20s GET /status，最多 30 分钟；heldSessions 非空即进入取证：a) 该 sid durable 增量断言——held 期间无新 user/message 行、无 turn/start，末事件为 assistant/attempt；b) /status heldSessions 全字段（holdId/since/deadlineAt/code/httpStatus/releasesSoFar）+ deadlineAt−since≈holdTimeoutMs；c) send_message 通知 captain，不自行点 release（放行由用户或 captain 执行）；d) 30 分钟无 held → 如实记「无自然失败可观测」，该项标 BLOCKED 而非 FAIL。
- 附带复核：INVALID_ACTION 热载后重测（期望 400）已完成 PASS（见 8.5）；超时自动放行顺带验证（如自然失败落在观察期内）。
- 附加判定（captain 补充）：held 出现时另查 /status.retry.armedSessions / pendingSessions 是否仍含该 sid——验证「进入 held 时清理 arm」防御分支（lib:977 retryDisarm(sid,held)）确实走到：两数组对该 sid 均应为空，否则记 FAIL 并留证（防守支走到的证据 = held 时 sid ∉ armed ∪ pending）。
- 看守日志 /tmp/t18-watch.log；窗口自 18:36:55 起 30 分钟，到期无 held → 按定案标 BLOCKED 收尾，不延长。

### 8.7 阶段性结论
静态三件套 PASS；S1-S8 逐条 PASS（含 v0.2.0 t12 §7.2 5/5 回归全绿）；neverRetry 9 码（engineer 补 INVALID_API_KEY）与活体一致；hold 实现逐行审 PASS；非 BLOCKER 建议（/release action 校验）已采纳落地（静态 PASS；活体热载后复核 PASS，18:38 bogus→400 INVALID_ACTION）；运行期独立可做项 PASS（超时运行期验证按定案改静态，S4b/S6 覆盖）。captain 侧门禁复核一致：npm test 169 PASS 0 fail、check-pack 0.3.0、双 lib SYNTAX_OK。真实 held 端到端按被动观测协议进行中（看守 30 分钟窗口，18:36:55 起）；无自然失败则该项 BLOCKED、不判 FAIL。

