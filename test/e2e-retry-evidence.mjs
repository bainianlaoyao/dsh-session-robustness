#!/usr/bin/env node
// e2e-retry-evidence.mjs — repo-internal E2E evidence collector for the retry button (dsh-session-robustness).
// Reads the durable session store + drives the retry API, producing evidence for gate E2E-1..5 (docs/qa-retry-checklist.md)
// on a REAL error-ending turn. v0.2.0 notice semantics: resume wakes via a single session-robustness-retry notice
// (source.kind!=='user', form==='notice'); the user ORIGINAL text is NEVER re-sent.
//
// PASS/FAIL basis (captain t9 修正): ONLY the replay turn's START-WINDOW injection composition [turn/start →
// first step/start) and the notice shape. The replay turn's FINAL success/failure is informational only —
// gateway 422 may recur; that must NOT fail the verdict.
//
// Usage:
//   node test/e2e-retry-evidence.mjs <sessionId> [--api http://127.0.0.1:3080] [--dry-run|--observe]
//
// --dry-run: analyse the target failed turn only; NEVER POSTs /retry (safe on any session, host untouched).
// --observe: user-click evidence mode — NEVER POSTs /retry; snapshots /status right after the click, then
//            polls the store for the replay turn and judges the v0.2.0 start-window gates + lock release.
//            POST 时机一律按用户/队长指令，本脚本任何模式都不主动写 host。
// --ref-turn N: 显式指定参照失败轮（重放轮=其后首个新轮）。重放轮自身再 422 收尾时，默认「最后 error 轮」
//            启发式会指向重放轮本身（找后续新轮→超时），必须用 --ref-turn 锁定原失败轮（如用户的 #6）。
//
// Exit codes:
//   0 = full success-path evidence produced (resume turn start-window judged, lock released, no user-text reappearance)
//   1 = FAIL (store unreadable / retry not 200 / no new turn / start-window malformed / lean gate / lock stuck / user-text reappearance)
//   2 = NO_FAILED_TURN (no error-ending turn — expected on healthy sessions; proves the script distinguishes
//       aborted/timeout from error, and does NOT touch the host in this case)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const USAGE = "usage: node test/e2e-retry-evidence.mjs <sessionId> [--api http://127.0.0.1:3080] [--dry-run|--observe] [--ref-turn N]";
const SESSION_ID = (process.argv[2] || "").trim();
const API = (() => {
  const i = process.argv.indexOf("--api");
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1].replace(/\/$/, "") : "http://127.0.0.1:3080";
})();
const DRY_RUN = process.argv.includes("--dry-run");
const OBSERVE = process.argv.includes("--observe"); // 用户自点取证模式：只观察、绝不 POST /retry
const HOME_DSH = process.env.DSH_HOME || "/home/ict/.dsh";
const ZSTD_FALLBACK = "/home/ict/下载/miniconda3/bin/zstd";
const INJECTION_KINDS = ["runtime-context", "time-context", "skill-catalog", "agent-instructions"];
const COUNT_KINDS = [...INJECTION_KINDS, "user", "session-robustness-retry"];
const TEXT_HEAD = 120;
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_MS = 90000;
const RELEASE_POLL_MS = 60000;   // 消费即释放（t11）等待窗口
const END_WAIT_MS = 120000;      // 释放窗耗尽后，等轮次收尾的附加窗口

if (!SESSION_ID) { console.error(USAGE); process.exit(1); }

function fail(msg, extra) {
  console.log("[FAIL] " + msg);
  if (extra) console.log(extra);
  process.exit(1);
}

function zstdBin() {
  try { execFileSync("zstd", ["--version"], { stdio: "ignore" }); return "zstd"; } catch {}
  if (existsSync(ZSTD_FALLBACK)) return ZSTD_FALLBACK;
  return null;
}

function locateLog() {
  const base = join(HOME_DSH, "sessions");
  if (!existsSync(base)) return { log: null, ws: null };
  for (const ws of readdirSync(base)) {
    const dir = join(base, ws, SESSION_ID);
    const f = join(dir, "session.v4.jsonl.zstd");
    if (existsSync(f)) return { log: f, ws };
  }
  return { log: null, ws: null };
}

function readRaw(logFile) {
  const z = zstdBin();
  if (!z) throw new Error("zstd not found (PATH and " + ZSTD_FALLBACK + " both unavailable)");
  return execFileSync(z, ["-dc", logFile], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
}

function readEvents(logFile) {
  const raw = readRaw(logFile);
  const lines = raw.split("\n");
  const events = [];
  const lastRaw = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    lastRaw.push(line);
    if (lastRaw.length > 5) lastRaw.shift();
    try { events.push(JSON.parse(line)); } catch { /* tolerate bad lines */ }
  }
  return { events, lastRaw };
}

function reasonKindOf(e) {
  const d = e && e.data;
  let reason = (d && d.reason !== undefined) ? d.reason : (e && e.reason !== undefined ? e.reason : null);
  if (typeof reason === "string") reason = { kind: reason };
  return reason && typeof reason === "object" ? (reason.kind || null) : null;
}

function textOf(d) {
  const content = (d && d.content) || (d && d.message && d.message.content) || null;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === "text").map((b) => b.text || "").join(" ").replace(/\s+/g, " ").trim();
  }
  const t = (d && d.text) || (d && d.message && d.message.text);
  return typeof t === "string" ? t.replace(/\s+/g, " ").trim() : "";
}

function parseTurns(events) {
  const turns = [];
  let cur = null;
  let ordinal = 0;
  const endReasonHist = {};
  for (const e of events) {
    if (!e || typeof e.type !== "string") continue;
    if (e.type === "turn/start") {
      if (cur) { cur.open = true; turns.push(cur); }
      ordinal += 1;
      cur = {
        no: ordinal,
        dataTurn: (e.data && typeof e.data.turn === "number") ? e.data.turn : null,
        startSeq: e.seq, startTime: e.time,
        endSeq: null, endTime: null,
        reasonKind: null, open: false,
        rows: [],
      };
    } else if (e.type === "turn/end") {
      const rk = reasonKindOf(e);
      if (rk) endReasonHist[rk] = (endReasonHist[rk] || 0) + 1;
      if (cur && !cur.endSeq) {
        cur.endSeq = e.seq; cur.endTime = e.time; cur.reasonKind = rk; cur.open = false;
        turns.push(cur);
        cur = null;
      }
    } else if (e.type === "user/message" || e.type === "message") {
      if (!cur) continue;
      const d = (e.data || {});
      const src = (d.source && typeof d.source === "object" ? d.source : null) || (d.message && d.message.source && typeof d.message.source === "object" ? d.message.source : null) || {};
      cur.rows.push({ seq: e.seq, kind: src.kind || "?", form: src.form || null, text: textOf(d) });
    }
  }
  if (cur) { cur.open = true; turns.push(cur); }
  for (const t of turns) {
    t.kinds = {};
    for (const k of COUNT_KINDS) t.kinds[k] = t.rows.filter((r) => r.kind === k).length;
    t.firstRow = t.rows.length ? { kind: t.rows[0].kind, form: t.rows[0].form, seq: t.rows[0].seq, textHead: t.rows[0].text.slice(0, TEXT_HEAD) } : null;
    const firstUser = t.rows.find((r) => r.kind === "user");
    t.firstUserText = firstUser ? firstUser.text : null;
    t.firstUserHead = firstUser ? (firstUser.text.slice(0, TEXT_HEAD) || "[empty text]") : null;
  }
  return { turns, endReasonHist };
}

function armedIds(body) {
  const raw = body && body.retry && body.retry.armedSessions;
  if (Array.isArray(raw)) return raw.map((x) => (typeof x === "string" ? x : (x && x.sessionId) || null)).filter(Boolean);
  if (raw && typeof raw === "object") return Object.keys(raw);
  return [];
}

function pendingIds(body) {
  const raw = body && body.retry && body.retry.pendingSessions;
  if (Array.isArray(raw)) return raw.map((x) => (typeof x === "string" ? x : (x && x.sessionId) || null)).filter(Boolean);
  if (raw && typeof raw === "object") return Object.keys(raw);
  return [];
}

async function getStatus() {
  try {
    const r = await fetch(API + "/session-robustness/api/status", { method: "GET" });
    let body = null;
    try { body = await r.json(); } catch {}
    return { http: r.status, body };
  } catch (e) {
    return { http: 0, body: null, error: String((e && e.message) || e) };
  }
}

function summarize(t) {
  return {
    no: t.no,
    dataTurn: t.dataTurn,
    window: [t.startSeq, t.endSeq || "open"],
    open: !!t.open,
    reasonKind: t.reasonKind,
    counts: t.kinds,
    firstRow: t.firstRow,
    firstUserHead: t.firstUserHead,
  };
}

async function wait(ms) { return new Promise((res) => setTimeout(res, ms)); }

async function main() {
  const report = { session: SESSION_ID, api: API, dryRun: DRY_RUN, observe: OBSERVE, ts: new Date().toISOString() };
  let SNAP = null;   // observe：点击后 /status retry 快照（照实记录，可能已 consumed 为空）

  const status0 = await getStatus();
  report.status = status0.http
    ? { http: status0.http, version: status0.body && status0.body.version, config: status0.body && status0.body.config, configSource: status0.body && status0.body.configSource, retry: status0.body && status0.body.retry }
    : { http: 0, error: status0.error };

  const { log, ws } = locateLog();
  report.logFile = log || "NOT_FOUND";
  report.workspace = ws || null;
  if (!log) fail("durable store not found for session " + SESSION_ID + " under " + join(HOME_DSH, "sessions"));

  const { events, lastRaw } = readEvents(log);
  const { turns, endReasonHist } = parseTurns(events);

  const errorTurnIdxs = turns.map((t, i) => (t.reasonKind === "error" ? i : -1)).filter((i) => i >= 0);
  const lastErrIdx = errorTurnIdxs.length ? errorTurnIdxs[errorTurnIdxs.length - 1] : -1;
  let refIdx = lastErrIdx;
  const refOpt = process.argv.indexOf("--ref-turn");
  if (refOpt >= 0) {
    const want = Number(process.argv[refOpt + 1]);
    refIdx = turns.findIndex((t) => t.no === want);
    if (refIdx < 0) fail("--ref-turn " + want + " 不存在（日志内 turn 号范围 #1..#" + turns.length + "）");
    console.log("参照失败轮     : 由 --ref-turn 显式指定为 #" + want + "（忽略「最后 error 轮」启发式；本轮 reason=" + (turns[refIdx] ? turns[refIdx].reasonKind : "?") + "）");
  }

  console.log("== E2E retry evidence collector (v0.2.0 notice semantics) ==");
  console.log("session        : " + SESSION_ID);
  console.log("workspace slug : " + ws);
  console.log("log file       : " + log);
  console.log("log events     : " + events.length);
  console.log("mode           : " + (DRY_RUN ? "dry-run（只读，绝不 POST /retry）" : "live"));
  console.log("turn/end reason kinds seen: " + JSON.stringify(endReasonHist));
  console.log("last turn      : #" + (turns.length ? turns[turns.length - 1].no : "-") + " [" + (turns.length ? turns[turns.length - 1].startSeq : "-") + ".." + (turns.length ? (turns[turns.length - 1].endSeq || "open") : "-") + "] open=" + (turns.length ? !!turns[turns.length - 1].open : "-") + " reason=" + (turns.length ? turns[turns.length - 1].reasonKind : "-"));

  if (refIdx < 0) {
    console.log("");
    console.log("NO_FAILED_TURN: 该会话没有任何 reason.kind==='error' 收尾的 turn（aborted/timeout/正常结束都不算）。");
    console.log("未触发 retry POST，host 零改动。需待真实失败发生时重跑；exit code = 2（预期分支，非失败）。");
    console.log(JSON.stringify({ session: SESSION_ID, workspace: ws, logFile: log, logEvents: events.length, endReasonHist, lastTurn: turns.length ? summarize(turns[turns.length - 1]) : null, status: report.status }, null, 2));
    process.exit(2);
  }

  const lastErr = turns[refIdx];
  console.log("");
  console.log("== 目标（参照失败轮，重放轮=其后首个新轮） ==");
  console.log("turn 号        : #" + lastErr.no + (lastErr.dataTurn !== null ? "  (data.turn=" + lastErr.dataTurn + ")" : ""));
  console.log("窗口           : [" + lastErr.startSeq + ".." + (lastErr.endSeq || "open") + "]");
  console.log("起始 user 行   : " + (lastErr.firstUserHead ? JSON.stringify(lastErr.firstUserHead) : "[无 user 行]"));
  console.log("起始 user 全文 : " + (lastErr.firstUserText ? JSON.stringify(lastErr.firstUserText.slice(0, 240)) : "null"));
  console.log("注入行计数     : " + JSON.stringify(lastErr.kinds));

  if (lastErr.firstUserText) {
    const ut = lastErr.firstUserText;
    const needle40 = ut.slice(0, 40);
    let userReap = 0, rawSubstr = 0;
    const afterStart = lastErr.endSeq || lastErr.startSeq;
    for (const t of turns) {
      if (t.startSeq <= afterStart) continue;
      for (const r of t.rows) {
        if (r.text === ut && r.kind === "user") userReap++;
        if (needle40.length >= 10 && r.text.includes(needle40)) rawSubstr++;
      }
    }
    console.log("");
    console.log("== 用户原文二次出现预扫（失败 turn 之后） ==");
    console.log("user-kind 行完全重发  : " + userReap + "  （v0.2.0 判据：必须 0）");
    console.log("任意行包含前40字      : " + rawSubstr + "  （诊断用；notice 摘要前缀 ≤80 字属设计内，非 user 行不算违例）");
  }

  if (DRY_RUN) {
    console.log("");
    console.log("[dry-run] 目标分析完毕。未 POST /retry，host 零改动。");
    console.log(JSON.stringify({ session: SESSION_ID, workspace: ws, target: summarize(lastErr), status: report.status }, null, 2));
    process.exit(0);
  }

  console.log("");
  if (OBSERVE) {
    console.log("== observe 模式（用户自点取证，绝不 POST /retry）==");
    const snap = await getStatus();
    SNAP = (snap.body && snap.body.retry) || null;
    console.log("点击后 /status 时刻快照: HTTP " + snap.http + " version=" + (snap.body && snap.body.version) + " armedSessions=" + JSON.stringify(armedIds(snap.body)) + " pendingSessions=" + JSON.stringify(pendingIds(snap.body)) + " lastError=" + JSON.stringify(snap.body && snap.body.retry && snap.body.retry.lastError));
  } else {
  console.log("== POST " + API + "/session-robustness/api/retry ==");
  let r;
  try {
    r = await fetch(API + "/session-robustness/api/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: SESSION_ID }),
    });
  } catch (e) {
    fail("retry POST failed: " + String((e && e.message) || e));
  }
  let body = null;
  try { body = await r.json(); } catch {}
  console.log("HTTP " + r.status + "  " + JSON.stringify(body));
  if (r.status !== 200) {
    console.log("status 快照: " + JSON.stringify({ version: report.status.version, armedSessions: report.status.retry && report.status.retry.armedSessions, pendingSessions: report.status.retry && report.status.retry.pendingSessions, lastError: report.status.retry && report.status.retry.lastError }));
    fail("retry 未返回 200（期望的拒绝码：MISSING_SESSION_ID/NO_AGENT/BUSY/NO_FAILED_TURN/NOT_LAST_TURN/RETRY_INFLIGHT/FOLLOWUP_FAILED）");
  }
  }

  console.log("");
  console.log("== 轮询新 turn（每 2s，最多 " + (POLL_MAX_MS / 1000) + "s） ==");
  let newTurn = null;
  let evs2 = [];
  const deadline = Date.now() + POLL_MAX_MS;
  while (Date.now() < deadline) {
    await wait(POLL_INTERVAL_MS);
    const { events: ev2 } = readEvents(log);
    evs2 = ev2;
    const { turns: turns2 } = parseTurns(ev2);
    const maxTurn = turns2.length ? turns2[turns2.length - 1].no : 0;
    if (maxTurn > lastErr.no) {
      newTurn = turns2.find((t) => t.no === maxTurn) || turns2[turns2.length - 1];
      break;
    }
  }
  if (!newTurn) {
    console.log("90s 内未出现 turn 号 > #" + lastErr.no + " 的新 turn");
    console.log("最后 5 个事件原文:");
    console.log(lastRaw.join("\n"));
    fail("没有新 turn");
  }

  // ---- 起始窗口构成（PASS/FAIL 唯一依据） ----
  // durable 事件序：turn/start → (agent/inbox/spliced) → step/start(#1) → [该 step 的注入行+消息] → assistant/* → …
  // 实测注入行写在首个 step/start 之后（turn #7: step/start 1399 → notice 1400；turn #6 旧语义: step/start 1391 → user 1392）。
  // 因此「起始窗口」的操作定义=首个 step 的注入行集合（captain 语义：重放轮最先注入的那批行）：
  //   winStart = 首个 step/start（无则 turn/start）
  //   winEnd   = 第二个 step/start，否则首个 assistant/*（该 step 的首个模型输出），否则 turn/end
  const winStart = (() => {
    for (const e of evs2) { if (e && e.seq >= newTurn.startSeq && e.type === "step/start") return e.seq; }
    return newTurn.startSeq;
  })();
  const winEnd = (() => {
    let secondStep = null, asst = null;
    for (const e of evs2) {
      if (!e || e.seq < newTurn.startSeq) continue;
      if (e.type === "step/start") { if (secondStep === null && e.seq > winStart) secondStep = e.seq; continue; }
      if ((e.type === "assistant/message" || e.type === "assistant/attempt") && asst === null) asst = e.seq;
    }
    return secondStep || asst || newTurn.endSeq || Number.MAX_SAFE_INTEGER;
  })();
  const winRows = newTurn.rows.filter((r) => r.seq >= winStart && r.seq < winEnd);
  const win = {
    first: winRows[0] ? { kind: winRows[0].kind, form: winRows[0].form, seq: winRows[0].seq } : null,
    notice: winRows.filter((r) => r.kind === "session-robustness-retry").length,
    user: winRows.filter((r) => r.kind === "user").length,
    time: winRows.filter((r) => r.kind === "time-context").length,
    skill: winRows.filter((r) => r.kind === "skill-catalog").length,
    ai: winRows.filter((r) => r.kind === "agent-instructions").length,
  };
  console.log("新 turn        : #" + newTurn.no + (newTurn.dataTurn !== null ? "  (data.turn=" + newTurn.dataTurn + ")" : "") + "  [" + newTurn.startSeq + ".." + (newTurn.endSeq || "open") + "]");
  console.log("起始窗口       : [" + winStart + " .. " + (winEnd === Number.MAX_SAFE_INTEGER ? "∞" : winEnd) + ")  （首个 step 注入行集合）");
  const noticeRow = newTurn.rows.find((r) => r.kind === "session-robustness-retry") || null;
  console.log("notice 行       : seq=" + (noticeRow ? noticeRow.seq : "-") + "（#" + newTurn.no + " 轮 pre-step 消费 → 消费即释放" + (OBSERVE && SNAP ? "；点击后快照 armed=" + JSON.stringify(armedIds({ retry: SNAP })) + " pending=" + JSON.stringify(pendingIds({ retry: SNAP })) : "") + "）");
  console.log("窗口首行       : " + JSON.stringify(win.first));
  console.log("窗口内行计数   : notice=" + win.notice + " user=" + win.user + " time-context=" + win.time + " skill-catalog=" + win.skill + " agent-instructions=" + win.ai + "  （共 " + winRows.length + " 行）");

  const firstIsNotice = !!(win.first && win.first.kind === "session-robustness-retry" && win.first.form === "notice");
  console.log("");
  console.log("== v0.2.0 notice 启动判据（起始窗口） ==");
  console.log("首行 = session-robustness-retry 且 form=notice : " + (firstIsNotice ? "[PASS]" : "[FAIL: 重放轮必须以 form=notice 的 session-robustness-retry 行开头，不得是用户气泡]") + "  " + JSON.stringify(win.first));
  console.log("notice 行数 = 1                                : " + (win.notice === 1 ? "[PASS]" : "[FAIL]") + "  (" + win.notice + ")");
  console.log("user 行数 = 0（用户原文不重发）                : " + (win.user === 0 ? "[PASS]" : "[FAIL]") + "  (" + win.user + ")");
  if (!firstIsNotice || win.notice !== 1 || win.user !== 0) {
    console.log("最后 5 个事件原文:");
    console.log(lastRaw.join("\n"));
    fail("起始窗口结构不符合 v0.2.0 notice 语义（期望：首行 form=notice 的 session-robustness-retry；notice=1；user=0）。实际 first=" + JSON.stringify(win.first) + " notice=" + win.notice + " user=" + win.user);
  }

  const mode = (report.status.config && report.status.config.retrySuppressContext) || "lean";
  console.log("");
  console.log("== lean 判据（当前模式: " + mode + "；仅在起始窗口计） ==");
  console.log("time-context   : " + win.time + (win.time === 0 ? "  [PASS]" : "  [FAIL: 继续 turn 不应再注入]"));
  console.log("skill-catalog  : " + win.skill + (win.skill === 0 ? "  [PASS]" : "  [FAIL: 继续 turn 不应再注入]"));
  console.log("agent-instructions: " + win.ai + "  [合规：允许存在，不得剥除]");
  if (mode !== "lean") console.log("[注意] retrySuppressContext 当前为 '" + mode + "'，lean 判据仅在 lean 模式下为硬性判据");

  // ---- 用户原文二次出现（新 turn 起始窗口内，user-kind 行完全重发） ----
  let userReapNew = 0;
  if (lastErr.firstUserText) {
    userReapNew = winRows.filter((r) => r.kind === "user" && r.text === lastErr.firstUserText).length;
  }
  console.log("");
  console.log("== 用户原文二次出现（重放轮起始窗口，user-kind 行完全重发） ==");
  console.log(userReapNew + " 次  " + (userReapNew === 0 ? "[PASS: 用户原文未以 user 行重发]" : "[FAIL: 用户原文被再次注入为 user 行]"));

  // ---- armed 释放（t11：消费即释放；若 60s 未释放则等轮次收尾再断言，等轮窗口 120s） ----
  console.log("");
  console.log("== armed/pending 释放检查（消费即释放 t11；最终断言点=重放轮收尾） ==");
  let released = false;
  let releaseHow = "unreleased";
  const relDeadline = Date.now() + RELEASE_POLL_MS;
  let relStart = Date.now();
  while (Date.now() < relDeadline) {
    const s1 = await getStatus();
    const armed = armedIds(s1.body);
    const pending = pendingIds(s1.body);
    if (!armed.includes(SESSION_ID) && !pending.includes(SESSION_ID)) {
      released = true;
      releaseHow = "consumed-at-start（t11 消费即释放，POST 后约 " + Math.round((Date.now() - relStart) / 1000) + "s）";
      break;
    }
    await wait(POLL_INTERVAL_MS);
  }
  if (!released) {
    console.log("60s 内 sid 仍在 armed/pending，等待重放轮收尾（≤120s）后终检…");
    const endDeadline = Date.now() + END_WAIT_MS;
    while (Date.now() < endDeadline) {
      await wait(POLL_INTERVAL_MS);
      const { events: ev3 } = readEvents(log);
      const { turns: turns3 } = parseTurns(ev3);
      const t3 = turns3.find((t) => t.no === newTurn.no);
      if (t3 && t3.endSeq) {
        newTurn = t3; // 收尾信息更新（终态 reason 供报告）
        break;
      }
    }
    const s2 = await getStatus();
    const armed2 = armedIds(s2.body);
    const pending2 = pendingIds(s2.body);
    released = !armed2.includes(SESSION_ID) && !pending2.includes(SESSION_ID);
    releaseHow = "turn-end 终检: armed=" + JSON.stringify(armed2) + " pending=" + JSON.stringify(pending2);
  }
  console.log("释放状态       : " + (released ? "[PASS] " + releaseHow : "[FAIL: " + releaseHow + "] sid 仍被占用（若重放轮正在长跑，可复核）"));
  console.log("重放轮终态     : " + (newTurn.endSeq ? "已收尾 [" + newTurn.startSeq + ".." + newTurn.endSeq + "] reason=" + newTurn.reasonKind : "仍运行中（终态不影响判据）") + "   [仅报告，非判据]");

  console.log("");
  console.log("== GET /status（重放后） ==");
  const status1 = await getStatus();
  console.log("HTTP " + status1.http + "  version=" + (status1.body && status1.body.version) + "  configSource=" + JSON.stringify(status1.body && status1.body.configSource) + "  retry=" + JSON.stringify(status1.body && status1.body.retry));

  const ok = firstIsNotice && win.notice === 1 && win.user === 0 && win.time === 0 && win.skill === 0 && userReapNew === 0 && released;
  const verdict = {
    session: SESSION_ID,
    ok,
    gates: {
      noticeShape: { first: win.first, notice: win.notice, user: win.user, window: [winStart, winEnd] },
      leanWindow: { time: win.time, skill: win.skill, ai: win.ai, window: [winStart, winEnd] },
      userTextReappearInWindow: userReapNew,
      release: { released, how: releaseHow, replayTurnEndSeq: newTurn.endSeq, replayReasonKind: newTurn.reasonKind },   // 终态仅报告
    },
    target: summarize(lastErr),
    statusAfter: status1.body && { version: status1.body.version, configSource: status1.body.configSource, armedSessions: armedIds(status1.body), pendingSessions: pendingIds(status1.body), lastError: status1.body.retry && status1.body.retry.lastError },
    snapshotAtPollStart: SNAP,   // observe：点击后 /status retry 时刻快照（照实记录；live 模式为 null）
  };
  console.log("");
  console.log("VERDICT " + (ok ? "PASS" : "FAIL") + "  " + JSON.stringify(verdict));
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error("[FAIL] script error: " + ((e && e.stack) || e)); process.exit(1); });
