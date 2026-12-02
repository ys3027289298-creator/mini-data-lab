# CDC 一致性设计：范围更新、事务位点与重放去重

本文是 `cdc/src/cdc.mjs` 与 `dedup/src/dedup.mjs` 的设计说明。定量复盘见 `artifacts/report.md`，可执行证据由 `bench/cdc-replay-sim.mjs` 生成。

## 1. 问题模型

主库与数仓的订单支付状态持续不一致，而复制延迟只有数百毫秒。排查得到两个独立漏数点：

1. **范围批量 UPDATE 被语句解析器跳过**。批量修复形如
   `UPDATE orders SET pay_status='PAID' ... WHERE id BETWEEN a AND b`，
   SQL 文本没有主键列表；按语句解析主键的捕获端无法知道实际影响行。
2. **位点按语句提交，而不是按事务提交**。一个事务包含多条语句/多个行事件；崩溃恢复边界错误时，事务尾部可能丢失。

恢复必然产生重复，因此方案必须同时满足：

- 不依赖 SQL 文本推断影响行；
- 位点只在事务边界推进；
- 重复变更有稳定唯一键和幂等目标写入；
- 去重窗口覆盖最大重放 horizon；
- 同一 binlog 重放多次得到同一目标状态。

## 2. 捕获层：ROW binlog 前后镜像

生产配置建议：

```ini
binlog_format = ROW
binlog_row_image = FULL
```

`binlog_row_image=FULL` 会为 UPDATE 提供完整 before/after 镜像；即使使用 MINIMAL，也应确保解析器能从主键列的前后镜像取得 PK。

解码模型：

```js
decodeBinlogChanges(transactions, {
  primaryKeys: { orders: 'id', order_payments: 'payment_id' },
})
```

每个 binlog 行事件被展开为一个 change：

```js
{
  table, pk, pkValues, beforePk,
  op: 'insert' | 'update' | 'delete',
  before, after,
  key: `${table}:${pk}@${versionOrCoordinate}`,
  txnId,
  binlog: { file, fileSeq, commitPos, eventPos, eventIndex, rowIndex, coordinate },
  order: { fileSeq, commitPos, eventPos, eventIndex, rowIndex, seq }
}
```

关键规则：

- 批量 UPDATE 的多行来自同一个 `UpdateRowsEvent.rows`，逐行输出，不把整条语句当作一个变更；
- INSERT 使用 after 镜像，DELETE 使用 before 镜像，UPDATE 同时保留前后镜像；
- 主键更新时记录 `beforePk`，目标端先删除旧 PK 再写入新 PK；
- 旧的 `parseMutationStatement` 只作为事故基线对照，不用于正确捕获路径。

### 排序

同一主键的应用顺序由 binlog 坐标决定：

```text
fileSeq → commitPos → eventPos → eventIndex → rowIndex → seq
```

如果表有单调递增版本列，可把版本号放入唯一键；如果没有，例如只有会被批量修复统一刷新的 `updated_at`，则使用 binlog coordinate。业务时间不能作为同一秒内多行的全序。

## 3. 位点层：事务边界 checkpoint

Checkpoint token：

```js
{
  kind: 'transaction',
  txnId,
  file,
  fileSeq,
  position, // MySQL 中对应事务提交事件/XID 的 binlog 位置
  commitSeq
}
```

消费一个事务的顺序：

1. 确认事务状态为 committed；回滚事务不推进位点；
2. 若 checkpoint 已覆盖该事务坐标，跳过；
3. 按 `compareBinlogOrder` 处理事务内所有 changes；
4. 每条 change 先去重，再执行幂等目标写入；
5. 全部成功后提交 checkpoint。

崩溃点与恢复行为：

| 崩溃点 | 持久状态 | 恢复动作 |
|---|---|---|
| 事务应用中途 | 旧 checkpoint；部分目标行/去重记录 | 从旧事务边界整事务重放 |
| 全部应用后、checkpoint 前 | 目标事务效果已在；checkpoint 仍旧 | 整事务重放；重复键去重或幂等写入 |
| checkpoint 后 | 新 checkpoint | 从下一事务继续 |

这是 at-least-once 语义。正确性不依赖“不重复”，而依赖重复后终态不变。

生产实现可把 checkpoint 放在连接器元数据表、Redis/WAL 或目标库事务中；若批量刷新 checkpoint，也只能推进到**已完整应用的事务边界**，并把最大回退幅度纳入去重窗口计算。

## 4. 幂等与去重

### 4.1 唯一键

```text
dedupKey = tableName + ':' + primaryKey + '@' + versionOrBinlogCoordinate
```

- `tableName` 防止不同表主键碰撞；
- `primaryKey` 支持复合主键；
- `version` 优先使用单调版本；缺失时使用 binlog coordinate，保证同一源变更在重放中键不变。

### 4.2 目标写入

参考目标 `createRowChangeTarget` 对行存储实现：

- insert/update：按新 PK 写完整 after 行；
- delete：按 PK 删除；
- PK 变更：删旧 PK + 写新 PK。

生产数仓/MySQL 应使用 merge/upsert：

```sql
INSERT INTO dwd_order (...) VALUES (...)
ON DUPLICATE KEY UPDATE
  pay_status = VALUES(pay_status),
  updated_at = VALUES(updated_at),
  ...;
```

删除使用幂等 `DELETE ... WHERE pk=?`。去重台账建议持久化到目标库唯一键表或可靠 KV；进程内 TTL 账本只是参考实现和测试模型。

### 4.3 窗口标定

```text
R_max = maxCheckpointRollbackMs + maxRecoveryOverheadMs + maxClockSkewMs
W     = ceil(R_max × (1 + safetyMargin) / roundToMs) × roundToMs
W / R_max - 1 <= 0.2
```

本任务固定种子仿真采用：

- `maxCheckpointRollbackMs = 300000`
- `maxRecoveryOverheadMs = 25000`
- `maxClockSkewMs = 5000`
- `R_max = 330000`
- `safetyMargin = 0.05`
- `roundToMs = 30000`

得到 `W = 360000ms`（6 分钟），相对边界放大 9.09%。2,500 个固定种子 horizon 样本中实测最大 328,203ms，360s 窗口识别率 100%。

上线时应使用真实 checkpoint 回退指标、重启恢复耗时和 NTP 偏差重新计算；规划器会拒绝超过 20% 放大的取整结果。

## 5. 确定性与验证

- 新增 18 个测试，全仓 `node --test` 294/294 通过；
- `bench/cdc-replay-sim.mjs` 生成捕获、崩溃恢复、窗口标定三份 JSON；
- `cdc/verify.mjs` 提供无 test runner 的快速核验；
- 固定种子 + 注入时钟使证据 JSON 可逐字节复跑；
- 同一份 binlog 两次全新重放、重复投递、崩溃恢复、去重账本丢失四种路径均收敛到同一 SHA-256 状态。

## 6. 生产落地检查单

- [ ] `binlog_format=ROW`，确认 `binlog_row_image` 能提供主键/前后镜像；
- [ ] 捕获器按 row event 展开，删除所有“解析 SQL WHERE 主键列表”的正确路径依赖；
- [ ] 批量 DML 后用行数对账：源库受影响行数 = CDC 输出 change 数；
- [ ] checkpoint 只在事务全部 change 应用后推进到事务提交坐标；
- [ ] 消费端使用稳定 `table+pk+version/coordinate` 键；
- [ ] 目标表有主键/唯一约束和幂等 upsert/delete；
- [ ] 去重窗口由实测最大 replay horizon 计算，且规划误差 ≤20%；
- [ ] 用固定 binlog fixture 做两次重放哈希验收，并把崩溃注入纳入 CI。
