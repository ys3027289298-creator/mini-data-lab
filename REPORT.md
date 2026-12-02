# Schema 演进事故复盘：兼容性判据、三阶段迁移、消息版本号

任务 UID：`reczz28gZZ3bBCtY` ｜ 模块：[`schema/`](./schema/README.md) ｜ 运行：`bash verify.sh`

> 线上事故：订单表加了一个字段，新代码往订单消息里多塞了一个字段；上线后旧版本服务
> 反序列化失败。根因是旧代码用**严格模式**——收到不认识的字段就抛异常。本报告把题目
> 的三个结论做成**可运行、可测试、可重放**的实现，所有数字由
> [`schema/src/schema.mjs`](./schema/src/schema.mjs) 的固定时间线回放算出，并被测试锁死。
> 同一份 schema 演进重放两次（乃至跨进程）结论与证据哈希完全一致。

## 结论一：兼容性判据 —— 「新 schema 能被旧读者解析」才算兼容

判据写成式子：

```
compatible(oldSchema, newSchema)  ⇔  新 schema 的线格式能被旧读者按它既有规则解析
```

方向是**旧读者读新数据**（backward compatibility），判据锚定「旧读者」，而不是
「新代码能跑」——新代码读旧数据时可以给缺失字段补默认值，所以新代码跑通完全不代表
旧版本服务不挂。实现：`compatibility(oldFields, newFields)` 返回逐字段 issue 与
`breaking` 总判定，`compatibilityVerdict()` 输出可哈希的规范结论。

| 变更 | 判定 | issue kind | 理由 |
|---|---|---|---|
| 加可选字段（`nullable`/无 `required`） | ✅ 兼容 | `added_optional` | 旧读者忽略未声明字段（宽松）或……见下文严格模式 |
| 非空放宽为可空 `nullable: false → true` | ✅ 兼容 | `nullable_relaxed` | 新数据不再产生旧读者无法处理的约束收紧 |
| 删字段 | ❌ 不兼容 | `dropped` | 旧读者若依赖该字段/位置语义会失配 |
| 改类型 | ❌ 不兼容 | `type_changed` | 同一字段线编码语义改变，反序列化类型错误 |
| 加必填字段（`required: true`） | ❌ 不兼容 | `added_required` | 旧数据/旧消息没有该字段，旧读者无法满足 |

**对本次事故的定性**：新代码加的是**可选**字段 `coupon_id`，按判据在 schema 层
`compatible = true`（测试与 demo 均锁定）。线上之所以挂，是三个运行时因素叠加：
① 旧服务的解析器是**严格模式**，把「schema 上兼容的新增可选字段」当成未知字段异常；
② 消息没有版本号，旧消费者无法区分格式；③ 发布顺序与队列滞留使旧消费者在升级后
仍读到大量新格式消息。所以判据没有错，错在把「schema 兼容」等同于「任意旧实现都能
解析」——严格模式的旧实现比判据更挑。这正是结论三要用版本号 + 读者策略解决的问题。

## 结论二：三阶段迁移 —— expand → backfill → contract，每步独立回滚

先改 schema 还是先改代码都有窗口：先改 schema，中间旧代码读新数据会挂；先发代码，
新代码读旧数据缺字段也会挂。正确路径是把「加必填字段」这种目标拆成三步
（`planMigration()` 输出字符串步骤，`migrationPhases()` 给出动作/门禁/回滚）：

| 阶段 | 动作 | 进入下一阶段的门禁 | 独立回滚 |
|---|---|---|---|
| **1. Expand 加可选字段** | `add <field> nullable`：字段先以可空加入；新代码写该字段，读旧数据缺失时用默认值；**消息侧先部署版本感知消费者**（能读 v1/v2） | 新代码已兼容缺失；新消费者已上线 | 该步向后兼容，回退代码即可，空列保留不影响旧读者 |
| **2. Backfill 回填** | `backfill <field>`：用权威数据源幂等回填全部历史行（`runBackfill()`） | 覆盖率 = 100%，无 unresolved 主键 | 列仍可空；回填可幂等重跑，失败不影响在线读写 |
| **3. Contract 改必填** | `make <field> required`：覆盖率 100% **且队列旧格式消息排空**后，标记 `required`/`NOT NULL`，生产者保证非空（`requiredContractGate()`） | 回填覆盖率 100% 且旧格式消息剩余 0 | 把 `required` 改回 `nullable`（放宽约束）即回到阶段 2 |

本次回放以事故流中的 120 条 v1 历史订单为回填对象：

```
回填结果: filled=120/120, unresolved=0, coverage=100%
必填门禁(回填前): ready=false —— 覆盖率 0.0% < 100%；队列仍有 120 条旧格式消息
必填门禁(回填+排空后): ready=true
计划步骤: ["add coupon_id nullable", "backfill coupon_id", "make coupon_id required"]  # 恰好 3 步
```

删字段对应两步（`stop reading <f>` → `drop <f>`），改类型对应四步
（加 `<f>_v2` → 双写 → 迁移读者 → 删旧 `<f>`），本质都是 expand/contract 的变体。

## 结论三：消息版本号规则 —— 信封带 `v`，消费者按版本分支

队列里消息可能滞留数小时：生产者升级了、消费者还没升级，期间新旧格式混在同一队列。
规则（`MESSAGE_VERSION_RULE` + `createEnvelope()` + `createVersionedConsumer()`）：

1. **每条消息是统一信封** `{ topic, v, id, payload }`，`v` 是**单调递增整数**（不用
   易冲突的日期/字符串）；本任务订单格式 `v1`（`order_id/customer/amount_cents`）
   → 加 `coupon_id` 后 `v2`。
2. **线格式形态一变就 `v+1`**（`nextMessageVersion()`）：字段增删、类型变化、
   必填变化都递增；纯注释/不改线格式的约束放宽不递增。**兼容的加可选字段也递增**——
   因为旧严格读者照样不认识它，版本分支是给新消费者做分派用的。
3. **消费者按 `envelope.v` 分派**到该版本的 reader schema 与 adapter
   （`ORDER_ADAPTERS`），把各版本载荷规范化成当前内部模型：v1 缺 `coupon_id` 补
   `null`，v2 保真保留。
4. **缺少 `v` 的历史裸消息按 `v1` 处理**（版本化改造前已在队列里的消息）。
5. **不认识的版本（未来 v3+）显式拒绝**：返回 `unsupported_version`、`route:
   dead_letter` 并告警，**绝不靠猜解析**；坏版本号返回 `bad_version`。

### 固定时间线回放（零时钟/零随机/零网络）

`buildIncidentMessages()` 生成 240 条消息：每 2 分钟入队一条；T=240 生产者升级，
此后消息为 v2 —— 恰好 **120 条 v1（seq 0–119）/ 120 条 v2（seq 120–239）**；
旧消费者 3 分钟/条 FIFO（慢于到达，积压增长），消费时钟
`consumedMin(seq)=max(enqueuedMin, prev+3)=3(seq+1)`。第一条 v2（seq=120）在
**T=363** 才被旧读者读到，即生产者升级后积压排空滞后 **123 分钟（约 2 小时）**——
量化了「队列存几小时、新旧混存」的窗口。

### 严格模式 vs 宽松模式：各算一次发现时间与数据丢失量

同一混合流、同一个只有 v1 schema 的旧读者，两种解析策略各重放一次
（`replayOldReaderArm()` / `compareReaderModes()`）：

| 指标 | 严格模式 `strict` | 宽松模式 `lenient` |
|---|---|---|
| 解析成功 / 总数 | 120 / 240（v1 全过） | 240 / 240 |
| 反序列化失败 | **120**，首坏 seq=120 @ T=363 | 0（解析层无信号） |
| 故障发现时间 | **T=363**，首条坏消息即时抛异常+告警 | 解析永不报错；只能靠 T=480 的字段质量审计发现 |
| 静默数据丢失 | **0 字段**（拒绝进 DLQ，修复后可回放恢复） | **120 个 `coupon_id` 字段值被静默丢弃**（120 条 v2 的订单优惠券关联永久丢失） |
| 可用性代价 | 120 条消息短时被拒/重试 | 零拒绝 |

按题目要求以**故障发现时间 + 数据丢失量**两项排序（`rankReaderModes()`，
`score = lossFields×1000 + detectionMin`）：strict score=**363**，lenient
score=**120480**，**选 strict**；把发现时间权重调到极大（lossWeight=1,
detectionWeight=1000）结论仍不变（strict 在两项上都不劣）。订单/资金域数据正确性
优先，宽松模式的「容错」实为静默丢数据。

**但生产形态不是「旧严格读者硬扛」**，而是三者结合（`replayVersionedArm()` 验证）：

- strict 内核：已知版本内按 schema 严格校验，未知形态立即暴露；
- 版本适配器：v1/v2 各自的字段集合都「认识」，混合队列 **240/240 全部成功、
  0 失败、0 字段丢失**，v2 的 `coupon_id` 保真、v1 补 `null`；
- 未知/未来版本进 DLQ：v3/v4/v5 三条消息全部 `unsupported_version → dead_letter`；
- 无信封 legacy 消息按 v1 正常消费。

取舍如实记录：兼容性做得足（每版本适配器 + 三阶段迁移）则变更慢、需要维护版本表；
只求快（直接加字段、靠宽松模式忽略）则随时可能打挂旧版本或静默丢数据。

## 反例：字段改名 = 两次不兼容叠加

「把 `customer` 改名为 `customer_name`」看起来只是改名，对旧读者却是
**删了一个字段 + 加了一个字段**（`simulateRenameRead()` 可执行验证）：

```
compatibility(customer -> customer_name): compatible=false, breakingKinds=["dropped"]
旧严格读者读改名后消息: code=unknown_fields, unknownFields=["customer_name"]
（若改名的是必填字段 amount_cents -> amount，同时还报 missingFields=["amount_cents"]）
```

即旧 schema 里的旧名消失（`dropped` 破坏），新名对严格读者又是未知字段
（`unknown_fields` 异常）——两个方向的伤害叠加。安全做法仍是 expand 路径：
加 `customer_name` 可选 → 双写新旧名 → 按旧名回填新名 → 迁移读者 → 最后删
`customer`。

## 确定性与验证证据

- `replayTwice()` 对同一演进跑两遍：`identical=true`，两次 sha256 相同
  （规范化 JSON 键排序后哈希）；demo 连续两个**独立进程**产出的
  `artifacts/schema-evolution-results.json` 与 `...-report.txt` **逐字节相同**。
- 证据文件由 `schema/verify.mjs` 复核：trace 哈希可由当前代码复算，且与落盘证据
  一致（8 项核验全过），结果写 `artifacts/schema-verification.json`。
- 测试：`node --test` 全仓 **292 / 292 通过**（既有 24 模块 276 个测试零改动；
  schema 模块原有 12 个 + 新增 `schema/test/schema-evolution.test.mjs` 16 个）。
- 一键验收：`bash verify.sh`（全量测试 → 端到端 demo（硬性自检 ALL PASS）→ verify 证据复核），退出码 0。

## 交付物清单

| 文件 | 内容 |
|---|---|
| [`schema/src/schema.mjs`](./schema/src/schema.mjs) | 兼容性判定、迁移计划/阶段、版本链；新增版本信封/消费者、读者模式解析、事故回放、模式排序、改名分析、确定性重放与哈希 |
| [`schema/test/schema.test.mjs`](./schema/test/schema.test.mjs) | 原有 12 个测试（未改动） |
| [`schema/test/schema-evolution.test.mjs`](./schema/test/schema-evolution.test.mjs) | 新增 16 个测试，锁死全部关键数字与确定性 |
| [`schema/examples/evolution-demo.mjs`](./schema/examples/evolution-demo.mjs) | 事故端到端复盘 + 22 项硬性自检（全 PASS），写 JSON/文本证据 |
| [`schema/verify.mjs`](./schema/verify.mjs) | 独立不变量核验 + 证据哈希复核 |
| [`verify.sh`](./verify.sh) / [`package.json`](./package.json) | 一键验证入口与 `test`/`demo:schema`/`verify:schema`/`verify` 脚本 |
| [`schema/README.md`](./schema/README.md) | 模块 API 与运行说明 |
| `artifacts/schema-evolution-results.json` / `schema-evolution-report.txt` / `schema-verification.json` | 运行产物（本地证据，不入库） |
