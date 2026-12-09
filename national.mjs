#!/usr/bin/env node
// 国家队观察：抓上交所/深交所官方 ETF 份额，跟踪宽基 ETF 的份额变动。
// 官方数据来源：
//   上交所 query.sse.com.cn（ETF 规模与份额，T-1 披露）
//   深交所 www.szse.cn/api/report（ETF 列表，含当前规模）
// 逻辑：中央汇金等国家队申购宽基 ETF 时，ETF 份额会显著增加；
//       用“份额变化 × 价格”估算申购金额，作为国家队动向的代理指标。
// 用法：node job/national.mjs

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const TZ = "Asia/Shanghai";

// 跟踪的宽基 ETF（深交所代码需要 sz 前缀请求；交易所接口用 6 位代码匹配）
const WATCHED = [
  { code: "510300", name: "沪深300ETF", track: "沪深300" },
  { code: "510310", name: "沪深300ETF易方达", track: "沪深300" },
  { code: "159919", name: "沪深300ETF嘉实", track: "沪深300" },
  { code: "510330", name: "沪深300ETF华夏", track: "沪深300" },
  { code: "510050", name: "上证50ETF", track: "上证50" },
  { code: "510500", name: "中证500ETF", track: "中证500" },
  { code: "159922", name: "中证500ETF嘉实", track: "中证500" },
  { code: "512100", name: "中证1000ETF", track: "中证1000" },
  { code: "159845", name: "中证1000ETF华夏", track: "中证1000" },
  { code: "159915", name: "创业板ETF", track: "创业板指" },
  { code: "588000", name: "科创50ETF", track: "科创50" },
  { code: "588080", name: "科创50ETF易方达", track: "科创50" },
  { code: "510880", name: "红利ETF", track: "红利" },
  { code: "512050", name: "中证A500ETF", track: "中证A500" },
];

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

async function rest(pathname, { method = "GET", body, prefer, headers = {} } = {}) {
  const h = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", ...headers };
  if (prefer) h.Prefer = prefer;
  const r = await fetch(BASE + "/rest/v1" + pathname, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${pathname} -> ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

// ---------- 上交所 ----------
async function fetchSSEShares() {
  const url = "https://query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&pageHelp.pageSize=1000&isPagination=true";
  const r = await fetch(url, { headers: { Referer: "https://www.sse.com.cn/", "User-Agent": "Mozilla/5.0" } });
  const j = await r.json();
  const rows = j?.pageHelp?.data || [];
  const out = new Map();
  for (const x of rows) {
    out.set(x.SEC_CODE, {
      code: x.SEC_CODE,
      name: x.SEC_NAME,
      date: x.STAT_DATE,
      shares: +x.TOT_VOL,           // 万份
      market: "sh",
    });
  }
  return out;
}

// ---------- 深交所 ----------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchSZSEPage(pageno) {
  const url = `https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1945&TABKEY=tab1&PAGENO=${pageno}&random=${Math.random()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      const j = await r.json();
      return j?.[0] || null;
    } catch (e) {
      if (attempt === 1) throw e;
      await sleep(800);
    }
  }
  return null;
}

async function fetchSZSEShares(wanted) {
  const out = new Map();
  let page = 1, pages = 1;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  while (page <= pages && page <= 100) {
    const d = await fetchSZSEPage(page);
    if (!d) break;
    if (out.size >= wanted.size) break; // 全部找到就不必再翻页
    pages = d.metadata.pagecount;
    const date = d.metadata.subname || today;
    for (const row of d.data) {
      const m = row.sys_key?.match(/code=(\d{6})/);
      if (!m) continue;
      const code = m[1];
      if (!wanted.has(code)) continue;
      const shares = +(row.dqgm || "0").replace(/,/g, "");
      const name = (row.kzjcurl || "").replace(/<[^>]+>/g, "").trim();
      out.set(code, { code, name, date, shares, market: "sz" });
    }
    page++;
    await sleep(120); // 交易所对高频请求有限制，放慢一点
  }
  return out;
}

// ---------- 价格 ----------
async function fetchPrices(codes) {
  const list = codes.map(c => (/^(5|6|9)/.test(c) ? "sh" : "sz") + c);
  const r = await fetch("https://qt.gtimg.cn/q=" + list.join(","));
  const text = new TextDecoder("gbk").decode(await r.arrayBuffer());
  const out = {};
  for (const line of text.trim().split(/\n/)) {
    const m = line.match(/v_(\w+)="([^"]*)"/);
    if (!m) continue;
    const f = m[2].split("~");
    out[m[1].slice(2)] = { price: +f[3], pct: +f[32], name: f[1] };
  }
  return out;
}

// ---------- 主流程 ----------
const started = Date.now();
try {
  const wanted = new Set(WATCHED.map(x => x.code));
  const [sse, szse] = await Promise.all([
    fetchSSEShares().catch(e => { console.warn("SSE 失败", e.message); return new Map(); }),
    fetchSZSEShares(wanted).catch(e => { console.warn("SZSE 失败", e.message); return new Map(); }),
  ]);
  const latest = new Map([...sse, ...szse]);
  const prices = await fetchPrices([...latest.keys()].filter(c => wanted.has(c)));

  const inserts = [];
  for (const [code, v] of latest) {
    if (!wanted.has(code) || !v.shares) continue;
    const p = prices[code];
    inserts.push({
      code, date: v.date, name: v.name,
      market: v.market, shares: v.shares,
      price: p?.price ?? null,
      value: p?.price ? +(v.shares * 10000 * p.price).toFixed(0) : null,
    });
  }
  if (!inserts.length) throw new Error("没有拿到任何 ETF 份额");
  await rest("/etf_shares?on_conflict=code,date", {
    method: "POST", body: inserts, prefer: "resolution=merge-duplicates,return=minimal",
  });

  // 计算每只的日变化与 5 日变化（按交易日顺序）
  const hist = await rest(`/etf_shares?select=code,date,shares,price&order=date.desc&limit=600`);
  const byCode = new Map();
  for (const row of hist) {
    if (!byCode.has(row.code)) byCode.set(row.code, []);
    byCode.get(row.code).push(row);
  }

  const details = [];
  let inflow = 0, outflow = 0;
  for (const w of WATCHED) {
    const rows = (byCode.get(w.code) || []).slice(0, 6); // 最新在前
    if (!rows.length) continue;
    const cur = rows[0];
    const prev = rows[1];
    const five = rows[5] || rows[rows.length - 1];
    const shares = +cur.shares;
    const dShare = prev ? shares - +prev.shares : null;
    const dPct = prev ? +(dShare / +prev.shares * 100).toFixed(2) : null;
    const d5Pct = +five && five !== cur ? +(((shares / +five.shares) - 1) * 100).toFixed(2) : null;
    const price = cur.price ? +cur.price : prices[w.code]?.price ?? null;
    const flow = dShare != null && price ? +(dShare * 10000 * price / 1e8).toFixed(2) : null; // 亿元
    if (flow != null && flow > 0) inflow += flow;
    if (flow != null && flow < 0) outflow += flow;
    const signal =
      flow != null && flow >= 20 ? "大额申购" :
      dPct != null && dPct >= 2 ? "份额跳增" :
      flow != null && flow <= -20 ? "大额赎回" :
      dPct != null && dPct <= -2 ? "份额减少" : "无明显变化";
    details.push({
      code: w.code, name: w.name, track: w.track, date: cur.date,
      shares: +shares.toFixed(2), price,
      size: price ? +(shares * 10000 * price / 1e8).toFixed(1) : null, // 亿元
      dShare: dShare == null ? null : +dShare.toFixed(2),
      dPct, d5Pct, flow, signal,
    });
  }
  details.sort((a, b) => Math.abs(b.flow || 0) - Math.abs(a.flow || 0));

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  const note = details.some(d => d.dPct != null)
    ? "份额变动以交易所披露为准（上交所 T-1，深交所当日）；申购金额 = 份额变化 × 收盘价"
    : "首次采集，明日起可看到份额变化与申购估算";

  await rest("/national_summary?on_conflict=date", {
    method: "POST",
    body: [{
      date: today,
      inflow: +inflow.toFixed(2),
      outflow: +outflow.toFixed(2),
      net: +(inflow + outflow).toFixed(2),
      details,
      note,
    }],
    prefer: "resolution=merge-duplicates,return=minimal",
  });

  console.log(`国家队观察完成：${details.length} 只宽基 ETF，净申购 ${(inflow + outflow).toFixed(1)} 亿，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (e) {
  console.error("国家队任务失败：", e.message);
  process.exit(1);
}
