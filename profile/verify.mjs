#!/usr/bin/env node
// profile/verify.mjs
// 故事级核验：不依赖测试 runner，退出码非 0 即失败。
// 复核「权重因子 / 类目归并规则 / 更新周期」三个结论是否落在两成误差内，
// 并把证据写到 artifacts/profile-verification.json。
//
// 运行：node profile/verify.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  TAG_POLICY,
  frequencyScore,
  amountScore,
  timeDecay,
  tagWeight,
  computeBehaviorTags,
  validateMergeTable,
  validateCategoryMapping,
  rollupByTop,
  buildProfile,
  computeAttributeTags,
  purposeAllowed,
  exportTagsForPurpose,
} from './src/profile.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const artifacts = resolve(root, 'artifacts');
mkdirSync(artifacts, { recursive: true });

const NOW = Date.parse('2026-12-01T00:00:00Z');
const day = (n) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);

const checks = [];
function check(name, fn) {
  const value = fn();
  checks.push({ name, ok: true, value });
}

// ---- 1) 权重因子：门槛与半饱和参数在两成误差内 ----

// 样本：一周订单金额（缩比，固定值，不读随机）。
// 金额半饱和点按中位客单标定；中位落在 200 附近才符合「一次普通购买拿一半金额分」的直觉。
const SAMPLE_AMOUNTS = [80, 140, 180, 200, 220, 260, 300, 380, 500];
const medianAmount = [...SAMPLE_AMOUNTS].sort((a, b) => a - b)[Math.floor(SAMPLE_AMOUNTS.length / 2)];

check('amount half-saturation matches median basket within 20%', () => {
  const err = Math.abs(TAG_POLICY.amountHalf - medianAmount) / medianAmount;
  if (err > 0.2) throw new Error(`amount half error ${err}`);
  return { policy: TAG_POLICY.amountHalf, measured: medianAmount, error: err };
});

check('one purchase is excluded for any basket size', () => {
  let max = 0;
  for (const amount of [0, 100, 1000, 10000, 1e6]) {
    const w = tagWeight({ count: 1, amount, lastAt: day(0), now: NOW });
    max = Math.max(max, w.weight);
    if (w.tagged) throw new Error(`single purchase tagged at amount=${amount}`);
  }
  if (max >= TAG_POLICY.minWeight) throw new Error('single-purchase ceiling above threshold');
  return { maxSinglePurchaseWeight: max, threshold: TAG_POLICY.minWeight };
});

check('qualifying count at median basket agrees with half-saturation within 20%', () => {
  // 在中位客单、当天购买、金额分=0.5 的条件下，找到跨过门槛的最小次数
  let minCount = Infinity;
  for (let n = 1; n <= 50; n++) {
    const w = frequencyScore(n) * amountScore(medianAmount) * 1;
    if (w >= TAG_POLICY.minWeight) { minCount = n; break; }
  }
  const err = Math.abs(minCount - TAG_POLICY.frequencyHalf) / TAG_POLICY.frequencyHalf;
  if (err > 0.2) throw new Error(`frequency calibration error ${err}`);
  return { minQualifyingPurchases: minCount, frequencyHalf: TAG_POLICY.frequencyHalf, error: err };
});

// ---- 2) 归并规则：一个末级类目只属于一个大类 ----

const MERGE_GOOD = [
  { leaf: '奶粉', top: '母婴' },
  { leaf: '纸尿裤', top: '母婴' },
  { leaf: '积木', top: '玩具' },
  { leaf: '遥控车', top: '玩具' },
];
const MERGE_BAD = [...MERGE_GOOD, { leaf: '儿童玩具', top: '母婴' }, { leaf: '儿童玩具', top: '玩具' }];
const EVENTS = [
  { userId: 'u1', leaf: '奶粉', amount: 300, at: day(1) },
  { userId: 'u1', leaf: '儿童玩具', amount: 500, at: day(1) },
  { userId: 'u2', leaf: '积木', amount: 120, at: day(2) },
  { userId: 'u2', leaf: '积木', amount: 100, at: day(12) },
  { userId: 'u2', leaf: '遥控车', amount: 180, at: day(20) },
  { userId: 'u2', leaf: '积木', amount: 90, at: day(5) },
];

check('good merge table maps every leaf uniquely', () => {
  const r = validateMergeTable(MERGE_GOOD);
  if (!r.ok) throw new Error(`good table rejected: ${JSON.stringify(r.issues)}`);
  return { leafCount: r.leafCount, ambiguous: 0 };
});

check('double-assigned leaf is caught and never double counted', () => {
  const bad = validateMergeTable(MERGE_BAD);
  if (bad.ok) throw new Error('bad table accepted');
  const strict = validateCategoryMapping({ tree: [], merge: MERGE_BAD });
  if (strict.ok) throw new Error('combined validation accepted bad table');
  const legacy = rollupByTop(EVENTS, MERGE_BAD, { mode: 'legacy' });
  const safe = rollupByTop(EVENTS, MERGE_BAD, { mode: 'safe' });
  if (!(legacy.inflation > 0)) throw new Error('legacy should inflate');
  if (safe.inflation !== 0) throw new Error(`safe mode inflated by ${safe.inflation}`);
  return { legacyInflation: legacy.inflation, safeInflation: safe.inflation, ambiguousLeaves: safe.unmapped.map((u) => u.leaf) };
});

check('safe and strict agree on a valid table', () => {
  const safe = rollupByTop(EVENTS, MERGE_GOOD, { mode: 'safe' });
  const strict = rollupByTop(EVENTS, MERGE_GOOD, { mode: 'strict' });
  const a = JSON.stringify(safe.totals), b = JSON.stringify(strict.totals);
  if (a !== b) throw new Error('safe/strict disagree');
  return { totals: safe.totals };
});

// ---- 3) 更新周期：按天更新带来的权重滞后在两成以内 ----

check('daily refresh keeps weight drift within 20%', () => {
  // 两次更新之间，时间衰减最多落后 24 小时；相对误差 = 1 - 0.5^(1/halfLifeDays)
  const dailyDrift = 1 - timeDecay(1, TAG_POLICY.halfLifeDays);
  const allowed = TAG_POLICY.behaviorRefreshHours / 24 < 1.2;
  if (dailyDrift > 0.2) throw new Error(`daily drift ${dailyDrift} exceeds 20%`);
  return { dailyWeightDrift: dailyDrift, refreshHours: TAG_POLICY.behaviorRefreshHours, allowed };
});

// ---- 4) 新用户属性分层 ----

check('new user can be segmented by registration channel', () => {
  const p = buildProfile({ userId: 'u-new', attributeEvent: { channel: 'app_store', region: '华东', at: '2026-11-30' } });
  if (p.behavior.tags.length !== 0) throw new Error('new user should have no behavior tags');
  if (!p.attributes.tags.some((t) => t.name === '渠道:app_store')) throw new Error('channel tag missing');
  return { attributeTags: p.attributes.tags.map((t) => t.name) };
});

// ---- 5) 用途分级 ----

check('pricing denies rights-affecting tags, recommendation allows them', () => {
  const tags = [
    { name: '兴趣:母婴', kind: 'interest' },
    { name: '健康关注', kind: 'health' },
    { name: '备孕意向', kind: 'pregnancy' },
  ];
  const pricing = exportTagsForPurpose(tags, 'pricing');
  const rec = exportTagsForPurpose(tags, 'recommendation');
  if (pricing.allowed.length !== 1) throw new Error('pricing should only allow the interest tag');
  if (rec.allowed.length !== 3) throw new Error('recommendation should allow all');
  if (purposeAllowed(tags[0], 'underwriting').allowed) throw new Error('unknown purpose must be denied');
  return { pricingDenied: pricing.denied.map((d) => d.name), recommendationAllowed: rec.allowed.length };
});

// ---- 6) 确定性 ----

check('same behavior data twice gives byte-identical tags', () => {
  const input = { now: '2026-12-01T00:00:00Z', mergeRows: MERGE_BAD };
  const a = JSON.stringify(computeBehaviorTags(EVENTS, input));
  const b = JSON.stringify(computeBehaviorTags(EVENTS, input));
  const ha = createHash('sha256').update(a, 'utf8').digest('hex');
  const hb = createHash('sha256').update(b, 'utf8').digest('hex');
  if (a !== b || ha !== hb) throw new Error('rerun not deterministic');
  return { hash: ha };
});

const report = {
  ok: true,
  node: process.version,
  command: 'node profile/verify.mjs',
  checks,
  adopted: {
    weightFactors: {
      frequencyHalf: TAG_POLICY.frequencyHalf,
      amountHalf: TAG_POLICY.amountHalf,
      halfLifeDays: TAG_POLICY.halfLifeDays,
      minWeight: TAG_POLICY.minWeight,
    },
    mergeRule: 'one_leaf_one_top',
    updateCadence: {
      behaviorHours: TAG_POLICY.behaviorRefreshHours,
      attributes: 'per_event',
    },
  },
};
writeFileSync(resolve(artifacts, 'profile-verification.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(`[profile/verify] OK: ${checks.length} checks passed`);
