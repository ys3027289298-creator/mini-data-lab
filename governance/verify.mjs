#!/usr/bin/env node
// governance/verify.mjs
// 字段治理不变量核验：不依赖 test runner，退出码非 0 即失败。
// 运行：node governance/verify.mjs
//
// 覆盖题目要求的硬约束：
//   - 字典从实际结构生成，同一份结构两次生成字节与哈希相同；
//   - 覆盖率 = 已登记读取方数 / 日志里出现的读取方数；
//   - 类型变更标记为不兼容，走版本化，旧字段标废、过了窗口才删；
//   - 废弃天数由业务周期定（月报至少两个月）；
//   - 紧急通道存在，但有理由和工单要求；
//   - 复核 governance-sim 落盘的证据，并把仿真重跑两次比对哈希。

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  generateDictionary,
  dictionaryFingerprint,
  canonicalJson,
  compareDictionary,
} from '../dict/src/dict.mjs';
import {
  createRegistry,
  impact,
  noticeLeadTime,
  deprecatedAfterDays,
  canDrop,
  classifyChange,
  planVersionedChange,
  emergencyChange,
  changeFlow,
} from './src/governance.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`  [PASS] ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error: error?.message ?? String(error) });
    console.error(`  [FAIL] ${name}: ${error?.message ?? error}`);
  }
}

const schema = [
  { name: 'order_id', type: 'int', nullable: false },
  { name: 'amount', type: 'string', nullable: true },
  { name: 'currency', type: 'string', nullable: true },
];

console.log('==> 字典：从实际结构生成');

check('同一份结构两次生成字节相同（输入顺序无关）', () => {
  const a = canonicalJson(generateDictionary(schema).dictionary);
  const b = canonicalJson(generateDictionary([...schema].reverse()).dictionary);
  if (a !== b) throw new Error(`bytes differ:\n${a}\n${b}`);
});

check('同一份结构两次生成哈希相同', () => {
  const a = dictionaryFingerprint(generateDictionary(schema).dictionary);
  const b = dictionaryFingerprint(generateDictionary([...schema].reverse()).dictionary);
  if (a !== b) throw new Error(`hash differ: ${a} vs ${b}`);
});

check('手写文档的漂移可被检出（新增、删除、类型变更）', () => {
  const doc = {
    fields: [
      { name: 'order_id', type: 'int', nullable: false },
      { name: 'amount', type: 'int', nullable: true },
      { name: 'legacy_channel', type: 'string', nullable: true },
    ],
  };
  const r = compareDictionary(doc, schema);
  if (r.inSync) throw new Error('drift not detected');
  if (!r.missingInDoc.includes('currency')) throw new Error('missing field not reported');
  if (!r.staleInDoc.includes('legacy_channel')) throw new Error('stale field not reported');
  if (!r.changed.some((c) => c.field === 'amount' && c.key === 'type')) throw new Error('type change not reported');
});

check('从实际结构生成的字典与实际结构零漂移', () => {
  const r = compareDictionary(generateDictionary(schema).dictionary, schema);
  if (!r.inSync) throw new Error('generated dictionary drifted from its own source');
});

console.log('==> 依赖：注册为主、日志兜底');

const registry = createRegistry();
registry.declare('svc-a', 'orders', 'amount');
registry.observe('svc-a', 'orders', 'amount', 1);
registry.observe('svc-b', 'orders', 'amount', 2);
registry.observe('svc-c', 'orders', 'amount', 3);

check('覆盖率恰好是已登记 / 日志出现', () => {
  const c = registry.coverage('orders', 'amount');
  if (c.observed !== 3) throw new Error(`observed=${c.observed}`);
  if (Math.abs(c.coverage - 1 / 3) > 1e-9) throw new Error(`coverage=${c.coverage}`);
});

check('日志为空时覆盖率无定义而不是 0 或 1', () => {
  const c = createRegistry().coverage('orders', 'amount');
  if (c.defined !== false || c.coverage !== null) throw new Error('coverage should be undefined');
});

check('影响面取注册与日志的并集，未登记读取方单列', () => {
  const i = impact(registry, 'orders', 'amount');
  if (i.count !== 3) throw new Error(`count=${i.count}`);
  if (i.unregistered.length !== 2) throw new Error('unregistered readers should be listed');
});

check('通知提前量由下游发布周期决定（取最长）', () => {
  const l = noticeLeadTime([1, 7, 30]);
  if (l.days !== 30) throw new Error(`lead=${l.days}`);
  if (noticeLeadTime([]).ok) throw new Error('missing periods should be rejected');
});

console.log('==> 废弃：按业务周期定天数');

check('月报至少两个月（两个周期）没读才可删', () => {
  const d = deprecatedAfterDays(31, { cycles: 2 });
  if (d.days !== 62) throw new Error(`days=${d.days}`);
});

check('连续未读窗口内不能删，超过窗口才能删', () => {
  const log = [{ reader: 'r', table: 't', field: 'f', at: 0 }];
  if (canDrop(log, 't', 'f', { asOfDay: 61, thresholdDays: 62 }).drop) throw new Error('dropped before window');
  if (!canDrop(log, 't', 'f', { asOfDay: 62, thresholdDays: 62 }).drop) throw new Error('not dropped after window');
});

check('从未读到的字段不能自动判可删（采集可能没覆盖）', () => {
  const r = canDrop([], 't', 'f', { asOfDay: 120, thresholdDays: 62 });
  if (r.drop || r.reason !== 'never_observed') throw new Error(`unexpected: ${JSON.stringify(r)}`);
});

console.log('==> 变更：类型变更不兼容，版本化加新字段');

check('整数改字符串标为不兼容，即使运行时能隐式转换', () => {
  const v = classifyChange({ kind: 'type_change', field: 'amount' });
  if (!v.breaking || !v.versioned) throw new Error('type change must be breaking');
  if (v.reason !== 'type_change_is_incompatible') throw new Error(`reason=${v.reason}`);
});

check('版本化是加新字段、标废旧字段、过窗口才删', () => {
  const p = planVersionedChange({ kind: 'type_change', field: 'amount' }, { cycleDays: 31 });
  if (p.to !== 'amount_v2') throw new Error('must add a new field');
  if (!p.steps.includes('deprecate amount')) throw new Error('old field must be deprecated');
  if (p.deprecatedAfterDays !== 62) throw new Error(`drop window=${p.deprecatedAfterDays}`);
});

check('零影响可随便改，不需要通知', () => {
  const out = changeFlow({ registry: createRegistry(), table: 'orders', field: 'x', change: { kind: 'drop' } });
  if (out.path !== 'free_change' || out.steps.length !== 0) throw new Error('zero impact should be free');
});

check('非零影响必须通知并留记录', () => {
  const out = changeFlow({
    registry, table: 'orders', field: 'amount',
    change: { kind: 'add_optional', field: 'amount' },
    releasePeriods: [7],
  });
  if (out.path !== 'notified_change') throw new Error('should require notice');
  if (!/notify 3 reader/.test(out.steps[0] ?? '')) throw new Error(`steps=${out.steps}`);
  if (!out.steps.includes('record in change log')) throw new Error('must keep a record');
});

check('紧急通道存在，但缺理由或工单会被拒', () => {
  if (emergencyChange({ ticket: 'INC-1' }).reason !== 'urgency_reason_required') throw new Error('reason not required');
  if (emergencyChange({ reason: 'x' }).reason !== 'ticket_required') throw new Error('ticket not required');
  const e = emergencyChange({ reason: '线上阻断', ticket: 'INC-1' });
  if (!e.ok) throw new Error('valid emergency rejected');
  if (!e.followUps.includes('record in change log')) throw new Error('emergency must still be recorded');
});

// ---- 证据复核：仿真落盘 JSON + 重跑哈希 ----

console.log('==> 证据：governance-sim 落盘与重跑');

const simPath = resolve(artifacts, 'governance-sim.json');
let evidence = { present: false };
if (existsSync(simPath)) {
  const data = JSON.parse(readFileSync(simPath, 'utf8'));
  evidence = { present: true };
  check('字典证据：生成式零漂移、手写式有漂移', () => {
    if (data.dictionary.generatedDriftItems !== 0) throw new Error('generated dictionary drifted');
    if (data.dictionary.handwrittenDriftItems <= 0) throw new Error('handwritten drift should be non-zero');
    if (!data.dictionary.sameStructureTwiceSameBytes) throw new Error('bytes not stable');
    if (!data.dictionary.sameStructureTwiceSameHash) throw new Error('hash not stable');
  });
  check('依赖证据：覆盖率公式与分母', () => {
    const a = data.dependencies.amount;
    const expected = a.declaredReaders.filter((r) => a.observedReaders.includes(r)).length / a.observedReaders.length;
    if (Math.abs(a.coverage - expected) > 1e-9) throw new Error(`coverage ${a.coverage} != ${expected}`);
    if (!(a.unregistered.length > 0)) throw new Error('registry-only view should miss readers');
  });
  check('废弃证据：规则阈值与仿真最小安全阈值误差 ≤ 20%', () => {
    const d = data.deprecation;
    const err = Math.abs(d.thresholdDays - d.minimalSafeThresholdMeasured) / d.minimalSafeThresholdMeasured;
    if (err > 0.2) throw new Error(`error ${err}`);
  });
  check('结论三项都在两成误差内', () => {
    for (const k of ['dictionary', 'dependency', 'deprecation']) {
      if (!data.conclusions[k].within20Pct) throw new Error(`${k} outside 20%`);
    }
  });
}

const simScript = resolve(here, 'examples/governance-sim.mjs');
const hashes = [];
for (let i = 0; i < 2; i++) {
  execFileSync(process.execPath, [simScript], { stdio: 'pipe' });
  hashes.push(JSON.parse(readFileSync(simPath, 'utf8')).determinism.resultHash);
}
check('仿真重跑两次结果哈希一致（同一份结构/日志 → 同一份证据）', () => {
  if (hashes[0] !== hashes[1]) throw new Error(`rerun hashes differ: ${hashes[0]} vs ${hashes[1]}`);
});

const failed = checks.filter((c) => !c.ok);
const report = {
  ok: failed.length === 0,
  node: process.version,
  command: 'node governance/verify.mjs',
  checks,
  evidence,
  rerunHashes: hashes,
  adopted: {
    dictionary: 'generated from actual schema',
    dependency: 'registry primary + access log fallback',
    deprecationDays: '2 cycles of the business cycle (monthly report => 62 d)',
  },
};
writeFileSync(resolve(artifacts, 'governance-verification.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

if (failed.length) {
  console.error(`\n[governance/verify] FAILED: ${failed.length}/${checks.length}`);
  process.exit(1);
}
console.log(`\n[governance/verify] OK: ${checks.length} checks passed`);
