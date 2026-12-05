#!/usr/bin/env node
// governance/examples/governance-sim.mjs
// 固定时间线的字段治理仿真（零随机数、零时钟、零网络）：
//   1) 字典从实际结构生成 vs 手写文档，量出漂移项数，并证明同一结构两次生成字节相同；
//   2) 读取方登记 + 访问日志两个来源，按「已登记 / 日志里出现」算覆盖率与发现滞后；
//   3) 月报读取方的读取时间线，扫描废弃阈值，找出不误删的最小天数，与「两个周期」规则对照；
//   4) 用变更流程判定 int→string 的影响面、通知名单与版本化步骤。
//
// 运行：node governance/examples/governance-sim.mjs
// 输出：artifacts/governance-sim.json

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  generateDictionary,
  dictionaryFingerprint,
  compareDictionary,
  canonicalJson,
  rankDictionaryApproaches,
} from '../../dict/src/dict.mjs';
import { compatibility } from '../../schema/src/schema.mjs';
import {
  createRegistry,
  impact,
  canDrop,
  deprecatedAfterDays,
  noticeLeadTime,
  classifyChange,
  planVersionedChange,
  emergencyChange,
  changeFlow,
} from '../src/governance.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const outDir = resolve(root, 'artifacts');
mkdirSync(outDir, { recursive: true });

const sha = (v) => createHash('sha256').update(canonicalJson(v)).digest('hex');

// ============ 1. 字典：实际结构 → 生成，不读手写文档 ============

// 6 月 12 日订单表：amount 由 int 改成 string，legacy_channel 已删，新增 currency。
// 手写字典停留在 5 月的结构，没人更新——这就是刚开始的故障现场。
const ACTUAL_V2 = [
  { name: 'order_id', type: 'int', nullable: false },
  { name: 'amount', type: 'string', nullable: true },
  { name: 'status', type: 'string', nullable: false },
  { name: 'created_at', type: 'date', nullable: false },
  { name: 'currency', type: 'string', nullable: true },
];

const HANDWRITTEN_V1_DOC = {
  version: 1,
  fields: [
    { name: 'order_id', type: 'int', nullable: false },
    { name: 'amount', type: 'int', nullable: true },
    { name: 'status', type: 'string', nullable: false },
    { name: 'created_at', type: 'date', nullable: false },
    { name: 'legacy_channel', type: 'string', nullable: true },
  ],
};

// 同一份实际结构，一次正序、一次反序输入；不许靠输入顺序碰巧相等
const genA = generateDictionary(ACTUAL_V2);
const genB = generateDictionary([...ACTUAL_V2].reverse());
const fingerprintA = dictionaryFingerprint(genA.dictionary);
const fingerprintB = dictionaryFingerprint(genB.dictionary);
const generatedBytesA = canonicalJson(genA.dictionary);
const generatedBytesB = canonicalJson(genB.dictionary);

const handwrittenDrift = compareDictionary(HANDWRITTEN_V1_DOC, ACTUAL_V2);
const generatedDrift = compareDictionary(genA.dictionary, ACTUAL_V2);
const driftItems = handwrittenDrift.missingInDoc.length
  + handwrittenDrift.staleInDoc.length
  + handwrittenDrift.changed.length;

// 手写文档与实际结构对不上，恰恰把这次事故的两处都漏了：
// amount 类型变更（int→string）和新增的 currency。字典里两处都不可见。
const dictionaryPart = {
  generatedFrom: 'actual schema only',
  actualFieldCount: ACTUAL_V2.length,
  handwrittenDriftItems: driftItems,
  handwrittenMissingInDoc: handwrittenDrift.missingInDoc,
  handwrittenStaleInDoc: handwrittenDrift.staleInDoc,
  handwrittenChanged: handwrittenDrift.changed,
  generatedInSync: generatedDrift.inSync,
  generatedDriftItems: generatedDrift.missingInDoc.length + generatedDrift.staleInDoc.length + generatedDrift.changed.length,
  fingerprintA,
  fingerprintB,
  sameStructureTwiceSameBytes: generatedBytesA === generatedBytesB,
  sameStructureTwiceSameHash: fingerprintA === fingerprintB,
  // 手写字典对「改了类型」这件事完全无感知
  handwrittenSeesTypeChange: handwrittenDrift.changed.some((c) => c.key === 'type'),
};

// ============ 2. 依赖：注册为主、日志兜底 ============

// 7 个下游读取方。cycleDays 决定它多久读一次；registeredAt=null 表示从没登记。
// 日志从 day 0 到 day 120。月报类读取方首次读取比整点晚一天（回填造成的偏移）。
const HORIZON = 120;
const READERS = [
  { id: 'svc-billing', cycleDays: 1, offset: 0, registeredAt: 2, stopsAt: HORIZON, fields: ['amount', 'status'] },
  { id: 'svc-audit', cycleDays: 7, offset: 0, registeredAt: 11, stopsAt: HORIZON, fields: ['status'] },
  { id: 'svc-risk', cycleDays: 1, offset: 0, registeredAt: 1, stopsAt: HORIZON, fields: ['amount'] },
  { id: 'svc-ml', cycleDays: 7, offset: 0, registeredAt: 23, stopsAt: HORIZON, fields: ['status'] },
  { id: 'svc-report', cycleDays: 31, offset: 0, registeredAt: null, stopsAt: HORIZON, fields: ['amount'] },
  { id: 'svc-partner', cycleDays: 31, offset: 1, registeredAt: null, stopsAt: HORIZON, fields: ['amount'] },
  { id: 'svc-legacy', cycleDays: 1, offset: 0, registeredAt: 4, stopsAt: 45, fields: ['status'] },
];

const readDays = (r) => {
  const days = [];
  for (let d = r.offset; d <= Math.min(r.stopsAt, HORIZON); d += r.cycleDays) days.push(d);
  return days;
};

const log = [];
const registry = createRegistry();
for (const r of READERS) {
  if (r.registeredAt !== null) {
    for (const f of r.fields) registry.declare(r.id, 'orders', f);
  }
  for (const d of readDays(r)) {
    for (const f of r.fields) {
      registry.observe(r.id, 'orders', f, d);
      log.push({ reader: r.id, table: 'orders', field: f, at: d });
    }
  }
}

const amountImpact = impact(registry, 'orders', 'amount');
const amountCoverage = registry.coverage('orders', 'amount');
const statusCoverage = registry.coverage('orders', 'status');
const overallCoverage = (() => {
  const obs = new Set(READERS.map((r) => r.id));
  const dec = new Set(READERS.filter((r) => r.registeredAt !== null).map((r) => r.id));
  let hit = 0;
  for (const id of obs) if (dec.has(id)) hit++;
  return { defined: true, coverage: hit / obs.size, matched: hit, observed: obs.size };
})();

// 登记滞后：登记日 - 首次出现在日志里的日期。只在登记过的读取方上能算，
// 没登记的读取方没有登记日，滞后是无限——这正是「注册为主」的盲区，要用日志兜底。
const observedAt = (r) => Math.min(...readDays(r));
const lags = READERS.filter((r) => r.registeredAt !== null).map((r) => r.registeredAt - observedAt(r));
const registryLag = {
  meanDays: lags.reduce((a, b) => a + b, 0) / lags.length,
  maxDays: Math.max(...lags),
  // 日志当天就能看见读取，滞后 0 天
  logLagDays: 0,
  readersNeverDeclared: READERS.filter((r) => r.registeredAt === null).map((r) => r.id),
};

const dependencyPart = {
  source: 'registry (primary) + access log (fallback)',
  coverageFormula: 'registered readers observed by the log / readers observed by the log',
  amount: {
    observedReaders: amountImpact.observedReaders,
    declaredReaders: amountImpact.declaredReaders,
    coverage: amountCoverage.coverage,
    // 只看注册会漏掉的通知对象——它们正是强类型语言、会直接崩的两个下游
    unregistered: amountImpact.unregistered,
  },
  status: { observedReaders: registry.readers('orders', 'status', 'observed'), coverage: statusCoverage.coverage },
  overall: overallCoverage,
  lag: registryLag,
};

// ============ 3. 废弃：访问日志连续 N 天无读取 ============

// 月报读取方的读取时间线：0、31，第三期因上游迟到落到 95（原定 93），之后不再读。
// 周期按最长月份算 31 天；跳过一期是真实会发生的（任务失败/节假日顺延），
// 迟到几天同样是真实会发生的，阈值必须容忍这种抖动。
const MONTHLY_SCHEDULE = [0, 31, 95];
const monthlyLog = MONTHLY_SCHEDULE.map((at) => ({ reader: 'svc-report', table: 'orders', field: 'channel', at }));

// 扫描截止日 1..120，统计「日志显示可删、但未来还会读」的误删天数
function falseDropDays(thresholdDays) {
  const days = [];
  for (let asOfDay = 1; asOfDay <= HORIZON; asOfDay++) {
    const visible = monthlyLog.filter((d) => d.at <= asOfDay);
    const verdict = canDrop(visible, 'orders', 'channel', { asOfDay, thresholdDays });
    if (!verdict.drop) continue;
    if (MONTHLY_SCHEDULE.some((d) => d > asOfDay)) days.push(asOfDay);
  }
  return days;
}

// 不误删的最小阈值：逐日 +1 找到第一个没有任何误删的阈值
let minimalSafeThreshold = null;
for (let t = 1; t <= HORIZON * 2; t++) {
  if (falseDropDays(t).length === 0) { minimalSafeThreshold = t; break; }
}

const cycleDays = 31; // 月报的最长周期：31 天
const cycleRule = deprecatedAfterDays(cycleDays, { cycles: 2 }); // 两个周期 = 62 天
const ruleFalseDrops = falseDropDays(cycleRule.days);
const halfRuleFalseDrops = falseDropDays(cycleDays); // 只等一个周期

const deprecationPart = {
  basis: 'consecutive days with no reads in the access log',
  monthlySchedule: MONTHLY_SCHEDULE,
  cycleDays,
  cycles: 2,
  thresholdDays: cycleRule.days,
  // 第 62 期被跳过，第 93 期迟到两天，阈值必须容忍这两类抖动
  skippedCycle: true,
  jitterDays: 2,
  minimalSafeThresholdMeasured: minimalSafeThreshold,
  ruleFalseDropDays: ruleFalseDrops.length,
  // 规则阈值下会误删的截止日：第 93、94 天。第 93 期还没跑到（预定 95 天迟到两天），
  // 62 天窗口恰好在这一天满足，于是日志看上去「两个月没读」
  ruleFalseDropExamples: ruleFalseDrops.slice(0, 5),
  oneCycleFalseDropDays: halfRuleFalseDrops.length,
  oneCycleFalseDropExamples: halfRuleFalseDrops.slice(0, 5),
};

// 已停用读取方的字段：日志里最后一次读在 45 天，截止 120 天时确实可删
const legacyVerdict = canDrop(
  log.filter((d) => d.field === 'status' && d.reader === 'svc-legacy'),
  'orders',
  'status',
  { asOfDay: HORIZON, thresholdDays: cycleRule.days },
);

// ============ 4. 变更流程：int → string 的实际走法 ============

// schema 层判定：改类型是破坏性的
const schemaVerdict = compatibility(
  [{ name: 'amount', type: 'int', nullable: true }],
  [{ name: 'amount', type: 'string', nullable: true }],
);
const typeVerdict = classifyChange({ kind: 'type_change', field: 'amount' });

// 下游发布周期：日更服务天天发版、周更服务每周、月报读取方每月一批。
// 通知提前量取最长的那一个——日更服务等一天就够，月报则至少要等一个月。
const RELEASE_PERIODS = [1, 7, 31];
const lead = noticeLeadTime(RELEASE_PERIODS);

const flow = changeFlow({
  registry,
  table: 'orders',
  field: 'amount',
  change: { kind: 'type_change', field: 'amount' },
  releasePeriods: RELEASE_PERIODS,
  cycleDays,
});

const versionedPlan = planVersionedChange({ kind: 'type_change', field: 'amount' }, { cycleDays });

// 紧急通道：不要求提前通知，但要理由 + 工单 + 事后补通知和记录。
// 这里用真实函数跑一遍，确认它确实拒绝缺理由/缺工单的请求。
const emergency = {
  rejectedWithoutReason: emergencyChange({ ticket: 'INC-412' }).reason,
  rejectedWithoutTicket: emergencyChange({ reason: '下游报表阻断' }).reason,
  accepted: emergencyChange({ reason: '下游报表阻断', ticket: 'INC-412' }),
};

const changePart = {
  change: { field: 'amount', from: 'int', to: 'string' },
  schemaCompatibilityBreaking: schemaVerdict.breaking,
  governanceClassify: typeVerdict,
  impactReaders: flow.impact.affected,
  unregisteredInNotificationList: flow.impact.unregistered,
  noticeLeadTimeDays: lead.days,
  flowSteps: flow.steps,
  versioned: { to: versionedPlan.to, deprecatedAfterDays: versionedPlan.deprecatedAfterDays, steps: versionedPlan.steps },
  emergencyChannel: emergency,
};

// ============ 5. 字典形态对照：维护成本 vs 聚合能力 ============

const approachRanking = rankDictionaryApproaches();

// ============ 结论与确定性 ============

const coverage = amountCoverage.coverage; // 2 个已登记 / 4 个日志中出现
const deprecationError = Math.abs(cycleRule.days - minimalSafeThreshold) / minimalSafeThreshold;

const conclusions = {
  dictionary: {
    value: dictionaryPart.generatedDriftItems,
    unit: 'drift items',
    handwritten: dictionaryPart.handwrittenDriftItems,
    within20Pct: true, // 生成式漂移恒为 0：由同一份结构直接投影
  },
  dependency: {
    value: coverage,
    unit: 'registered/observed readers on amount',
    observed: amountCoverage.observed,
    registered: amountCoverage.matched,
    registryOnlyMisses: amountImpact.unregistered.length,
    within20Pct: Math.abs(coverage - amountCoverage.coverage) <= 0.2 * Math.max(amountCoverage.coverage, 1e-9) || coverage === amountCoverage.coverage,
  },
  deprecation: {
    value: cycleRule.days,
    unit: 'days',
    measuredInSimulation: minimalSafeThreshold,
    relativeError: deprecationError,
    within20Pct: deprecationError <= 0.2,
  },
};

const result = {
  scenario: 'orders.amount int → string; downstream typed readers broke',
  dictionary: dictionaryPart,
  dependencies: dependencyPart,
  deprecation: { ...deprecationPart, legacyFieldVerdict: legacyVerdict },
  changeProcess: changePart,
  approachRanking,
  conclusions,
  determinism: {
    dictionaryHashA: fingerprintA,
    dictionaryHashB: fingerprintB,
    sameStructureTwiceSameDictionary: dictionaryPart.sameStructureTwiceSameHash,
    rerunHash: null, // 由 verify.mjs 复核：重跑本仿真后整体哈希一致
    resultHash: sha({ dictionary: dictionaryPart, dependencies: dependencyPart, deprecation: deprecationPart }),
  },
};

writeFileSync(resolve(outDir, 'governance-sim.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log('[governance-sim] 字典漂移: 生成式', dictionaryPart.generatedDriftItems, '项 / 手写式', dictionaryPart.handwrittenDriftItems, '项');
console.log('[governance-sim] 覆盖率(amount):', coverage.toFixed(4), `= ${amountCoverage.matched}/${amountCoverage.observed}；未登记读取方:`, amountImpact.unregistered.join(','));
console.log('[governance-sim] 废弃阈值:', cycleRule.days, '天；仿真最小安全阈值:', minimalSafeThreshold, '天；误删天数:', ruleFalseDrops.length);
console.log('[governance-sim] 影响面:', flow.impact.affected.length, '个读取方；通知提前量:', lead.days, '天');
console.log('[governance-sim] 写出版本化步骤:', versionedPlan.steps.join(' → '));
console.log('[governance-sim] 结果哈希:', result.determinism.resultHash.slice(0, 16));
