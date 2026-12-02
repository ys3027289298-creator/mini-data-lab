# backfill

独立的补数据工具：**补哪些天由任务实例表的缺口定出，而不是按失败记录补**。

`node --test backfill/test/` 跑自检；与 `schedule` 模块联动的端到端演示见
`../schedule/examples/run-demo.mjs`。

## 两条路径必须分开

- **失败重跑 retry**：`failedDates(instances)` / `createRetryPlan(instances)` 只找实例表中
  `status='failed'` 的日期，覆盖「跑过但失败」的那一天。周末根本没有实例行，它永远看不见。
- **缺口补数 backfill**：`findInstanceGaps(instances, { from, to })` 用参考日历（修复后应为
  每日）枚举区间内所有日期，凡是实例表中**没有任何实例行**（成功/失败都算跑过）的日期就是缺口。
  本案例缺口为 `2026-03-06`（时区边界周五）、`2026-03-07`、`2026-03-08`（周末）共 3 天；
  失败记录只有 `2026-03-03`。

## 幂等保证（同一份源数据跑两次，目标表相同）

`createTargetTable({ keyFields })` 提供：

- `replacePartition(bizDate, rows)`：按营业日**整分区替换**（先建 Map 再挂接），重跑不依赖
  历史状态，不会产生重复行或残留脏数据；
- `upsertPartition(bizDate, rows)`：按自然键行级合并，重复键覆盖；
- `fingerprint()` / `partitionFingerprint()`：对排序后的规范化内容做 SHA-256，
  用于验证两次运行结果逐字节一致。

`runBackfill(plan, { extract, transform, target, onInstance })` 逐日执行
`extract(bizDate) -> transform -> replacePartition`，单日失败记录为 failed 实例并继续其余日期
（`throwOnError` 可改为立即中止）。`createBackfillTool(...)` 是一步到位的工具入口：
`detectGaps` / `planFromInstances` / `runPlan` / `backfillMissingDays` / `retryTargets`。

补数成功后把新实例记录回写实例表，再次 `findInstanceGaps` 缺口归零（demo 与测试均验证）。

## API（`src/backfill.mjs`）

| 导出 | 作用 |
| --- | --- |
| `findInstanceGaps(instances, { from, to, dateField })` | 实例表缺口（从未有实例的日期） |
| `failedDates(instances, opts)` / `createRetryPlan(instances, opts)` | 失败重跑目标（仅 failed 日期） |
| `createBackfillPlan(gapResult \| dates)` | 缺口驱动的补数计划（升序、带 seq/reason） |
| `rowKey` / `contentFingerprint` / `stableStringify` | 自然键与稳定指纹 |
| `createTargetTable({ keyFields })` | 幂等目标表（分区替换 / 行级 upsert / 快照 / 指纹） |
| `runBackfill(plan, deps)` | 逐日幂等执行，返回结果与实例记录 |
| `createBackfillTool(deps)` | 补数据工具工厂（检测-计划-执行-重试对照） |

依赖 `../schedule/src/schedule.mjs` 的 `eachCivilDay` 做参考日历枚举。
