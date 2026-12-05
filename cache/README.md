# cache

`node --test` 跑自检。

## 缓存一致性

基础能力在 `createCache`：TTL 过期、显式删除、双写双删、击穿保护、命中率。

跨服务写不感知缓存时，主动删键必然漏，改用读方按版本校验（见 `createVersionedCache`）：

- `createVersionRegistry`：实体版本表，版本号就是该实体的写入次数，每写一次加一，由写库方维护。
- `createWriteService`：写服务只认识库和版本表，不需要枚举任何缓存键。
- `createVersionedCache`：版本随缓存值一起存，命中路径只多一次内存比较；当前版本低于权威版本就回源重取。
- 不存在的键也缓存（防穿透），用独立的短过期 `nullTtlMs`，由「这类键从无到有的典型间隔」定出（`recommendNullTtl`），避免新建的数据读不到。
- `staleReadProbability` / `invalidationReport`：主动失效下读到旧值的概率 = 漏失效键数 / 总键数；版本校验下恒为零。
- `strategyProfiles` + `rankStrategies`：主动失效（实时但易漏）与版本校验（不漏但每次多读一个版本号）按时效性与实现成本排序。
- `replayHistory`：重放一串读写脚本，同一脚本重放两次必须得到相同的可见值。
