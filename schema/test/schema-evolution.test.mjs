// schema 演进扩展测试：兼容性判据、三阶段迁移、消息版本号、strict/lenient 对照、重放确定性
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compatibility,
  compatibilityVerdict,
  isBackwardCompatible,
  COMPAT_CRITERION,
  planMigration,
  migrationPhases,
  runBackfill,
  requiredContractGate,
  applyChain,
  MESSAGE_VERSION_RULE,
  ORDER_SCHEMA_V1,
  ORDER_SCHEMA_V2,
  nextMessageVersion,
  createEnvelope,
  parseWithReaderSchema,
  createVersionedConsumer,
  ORDER_ADAPTERS,
  consumeBatch,
  INCIDENT_SCENARIO,
  buildIncidentMessages,
  replayOldReaderArm,
  rankReaderModes,
  compareReaderModes,
  replayVersionedArm,
  simulateRenameRead,
  couponSource,
  canonicalString,
  sha256Fingerprint,
  replaySchemaEvolution,
  replayTwice,
} from '../src/schema.mjs';

const base = [
  { name: 'id', type: 'int', nullable: false },
  { name: 'name', type: 'text', nullable: true },
];

test('判据公式：新 schema 能被旧读者解析才算兼容', () => {
  assert.equal(COMPAT_CRITERION.id, 'new-schema-parseable-by-old-reader');
  assert.equal(isBackwardCompatible(base, [...base, { name: 'age', type: 'int' }]), true);
  assert.equal(isBackwardCompatible(base, [{ name: 'id', type: 'int' }]), false);
  assert.equal(isBackwardCompatible(base, [{ name: 'id', type: 'text' }, base[1]]), false);
  assert.equal(isBackwardCompatible(base, [...base, { name: 'age', type: 'int', required: true }]), false);
  const v = compatibilityVerdict(base, [...base, { name: 'age', type: 'int', required: true }]);
  assert.equal(v.compatible, false);
  assert.deepEqual(v.breakingKinds, ['added_required']);
});

test('消息版本号规则：线格式变化就递增，纯注释不递增', () => {
  assert.equal(MESSAGE_VERSION_RULE.legacyVersion, 1);
  assert.equal(MESSAGE_VERSION_RULE.currentVersion, 2);
  assert.equal(nextMessageVersion(1, 'field_added'), 2);
  assert.equal(nextMessageVersion(2, 'type_changed'), 3);
  assert.equal(nextMessageVersion(2, 'comment_only'), 2);
  assert.throws(() => nextMessageVersion(0, 'field_added'), /bad current version/);
  assert.throws(() => nextMessageVersion(1, 'mystery_change'), /unknown schema change/);
  const env = createEnvelope({ a: 1 }, { version: 2, id: 'm1' });
  assert.deepEqual(Object.keys(env).sort(), ['id', 'payload', 'topic', 'v']);
  assert.equal(env.v, 2);
});

test('strict 解析未知字段即失败；lenient 忽略并登记丢失字段', () => {
  const schema = [{ name: 'id', type: 'int', nullable: false }];
  const strict = parseWithReaderSchema({ id: 1, extra: 'x' }, schema, 'strict');
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'unknown_fields');
  assert.deepEqual(strict.unknownFields, ['extra']);
  const lenient = parseWithReaderSchema({ id: 1, extra: 'x' }, schema, 'lenient');
  assert.equal(lenient.ok, true);
  assert.deepEqual(lenient.droppedFields, ['extra']);
  assert.equal(lenient.value.extra, undefined);
  const missing = parseWithReaderSchema({}, schema, 'strict');
  assert.equal(missing.code, 'missing_required');
  assert.deepEqual(missing.missingFields, ['id']);
  // strict 下未知字段优先报错，但同时带回缺失必填信号（改名反例的两个方向）
  const both = parseWithReaderSchema({ name: 'n' }, schema, 'strict');
  assert.equal(both.code, 'unknown_fields');
  assert.deepEqual(both.unknownFields, ['name']);
  assert.deepEqual(both.missingFields, ['id']);
  assert.throws(() => parseWithReaderSchema({}, schema, 'bogus'), /unknown reader mode/);
});

test('版本化消费者按 v 分支：v1 缺新字段补 null，v2 保留新字段', () => {
  const consumer = createVersionedConsumer({
    readerSchemas: { 1: ORDER_SCHEMA_V1, 2: ORDER_SCHEMA_V2 },
    adapters: ORDER_ADAPTERS,
    mode: 'strict',
  });
  const v1 = consumer.consume(createEnvelope(
    { order_id: 1, customer: 'a', amount_cents: 100 }, { version: 1 },
  ));
  assert.equal(v1.ok, true);
  assert.equal(v1.version, 1);
  assert.equal(v1.data.coupon_id, null);
  const v2 = consumer.consume(createEnvelope(
    { order_id: 2, customer: 'b', amount_cents: 200, coupon_id: 77 }, { version: 2 },
  ));
  assert.equal(v2.ok, true);
  assert.equal(v2.data.coupon_id, 77);
  // 无信封的历史裸消息按 v1
  const legacy = consumer.consume({ order_id: 3, customer: 'c', amount_cents: 300 });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.version, 1);
  // 未来版本显式拒绝并路由死信，绝不猜解析
  const future = consumer.consume(createEnvelope({ order_id: 4 }, { version: 9 }));
  assert.equal(future.ok, false);
  assert.equal(future.code, 'unsupported_version');
  assert.equal(future.route, 'dead_letter');
  const bad = consumer.consume({ v: 'nope', payload: {} });
  assert.equal(bad.code, 'bad_version');
});

test('混合队列批量消费：240 条 v1/v2 全部由版本分支正确处理', () => {
  const messages = buildIncidentMessages();
  const consumer = createVersionedConsumer({
    readerSchemas: { 1: ORDER_SCHEMA_V1, 2: ORDER_SCHEMA_V2 },
    adapters: ORDER_ADAPTERS,
    mode: 'strict',
  });
  const batch = consumeBatch(consumer, messages.map((m) => m.envelope));
  assert.equal(batch.counts.total, 240);
  assert.equal(batch.counts.ok, 240);
  assert.equal(batch.counts.failed, 0);
  assert.equal(batch.counts.droppedFieldOccurrences, 0);
  const v2 = batch.outcomes.find((o) => o.version === 2);
  assert.equal(v2.data.coupon_id, 9000 + ((v2.seq * 53) % 900));
  const v1 = batch.outcomes.find((o) => o.version === 1);
  assert.equal(v1.data.coupon_id, null);
});

test('事故时间线数字是确定性的：120/120 混存，首条 v2 在 T=363 被旧读者读到', () => {
  const msgs = buildIncidentMessages();
  assert.equal(msgs.length, INCIDENT_SCENARIO.messageCount);
  assert.equal(msgs.filter((m) => m.format === 1).length, 120);
  assert.equal(msgs.filter((m) => m.format === 2).length, 120);
  const firstV2 = msgs.find((m) => m.format === 2);
  assert.equal(firstV2.seq, 120);
  assert.equal(firstV2.enqueuedMin, 240);
  assert.equal(firstV2.consumedMin, 363); // 3*(120+1)：120 条 v1 积压每条 3 分钟
  assert.equal(firstV2.consumedMin - INCIDENT_SCENARIO.producerSwitchMin, 123);
  // 再建一次完全一致
  assert.deepEqual(buildIncidentMessages(), msgs);
});

test('旧严格读者回放：首条 v2 即失败，120 条 v2 全挂但零静默丢失', () => {
  const arm = replayOldReaderArm(buildIncidentMessages(), 'strict');
  assert.equal(arm.processedOk, 120);
  assert.equal(arm.failures, 120);
  assert.equal(arm.firstBadSeq, 120);
  assert.equal(arm.firstBadAtMin, 363);
  assert.equal(arm.detectionTimeMin, 363);
  assert.equal(arm.dataLossFields, 0);
  assert.equal(arm.rejectedMessages, 120); // 可进 DLQ 回放恢复
});

test('旧宽松读者回放：全部解析成功但 120 个 coupon_id 被静默丢弃，审计点 T=480 才发现', () => {
  const arm = replayOldReaderArm(buildIncidentMessages(), 'lenient');
  assert.equal(arm.processedOk, 240);
  assert.equal(arm.failures, 0);
  assert.equal(arm.firstBadSeq, null);
  assert.equal(arm.dataLossFields, 120);
  assert.equal(arm.dataLossRecords, 120);
  assert.equal(arm.silentLostFieldValues, 120);
  assert.equal(arm.auditDetectionAtMin, 480);
});

test('strict vs lenient 按发现时间与数据丢失排序选 strict（且对权重不敏感）', () => {
  const cmp = compareReaderModes();
  assert.equal(cmp.chosen, 'strict');
  assert.deepEqual(cmp.ranking.map((r) => r.reader), ['strict', 'lenient']);
  assert.ok(cmp.ranking[0].score < cmp.ranking[1].score);
  // 即使把发现时间权重调到极大，strict 仍不劣于 lenient（丢失量也更小）
  const rows = [
    { reader: 'strict', detectionTimeMin: 363, dataLossFields: 0 },
    { reader: 'lenient', detectionTimeMin: 480, dataLossFields: 120 },
  ];
  const heavyDetect = rankReaderModes(rows, { lossWeight: 1, detectionWeight: 1000 });
  assert.equal(heavyDetect[0].reader, 'strict');
});

test('版本化修复臂：240 条混合消息全 ok，v3 未来消息全部 DLQ，裸消息按 v1', () => {
  const arm = replayVersionedArm();
  assert.equal(arm.counts.ok, 240);
  assert.equal(arm.counts.failed, 0);
  assert.equal(arm.futureOutcomes.length, 3);
  assert.ok(arm.futureOutcomes.every((o) => o.ok === false && o.code === 'unsupported_version' && o.route === 'dead_letter'));
  assert.equal(arm.legacyOutcome.ok, true);
  assert.equal(arm.legacyOutcome.version, 1);
  assert.equal(arm.v2Sample.data.coupon_id !== null, true);
});

test('改名反例：对旧读者等于删旧字段 + 加未知新字段，兼容性结论为破坏', () => {
  const r = simulateRenameRead(ORDER_SCHEMA_V1, 'customer', 'customer_name', {
    order_id: 1, customer: 'alice', amount_cents: 1500,
  });
  assert.equal(r.verdict.compatible, false);
  assert.ok(r.verdict.breakingKinds.includes('dropped'));
  assert.equal(r.parse.ok, false);
  assert.equal(r.parse.code, 'unknown_fields');
  assert.deepEqual(r.parse.unknownFields, ['customer_name']);
  assert.equal(r.renamedPayload.customer, undefined);
  assert.equal(r.renamedPayload.customer_name, 'alice');
  // 必填字段改名时，旧读者同时看到未知新名 + 缺失旧必填名（两次伤害叠加）
  const r2 = simulateRenameRead(ORDER_SCHEMA_V1, 'amount_cents', 'amount', {
    order_id: 1, customer: 'a', amount_cents: 100,
  });
  assert.equal(r2.parse.code, 'unknown_fields');
  assert.deepEqual(r2.parse.unknownFields, ['amount']);
  assert.deepEqual(r2.parse.missingFields, ['amount_cents']);
});

test('三阶段迁移：加必填拆成 expand/backfill/contract 三步且每步可独立回滚', () => {
  const target = [...base, { name: 'x', type: 'int', required: true }];
  const plan = planMigration(base, target);
  assert.equal(plan.steps.length, 3);
  assert.ok(plan.steps[0].includes('nullable'));
  assert.ok(plan.steps[1].includes('backfill'));
  assert.ok(plan.steps[2].includes('required'));
  const phases = migrationPhases(base, target);
  assert.equal(phases.length, 3);
  assert.deepEqual(phases.map((p) => p.key), ['expand', 'backfill', 'contract']);
  assert.ok(phases.every((p) => typeof p.rollback === 'string' && p.rollback.length > 0));
  assert.ok(phases.every((p) => p.independentRollback === true));
  // 兼容变更只有一步
  assert.deepEqual(planMigration(base, [...base, { name: 'x', type: 'int' }]).steps, ['apply']);
});

test('回填与必填门禁：未回填不放行，120/120 且队列排空后放行', () => {
  const rows = buildIncidentMessages().filter((m) => m.format === 1).map((m) => ({ ...m.raw }));
  assert.equal(rows.length, 120);
  const before = requiredContractGate({ totalRows: 120, filledRows: 0, queueDrained: false, oldFormatMessagesRemaining: 120 });
  assert.equal(before.ready, false);
  assert.equal(before.blockers.length, 2);
  const bf = runBackfill(rows, 'coupon_id', couponSource);
  assert.equal(bf.filled, 120);
  assert.equal(bf.unresolved.length, 0);
  assert.equal(bf.coverage, 1);
  assert.ok(bf.rows.every((r) => typeof r.coupon_id === 'number'));
  const after = requiredContractGate({ totalRows: bf.rows.length, filledRows: bf.filled, queueDrained: true });
  assert.equal(after.ready, true);
  // 幂等：再回填一次不重复计数、值不变
  const again = runBackfill(bf.rows, 'coupon_id', couponSource);
  assert.deepEqual(again.rows, bf.rows);
});

test('版本链原语仍按序应用并拒绝降级', () => {
  assert.deepEqual(applyChain(1, 3, [1, 2, 3, 4]).applied, [2, 3]);
  assert.equal(applyChain(3, 1, [1, 2, 3]).reason, 'downgrade');
  assert.deepEqual(applyChain(2, 2, [1, 2]).applied, []);
});

test('确定性：同一演进重放两次结论与哈希完全一致，且证据可 JSON 序列化', () => {
  const a = replaySchemaEvolution();
  const b = replaySchemaEvolution();
  assert.deepEqual(a, b);
  const twice = replayTwice();
  assert.equal(twice.identical, true);
  assert.equal(twice.hashA, twice.hashB);
  assert.match(twice.hash, /^[0-9a-f]{64}$/);
  assert.equal(sha256Fingerprint(a), twice.hash);
  assert.doesNotThrow(() => JSON.stringify(a));
  // 规范化哈希对键顺序不敏感
  assert.equal(canonicalString({ a: 1, b: { c: 2, d: 3 } }), canonicalString({ b: { d: 3, c: 2 }, a: 1 }));
});

test('复盘证据里三个结论的关键数字被锁死', () => {
  const t = replaySchemaEvolution();
  assert.equal(t.conclusion1_compatibility.verdict.compatible, true);
  assert.equal(t.conclusion2_migration.requiredEndState.phaseCount, 3);
  assert.deepEqual(
    t.conclusion2_migration.requiredEndState.planSteps,
    ['add coupon_id nullable', 'backfill coupon_id', 'make coupon_id required'],
  );
  assert.equal(t.conclusion2_migration.backfill.coverage, 1);
  assert.equal(t.conclusion2_migration.requiredGateAfterBackfillAndDrain.ready, true);
  assert.equal(t.conclusion3_versioning.versionBumpExample.to, 2);
  assert.equal(t.conclusion3_versioning.versionedQueue.ok, 240);
  assert.equal(t.conclusion3_versioning.versionedQueue.failed, 0);
  assert.equal(t.incident_replay.strict_old_reader.dataLossFields, 0);
  assert.equal(t.incident_replay.lenient_old_reader.dataLossFields, 120);
  assert.equal(t.incident_replay.modeComparison.chosen, 'strict');
  assert.equal(t.incident_replay.renameCounterexample.compatible, false);
});
