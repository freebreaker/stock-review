#!/usr/bin/env node
// 每日收盘复盘任务：抓行情 → 算指标/信号/动作 → 写入 Supabase。
// 用法：
//   node job/daily.mjs            # 写入数据库
//   node job/daily.mjs --dry-run  # 只打印，不写
// 环境变量：SUPABASE_URL、SUPABASE_SERVICE_ROLE_JWT（或读取 ~/.stock-review.env）

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { indicatorsAt, detectPoint, signalHistory, buildReasons, buildPlan, summarize, decideAction } from "./analysis.mjs";

const DRY = process.argv.includes("--dry-run");
const TZ = "Asia/Shanghai";

async function loadEnv() {
  const p = path.join(os.homedir(), ".stock-review.env");
  try {
    const txt = await fs.readFile(p, "utf8");
    for (const line of txt.split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  } catch { /* optional */ }
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_JWT || process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new Error("缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_JWT");
  return { url: url.replace(/\/$/, ""), key };
}

const { url: BASE, key: SERVICE } = await loadEnv();

async function rest(pathname, { method = "GET", body, prefer } = {}) {
  const headers = {
    apikey: SERVICE,
    Authorization: `Bearer ${SERVICE}`,
    "Content-Type": "application/json",
  };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(BASE + "/rest/v1" + pathname, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${pathname} -> ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// ---------- 行情 ----------
const symbol = (code) => /^(sh|sz)/.test(code) ? code : ((/^(6|5|9)/.test(code) ? "sh" : "sz") + code);

async function fetchQuotes(codes) {
  const list = [...new Set(codes)].map(symbol);
  const r = await fetch("https://qt.gtimg.cn/q=" + list.join(","));
  const text = new TextDecoder("gbk").decode(await r.arrayBuffer());
  const out = {};
  for (const line of text.trim().split(/\n/)) {
    const m = line.match(/v_(\w+)="([^"]*)"/);
    if (!m) continue;
    const f = m[2].split("~");
    const code = m[1].slice(2);
    out[code] = {
      code, name: f[1], price: +f[3], prev: +f[4], open: +f[5],
      volume: +(f[6] || 0),
      change: +f[31], pct: +f[32], high: +f[33], low: +f[34],
      amount: +(+(f[37] || 0) * 1e4).toFixed(0),
      turnover: f[38] === "" ? null : +f[38],
      volRatio: f[49] === "" ? null : +f[49],
      time: f[30],
    };
  }
  return out;
}

async function fetchKline(code, n = 160) {
  const sym = symbol(code);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,${n},qfq`;
  const r = await fetch(url);
  const j = await r.json();
  const node = j?.data?.[sym];
  if (!node) return [];
  const rows = node.qfqday || node.day || [];
  return rows.map(x => ({
    date: x[0], open: +x[1], close: +x[2], high: +x[3], low: +x[4], volume: +x[5],
  }));
}

// ---------- 指标与判断 ----------
function analyze(q, k, item, owned) {
  const i = k.length - 1;
  const bar = k[i];
  const prev = k[i - 1];
  const ind = indicatorsAt(k, i);
  const pct = +(((q.price / prev.close) - 1) * 100).toFixed(2);
  const chg20 = k.length > 21 ? ((q.price / k[k.length - 22].close - 1) * 100) : null;
  const volRatio = q.volRatio;
  const point = detectPoint(k, i, ind, volRatio) || { bs: null, label: "无", tone: "none", note: "" };

  const signals = [];
  if (point.bs) signals.push({ type: point.bs, label: point.label, tone: point.tone });
  if (volRatio >= 1.5 && pct < 1 && q.price < (q.high + q.low) / 2) signals.push({ type: "stall", label: "放量滞涨", tone: "bad" });
  if (volRatio != null && volRatio < 0.8 && pct < 0 && ind.ma20 && q.price > ind.ma20) signals.push({ type: "pullback", label: "缩量回踩", tone: "warn" });
  if (ind.ma30 && q.price < ind.ma30) signals.push({ type: "below30", label: "跌破MA30", tone: "bad" });

  const action = decideAction({ price: q.price, ind, point, chg20, owned, item });

  const reasonLines = buildReasons({ price: q.price, pct, ind, volRatio, chg20, point, owned, item });
  const plan = buildPlan({ price: q.price, ind, point, owned, item });
  const summary = summarize({ point, price: q.price, ind, owned });

  return {
    ...ind, chg20, volRatio, point, signals, action, reasonLines, plan, summary,
    reason: summary,
    history: signalHistory(k, 90, volRatio),
  };
}

// ---------- 主流程 ----------
const started = Date.now();
let message = "";
try {
  const holdings = await rest("/holdings?select=*&active=eq.true");
  const watch = await rest("/watchlist?select=*&active=eq.true");
  if (!holdings?.length && !watch?.length) throw new Error("没有持仓或观察标的");
  const userId = holdings?.[0]?.user_id || watch?.[0]?.user_id;
  if (!userId) throw new Error("无法确定 user_id");

  const codes = [...holdings, ...watch].map(x => x.code);
  const quotes = await fetchQuotes([...codes, "sh000001", "sz399001", "sz399006", "sh000688"]);
  const q0 = quotes["000001"];
  if (!q0) throw new Error("行情抓取失败（无指数数据）");
  const qtDate = (q0.time || "").slice(0, 8); // YYYYMMDD
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const todayCompact = today.replaceAll("-", "");
  if (qtDate !== todayCompact) {
    message = `非交易日或行情未更新（行情日期 ${qtDate}）`;
    console.log(message);
    if (!DRY) await rest("/job_runs", { method: "POST", body: [{ status: "skipped", message, duration_ms: Date.now() - started }], prefer: "return=minimal" });
    process.exit(0);
  }

  const snapshots = [];
  const reviews = [];
  const klines = [];

  for (const item of [...holdings, ...watch]) {
    const q = quotes[item.code];
    if (!q || !q.price) { console.warn("缺少行情", item.code); continue; }
    const k = await fetchKline(item.code);
    if (k.length < 30) { console.warn("K线不足", item.code, k.length); continue; }
    klines.push(...k.map(x => ({ code: item.code, date: x.date, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume })));
    const a = analyze(q, k, item, holdings.includes(item));
    reviews.push({
      user_id: userId, date: today, code: item.code, name: item.name || q.name,
      price: q.price, pct: q.pct, volume: Math.round((q.volume || 0)), amount: q.amount,
      turnover: q.turnover, vol_ratio: q.volRatio,
      ma5: a.ma5, ma10: a.ma10, ma20: a.ma20, ma30: a.ma30, ma60: a.ma60,
      high20: a.high20, low20: a.low20,
      fund_main: null, fund_ratio: null,
      signals: a.signals, action: a.action, reason: a.reason,
      raw: {
        chg20: a.chg20, quoteTime: q.time,
        bs: a.point.bs, bsLabel: a.point.label, bsTone: a.point.tone,
        reasonLines: a.reasonLines, plan: a.plan, history: a.history,
      },
    });
  }

  // 组合快照：市值统计全部；盈亏只统计“成本与手数都已填”的部分
  let mv = 0, mvKnown = 0, cv = 0, priced = 0;
  for (const h of holdings) {
    const r = reviews.find(x => x.code === h.code);
    if (!r?.price) continue;
    priced++;
    mv += r.price * (h.lots || 0) * 100;
    if (h.cost && h.lots) {
      mvKnown += r.price * h.lots * 100;
      cv += h.cost * h.lots * 100;
    }
  }
  const pnl = cv ? mvKnown - cv : null;
  const snap = {
    user_id: userId, date: today,
    market_value: +mv.toFixed(2), cost_value: +cv.toFixed(2), pnl: pnl === null ? null : +pnl.toFixed(2),
    pnl_pct: pnl === null || !cv ? null : +((pnl / cv) * 100).toFixed(2),
    exposure: null,
    market_ctx: {
      "上证指数": quotes["000001"]?.pct ?? null,
      "深证成指": quotes["399001"]?.pct ?? null,
      "创业板指": quotes["399006"]?.pct ?? null,
      "科创50": quotes["000688"]?.pct ?? null,
    },
  };

  if (DRY) {
    console.log(JSON.stringify({ today, snap, reviews: reviews.map(r => ({ code: r.code, price: r.price, action: r.action, reason: r.reason, signals: r.signals })) }, null, 2));
  } else {
    // upsert klines（分批，避免请求过大）
    for (let i = 0; i < klines.length; i += 400) {
      const chunk = klines.slice(i, i + 400);
      await rest("/klines?on_conflict=code,date", {
        method: "POST", body: chunk, prefer: "resolution=merge-duplicates,return=minimal",
      });
    }
    await rest("/reviews?on_conflict=user_id,date,code", {
      method: "POST", body: reviews, prefer: "resolution=merge-duplicates,return=minimal",
    });
    await rest("/snapshots?on_conflict=user_id,date", {
      method: "POST", body: [snap], prefer: "resolution=merge-duplicates,return=minimal",
    });
    await rest("/job_runs", {
      method: "POST",
      body: [{ status: "ok", message: `reviewed ${reviews.length} codes (${priced} priced)`, duration_ms: Date.now() - started }],
      prefer: "return=minimal",
    });
    message = `完成：${reviews.length} 个标的，${priced} 个已定价，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`;
    console.log(message);
  }
} catch (e) {
  message = e.message;
  console.error("任务失败：", e.message);
  try {
    await rest("/job_runs", { method: "POST", body: [{ status: "failed", message: message.slice(0, 500), duration_ms: Date.now() - started }], prefer: "return=minimal" });
  } catch { /* ignore */ }
  process.exit(1);
}
