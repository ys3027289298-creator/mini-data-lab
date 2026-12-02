# mini-data-lab

零依赖的 Node.js（ESM）数据工程模块自检实验室：每个领域一个目录，`<module>/src/*.mjs`
为实现，`<module>/test/*.test.mjs` 为 `node:test` 自检，各模块 README 说明 API。

## 本次任务：周末报表数据为空（`reczz28gbvYEBZru`）

完整复盘与修复方案见 **[`REPORT.md`](./REPORT.md)**。核心结论：

- 缺口 **3 天 = 调度按工作日跳过 2 天（周六、周日）+ 服务器时区迁移导致的边界 1 天（周五）**；
  时区必须显式指定（`Asia/Shanghai`），不能依赖服务器本地时区。
- 失败重跑只补 `failed` 日期（本例 `2026-03-03`）；历史缺口由独立的**补数据工具**按
  **任务实例表缺口**（`2026-03-06/07/08`）补齐，目标分区幂等替换，同源跑两次指纹一致。
- 两种触发模型确定性仿真（14 天）：时间触发 **3 次空跑 / 平均 61.91 min**；
  数据就绪触发 **0 次空跑 / 平均 19.77 min**，按空跑与延迟排序选就绪触发。
- 营业日（凌晨 02:00 cutoff）与自然日分区口径不一致会导致 join 错位，`schedule` 模块
  提供统一的营业日切分，demo 中有可复现的 hashJoin 反例。

新增模块：

- [`schedule/`](./schedule/README.md) — 显式时区日历、营业日切分、调度策略与颗粒度 SLA 取舍、
  缺口归因（2+1=3）、两种触发模型仿真对比。
- [`backfill/`](./backfill/README.md) — 实例表缺口检测、失败/补数计划分离、幂等目标表、补数执行器。
- [`schedule/examples/run-demo.mjs`](./schedule/examples/run-demo.mjs) — 端到端复盘 + 9 项自检，
  产物写入 `artifacts/weekend-fix-results.json`。

## 运行

```bash
npm test                 # 全量 node --test（310 个测试全部通过）
npm run demo:weekend-fix # 端到端复盘（退出码 0）
bash verify.sh           # 测试 + demo 一键验收
```

既有 24 个模块（276 个测试）未改动，全部保持通过。
