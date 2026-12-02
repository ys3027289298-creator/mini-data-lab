# schema

Schema 演进实验室：兼容性判定、三阶段迁移计划、消息版本号路由、严格/宽松读者对照与确定性重放。

零依赖 Node.js ESM。自检：

```bash
node --test schema/test/          # 本模块 28 个测试（原 12 + 演进扩展 16）
node schema/examples/evolution-demo.mjs   # 事故端到端复盘 + 硬性自检，写 artifacts 证据
node schema/verify.mjs            # 不变量核验 + 复核 artifacts JSON 哈希
```

或在仓库根目录 `bash verify.sh`（全仓 292 个测试 + demo + verify）。

## 三个结论

1. **兼容性判据**：`兼容(old, new) ⇔ 新 schema 能被旧读者解析`（`compatibility()` /
   `compatibilityVerdict()` / `isBackwardCompatible()`）。
   - 兼容：加可选字段（`added_optional`）、非空放宽为可空（`nullable_relaxed`）。
   - 不兼容：删字段（`dropped`）、改类型（`type_changed`）、加必填字段（`added_required`）。
   - 判据锚定旧读者，不是「新代码能跑」——新代码可以读旧数据时补默认值。
2. **三阶段迁移**（`planMigration()` 字符串步骤；`migrationPhases()` 带动作/门禁/回滚）：
   `add <field> nullable` → `backfill <field>` → `make <field> required`，每步可独立回滚；
   配套 `runBackfill()` 幂等回填与 `requiredContractGate()` 覆盖率/队列排空门禁。
3. **消息版本号规则**（`MESSAGE_VERSION_RULE`、`nextMessageVersion()`、`createEnvelope()`、
   `createVersionedConsumer()`、`consumeBatch()`）：消息信封带单调整数 `v`，无版本号的
   历史消息按 `v1` 处理；消费者按 `v` 分派版本 schema + 适配器；线格式变化即 `+1`；
   不认识的未来版本返回 `unsupported_version` 并路由死信，绝不猜解析。

## 读者模式与事故回放

- `parseWithReaderSchema(payload, fields, mode)`：`strict` 遇未知字段立即失败；
  `lenient` 忽略未知字段并登记 `droppedFields`（静默丢失量可计）。
- `buildIncidentMessages()` 生成固定时间线的 240 条混合队列（120 条 v1 / 120 条 v2；
  T=240 生产者升级；旧消费者 3 分钟/条 FIFO；首条 v2 在 T=363 被读到，积压滞后 123 分钟）。
- `replayOldReaderArm()` / `compareReaderModes()` / `replayVersionedArm()`：
  strict 臂 120 失败、0 静默丢失（T=363 首坏即发现）；lenient 臂 240 成功但静默丢
  120 个 `coupon_id`（T=480 审计才发现）；按「发现时间 + 数据丢失量」排序选 strict；
  版本化修复臂 240/240 成功，v3+ 未来消息全部 DLQ。
- `simulateRenameRead()`：字段改名对旧读者等于 `dropped` + `unknown_fields` 双重伤害。
- `replaySchemaEvolution()` / `replayTwice()` / `sha256Fingerprint()`：
  无时钟/随机/网络，同一演进重放两次规范化哈希一致（跨进程产物逐字节相同）。

## 文件

- `src/schema.mjs` — 全部实现（原有 `compatibility`/`planMigration`/`applyChain` 行为不变）。
- `test/schema.test.mjs` — 原有 12 个测试。
- `test/schema-evolution.test.mjs` — 新增 16 个测试。
- `examples/evolution-demo.mjs` — 端到端复盘 demo，产出
  `artifacts/schema-evolution-results.json` 与 `artifacts/schema-evolution-report.txt`。
- `verify.mjs` — 独立核验与证据复核，写 `artifacts/schema-verification.json`。

完整论述见仓库根目录 [`REPORT.md`](../../REPORT.md)。
