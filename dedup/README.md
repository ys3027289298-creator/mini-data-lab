# dedup

去重基础组件与 CDC 重放窗口规划。

## 自检

```bash
npm test                              # 全仓 node:test
node --test dedup/test/               # 只跑 dedup 模块
node dedup/test/replay-window.test.mjs # 直接运行新增窗口测试（node --test 也会收集）
```

## 导出

- 基线组件（保持不变）：
  - `createWindow({ windowMs, now })`：滑动 TTL 窗口；
  - `createBloom({ bits, hashes })`：布隆过滤器；
  - `dedupeExact(items, keyOf)`：精确集合去重。
- CDC 重放窗口：
  - `planReplayDedupWindow({ maxReplayHorizonMs, safetyMargin, roundToMs, maxTolerance })`
    按最大重放 horizon 规划 TTL，并硬校验窗口放大不超过两成；
  - `REPLAY_DEDUP_CALIBRATION`：本任务标定包络 `R_max=330000ms`；
  - `REPLAY_DEDUP_WINDOW_MS = 360000`（6 分钟，overhead 9.09%）；
  - `createReplayDedupWindow({ windowMs, now })`：O(1) 键访问的 TTL 去重账本，
    返回 `accept/has/purge/size/stats`，时钟可注入。

## 窗口公式

```text
R_max = 位点回退跨度 + 崩溃恢复/重放开销 + 时钟 skew
W     = ceil(R_max × (1 + safetyMargin) / roundToMs) × roundToMs
W / R_max - 1 <= 0.2
```

生产环境应把 `R_max` 替换为 checkpoint 回退幅度、重启恢复 P99/P99.9 和时钟偏差的实测值。
