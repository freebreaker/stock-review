#!/usr/bin/env node
// 历史回算：用日线把过去 N 个交易日的复盘补进 reviews 表，便于回看“当初怎么判断的”。
// 用法：node job/backfill.mjs [days=60]
// 说明：
//   - 量能用“当日成交量 / 前 5 日均量”近似（历史无法取得真实量比）。
//   - 已存在的日期不覆盖（冲突时忽略），避免冲掉实时任务的精确量比。

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { indicatorsAt, detectPoint, signalHistory, buildReasons, buildPlan, summarize, volumeMultiple, decideAction } from "./analysis.mjs";

const DAYS = Number(process.argv[2] || 60);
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
  const key = process.env.SUPABASE_SERVICE_ROLE_JWT;
  if (!url || !key) throw new Error("缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_JWT");
  return { url: url.replace(/\/$/, ""), key };
}

const { url: BASE, key: SERVICE } = await loadEnv();

async function rest(pathname, { method = "GET", body, prefer } = {}) {
  const headers = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(BASE + "/rest/v1" + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${pathname} -> ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const symbol = (code) => /^(sh|sz)/.test(code) ? code : ((/^(6|5|9)/.test(code) ? "sh" : "sz") + code);

async function fetchKline(code, n = 200) {
  const sym = symbol(code);
  const r = await fetch(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,${n},qfq`);
  const j = await r.json();
  const node = j?.data?.[sym];
  if (!node) return [];
  return (node.qfqday || node.day || []).map(x => ({
    date: x[0], open: +x[1], close: +x[2], high: +x[3], low: +x[4], volume: +x[5],
  }));
}

const started = Date.now();
try {
  const holdings = await rest("/holdings?select=*&active=eq.true");
  const watch = await rest("/watchlist?select=*&active=eq.true");
  const userId = holdings?.[0]?.user_id || watch?.[0]?.user_id;
  if (!userId) throw new Error("无法确定 user_id");

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const rows = [];

  for (const item of [...holdings, ...watch]) {
    const owned = holdings.includes(item);
    const k = await fetchKline(item.code);
    if (k.length < 30) continue;
    const from = Math.max(25, k.length - DAYS - 1);
    for (let i = from; i < k.length; i++) {
      if (k[i].date >= today) continue; // 今天交给实时任务
      const ind = indicatorsAt(k, i);
      const prev = k[i - 1];
      const price = k[i].close;
      const pct = +(((price / prev.close) - 1) * 100).toFixed(2);
      const vr = volumeMultiple(k, i);
      const chg20 = i > 20 ? (price / k[i - 20].close - 1) * 100 : null;
      const point = detectPoint(k, i, ind, vr) || { bs: null, label: "无", tone: "none", note: "" };
      const signals = [];
      if (point.bs) signals.push({ type: point.bs, label: point.label, tone: point.tone });
      if (vr >= 1.5 && pct < 1 && price < (k[i].high + k[i].low) / 2) signals.push({ type: "stall", label: "放量滞涨", tone: "bad" });
      if (vr != null && vr < 0.8 && pct < 0 && ind.ma20 && price > ind.ma20) signals.push({ type: "pullback", label: "缩量回踩", tone: "warn" });
      if (ind.ma30 && price < ind.ma30) signals.push({ type: "below30", label: "跌破MA30", tone: "bad" });

      const action = decideAction({ price, ind, point, chg20, owned, item });

      const reasonLines = buildReasons({ price, pct, ind, volRatio: vr, chg20, point, owned, item });
      const plan = buildPlan({ price, ind, point, owned, item });

      rows.push({
        user_id: userId, date: k[i].date, code: item.code, name: item.name,
        price, pct, volume: Math.round(k[i].volume), amount: null,
        turnover: null, vol_ratio: vr,
        ma5: ind.ma5, ma10: ind.ma10, ma20: ind.ma20, ma30: ind.ma30, ma60: ind.ma60,
        high20: ind.high20, low20: ind.low20,
        fund_main: null, fund_ratio: null,
        signals, action, reason: summarize({ point, price, ind, owned }),
        raw: {
          backfilled: true, chg20,
          bs: point.bs, bsLabel: point.label, bsTone: point.tone,
          reasonLines, plan, history: signalHistory(k.slice(0, i + 1), 90, vr),
        },
      });
    }
  }

  for (let i = 0; i < rows.length; i += 300) {
    await rest("/reviews?on_conflict=user_id,date,code", {
      method: "POST",
      body: rows.slice(i, i + 300),
      prefer: "resolution=ignore-duplicates,return=minimal",
    });
  }
  console.log(`回算完成：${rows.length} 行，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (e) {
  console.error("回算失败：", e.message);
  process.exit(1);
}
