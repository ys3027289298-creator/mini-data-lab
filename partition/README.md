# partition

订单表按时间分区的切分、路由、裁剪与调优模型。零外部依赖，Node.js ESM。

## 自检

```bash
node --test partition/          # 本模块全部测试（基础命名/裁剪 10 项 + 调优模型 16 项）
bash verify.sh                  # 全仓测试 + 结果重算比对 + 重放确定性 + 端到端 demo
node partition/verify.mjs       # 仅校验 partition-results.json 与重放
node partition/examples/run-partition-demo.mjs   # 打印完整复盘报告（含 10 项硬性自检）
node partition/examples/run-partition-demo.mjs --replay   # 输出规范扫描集合 JSON
node partition/examples/run-partition-demo.mjs --write     # 生成 partition/partition-results.json 与 artifacts/ 结果
```

## 文件

- `src/partition.mjs` — 基础分区工厂 `createPartitions`（按天/月/年命名、去重 ensure、范围 plan）与 `tooMany` 上限告警；末尾 `export * from './tuning.mjs'` 导出调优模型。
- `src/tuning.mjs` — 确定性调优模型（固定时刻 2026-12-06，无 `Date.now()`/`Math.random()`）：
  - `planScan`：纯函数分区裁剪规划器，处理键与谓词字段不一致、新分区范围未知（保守纳入）、默认分区无界兜底、半开区间相交；
  - `computeGraceDays` / `graceRangeFor`：由到达延迟直方图求宽限窗口（结论 7 天，覆盖 99.5%）；
  - `computeRefreshCadence`：统计刷新节奏（建分区即采集 + 每 24h 定时，频率随月创建周期定出）；
  - `migrationConcurrency` / `redistributionPlan`：默认分区历史迁移的并发公式 `C=ceil(M·t/W)`（4800 万行×5ms/8h → 9 worker）与按月重分布切片（最大余数法总量精确）；
  - `granularityTradeoff`：天/周/月/季/年的分区数、元数据开销、上月查询行放大对比（推荐月）；
  - `compareOrganizations`：时间范围 vs 哈希（16 桶 FNV）的裁剪率与热点程度对照、加权排序与权重翻转临界点；
  - `buildResults` / `renderTextReport`：机器可读结果与中文报告。
- `test/partition.test.mjs` — 原有基础测试（10 项）。
- `test/partition-tuning.test.mjs` — 调优模型锁定测试（16 项，含两次重放集合一致）。
- `partition-results.json` — 由 `--write` 生成的权威机器可读结果，`verify.mjs` 校验其与代码重算深相等。

完整根因复盘与三个结论见仓库根目录 `REPORT.md`。
