# cdc

订单支付状态 CDC 参考实现：ROW binlog 前后镜像捕获、事务边界位点、幂等重放。

## 自检

```bash
npm test                         # 全仓 node:test，当前 294 例全绿
node --test cdc/test/            # 只跑 cdc 模块
node cdc/verify.mjs              # 快速 API/证据核验，退出码非 0 表示不变量破坏
npm run bench:cdc                # 固定种子仿真，写 ../artifacts/cdc-*.json
```

## 核心导出

- 基线 API（保持不变）：`createStream`、`groupByKey`、`lag`。
- 行镜像解码：`decodeBinlogChanges(transactions, { primaryKeys })`
  - 遍历 `write_rows/update_rows/delete_rows` 的每个 `before/after` image；
  - 范围批量 UPDATE 的每一行都会得到实际主键，不解析 SQL WHERE；
  - 无单调版本时使用 `fileSeq:commitPos:eventIndex:rowIndex` 作为版本和排序坐标。
- 旧语句解析对照：`parseMutationStatement(sql)`
  - 显式 `id = ...` / `id IN (...)` 可捕获；
  - 只有 `BETWEEN`/比较范围且无主键列表时返回 `range_predicate_without_primary_key_list`。
- 顺序与位点：`compareBinlogOrder`、`checkpointFromTransaction`、`compareCheckpoint`、`createCheckpointStore`。
- 幂等消费：`createRowChangeTarget`、`createKeySetDedup`、`createCdcConsumer`、`replayBinlog`。
- 策略常量：`CDC_REPLAY_POLICY`、`CDC_CONCLUSIONS`。

## 三个结论的代码锚点

1. 捕获方式：`decodeBinlogChanges` + `cdc/test/binlog-cdc.test.mjs`。
2. 位点粒度：`createCdcConsumer().runTransaction` 只在整个事务处理完后提交 checkpoint。
3. 去重窗口：`../dedup/src/dedup.mjs#planReplayDedupWindow`，标定值 `360000ms`（6 分钟）。

详细设计见 [`CDC-DESIGN.md`](./CDC-DESIGN.md)，定量复盘见 `../artifacts/report.md`（平台 artifacts 目录不进入 git 提交）。
