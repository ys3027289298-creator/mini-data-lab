#!/usr/bin/env node
// 订单表加字段事故 —— schema 演进三结论端到端复盘与确定性重放
// 直接运行：node schema/examples/evolution-demo.mjs
//
// 覆盖题目全部要点：
//   1) 兼容性判据：兼容 ⇔ 新 schema 能被旧读者解析（加可选兼容；删/改类型/加必填破坏）
//   2) 三阶段迁移：加可选 nullable + 新代码兼容缺失 -> 回填 -> 改必填，每步可独立回滚
//   3) 消息版本号：信封带 v，消费者按版本分支；无版本历史消息按 v1；未知版本进 DLQ
//   4) 严格模式 vs 宽松模式：同一 240 条混合队列各重放一次，算故障发现时间与数据丢失量并排序
//   5) 字段改名反例：对旧读者 = 删旧字段 + 加未知字段，两个方向伤害叠加
//   6) 同一份演进重放两次：规范化哈希一致
// 产物：artifacts/schema-evolution-results.json、artifacts/schema-evolution-report.txt
// 脚本不读时钟、不发网络、不用随机数；连续运行产物内容应一致。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {
  COMPAT_CRITERION,
  ORDER_SCHEMA_V1,
  ORDER_SCHEMA_V2,
  MESSAGE_VERSION_RULE,
  compatibilityVerdict,
  planMigration,
  migrationPhases,
  runBackfill,
  requiredContractGate,
  couponSource,
  buildIncidentMessages,
  replayOldReaderArm,
  compareReaderModes,
  replayVersionedArm,
  simulateRenameRead,
  replayTwice,
  sha256Fingerprint,
} from '../src/schema.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const artifactsDir = path.join(root, 'artifacts');
fs.mkdirSync(artifactsDir, { recursive: true });

const lines = [];
const log = (s = '') => { lines.push(s); console.log(s); };
const hr = (t) => log(`\n===== ${t} =====`);

let failedChecks = 0;
function check(name, fn) {
  try {
    fn();
    log(`  [PASS] ${name}`);
  } catch (e) {
    failedChecks += 1;
    log(`  [FAIL] ${name} -> ${e?.message ?? String(e)}`);
  }
}

const headline = [];
const say = (s) => { headline.push(s); log(s); };

// ---------- 事故现场 ----------
hr('0. 事故还原：订单表新增字段，旧版本服务反序列化失败');
log('旧订单 schema v1（旧服务严格模式：收到未声明字段直接抛异常）：');
for (const f of ORDER_SCHEMA_V1) log(`  - ${f.name}: ${f.type}${f.nullable === false ? ' NOT NULL' : ' NULL'}`);
log('新代码上线后往消息里多塞了一个可选字段 coupon_id（v2）：');
for (const f of ORDER_SCHEMA_V2.filter((x) => x.name === 'coupon_id')) {
  log(`  + ${f.name}: ${f.type} NULL（可选）`);
}
log('故障链：新生产者已升级 -> 队列里新旧格式混存数小时 -> 旧严格消费者读到带 coupon_id 的消息 -> unknown field -> 反序列化异常。');

// ---------- 结论一：兼容性判据 ----------
hr('1. 结论一 · 兼容性判据：新 schema 能被旧读者解析');
log(`判据式子：${COMPAT_CRITERION.formula}`);
const incidentVerdict = compatibilityVerdict(ORDER_SCHEMA_V1, ORDER_SCHEMA_V2);
log(`本次变更（v1 -> v2 加可选 coupon_id）：compatible = ${incidentVerdict.compatible}，issues = ${incidentVerdict.issues.map((i) => `${i.kind}:${i.field}`).join(', ')}`);
log('=> schema 层它是兼容的；线上报错不是判据错了，而是旧读者的严格解析策略 + 消息没有版本分支 + 发布顺序共同造成。');

const probe = [
  ['加可选字段', ORDER_SCHEMA_V1, ORDER_SCHEMA_V2, true],
  ['删字段', ORDER_SCHEMA_V1, [{ name: 'order_id', type: 'int', nullable: false }, { name: 'customer', type: 'text', nullable: true }], false],
  ['改类型', ORDER_SCHEMA_V1, ORDER_SCHEMA_V1.map((f) => (f.name === 'amount_cents' ? { ...f, type: 'text' } : f)), false],
  ['加必填字段', ORDER_SCHEMA_V1, [...ORDER_SCHEMA_V1, { name: 'coupon_id', type: 'int', required: true }], false],
  ['放宽非空为可空', [{ name: 'id', type: 'int', nullable: false }], [{ name: 'id', type: 'int', nullable: true }], true],
];
for (const [label, oldS, newS, expect] of probe) {
  const v = compatibilityVerdict(oldS, newS);
  log(`  ${label.padEnd(10)} -> compatible=${v.compatible}（期望 ${expect}）${v.breakingKinds.length ? ` 破坏类型: ${v.breakingKinds.join(',')}` : ''}`);
  check(`判据探针：${label}`, () => assert.equal(v.compatible, expect));
}
check('事故变更按判据为兼容', () => assert.equal(incidentVerdict.compatible, true));
check('判据锚定旧读者而非新代码', () => assert.equal(COMPAT_CRITERION.id, 'new-schema-parseable-by-old-reader'));

// ---------- 结论二：三阶段迁移 ----------
hr('2. 结论二 · 三阶段迁移：加可选 -> 回填 -> 改必填');
const requiredEnd = ORDER_SCHEMA_V2.map((f) => (f.name === 'coupon_id' ? { ...f, nullable: false, required: true } : f));
const incidentPlan = planMigration(ORDER_SCHEMA_V1, ORDER_SCHEMA_V2);
const requiredPlan = planMigration(ORDER_SCHEMA_V1, requiredEnd);
const phases = migrationPhases(ORDER_SCHEMA_V1, requiredEnd);
log(`事故当天的可选加字段计划：${JSON.stringify(incidentPlan.steps)}（兼容变更一步 apply）`);
log(`目标终态（coupon_id 必填）计划，共 ${requiredPlan.steps.length} 步：`);
requiredPlan.steps.forEach((s, i) => log(`  阶段 ${i + 1}: ${s}`));
log('结构化阶段（动作 / 门禁 / 回滚）：');
for (const p of phases) {
  log(`  [${p.phase}] ${p.title}`);
  log(`       动作: ${p.action}`);
  log(`       门禁: ${p.gate}`);
  log(`       回滚: ${p.rollback}`);
}
check('三阶段步骤数 = 3 且顺序正确', () => assert.deepEqual(requiredPlan.steps, [
  'add coupon_id nullable', 'backfill coupon_id', 'make coupon_id required',
]));
check('每个阶段都带独立回滚方案', () => assert.ok(phases.every((p) => p.independentRollback && p.rollback.length > 0)));

// 回填与门禁（用事故流里的 120 条 v1 历史订单）
const messages = buildIncidentMessages();
const historical = messages.filter((m) => m.format === 1).map((m) => ({ ...m.raw }));
const backfill = runBackfill(historical, 'coupon_id', couponSource);
const gateBefore = requiredContractGate({ totalRows: historical.length, filledRows: 0, queueDrained: false, oldFormatMessagesRemaining: 120 });
const gateAfter = requiredContractGate({ totalRows: backfill.rows.length, filledRows: backfill.filled, queueDrained: true });
log(`回填：${backfill.filled}/${backfill.total} 行补齐 coupon_id，unresolved=${backfill.unresolved.length}，覆盖率=${(backfill.coverage * 100).toFixed(0)}%`);
log(`必填门禁（回填前）ready=${gateBefore.ready}：${gateBefore.blockers.join('；')}`);
log(`必填门禁（回填+队列排空后）ready=${gateAfter.ready}`);
check('回填 120/120 无遗漏', () => assert.equal(backfill.filled, 120));
check('回填前必填门禁不放行', () => assert.equal(gateBefore.ready, false));
check('回填且排空后门禁放行', () => assert.equal(gateAfter.ready, true));

// ---------- 结论三：消息版本号 ----------
hr('3. 结论三 · 消息版本号规则与按版本分支');
log('规则常量：');
log(`  信封字段: ${MESSAGE_VERSION_RULE.versionField}（版本号）+ ${MESSAGE_VERSION_RULE.envelopeField}（载荷）`);
log(`  历史裸消息视为 v${MESSAGE_VERSION_RULE.legacyVersion}；当前线格式 v${MESSAGE_VERSION_RULE.currentVersion}`);
log(`  递增时机: ${MESSAGE_VERSION_RULE.bumpKinds.join(' / ')}（线格式一变就 +1，兼容的加可选字段也不例外）`);
log(`  未知版本: ${MESSAGE_VERSION_RULE.unknownVersionRule}`);
const versioned = replayVersionedArm(messages);
log(`版本化消费者处理同一混合队列：total=${versioned.counts.total} ok=${versioned.counts.ok} failed=${versioned.counts.failed} droppedFields=${versioned.counts.droppedFieldOccurrences}`);
log(`  v2 样本 seq=${versioned.v2Sample.seq} coupon_id=${versioned.v2Sample.data.coupon_id}（新字段到达内部模型）`);
log(`  v1 样本 seq=${versioned.v1Sample.seq} coupon_id=${versioned.v1Sample.data.coupon_id}（缺失补 null）`);
log(`  无信封历史消息 -> ok=${versioned.legacyOutcome.ok}, 按 v${versioned.legacyOutcome.version} 解析`);
for (const f of versioned.futureOutcomes) {
  log(`  未来版本 v${f.version} -> ok=${f.ok}, code=${f.code}, route=${f.route}`);
}
check('版本化臂 240 条混合消息全部成功', () => assert.equal(versioned.counts.ok, 240));
check('v2 新字段保真、v1 缺省为 null', () => {
  assert.notEqual(versioned.v2Sample.data.coupon_id, null);
  assert.equal(versioned.v1Sample.data.coupon_id, null);
});
check('未来版本全部显式拒绝进 DLQ', () => assert.ok(versioned.futureOutcomes.every((o) => !o.ok && o.code === 'unsupported_version' && o.route === 'dead_letter')));
check('无信封 legacy 消息按 v1 处理', () => assert.equal(versioned.legacyOutcome.version, 1));

// ---------- strict vs lenient 对照 ----------
hr('4. 严格模式 vs 宽松模式：同一队列各重放一次');
const strictArm = replayOldReaderArm(messages, 'strict');
const lenientArm = replayOldReaderArm(messages, 'lenient');
const cmp = compareReaderModes(messages);
const stream = {
  total: messages.length,
  v1: messages.filter((m) => m.format === 1).length,
  v2: messages.filter((m) => m.format === 2).length,
  firstV2Seq: messages.find((m) => m.format === 2).seq,
  firstV2ConsumedMin: messages.find((m) => m.format === 2).consumedMin,
};
log(`固定时间线：${stream.total} 条（v1=${stream.v1} / v2=${stream.v2}），每 2 分钟入队；T=240 生产者升级；旧消费者 3 分钟/条 FIFO。`);
log(`第一条 v2（seq=${stream.firstV2Seq}）在 T=${stream.firstV2ConsumedMin} 才被旧读者读到（升级后积压滞后 ${stream.firstV2ConsumedMin - 240} 分钟）——这就是「队列存了几小时、新旧混存」。`);
log('');
log('  指标                严格模式 strict        宽松模式 lenient');
log(`  解析成功/总数       ${String(strictArm.processedOk).padStart(4)}/${strictArm.total}              ${String(lenientArm.processedOk).padStart(4)}/${lenientArm.total}`);
log(`  反序列化失败        ${String(strictArm.failures).padStart(4)}（首坏 seq=${strictArm.firstBadSeq} @T=${strictArm.firstBadAtMin}）   ${String(lenientArm.failures).padStart(4)}（无解析信号）`);
log(`  故障发现时间(分钟)  ${String(strictArm.detectionTimeMin).padStart(4)}（首条坏消息即时异常）     审计 T=${lenientArm.auditDetectionAtMin}（解析层永不报错）`);
log(`  静默丢失字段数      ${String(strictArm.dataLossFields).padStart(4)}（拒绝而非丢弃，可 DLQ 回放）   ${String(lenientArm.dataLossFields).padStart(4)}（${lenientArm.dataLossRecords} 条 v2 的 coupon_id 永久丢弃）`);
log('');
log('排序（发现时间 + 数据丢失量，lossWeight=1000/detectWeight=1）：');
for (const r of cmp.ranking) log(`  #${cmp.ranking.indexOf(r) + 1} ${r.reader.padEnd(7)} score=${r.score}（detection=${r.detectionTimeMin}, lossFields=${r.dataLossFields}, rejected=${r.rejectedMessages}）`);
say(`选择：${cmp.chosen}。${cmp.rationale}`);
log('取舍如实记录：strict 的代价是 120 条坏消息被拒绝（可用性短时下降，但进 DLQ、修复后可回放，不丢数据）；lenient 换来零拒绝却静默丢掉 120 个订单优惠券关联。');
log('工程落点：strict 内核（未知形态即报错）+ 消息版本适配器（已知版本内字段都认识）+ 未知版本 DLQ，同时拿到早发现与兼容混存。');
check('strict 首坏在 seq=120/T=363', () => {
  assert.equal(strictArm.firstBadSeq, 120);
  assert.equal(strictArm.firstBadAtMin, 363);
  assert.equal(strictArm.failures, 120);
  assert.equal(strictArm.dataLossFields, 0);
});
check('lenient 静默丢失 120 字段且无解析失败', () => {
  assert.equal(lenientArm.failures, 0);
  assert.equal(lenientArm.dataLossFields, 120);
  assert.equal(lenientArm.silentLostFieldValues, 120);
});
check('两项指标排序选出 strict', () => assert.equal(cmp.chosen, 'strict'));

// ---------- 改名反例 ----------
hr('5. 反例 · 字段改名不是「改一个名字」');
const rename = simulateRenameRead(ORDER_SCHEMA_V1, 'customer', 'customer_name', {
  order_id: 10_001, customer: 'alice', amount_cents: 1500,
});
log(`改名 customer -> customer_name 的兼容性结论：compatible=${rename.verdict.compatible}，breakingKinds=${rename.verdict.breakingKinds.join(',')}`);
log(`旧严格读者读改名后消息：parse=${rename.parse.ok ? 'ok' : 'fail'} code=${rename.parse.code} unknown=${JSON.stringify(rename.parse.unknownFields)}`);
log('=> 对旧读者等价于「删掉 customer」（dropped，破坏）+「冒出不认识的 customer_name」（strict 直接抛错），两次不兼容叠加。');
log('   安全做法仍是 expand：加 customer_name 可选 -> 双写 -> 回填 -> 迁移读者 -> 再删 customer。');
check('改名被判破坏且严格解析报未知新字段', () => {
  assert.equal(rename.verdict.compatible, false);
  assert.ok(rename.verdict.breakingKinds.includes('dropped'));
  assert.equal(rename.parse.code, 'unknown_fields');
  assert.deepEqual(rename.parse.unknownFields, ['customer_name']);
});

// ---------- 重放确定性 + 证据落盘 ----------
hr('6. 确定性重放：同一 schema 演进重放两次');
const replay = replayTwice();
log(`两次重放结论逐字节一致：identical=${replay.identical}`);
log(`run A sha256 = ${replay.hashA}`);
log(`run B sha256 = ${replay.hashB}`);
check('重放两次结论一致且哈希相同', () => {
  assert.equal(replay.identical, true);
  assert.equal(replay.hashA, replay.hashB);
  assert.match(replay.hash, /^[0-9a-f]{64}$/);
});
check('证据对象可 JSON 序列化且哈希可复算', () => {
  const json = JSON.stringify(replay);
  assert.doesNotThrow(() => JSON.parse(json));
  assert.equal(sha256Fingerprint(replay.trace), replay.hash);
});

hr('7. 交付结论（三个结论，数字均由代码算出并被测试锁死）');
say('① 兼容性判据：兼容 ⇔ 新 schema 能被旧读者解析。加可选字段/放宽非空兼容；删字段、改类型、加必填破坏。本次加 coupon_id 属兼容变更，事故根因是严格读者拒未知字段且消息无版本。');
say('② 三阶段迁移：1) 加可选 nullable 字段且新代码兼容缺失（版本感知消费者先上线）；2) 幂等回填到覆盖率 100%；3) 队列排空后改必填。每步带独立回滚。本回放中回填 120/120，门禁从 blocked 变 ready。');
say('③ 消息版本号规则：信封带单调整数 v（无版本历史消息=v1），消费者按 v 分派适配器，线格式变化即 +1，未知/未来版本显式拒绝进 DLQ。同一 240 条新旧混存队列：版本化消费者 240/240 成功、0 丢失；旧 strict 臂 120 失败但 0 静默丢失（T=363 首坏即发现，升级滞后 123 分钟）；旧 lenient 臂 240 成功但静默丢 120 字段（T=480 审计才发现），按两项指标排序选 strict + 版本分支。');

const evidence = {
  task: 'schema-evolution-compatibility-migration-versioning',
  generatedBy: 'schema/examples/evolution-demo.mjs',
  deterministic: { clockUsed: false, randomUsed: false, networkUsed: false },
  headline,
  replay,
};
const resultsPath = path.join(artifactsDir, 'schema-evolution-results.json');
fs.writeFileSync(resultsPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

const reportPath = path.join(artifactsDir, 'schema-evolution-report.txt');
const report = [
  'schema 演进事故复盘报告（由 schema/examples/evolution-demo.mjs 生成）',
  `生成方式：固定时间线确定性重放；证据哈希 ${replay.hash}`,
  '',
  ...lines,
  '',
  failedChecks === 0 ? '硬性自检：全部通过' : `硬性自检：${failedChecks} 项失败`,
].join('\n');
fs.writeFileSync(reportPath, `${report}\n`, 'utf8');

log(`\n证据已写入: ${path.relative(root, resultsPath)}`);
log(`报告已写入: ${path.relative(root, reportPath)}`);
log(`\n硬性自检: ${failedChecks === 0 ? 'ALL PASS' : `${failedChecks} FAILED`}`);

if (failedChecks > 0) {
  process.exitCode = 1;
}
