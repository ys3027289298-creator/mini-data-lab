# rollup

预聚合模块：粒度归桶、增量合并、迟到判定、时间窗对齐，以及小时表/天表一致性对账模型。

`node --test` 跑自检（本模块测试：`test/rollup.test.mjs` 既有 10 项 + `test/reconcile.test.mjs` 对账模型 19 项）。

## 小时/天聚合一致性复盘（reconcile）

`src/reconcile.mjs` 是本次任务的确定性修复模型（由 `src/rollup.mjs` 末尾 `export *` 统一导出）：

- **统一归桶键**：所有层只由同一个时间字段决定归属 —— `start_ts`（访问开始/事件时间），
  式子 `bucket_L(r) = floor(r.start_ts / G_L) * G_L`；旧天表误用 `end_ts` 是小时合计与天表对不上的根因。
- **回补窗口**：`W = ceil_to_hour(max(ingest_ts - start_ts))`，夹具实测常规最大迟到 5h40m → `W = 6h = 360min`；
  窗口内迟到数据幂等整桶重算回补，超过窗口的 `v_corr_26h`/`v_corr_30h` 进修正表并打标，不静默丢弃。
- **去重层级**：明细层带 `visit_id`（行唯一）与 `user_id`（去重键），去重在最高层（天表/看板）对可合并 ID 集合取并集；
  分层 distinct 计数相加会重复计数（夹具 D3：朴素 Σ小时UV=322 vs 顶层并集 UV=100，虚增 222）；
  大基数可用内置确定性 HyperLogLog（p=12，寄存器取 max 合并）。
- **确定性契约**：固定种子夹具 + 纯函数，无 `Date.now()`/`Math.random()`；同批数据重算两次规范摘要逐字节一致，指纹 `3e4135f1`（以 `buildResults()` 实跑为准）。

## 命令

```bash
node --test rollup/test/reconcile.test.mjs   # 只跑对账模型测试
node rollup/examples/run-reconcile-demo.mjs            # 16 项硬性自检 + 打印复盘报告
node rollup/examples/run-reconcile-demo.mjs --write     # 生成 rollup/rollup-results.json 与 artifacts/ 副本、conclusions.json
node rollup/verify.mjs                                 # 产物漂移 + 重放 + 三结论锁定
bash verify.sh                                         # 全仓测试 + 生成结果 + 校验 + 跨进程重放 cmp
```

机器可读结论见 `rollup/rollup-results.json`（三结论在 `conclusions.threeConclusions`），
人类可读复盘见仓库根目录 `REPORT.md` 与 `artifacts/rollup-results.txt`。
