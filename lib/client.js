window.__ModuleLoader__.load({
  id: "dsh-session-robustness",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");

    const inject = ["slots"];
    const PLUGIN = "dsh-session-robustness";
    const VERSION = "0.4.0";

    const NETWORK_LABELS = [
      ["TIMEOUT", "超时"],
      ["TRANSPORT", "传输 / 断连（含 fetch failed）"],
      ["RATE_LIMIT", "限流 429"],
      ["SERVER", "服务端 5xx"],
      ["EMPTY_RESPONSE", "空响应"],
      ["STREAM_CLOSED", "SSE 断流"],
      ["MALFORMED_RESPONSE", "畸形 SSE"],
      ["STREAM", "流失败"],
      ["stream_read_error", "读流出错（适配器原码）"],
      ["HTTP_408+", "HTTP 408 / 409 / 425 / 429 / 499 / 5xx"]
    ];
    const NEVER_LABELS = [
      ["AUTH", "认证失败"],
      ["QUOTA", "额度耗尽"],
      ["CONTEXT_WINDOW_EXCEEDED", "上下文溢出（交给压缩）"],
      ["ABORTED", "你点了停止"],
      ["MISSING_CREDENTIAL", "缺少密钥"],
      ["NO_ADAPTER", "没有对应模型适配器"]
    ];
    // v0.3.0: Mirror of the host NEVER_RETRY list (lib/index.js). The notice
    // button is disabled for these error-turn codes — waiting cannot fix
    // auth/quota/context/config problems, and the host never holds them either.
    const NEVER_RETRY_CODES = [
      "AUTH", "MISSING_CREDENTIAL", "INVALID_CREDENTIAL", "QUOTA",
      "CONTEXT_WINDOW_EXCEEDED", "NO_ADAPTER", "INVALID_CREDENTIAL_CODE", "INVALID_API_KEY", "ABORTED"
    ];

    function normalizeCode(code) {
      return String(code || "").trim().toUpperCase().replace(/[-\s]+/g, "_");
    }

    function isNeverRetryCode(code) {
      if (!code) return false;
      return NEVER_RETRY_CODES.indexOf(code) !== -1 ||
        NEVER_RETRY_CODES.indexOf(normalizeCode(code)) !== -1;
    }

    // Mirror of the host PROTOCOL_MESSAGE (lib/index.js). A request-shape 422
    // (e.g. tool_use without tool_result) is rebuilt identically on every
    // same-turn retry, so neither 继续上一轮 nor a human release can fix it.
    const PROTOCOL_MESSAGE = /^\s*422(?![0-9])|tool_use ids? were found without|without\s+tool_result|tool_result blocks?\b|each\s+tool_use\b|unexpected\s+tool_use_id|tool_use_id\s+(?:was\s+)?not\s+found|invalid_request_error|messages?\s*[.\[]\s*\d+/i;

    function isProtocolFailure(node) {
      if (!node || typeof node.message !== "string") return false;
      // Mirror of the host unquoteMessage: provider wording quotes identifiers
      // (`tool_use`, `tool_result`); strip quoting chars for contiguous match.
      return PROTOCOL_MESSAGE.test(node.message.replace(/[`"']/g, ""));
    }

    function parseBody(res) {
      return res.text().then((text) => {
        const trimmed = String(text || "").trim();
        if (!trimmed) {
          throw new Error("Host 半边未挂载（空响应 HTTP " + res.status + "）。当前进程是在安装前启动的：重启 dsh web 后本页即可工作。");
        }
        try {
          return JSON.parse(trimmed);
        } catch (err) {
          throw new Error("Host 返回了非 JSON（HTTP " + res.status + "）。若刚安装插件，请重启 dsh web。");
        }
      });
    }

    function callHost(method, args) {
      return fetch("/session-robustness/api/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args || {}),
        credentials: "same-origin"
      }).then((res) => parseBody(res).then((body) => {
        if (!res.ok || (body && body.ok === false)) {
          throw new Error((body && (body.error || body.note)) || ("HTTP " + res.status));
        }
        return body;
      }));
    }

    function insertStyles(css) {
      if (typeof document === "undefined") return () => {};
      const tagId = PLUGIN + "/styles";
      if (document.querySelector('style[data-plugin-css="' + tagId + '"]') !== null) return () => {};
      const tag = document.createElement("style");
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
      return () => { try { if (tag.parentNode) tag.parentNode.removeChild(tag); } catch {} };
    }

    const CSS =
      ".sr-root{display:flex;flex-direction:column;gap:16px;padding:2px 2px 28px;font-size:13px;color:var(--dsw-alias-label-primary);line-height:1.45}" +
      ".sr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}" +
      ".sr-title{display:flex;flex-direction:column;gap:2px}" +
      ".sr-name{font-weight:600;font-size:15px}" +
      ".sr-muted{color:var(--dsw-alias-label-secondary);font-size:12px}" +
      ".sr-hint{font-size:12px;color:var(--dsw-alias-label-secondary)}" +
      ".sr-btn{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer}" +
      ".sr-btn:hover{border-color:var(--dsw-alias-brand-primary)}" +
      ".sr-btn:disabled{opacity:.5;cursor:not-allowed}" +
      ".sr-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-on-brand, #fff)}" +
      ".sr-btn.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}" +
      ".sr-msg{padding:8px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px;white-space:pre-wrap}" +
      ".sr-msg.error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}" +
      ".sr-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px}" +
      ".sr-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}" +
      ".sr-field{display:flex;flex-direction:column;gap:4px}" +
      ".sr-field label{font-size:11px;color:var(--dsw-alias-label-secondary)}" +
      ".sr-field input,.sr-field textarea{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);border-radius:6px;padding:6px 8px;font-size:12px}" +
      ".sr-chip{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:2px 8px;font-size:11px;color:var(--dsw-alias-label-secondary)}" +
      ".sr-chip.ok{color:var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary));border-color:currentColor}" +
      ".sr-chip.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}" +
      ".sr-chip.bad{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}" +
      ".sr-status{display:flex;align-items:center;gap:10px}" +
      ".sr-dot{width:10px;height:10px;border-radius:99px;background:var(--dsw-alias-brand-primary);flex:0 0 auto}" +
      ".sr-dot.warn{background:var(--dsw-alias-state-warn-primary)}" +
      ".sr-dot.off{background:var(--dsw-alias-label-secondary)}" +
      ".sr-status-copy{display:flex;flex-direction:column;gap:2px}" +
      ".sr-status-title{font-weight:600;font-size:14px}" +
      ".sr-steps{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}" +
      ".sr-step{display:grid;grid-template-columns:22px 1fr;gap:8px;align-items:start}" +
      ".sr-n{width:22px;height:22px;border-radius:99px;border:1px solid var(--dsw-alias-border-l1);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--dsw-alias-label-secondary)}" +
      ".sr-live{display:flex;flex-direction:column;gap:8px}" +
      ".sr-live-row{padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:4px}" +
      ".sr-cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}" +
      ".sr-item{display:flex;flex-direction:column;gap:1px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}" +
      ".sr-item:last-child{border-bottom:none}" +
      ".sr-code{font-family:ui-monospace,Consolas,monospace;font-size:10px;color:var(--dsw-alias-label-secondary)}" +
      ".sr-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}" +
      ".sr-dock{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px;color:var(--dsw-alias-label-primary)}" +
      ".sr-retry-wrap{display:inline-flex;align-items:center;gap:6px;margin-left:6px}" +
      ".sr-retry{padding:3px 10px;font-size:12px;white-space:nowrap}" +
      ".sr-retry-err{font-size:11px;color:var(--dsw-alias-state-error-primary);max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".sr-pulse{width:8px;height:8px;border-radius:99px;background:var(--dsw-alias-state-warn-primary)}" +
      "@media (max-width:640px){.sr-cols,.sr-grid{grid-template-columns:1fr}}";

    function formatDelay(ms) {
      if (!Number.isFinite(ms)) return "?";
      if (ms < 1000) return Math.round(ms) + "ms";
      return (ms / 1000).toFixed(1) + "s";
    }

    function remainMs(row) {
      const nextAt = row && Number(row.nextAt);
      if (!Number.isFinite(nextAt) || nextAt <= 0) return Number(row && row.delayMs) || 0;
      return Math.max(0, nextAt - Date.now());
    }

    function statusView(cfg) {
      if (cfg.enabled === false) {
        return { title: "已关闭", detail: "瞬时 API 失败会在官方 5 次之后结束本轮。", dot: "off", chip: "已关闭", chipClass: "bad" };
      }
      if (cfg.paused) {
        return { title: "已暂停", detail: "新的失败不再接管；进行中的退避已中止。点启用可恢复。", dot: "warn", chip: "已暂停", chipClass: "warn" };
      }
      const cap = (cfg.maxRetries || 0) === 0 ? "官方 5 次之后无限重试" : ("官方 5 次之后最多再试 " + cfg.maxRetries + " 次");
      return { title: "运行中", detail: cap + "。父会话和 in-process 子 agent 都会接管。", dot: "", chip: "已启用", chipClass: "ok" };
    }

    function RobustnessSettings() {
      const [data, setData] = react.useState(null);
      const [busy, setBusy] = react.useState("");
      const [msg, setMsg] = react.useState("");
      const [err, setErr] = react.useState("");
      const [form, setForm] = react.useState(null);

      const refresh = react.useCallback(() => {
        return callHost("status", {}).then(
          (r) => {
            setData(r);
            setErr("");
            const c = r.config || {};
            setForm((prev) => prev || {
              extraRetryableCodes: (c.extraRetryableCodes || []).join(", "),
              initialDelayMs: String(c.initialDelayMs ?? 1000),
              maxDelayMs: String(c.maxDelayMs ?? 30000),
              jitterRatio: String(c.jitterRatio ?? 0.2),
              maxRetries: String(c.maxRetries ?? 0),
              retrySuppressContext: c.retrySuppressContext || "lean",
              retryNoticeVisibility: c.retryNoticeVisibility || "full",
              retryNoticeInvisibleProviders: (c.retryNoticeInvisibleProviders || []).join(", "),
              manualApproval: c.manualApproval === true,
              holdTimeoutMs: String(c.holdTimeoutMs ?? 180000),
              maxManualApprovals: String(c.maxManualApprovals ?? 1)
            });
            return r;
          },
          (e) => { setErr("加载失败: " + String(e && e.message || e)); }
        );
      }, []);

      react.useEffect(() => { refresh(); }, [refresh]);
      react.useEffect(() => {
        const id = setInterval(() => { refresh(); }, 1500);
        return () => clearInterval(id);
      }, [refresh]);

      const run = (label, p) => {
        setBusy(label);
        setMsg("");
        setErr("");
        return Promise.resolve(p).then(
          (r) => {
            if (r && r.persisted === true) setMsg((r.note ? String(r.note) + " · " : "") + "已持久化");
            else if (r && r.persisted === false) setMsg("已保存，仅本次会话生效" + (r.persistError ? "（" + String(r.persistError) + "）" : ""));
            else if (r && r.note) setMsg(String(r.note));
            return refresh();
          },
          (e) => setErr(label + " 失败: " + String(e && e.message || e))
        ).finally(() => setBusy(""));
      };

      const cfg = data && data.config ? data.config : {};
      const active = data && Array.isArray(data.active) ? data.active : [];
      const st = statusView(cfg);
      const extras = (cfg.extraRetryableCodes || []).filter(Boolean);

      const elems = [
        react.createElement("div", { key: "head", className: "sr-head" },
          react.createElement("div", { className: "sr-title" },
            react.createElement("span", { className: "sr-name" }, "会话鲁棒性"),
            react.createElement("span", { className: "sr-muted" }, "网络失败不要掐会话 · v" + VERSION)
          )
        )
      ];

      if (err) elems.push(react.createElement("div", { key: "err", className: "sr-msg error" }, err));
      if (msg) elems.push(react.createElement("div", { key: "msg", className: "sr-msg" }, msg));
      if (busy) elems.push(react.createElement("div", { key: "busy", className: "sr-msg" }, busy + " …"));

      elems.push(react.createElement("div", { key: "state", className: "sr-card" },
        react.createElement("div", { className: "sr-status" },
          react.createElement("span", { className: "sr-dot" + (st.dot ? " " + st.dot : "") }),
          react.createElement("div", { className: "sr-status-copy" },
            react.createElement("div", { className: "sr-status-title" }, st.title),
            react.createElement("div", { className: "sr-muted" }, st.detail)
          )
        ),
        react.createElement("div", { className: "sr-row" },
          react.createElement("span", { className: "sr-chip " + st.chipClass }, st.chip),
          react.createElement("span", { className: "sr-chip" }, (cfg.maxRetries || 0) === 0 ? "无次数上限" : ("接管后最多 " + cfg.maxRetries + " 次")),
          react.createElement("span", { className: "sr-chip" }, "退避 " + formatDelay(cfg.initialDelayMs || 1000) + " → " + formatDelay(cfg.maxDelayMs || 30000))
        ),
        react.createElement("div", { className: "sr-row" },
          react.createElement("button", {
            className: "sr-btn" + (cfg.enabled !== false && !cfg.paused ? "" : " primary"),
            disabled: !!busy || (cfg.enabled !== false && !cfg.paused),
            onClick: () => run("启用", callHost("resume", {}))
          }, "启用"),
          react.createElement("button", {
            className: "sr-btn",
            disabled: !!busy || cfg.enabled === false || cfg.paused,
            onClick: () => run("暂停", callHost("pause", {}))
          }, "暂停接管"),
          react.createElement("button", {
            className: "sr-btn danger",
            disabled: !!busy || cfg.enabled === false,
            onClick: () => run("关闭", callHost("update", { enabled: false }))
          }, "关闭")
        )
      ));

      elems.push(react.createElement("div", { key: "how", className: "sr-card" },
        react.createElement("div", { className: "sr-name" }, "聊天里你会看到什么"),
        react.createElement("ol", { className: "sr-steps" },
          react.createElement("li", { className: "sr-step" },
            react.createElement("span", { className: "sr-n" }, "1"),
            react.createElement("div", null,
              react.createElement("div", null, "官方先重试，最多 5 次"),
              react.createElement("div", { className: "sr-hint" }, "文案是「已重试模型请求 (n/5)」。这时还没轮到本插件。")
            )
          ),
          react.createElement("li", { className: "sr-step" },
            react.createElement("span", { className: "sr-n" }, "2"),
            react.createElement("div", null,
              react.createElement("div", null, "5/5 之后本插件接管，同一条请求继续重"),
              react.createElement("div", { className: "sr-hint" }, "composer 上方会出现「API 瞬时失败，第 N 次重试」。官方计数不再涨。")
            )
          ),
          react.createElement("li", { className: "sr-step" },
            react.createElement("span", { className: "sr-n" }, "3"),
            react.createElement("div", null,
              react.createElement("div", null, "成功、你点停止、或在这里暂停，才会结束"),
              react.createElement("div", { className: "sr-hint" }, "认证失败、额度耗尽、上下文溢出不会重试，避免空转烧钱。")
            )
          )
        )
      ));

      if (active.length > 0) {
        elems.push(react.createElement("div", { key: "live", className: "sr-card" },
          react.createElement("div", { className: "sr-row" },
            react.createElement("span", { className: "sr-name" }, "正在接管"),
            react.createElement("span", { className: "sr-chip warn" }, active.length + " 条")
          ),
          react.createElement("div", { className: "sr-live" },
            active.map((row) => react.createElement("div", { key: String(row.sessionId) + ":" + row.turn + ":" + row.step, className: "sr-live-row" },
              react.createElement("div", { className: "sr-row" },
                react.createElement("span", { className: "sr-chip warn" }, "第 " + row.attempt + " 次"),
                react.createElement("span", { className: "sr-chip" }, row.provider || "?"),
                react.createElement("span", { className: "sr-chip" }, row.code || ""),
                react.createElement("span", { className: "sr-muted" }, "还需 " + formatDelay(remainMs(row)))
              ),
              row.message ? react.createElement("div", { className: "sr-muted" }, String(row.message).slice(0, 220)) : null,
              row.codexDrop && row.codexDrop.dropped ? react.createElement("div", { className: "sr-muted" }, "已丢弃 Codex WebSocket 续写，下次全量请求") : null
            ))
          )
        ));
      }

      elems.push(react.createElement("div", { key: "cover", className: "sr-card" },
        react.createElement("div", { className: "sr-name" }, "覆盖范围"),
        react.createElement("div", { className: "sr-cols" },
          react.createElement("div", null,
            react.createElement("div", { className: "sr-muted" }, "会无限重试（网络失败）"),
            NETWORK_LABELS.map((pair) => react.createElement("div", { key: pair[0], className: "sr-item" },
              react.createElement("span", null, pair[1]),
              react.createElement("span", { className: "sr-code" }, pair[0])
            )),
            react.createElement("div", { className: "sr-item" },
              react.createElement("span", null, "Codex overloaded / Upstream request failed 等兜底文案"),
              react.createElement("span", { className: "sr-code" }, "PI_AI_ERROR / UNKNOWN + 瞬时文案")
            ),
            react.createElement("div", { className: "sr-item" },
              react.createElement("span", null, "openai-codex 失败后丢掉 WebSocket 续写，下一轮全量请求"),
              react.createElement("span", { className: "sr-code" }, "previous_response_id")
            )
          ),
          react.createElement("div", null,
            react.createElement("div", { className: "sr-muted" }, "不会重试"),
            NEVER_LABELS.map((pair) => react.createElement("div", { key: pair[0], className: "sr-item" },
              react.createElement("span", null, pair[1]),
              react.createElement("span", { className: "sr-code" }, pair[0])
            )),
            react.createElement("div", { className: "sr-item" },
              react.createElement("span", null, "坏请求 / 内容过滤"),
              react.createElement("span", { className: "sr-code" }, "INVALID_REQUEST / HTTP_400 / CONTENT_FILTER")
            )
          )
        )
      ));

      if (form) {
        elems.push(react.createElement("div", { key: "form", className: "sr-card" },
          react.createElement("div", { className: "sr-name" }, "接管后的退避"),
          react.createElement("div", { className: "sr-hint" }, "这是官方 5 次之后的参数。次数上限 0 = 一直重到成功或你取消。"),
          react.createElement("div", { className: "sr-grid" },
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "初始延迟（毫秒）"),
              react.createElement("input", { value: form.initialDelayMs, onChange: (e) => setForm(Object.assign({}, form, { initialDelayMs: e.target.value })) }),
              react.createElement("span", { className: "sr-hint" }, "第一次接管等待多久")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "最大延迟（毫秒）"),
              react.createElement("input", { value: form.maxDelayMs, onChange: (e) => setForm(Object.assign({}, form, { maxDelayMs: e.target.value })) }),
              react.createElement("span", { className: "sr-hint" }, "指数退避的上限，默认 30s")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "抖动 0–1"),
              react.createElement("input", { value: form.jitterRatio, onChange: (e) => setForm(Object.assign({}, form, { jitterRatio: e.target.value })) }),
              react.createElement("span", { className: "sr-hint" }, "避免多会话同时打爆网关")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "次数上限（0 = 无限）"),
              react.createElement("input", { value: form.maxRetries, onChange: (e) => setForm(Object.assign({}, form, { maxRetries: e.target.value })) }),
              react.createElement("span", { className: "sr-hint" }, "只限制本插件，不含官方那 5 次")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "重试按钮：上下文抑制"),
              react.createElement("select", {
                value: form.retrySuppressContext,
                onChange: (e) => setForm(Object.assign({}, form, { retrySuppressContext: e.target.value }))
              },
                react.createElement("option", { value: "off" }, "off · 保留全部启动上下文（不滤）"),
                react.createElement("option", { value: "lean" }, "lean · 去掉启动上下文（默认）"),
                react.createElement("option", { value: "full" }, "full · 再去掉运行时快照并整轮抑制")
              ),
              react.createElement("span", { className: "sr-hint" }, "继续上一轮时是否滤掉无关启动上下文（重试仅投递一次性提示，不重发你的消息）；agent-instructions 永不过滤")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "继续提示词可见性"),
              react.createElement("select", {
                value: form.retryNoticeVisibility,
                onChange: (e) => setForm(Object.assign({}, form, { retryNoticeVisibility: e.target.value }))
              },
                react.createElement("option", { value: "full" }, "full · 完整继续指令（默认）"),
                react.createElement("option", { value: "minimal" }, "minimal · 一行短提示"),
                react.createElement("option", { value: "invisible" }, "invisible · 不进模型上下文（仅白名单 provider）")
              ),
              react.createElement("span", { className: "sr-hint" }, "「继续上一轮」投递的一次性提示以何种形态进入模型上下文。invisible 把提示行内容置空（UI 灰条与标签仍在），仅对下方白名单内的 provider 生效——空 user 行只有 DeepSeek Messages 序列化会整行丢弃，OpenAI / Anthropic 网关会拒绝空 content；不在白名单或取不到 provider 时自动降为 minimal。注意：invisible 置空的行会留在会话记录里，之后切换到非白名单 provider 会导致后续请求被拒，请先清空白名单再切模型。")
            ),
            react.createElement("div", { className: "sr-field" },
              react.createElement("label", null, "invisible 白名单 provider（逗号分隔）"),
              react.createElement("input", {
                value: form.retryNoticeInvisibleProviders,
                placeholder: "默认为空 = invisible 从不生效。例如 deepseek-official",
                onChange: (e) => setForm(Object.assign({}, form, { retryNoticeInvisibleProviders: e.target.value }))
              })
            )
          ),
          react.createElement("div", { className: "sr-field" },
            react.createElement("label", null, "人工放行（同轮重试）"),
            react.createElement("select", {
              value: form.manualApproval ? "on" : "off",
              onChange: (e) => setForm(Object.assign({}, form, { manualApproval: e.target.value === "on" }))
            },
              react.createElement("option", { value: "off" }, "off · 默认：自动退避用尽后本轮结束（同 v0.2.0）"),
              react.createElement("option", { value: "on" }, "on · 自动退避用尽后挂起，等你在聊天里放行（重试 / 取消）")
            ),
            react.createElement("span", { className: "sr-hint" }, "只对自动路径放弃的失败生效；认证 / 额度 / 上下文溢出（NEVER_RETRY）永不挂起。放行 = 同轮重试，不重发你的消息。" )
          ),
          react.createElement("div", { className: "sr-field" },
            react.createElement("label", null, "挂起超时（毫秒，0 = 不限时）"),
            react.createElement("input", { value: form.holdTimeoutMs, onChange: (e) => setForm(Object.assign({}, form, { holdTimeoutMs: e.target.value })) }),
            react.createElement("span", { className: "sr-hint" }, "默认 180000（3 分钟）。超时按取消处理，本轮结束。")
          ),
          react.createElement("div", { className: "sr-field" },
            react.createElement("label", null, "每轮最多放行几次"),
            react.createElement("input", { value: form.maxManualApprovals, onChange: (e) => setForm(Object.assign({}, form, { maxManualApprovals: e.target.value })) }),
            react.createElement("span", { className: "sr-hint" }, "默认 1。0 = 永不挂起。放行超出后不再挂起，本轮结束。")
          ),
          react.createElement("div", { className: "sr-field" },
            react.createElement("label", null, "额外可重试 code（逗号分隔）"),
            react.createElement("input", {
              value: form.extraRetryableCodes,
              placeholder: "一般不用填。AUTH / QUOTA 仍会被拒绝",
              onChange: (e) => setForm(Object.assign({}, form, { extraRetryableCodes: e.target.value }))
            })
          ),
          extras.length ? react.createElement("div", { className: "sr-row" }, extras.map((c) => react.createElement("span", { key: c, className: "sr-chip" }, c))) : null,
          react.createElement("div", { className: "sr-row" },
            react.createElement("button", {
              className: "sr-btn primary",
              disabled: !!busy,
              onClick: () => run("保存", callHost("update", {
                extraRetryableCodes: form.extraRetryableCodes.split(/[,\s]+/).filter(Boolean),
                initialDelayMs: Number(form.initialDelayMs),
                maxDelayMs: Number(form.maxDelayMs),
                jitterRatio: Number(form.jitterRatio),
                maxRetries: Number(form.maxRetries),
                retrySuppressContext: form.retrySuppressContext,
                retryNoticeVisibility: form.retryNoticeVisibility,
                retryNoticeInvisibleProviders: form.retryNoticeInvisibleProviders.split(/[,\s]+/).filter(Boolean),
                manualApproval: form.manualApproval === true,
                holdTimeoutMs: Number(form.holdTimeoutMs),
                maxManualApprovals: Number(form.maxManualApprovals)
              }))
            }, "保存")
          )
        ));
      }

      return react.createElement("div", { className: "sr-root" }, elems);
    }

    function RetryDock(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : "";
      const [row, setRow] = react.useState(null);
      const [held, setHeld] = react.useState(null);
      react.useEffect(() => {
        let cancelled = false;
        const tick = () => {
          callHost("status", {}).then(
            (r) => {
              if (cancelled) return;
              const list = r && Array.isArray(r.active) ? r.active : [];
              const heldList = r && Array.isArray(r.heldSessions) ? r.heldSessions : [];
              const hit = sessionId ? list.find((x) => x.sessionId === sessionId) : list[0];
              const heldHit = sessionId ? heldList.find((x) => x.sessionId === sessionId) : heldList[0];
              setRow(hit || null);
              setHeld(heldHit || null);
            },
            () => { if (!cancelled) { setRow(null); setHeld(null); } }
          );
        };
        tick();
        const id = setInterval(tick, 1500);
        return () => { cancelled = true; clearInterval(id); };
      }, [sessionId]);
      // v0.3.0 held bar (人工放行): the auto path gave up and the turn is
      // suspended — the user chooses 重试 (same-turn continue) or 取消 (let the
      // turn end through its error path). The bar is a pure projection of the
      // /status heldSessions poll: a release settles elsewhere and the next
      // tick just clears it. Never an injected notice.
      if (held) {
        const remaining = held.deadlineAt ? Math.max(0, held.deadlineAt - Date.now()) : null;
        const cap = held.maxManualApprovals || 1;
        const count = held.releasesSoFar || 0;
        const act = (action) =>
          callHost("release", { sessionId, action })
            .catch((err) => {
              // held 态无在飞请求，release settle 即结束；若 409 NOT_HELD
              // （hold 已在他处结算），补调一次 /stop 兜底，确保回合真结束。
              if (action !== "cancel") throw err;
              return callHost("stop", { sessionId });
            })
            .then(() => {}, () => {});
        return react.createElement("div", { className: "sr-dock held" },
          react.createElement("span", { className: "sr-pulse" }),
          react.createElement("span", null, "等待人工放行（已放行 " + count + "/" + cap + "） · " + (remaining == null ? "不限时" : "剩余 " + formatDelay(remaining)) + " · " + (held.code || "") + (held.httpStatus ? "/" + held.httpStatus : "")),
          react.createElement("span", { className: "sr-muted" }, held.messagePreview || ""),
          react.createElement("button", { className: "sr-btn", onClick: () => act("retry") }, "重试"),
          react.createElement("button", { className: "sr-btn danger", onClick: () => act("cancel") }, "取消")
        );
      }
      if (!row) return null;
      return react.createElement("div", { className: "sr-dock" },
        react.createElement("span", { className: "sr-pulse" }),
        react.createElement("span", null, "官方 5 次已用完，正在接管第 " + row.attempt + " 次"),
        react.createElement("span", { className: "sr-muted" }, (row.code || "") + " · 还需 " + formatDelay(remainMs(row))),
        react.createElement("button", {
          className: "sr-btn danger",
          title: "停止自动重试并结束本轮（不会重发你的消息）",
          onClick: () => {
            // 停止本轮 = 先 /pause（停掉我们的退避等待）再 /stop（真中断在飞
            // 请求，agent.cancel）。两步串行：前一步失败也继续下一步。
            callHost("pause", {}).catch(() => {})
              .then(() => callHost("stop", { sessionId }))
              .then(() => setRow(null), () => setRow(null));
          }
        }, "停止本轮")
      );
    }

    // One-shot RESUME of the last failed turn: wake the agent with a notice —
    // the user's original text is never re-sent, the next turn continues from
    // the message end. Shown only when the session is idle AND the most recent
    // durable node is a turn-error (or promptError is set) AND a previous user
    // node exists. Host side: POST /session-robustness/api/retry { sessionId }
    // — code + summary prefix always come from the session log; attachments
    // and startup context are never replayed.
    function RetryButton(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : "";
      const useSession = props && props.useSession;
      const useChat = props && props.useChat;
      const [sending, setSending] = react.useState(false);
      const [retryErr, setRetryErr] = react.useState("");
      const running = typeof useSession === "function" ? useSession((s) => !!s.running) : true;
      const promptError = typeof useSession === "function" ? useSession((s) => !!s.promptError) : false;
      let chatSnapshot = null;
      if (typeof useChat === "function") {
        try {
          chatSnapshot = useChat((s) => s) || null;
        } catch { chatSnapshot = null; }
      }
      // dsh <= 0.3 exposed legacy.nodes (ordered ConversationNode data).
      // dsh >= 0.4.0-rc.1 removed legacy: snapshot.order lists visible keys
      // and snapshot.nodes.get(key) returns the ChatNode (data in .data).
      const list = [];
      if (chatSnapshot && chatSnapshot.legacy && Array.isArray(chatSnapshot.legacy.nodes)) {
        for (const node of chatSnapshot.legacy.nodes) list.push(node);
      } else if (chatSnapshot && chatSnapshot.nodes && Array.isArray(chatSnapshot.order)
        && typeof chatSnapshot.nodes.get === "function") {
        for (const key of chatSnapshot.order) {
          const node = chatSnapshot.nodes.get(key);
          if (node) list.push(node);
        }
      }
      const hasUser = list.some((n) => n && (n.kind === "user" || n.kind === "steering"));
      let tail = null;
      for (let i = list.length - 1; i >= 0; i--) {
        const node = list[i];
        if (!node) continue;
        if (node.kind === "turn-tail") continue;
        tail = node;
        break;
      }
      const tailError = !!tail && tail.kind === "turn-error";
      const tailInfo = tailError && tail.data && tail.data.kind === "turn-error" ? tail.data : tail;
      // v0.3.0 裁定 3: NEVER_RETRY failure turns (AUTH / QUOTA / context /
      // config problems) can never be fixed by waiting — the button is shown
      // disabled with a fixed message; the host never holds these codes either.
      // v0.3.2: request-shape 422 failures (message mirror, e.g. tool_use
      // without tool_result) take the same disabled path — the same-turn retry
      // rebuilds the identical rejected request.
      const neverRetry = tailError && typeof tailInfo.code === "string" && isNeverRetryCode(tailInfo.code);
      const protocolFail = tailError && !neverRetry && isProtocolFailure(tailInfo);
      if (running || !hasUser || (!tailError && !promptError)) return null;

      const fire = () => {
        if (sending) return;
        setSending(true);
        setRetryErr("");
        callHost("retry", { sessionId }).then(
          () => setSending(false),
          (e) => { setSending(false); setRetryErr(String(e && e.message || e)); }
        );
      };
      const disabledLabel = "请求被服务端拒绝，重试无法解决";
      return react.createElement("div", { className: "sr-retry-wrap" },
        react.createElement("button", {
          className: "sr-btn sr-retry",
          disabled: sending || neverRetry || protocolFail,
          title: neverRetry ? "配置或模板问题，重试无法解决"
            : protocolFail ? "请求体结构被服务端拒绝（422），同轮重试会重放同一请求"
            : "不重复发送你的消息，从中断处继续；附件与启动上下文不会重放",
          onClick: fire
        }, neverRetry ? "配置或模板问题，重试无法解决" : protocolFail ? disabledLabel : (sending ? "继续中…" : "继续上一轮")),
        retryErr ? react.createElement("span", { className: "sr-retry-err" }, retryErr) : null
      );
    }

    function apply(ctx) {
      const slots = ctx.get("slots");
      if (slots === undefined) return;
      const disposeStyles = insertStyles(CSS);
      ctx.effect(() => disposeStyles);
      slots.inject("settings.section", () => slots.register(
        { name: "settings.section", id: "session-robustness", order: 13, label: () => "会话鲁棒性" },
        RobustnessSettings
      ));
      slots.inject("conversation.input.dock", () => slots.register(
        { name: "conversation.input.dock", id: "session-robustness", order: 5, label: () => "会话鲁棒性" },
        RetryDock
      ));
      slots.inject("conversation.input.right", () => slots.register(
        { name: "conversation.input.right", id: "session-retry", order: 20, label: () => "继续上一轮" },
        RetryButton
      ));
    }

    module.exports = { inject, apply, PLUGIN, VERSION };
    return module.exports;
  }
});
