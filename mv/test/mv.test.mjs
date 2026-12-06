
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshCost, totalCost, paybackHours, staleness, choose } from '../src/mv.mjs';

test('刷新代价按次数线性累计', () => {
  assert.equal(refreshCost({ perRefreshMs: 100, refreshesPerHour: 6 }), 600);
});

test('总持有成本：改写一次性，视图随时间累积', () => {
  const c = totalCost({ rewriteOnceMs: 500, perRefreshMs: 100, refreshesPerHour: 1, hours: 10 });
  assert.equal(c.rewrite, 500);
  assert.equal(c.mv, 1000);
});

test('省的还没刷新花得多时永不回本', () => {
  const h = paybackHours({ querySaveMs: 1, queriesPerHour: 10, perRefreshMs: 100, refreshesPerHour: 1 });
  assert.equal(h, Infinity);
});

test('高查询频率下能算出回本时长', () => {
  const h = paybackHours({ querySaveMs: 10, queriesPerHour: 100, perRefreshMs: 100, refreshesPerHour: 1 });
  assert.ok(h > 0 && Number.isFinite(h));
});

test('刷新间隔在容忍内才算新鲜', () => {
  assert.equal(staleness(30, 60).acceptable, true);
  assert.equal(staleness(120, 60).acceptable, false);
});

test('不新鲜时选查询改写', () => {
  const r = choose({
    querySaveMs: 10, queriesPerHour: 1000, perRefreshMs: 10, refreshesPerHour: 1,
    hours: 24, rewriteOnceMs: 100, toleranceMin: 5, refreshIntervalMin: 60,
  });
  assert.equal(r.pick, 'rewrite');
});

test('回本慢于评估窗口时也选改写', () => {
  const r = choose({
    querySaveMs: 1, queriesPerHour: 2, perRefreshMs: 100, refreshesPerHour: 1,
    hours: 24, rewriteOnceMs: 100, toleranceMin: 600, refreshIntervalMin: 10,
  });
  assert.equal(r.pick, 'rewrite');
});

test('回本快且新鲜时选物化视图', () => {
  const r = choose({
    querySaveMs: 10, queriesPerHour: 1000, perRefreshMs: 10, refreshesPerHour: 1,
    hours: 24, rewriteOnceMs: 100, toleranceMin: 60, refreshIntervalMin: 10,
  });
  assert.equal(r.pick, 'materialized_view');
});

test('选路结果带回成本与回本指标', () => {
  const r = choose({
    querySaveMs: 10, queriesPerHour: 1000, perRefreshMs: 10, refreshesPerHour: 1,
    hours: 24, rewriteOnceMs: 100, toleranceMin: 60, refreshIntervalMin: 10,
  });
  assert.ok('costs' in r && 'paybackHours' in r && 'freshness' in r);
});
