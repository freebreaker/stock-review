// 纯函数分析模块：指标、B/S 点、理由、后续计划、历史信号。
// 被 job/daily.mjs 和 job/backfill.mjs 共用；前端只渲染结果，不重复实现。

export const sma = (arr, n) => {
  if (arr.length < n) return null;
  let s = 0;
  for (let i = arr.length - n; i < arr.length; i++) s += arr[i];
  return s / n;
};

// 第 i 根 K 线（含）为止的均线与区间指标
export function indicatorsAt(k, i) {
  const closes = k.slice(0, i + 1).map(x => x.close);
  const prior = k.slice(Math.max(0, i - 19), i); // 前 20 根，不含当根
  return {
    ma5: sma(closes, 5),
    ma10: sma(closes, 10),
    ma20: sma(closes, 20),
    ma30: sma(closes, 30),
    ma60: sma(closes, 60),
    high20: prior.length ? Math.max(...prior.map(x => x.high)) : null,
    low20: prior.length ? Math.min(...prior.map(x => x.low)) : null,
    avgVol5: prior.length >= 5 ? sma(prior.slice(-5).map(x => x.volume), 5) : null,
  };
}

// 量能倍数：当日成交量 / 前 5 日均量（无实时量比时使用）
export function volumeMultiple(k, i) {
  const ind = indicatorsAt(k, i);
  if (!ind.avgVol5) return null;
  return +(k[i].volume / ind.avgVol5).toFixed(2);
}

/**
 * B/S 点：输入第 i 根 K 线与指标，返回 {bs, label, tone, note}
 * 优先级：S3 急跌 > S2 跌破MA20 > S1 跌破MA10 > B2 放量突破 > B1 回踩
 */
export function detectPoint(k, i, ind, volRatio) {
  const bar = k[i];
  const prev = k[i - 1];
  if (!prev) return null;
  const pct = +(((bar.close / prev.close) - 1) * 100).toFixed(2);
  const v = volRatio ?? volumeMultiple(k, i);
  const mid = (bar.high + bar.low) / 2;
  const { ma5, ma10, ma20, ma30, high20 } = ind;

  if (pct <= -4 && v != null && v >= 2)
    return { bs: "S3", label: "S3 急跌", tone: "bad", note: `单日 ${pct}%，量能 ${v} 倍，恐慌抛售` };
  if (ma20 && bar.close < ma20 && v != null && v >= 1.5)
    return { bs: "S2", label: "S2 跌破 MA20", tone: "bad", note: `收盘 ${bar.close} 跌破 MA20 ${ma20.toFixed(2)}，量能 ${v} 倍` };
  if (ma10 && bar.close < ma10 && v != null && v >= 1.5 && !(ma20 && bar.close < ma20))
    return { bs: "S1", label: "S1 跌破 MA10", tone: "warn", note: `收盘 ${bar.close} 跌破 MA10 ${ma10.toFixed(2)}，量能 ${v} 倍` };
  // 冲高回落：盘中从最高点回落 ≥3.5%，且当日未大涨 —— 高位派发最典型的形态
  const offHigh = +(((bar.high - bar.close) / bar.close) * 100).toFixed(2);
  const amplitude = +(((bar.high - bar.low) / prev.close) * 100).toFixed(2);
  if (offHigh >= 3.5 && amplitude >= 5 && pct <= 1)
    return { bs: "S1", label: "S1 冲高回落", tone: "bad", note: `最高 ${bar.high} 回落到 ${bar.close}（-${offHigh}%），当日 ${pct > 0 ? "+" : ""}${pct}%，长上影` };
  if (high20 && bar.close > high20 && v != null && v >= 1.5)
    return { bs: "B2", label: "B2 放量突破", tone: "good", note: `收盘 ${bar.close} 突破 20 日高 ${high20.toFixed(2)}，量能 ${v} 倍` };
  if (ma5 && ma20 && bar.close > ma20 && Math.abs(bar.close / ma5 - 1) * 100 <= 1.2 && v != null && v < 1.3 && bar.close > bar.open)
    return { bs: "B1", label: "B1 回踩 MA5", tone: "good", note: `回踩 MA5 ${ma5.toFixed(2)} 缩量收阳，量能 ${v} 倍` };
  return { bs: null, label: "无", tone: "none", note: bar.close > mid ? "收盘位于当日上半区" : "收盘位于当日下半区" };
}

/** 扫描最后 n 根，返回按时间排序的 B/S 事件（同类连续去重） */
export function signalHistory(k, n = 90, latestVolRatio) {
  const start = Math.max(20, k.length - n);
  const events = [];
  let lastType = null;
  for (let i = start; i < k.length; i++) {
    const ind = indicatorsAt(k, i);
    const vr = i === k.length - 1 ? latestVolRatio ?? undefined : undefined;
    const p = detectPoint(k, i, ind, vr);
    if (!p?.bs) { lastType = null; continue; }
    if (p.bs === lastType) continue;
    lastType = p.bs;
    const prev = k[i - 1];
    events.push({
      date: k[i].date,
      bs: p.bs,
      label: p.label,
      tone: p.tone,
      close: k[i].close,
      pct: +(((k[i].close / prev.close) - 1) * 100).toFixed(2),
      note: p.note,
    });
  }
  return events.slice(-8);
}

/** 判断理由：把依据拆成可读的条目 */
export function buildReasons({ price, pct, ind, volRatio, chg20, point, owned, item }) {
  const r = [];
  const { ma5, ma10, ma20, ma30, ma60 } = ind;
  const above = [[ma5, "MA5"], [ma10, "MA10"], [ma20, "MA20"], [ma30, "MA30"], [ma60, "MA60"]]
    .filter(([m]) => m).map(([m, n]) => ({ n, m, ok: price >= m }));
  const support = above.filter(x => x.ok).pop();      // 最近的均线支撑
  const resist = above.find(x => !x.ok);              // 上方的最近压力
  r.push(`价格 ${price.toFixed(2)}，位于 ${above.filter(x => x.ok).length}/${above.length} 条均线上方` +
    (support ? `；下方支撑 ${support.n} ${support.m.toFixed(2)}` : "") +
    (resist ? `；上方压力 ${resist.n} ${resist.m.toFixed(2)}` : ""));
  if (volRatio != null) {
    const desc = volRatio >= 4 ? "异常放量" : volRatio >= 2.5 ? "明显放量" : volRatio >= 1.5 ? "温和放量" : volRatio < 0.8 ? "缩量" : "量能一般";
    r.push(`量比 ${volRatio}（${desc}），当日 ${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`);
  }
  if (chg20 != null) r.push(`近 20 日 ${chg20 > 0 ? "+" : ""}${chg20.toFixed(1)}%` + (chg20 > 30 ? "，处在高位区间，获利盘厚" : ""));
  if (point?.bs) r.push(`触发 ${point.label}：${point.note}`);
  if (!owned) r.push("仅观察，未持仓；这里的等级用于筛选，不代表建议买入");
  else if (!item?.cost) r.push("缺少成本，无法计算这笔的盈亏与减仓比例");
  return r;
}

/** 后续计划：给出可执行的价位与条件 */
export function buildPlan({ price, ind, point, owned, item }) {
  const { ma5, ma10, ma20, ma30, high20, low20 } = ind;
  const plans = [];
  if (owned) {
    const lots = item?.lots || 0;
    if (!item?.cost) {
      plans.push({ level: null, label: "先补成本", action: "补齐成本和手数后，才能给出减仓比例与止损金额" });
    }
    const below = (lv) => lv <= price;
    if (ma30) plans.push({ level: ma30, label: "止损线 MA30", action: `${below(ma30) ? `收盘跌破 ${ma30.toFixed(2)}` : `反抽到 ${ma30.toFixed(2)} 附近不过`} 清仓${lots >= 2 ? "或先减 2/3" : ""}` });
    if (ma20) plans.push({ level: ma20, label: "观察线 MA20", action: `${below(ma20) ? `跌破 ${ma20.toFixed(2)}` : `反抽 ${ma20.toFixed(2)} 遇阻回落`} 且当日跌超 3%，${lots >= 2 ? "减半" : "清仓"}` });
    if (ma10) plans.push({ level: ma10, label: "减仓线 MA10", action: `反弹到 ${ma10.toFixed(2)} 附近若放量滞涨，${lots >= 2 ? "减 1/3–1/2" : "全清"}` });
    if (high20 && high20 > price) plans.push({ level: high20, label: "突破确认", action: `放量站上 ${high20.toFixed(2)} 并缩量回踩不破，视为转强` });
  } else {
    if (high20) plans.push({ level: high20, label: "突破位 B2", action: `放量站上 ${high20.toFixed(2)} 才具备入场条件（量比 ≥ 1.5）` });
    if (ma20) plans.push({ level: ma20, label: "回踩位 B1", action: `回到 MA20 ${ma20.toFixed(2)} 附近缩量收阳，是低风险观察点` });
    if (low20) plans.push({ level: low20, label: "回避位", action: `跌破 20 日低 ${low20.toFixed(2)} 放弃观察` });
  }
  return plans.filter(p => p.label !== "先补成本" || !item?.cost);
}

/** 一句话总结 */
export function summarize({ point, price, ind, owned, plan }) {
  const { ma10, ma20, ma30 } = ind;
  if (owned) {
    if (ma30 && price < ma30) return "已跌破 MA30，趋势转弱，按止损处理";
    if (ma20 && price < ma20) return "跌破 MA20，处在转弱确认阶段，反弹以减仓为主";
    if (ma10 && ma20 && price > ma10 && price > ma20) return "站在 MA10/MA20 上方，趋势未坏，持有并上移止损";
    return "在均线之间震荡，等方向明确";
  }
  if (point?.bs === "B2") return "放量突破，属于右侧信号，可加入观察或小仓试探";
  if (point?.bs === "B1") return "缩量回踩，属于左侧观察点，等收阳确认";
  if (point?.tone === "bad") return "出现卖点信号，观察即可，不要在此位置接";
  return "区间震荡，没有明确的买卖点";
}

/** 动作决策：持有 / 减仓 / 止损 / 观察；1 手按全有全无 */
export function decideAction({ price, ind, point, chg20, owned, item }) {
  const { ma10, ma20, ma30 } = ind;
  if (owned) {
    if (!item?.cost || !item?.lots) return "待填成本";
    if (ma30 && price < ma30) return "止损/清仓";
    if (ma20 && price < ma20 && point?.bs === "S3") return item.lots >= 2 ? "减半" : "清仓";
    if (ma20 && price < ma20 && point?.label?.includes("冲高回落")) return item.lots >= 2 ? "减半" : "清仓";
    if (point?.bs === "S3") return "减半";
    if (point?.label?.includes("冲高回落") && chg20 != null && chg20 > 25) return item.lots >= 2 ? "减半" : "清仓";
    if (ma10 && ma20 && price > ma10 && price > ma20) return "持有";
    return "观察";
  }
  const strong = ind.ma5 && ma10 && ma20 && ind.ma5 > ma10 && ma10 > ma20 && price > ind.ma5;
  const weak = ma20 && ma30 && price < ma20 && ma20 < ma30;
  return strong ? "强势" : weak ? "回避" : "观察";
}
