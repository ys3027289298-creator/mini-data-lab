# mini-data-lab

一组零依赖的 Node.js 数据处理小模块，每个模块自带 `node:test` 自检，覆盖归一化、分箱、宽表、锁、缓存一致性、CDC、聚合等常见数据工程问题。Node 18+ 即可运行，不需要安装依赖。

## 跑全部自检

```bash
node --test
```

也可以只跑某个模块：

```bash
node --test normalize/test/normalize.test.mjs
node --test lock/test/lock.test.mjs
node --test consist/test/consist.test.mjs
node --test cache/test/cache.test.mjs
```

## 排序模型新用户曝光事故的复现脚本

题目对应的三个问题都落在已有模块里，端到端复现（含「两种归一化各算一次」的对照数据与断言）：

```bash
node scripts/incident_demo.mjs
```

脚本会打印对照过程，把结构化结果写到 `artifacts/incident-demo-result.json`，任何一条不变量不满足都会以非零码退出。

## 三个修复与代码位置

1. 归一化分母：`normalize/src/normalize.mjs`
   - `referenceDenominator(values, { method })`：在全量样本上定全体共享的分母，`method: 'max'` 取最大值（极值口径，区分度高但被离群点带跑），`method: 'quantile'` 取 99 分位（默认 `q: 0.99`，稳但高端区分度低）。
   - `normalizeByReference` / `ratioScale`：比值 = 原值 / 共享分母，默认夹到 `[0,1]`，缺失值保留 `null` 而不是当成 0。
   - `compareNormalization`：同一份样本把两种口径各算一次，返回分母、归一化结果和 IQR、上界命中数等对照指标。
   - `normalizeByUserHistory`：复现旧口径（分母 = 每个用户自己的历史最大值），新用户无历史时返回 `reason: 'empty_history'`、分母 0。

2. 宽表增量写与用户维度行锁：`lock/src/lock.mjs`
   - `createUserLocks` / `userLockKey`：在租约锁上包 `user:<userId>` 键，保留 TTL、续期、重入与持有者校验。
   - `createIncrementalWideTable`：注册后立即 `upsertUser` 落一行；同一用户的并发写走每用户 Promise 链串行（行锁语义，峰值并发恒为 1，锁内读-改-写不丢字段），不同用户互不阻塞。

3. 缓存版本一致性：`consist/src/consist.mjs` 与 `cache/src/cache.mjs`
   - `createTableVersion`：宽表元数据版本，每日重建完成后 `rebuild()` 版本加一。
   - `versionsMatch` / `shouldPassthrough`：缓存版本与元数据版本的判定。
   - `createVersionedCache`：缓存条目带写入时的表版本；版本一致命中缓存，不一致或无缓存直接穿透 `loadFromDb` 回源并回填新版本。
