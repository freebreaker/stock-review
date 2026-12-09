# 股票复盘

个人用的收盘复盘应用。

- 页面：https://freebreaker.github.io/stock-review/
- 数据库与登录：Supabase（项目 `stock-review`，新加坡区）
- 每日任务：GitHub Actions 工作日 15:10（北京时间）抓取行情、计算信号、写入 Supabase

## 能做什么

- 持仓：现价、涨跌、量比、浮盈亏、MA20/MA30、信号、动作建议
- 观察：非持仓标的的强弱与信号
- 持仓管理：增删改代码、成本、手数（数据存在 Supabase）
- 历史：按日期回看每日复盘
- K 线：点击表格行展开 90 日 K 线、均线与成交量
- 判断理由 / 后续计划 / 历史 B/S 信号：每行展开后可看依据、关键价位与近 90 日买卖点
- 国家队：跟踪 14 只宽基 ETF 的份额变化（上交所 T-1、深交所当日），估算申购金额

## 数据流

```
GitHub Actions (15:10 CST) ──抓腾讯行情──▶ job/daily.mjs ──service role──▶ Supabase Postgres
GitHub Pages (静态页) ──publishable key + 登录 token + RLS──▶ Supabase REST
```

## 本地运行

```bash
node daily.mjs --dry-run   # 只打印，不写库
node daily.mjs             # 写入 Supabase（每日复盘）
node national.mjs          # 抓 ETF 份额（国家队观察）
node backfill.mjs 45       # 回算最近 45 个交易日的复盘
```

本地运行需要 `~/.stock-review.env`（含 `SUPABASE_URL` 与 `SUPABASE_SERVICE_ROLE_JWT`），或在环境变量中提供。

## 规则

- 放量突破：收盘 > 前 20 日最高，量比 ≥ 1.5
- 放量滞涨：量比 ≥ 1.5，涨幅 < 1%，收盘位于当日下半区
- 缩量回踩：量比 < 0.8，下跌，价格仍在 MA20 上方
- 放量破位：跌幅 ≤ -3% 且量比 ≥ 1.5
- 动作优先级：跌破 MA30 止损 > 跌破 MA20 且跌 3% > 高位滞涨 > 持有 > 观察
- 1 手标的按“全有全无”处理

## 注意

- GitHub 定时任务在仓库 60 天无提交后会被禁用；工作流每月 1 日会自动提交 `heartbeat.txt` 保活。
- 定时任务可能延迟数分钟；非交易日会跳过。
- 资金流数据暂未接入，规则只用量价与均线。
- 仅供个人研究，不构成投资建议。
