# bench

固定种子、零依赖的 CDC 三结论仿真与证据生成脚本。

## 运行

```bash
npm run bench:cdc
# 或
node bench/cdc-replay-sim.mjs
```

脚本成功时退出码为 0，并写入：

- `artifacts/cdc-capture-sim.json`：语句解析 vs ROW 前后镜像捕获对照；
- `artifacts/cdc-checkpoint-sim.json`：事务边界 checkpoint、240 个崩溃/去重丢失周期、两次重放哈希；
- `artifacts/dedup-window-sim.json`：2,500 个固定种子 horizon 样本与窗口候选覆盖率。

随后运行：

```bash
npm run verify:cdc
```

会执行 `cdc/verify.mjs` 的 API 不变量检查、复核上述 JSON，并写 `artifacts/cdc-verification.json`。

`npm run bench:all` 等价于依次运行 bench 与 verify。

## 确定性

脚本不读取系统时钟、不访问网络；所有随机数来自固定种子 PRNG，TTL 时钟由参数注入。重复运行后证据 JSON 内容应保持一致（本任务已用 sha256 校验）。
