# schedule

调度核心：显式时区的民用日历、营业日切分、调度颗粒度、周末事故缺口归因、两种触发模型对比。

`node --test schedule/test/` 跑自检；端到端复盘：`node schedule/examples/run-demo.mjs`
（或 `npm run demo:weekend-fix`），结果写入 `artifacts/weekend-fix-results.json`。

## 为什么有这个模块

周末报表一直为空、工作日正常，是三层问题叠加（任务 `reczz28gbvYEBZru`）：

1. **调度配置陈旧**：ETL 按「每个工作日」触发，周六日根本不生成任务实例。几年前周末无数据，
   现在周末有数据但调度没人改。
2. **时区隐式依赖服务器本地时区**：服务器从 `Asia/Shanghai` 迁到 `Asia/Tokyo`（UTC+9）后，
   周五 23:30（上海）在后端日历里已是周六 00:30；营业日结束时刻（周六 02:00 上海 = 周六 03:00 东京）
   落在旧策略不调度的周六，吃掉 1 个边界日。
3. **重跑逻辑只补失败日**：周末没有实例，失败重跑按日期判断「已处理」时看不见这些日子。
   缺口必须由任务实例表的缺口定出，由独立的 `backfill` 工具补。

缺口式子（本案例）：

```
缺口天数 = 调度配置跳过天数 + 时区导致的边界天数
        = 2（周六、周日） + 1（周五时区边界） = 3 天
```

## 关键约定

- 所有日期/星期判断都必须传 IANA 时区名（`Asia/Shanghai` 等），代码不读 `process.env.TZ`、
  不读服务器本地时区；非法/缺失时区直接抛错。
- **营业日**与自然日不同：`businessDateKey(ts, { timeZone, cutoffHour: 2 })` 把 cutoff
  （默认凌晨 2 点）之前的事件归入前一个营业日（周六 01:30 上海 → 周五 `2026-03-06`；
  02:00 整点起归当天）。两侧分区口径不一致时 `hashJoin` 会错位，demo 第 3 节有可复现反例。
- 跨民用日遍历走日历字段（`eachCivilDay` / `addDaysKey`），不用 `86400000` 毫秒步进，
  兼容夏令时；`zonedCivilToEpoch` 用偏移迭代收敛处理 DST 跳变。

## 导出 API（`src/schedule.mjs`）

| 函数 | 作用 |
| --- | --- |
| `civilParts(epochMs, tz)` | 绝对时刻在指定时区的年/月/日/时/分/星期 |
| `dateKeyOf` / `parseDateKey` / `weekdayOfKey` / `addDaysKey` / `eachCivilDay` | 民用日期键 `YYYY-MM-DD` 工具 |
| `zoneOffsetMs` / `zonedCivilToEpoch` | 时区偏移与「时区民用时间 → 绝对时刻」换算（DST 安全） |
| `businessDateKey` / `naturalDateKey` / `partitionKeyCompare` | 营业日切分、自然日切分、口径错位对比 |
| `createSchedulePolicy({ timeZone, mode: 'daily'\|'weekdays', workdays, cutoffHour, runHour, runMinute })` | 显式时区调度策略 |
| `isScheduledDate` / `scheduledRunEpoch` / `planSchedule` | 某日是否调度、触发时刻、区间期望实例计划 |
| `classifyGapDates(gaps, {...})` | 把实例表缺口归类为 `policySkipped` / `tzBoundary` / `other`，给出 `formula` 与 `expectedGapDays` |
| `incidentFixture()` | 本事故的确定性夹具（窗口、实例表、边界事件、时区配置） |
| `cadenceTradeoff({ days, runsPerDay })` / `chooseCadenceBySla({ slaHours })` | 颗粒度-资源-最坏等待权衡，按下游 SLA 选最疏可行颗粒 |
| `simulateTimeTrigger(days, opts)` / `simulateReadyTrigger(days, opts)` / `compareTriggerModels(days, opts)` | 两种触发模型的确定性仿真：空跑次数、延迟、排序与 Pareto 占优判定 |
| `modelComparisonFixture()` | 14 天固定到达时间线（含迟到 2 天、无源 1 天、周末有数据） |

## 模型对比结论（夹具可复现，数字由代码算出）

14 天时间线、作业运行 8 分钟；时间触发为每日 03:30（上海）；就绪触发为 5 分钟轮询 + 10 分钟静默确认。

| 模型 | 空跑次数 | 处理天数 | 平均延迟 | 最大延迟 | 代价分 |
| --- | --- | --- | --- | --- | --- |
| 按时间触发 | **3**（2 次迟到未齐 + 1 次无源） | 11 | **61.91 min** | 85 min | 241.91 |
| 按数据就绪触发 | **0**（无源 1 天走告警） | 13 | **19.77 min** | 22 min | 19.77 |

就绪模型两项指标都更优（Pareto 占优），按 `空跑×60 + 平均延迟` 排序胜出；代价是要维护
上游依赖与就绪信号（`_SUCCESS` 标记、水位、静默窗口）。

## 颗粒度取舍

两周窗口：每天 1 次 = 14 次执行 / 资源指数 ×1 / 最坏等待 24h；每天 4 次 = 56 / ×4 / 6h；
每天 24 次 = 336 / ×24 / 1h。本报表下游次日早晨消费，**每日 1 次 T+1（03:30，显式上海时区）**
即满足时延要求；小时级新鲜度需求出现时再加密或改用就绪触发。
