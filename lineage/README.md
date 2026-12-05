# lineage

`node --test` 跑自检。

- `src/lineage.mjs` — 血缘图：上下游追溯、影响分析、环检测
- `src/collect.mjs` — 自动采集：从实际执行的 SQL 解析血缘边（纯函数，同一份 SQL 重放两次给同样的边）、字段级覆盖率（有血缘字段数 / 总字段数）、sql_text 与 engine_meta 两种采集方式按覆盖率与接入成本排序选型、最后读取时间记录与废弃判定、废弃字段连同下游清理
- ORM 生成的参数化查询日志里看不出表名，走 `orm` 模块的 `createAccessProbe` 在 ORM 层埋点，实体到表的映射由元数据定出
