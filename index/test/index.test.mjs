
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectivity, estimateBackCoefficient, estimateCost, selectivityThreshold, notEqualSelectivity,
  shouldIndex, choosePlan, writeAmplification, statsDrift, statsRefreshInterval,
  rankOptimizations, pickOptimization, matchShare, planFromEstimated,
} from '../src/index.mjs';

test('选择度', () => {
  assert.equal(selectivity(10, 100), 0.1);
});
test('零行返回 -1', () => {
  assert.equal(selectivity(1, 0), -1);
});

test('无索引走全表', () => {
  assert.equal(estimateCost({ rows: 1000, matched: 10, hasIndex: false }).plan, 'seq_scan');
});
test('有索引回表', () => {
  const r = estimateCost({ rows: 1000, matched: 10, hasIndex: true });
  assert.equal(r.plan, 'index_scan');
  assert.equal(r.cost, 3 + 10 + 10);
});
test('覆盖索引不回表', () => {
  const r = estimateCost({ rows: 1000, matched: 10, hasIndex: true, covering: true });
  assert.equal(r.plan, 'index_only');
  assert.equal(r.cost, 3 + 10);
});
test('随机回表更贵', () => {
  const r = estimateCost({ rows: 1000, matched: 10, hasIndex: true, backCoefficient: 4 });
  assert.equal(r.cost, 3 + 10 + 40);
});

test('选择性高时用索引', () => {
  const r = choosePlan({ rows: 1000, matched: 5 });
  assert.equal(r.plan, 'index_scan');
});
test('几乎全表时用全扫', () => {
  const r = choosePlan({ rows: 100, matched: 90 });
  assert.equal(r.plan, 'seq_scan');
});
test('覆盖索引更优', () => {
  const a = choosePlan({ rows: 1000, matched: 20 });
  const b = choosePlan({ rows: 1000, matched: 20, covering: true });
  assert.ok(b.cost <= a.cost);
});
test('平局走全扫', () => {
  // rows=100, matched=48, c=1: 3+48+48=99 < 100 走索引；matched=49 时 101 > 100 走全扫
  assert.equal(choosePlan({ rows: 100, matched: 48 }).plan, 'index_scan');
  assert.equal(choosePlan({ rows: 100, matched: 49 }).plan, 'seq_scan');
});

test('回表系数：覆盖为零', () => {
  assert.equal(estimateBackCoefficient({ covering: true }), 0);
});
test('回表系数：聚簇为一', () => {
  assert.equal(estimateBackCoefficient({ clustered: true }), 1);
});
test('回表系数：默认随机', () => {
  assert.equal(estimateBackCoefficient(), 4);
});
test('回表系数：缓存命中摊薄', () => {
  const half = estimateBackCoefficient({ cacheHitRate: 0.5 });
  assert.ok(half > 1 && half < 4);
  assert.equal(half, 2.5);
});

test('阈值：回表系数一约为一半', () => {
  const t = selectivityThreshold({ rows: 1_000_000, backCoefficient: 1 });
  assert.ok(Math.abs(t - 0.5) < 1e-5);
});
test('阈值：随机回表降到两成', () => {
  // (rows - 3) / (rows * 5)
  const t = selectivityThreshold({ rows: 1_000_000, backCoefficient: 4 });
  assert.ok(Math.abs(t - 0.2) < 1e-6);
});
test('阈值：与代价估算一致', () => {
  const rows = 1000, c = 4;
  const t = selectivityThreshold({ rows, backCoefficient: c });
  const matched = rows * t;
  const idx = estimateCost({ rows, matched, hasIndex: true, backCoefficient: c });
  const seq = estimateCost({ rows, matched, hasIndex: false });
  assert.ok(Math.abs(idx.cost - seq.cost) < 1e-6);
});
test('阈值：非法参数返回 -1', () => {
  assert.equal(selectivityThreshold({ rows: 0 }), -1);
  assert.equal(selectivityThreshold({ rows: 100, backCoefficient: -1 }), -1);
});

test('「不等于」选择性是补集', () => {
  assert.equal(notEqualSelectivity(0.1), 0.9);
  assert.equal(notEqualSelectivity(0.4), 0.6);
  assert.equal(notEqualSelectivity(1.1), -1);
});
test('低选择性字段不该建索引', () => {
  // 8 个状态里「已完成」占四成，其余六成命中，随机回表阈值只有两成
  const r = shouldIndex({ rows: 10_000_000, matchedShare: 0.6, backCoefficient: 4 });
  assert.equal(r.index, false);
});
test('高选择性字段该建索引', () => {
  const r = shouldIndex({ rows: 10_000_000, matchedShare: 0.01, backCoefficient: 4 });
  assert.equal(r.index, true);
});
test('选择性非法返回错误', () => {
  assert.equal(shouldIndex({ rows: 100, matchedShare: 2 }).reason, 'bad_input');
});

test('索引放大写入', () => {
  assert.equal(writeAmplification(3, 100), 400);
});
test('无索引不放大', () => {
  assert.equal(writeAmplification(0, 100), 100);
});
test('非法参数返回 -1', () => {
  assert.equal(writeAmplification(-1, 100), -1);
});

test('统计信息一周未更新已过期', () => {
  const r = statsDrift({ changeRate: 0.05, ageDays: 7 });
  assert.ok(Math.abs(r.changed - 0.35) < 1e-12);
  assert.equal(r.stale, true);
});
test('统计信息新鲜', () => {
  const r = statsDrift({ changeRate: 0.05, ageDays: 2 });
  assert.equal(r.stale, false);
});
test('统计信息非法参数', () => {
  assert.equal(statsDrift({ changeRate: -1, ageDays: 1 }).reason, 'bad_input');
});

test('刷新间隔由变化速度定', () => {
  const r = statsRefreshInterval({ changeRate: 0.05, tolerance: 0.2 });
  assert.equal(r.days, 4);
  assert.equal(r.ms, 4 * 86400000);
});
test('变化快更新更勤', () => {
  const fast = statsRefreshInterval({ changeRate: 0.2 });
  const slow = statsRefreshInterval({ changeRate: 0.01 });
  assert.ok(fast.days < slow.days);
});
test('不变不刷新', () => {
  const r = statsRefreshInterval({ changeRate: 0 });
  assert.equal(r.days, Infinity);
});
test('刷新间隔非法参数', () => {
  assert.equal(statsRefreshInterval({ changeRate: -0.1 }).reason, 'bad_input');
});

test('加索引与改写查询按综合排序', () => {
  const ranked = rankOptimizations([
    { name: 'add_index', queryMs: 40, writeCost: 100 },
    { name: 'rewrite', queryMs: 60, writeCost: 0 },
  ]);
  assert.equal(ranked[0].name, 'rewrite');
  assert.deepEqual(ranked.map((r) => r.name), ['rewrite', 'add_index']);
});
test('权重可调', () => {
  const r = pickOptimization([
    { name: 'add_index', queryMs: 40, writeCost: 100 },
    { name: 'rewrite', queryMs: 60, writeCost: 0 },
  ], { writeWeight: 0.1 });
  assert.equal(r.name, 'add_index');
});
test('同分排序稳定', () => {
  const opts = [
    { name: 'b', queryMs: 10, writeCost: 20 },
    { name: 'a', queryMs: 10, writeCost: 20 },
  ];
  assert.deepEqual(rankOptimizations(opts).map((r) => r.name), ['a', 'b']);
});
test('非法输入被过滤', () => {
  const ranked = rankOptimizations([{ name: 'x', queryMs: -1, writeCost: 0 }, { name: 'y', queryMs: 1, writeCost: 0 }]);
  assert.deepEqual(ranked.map((r) => r.name), ['y']);
});
test('没有可用方案返回空', () => {
  assert.equal(pickOptimization([]), null);
  assert.deepEqual(rankOptimizations('nope'), []);
});

test('谓词选择性与字段选择度分开', () => {
  assert.equal(matchShare(60, 100), 0.6);
  assert.equal(selectivity(8, 100), 0.08); // 八个值本身区分度高
});
test('谓词选择性非法参数', () => {
  assert.equal(matchShare(1, 0), -1);
  assert.equal(matchShare(-1, 100), -1);
});
test('命中超过总行被截到一', () => {
  assert.equal(matchShare(120, 100), 1);
});

test('统计信息偏小导致选错计划', () => {
  // 真实 600 万命中（六成），统计信息还停在旧快照按一成算
  const r = planFromEstimated({ rows: 10_000_000, estimatedMatched: 1_000_000, actualMatched: 6_000_000, backCoefficient: 1 });
  assert.equal(r.estimated.plan, 'index_scan');
  assert.equal(r.actual.plan, 'seq_scan');
  assert.equal(r.wrong, true);
  assert.equal(r.estimateError, -0.8333333333333334);
});
test('统计信息准确则不误判', () => {
  const r = planFromEstimated({ rows: 10_000_000, estimatedMatched: 6_000_000, actualMatched: 6_000_000 });
  assert.equal(r.wrong, false);
});
test('统计信息非法参数', () => {
  assert.equal(planFromEstimated({ rows: 0 }).reason, 'bad_input');
});
