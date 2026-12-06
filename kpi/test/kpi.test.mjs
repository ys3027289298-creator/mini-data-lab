
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { define, achievement, mom, momTerm, aggregateMom, spike } from '../src/kpi.mjs';

test('正常定义', () => {
  assert.equal(define('gmv', { formula: 'sum(amount)' }).ok, true);
});
test('缺口径被拒', () => {
  assert.equal(define('x', {}).reason, 'no_formula');
});
test('正向指标达成', () => {
  assert.equal(achievement(100, 100).achieved, true);
});
test('正向未达成', () => {
  assert.equal(achievement(90, 100).achieved, false);
});
test('负向指标越低越好', () => {
  assert.equal(achievement(1, 2, 'down').achieved, true);
});
test('目标为零且已达成为一', () => {
  assert.equal(achievement(0, 0).rate, 1);
});
test('环比正增长', () => {
  assert.equal(mom(110, 100).rate, 0.1);
});
test('基数为零', () => {
  assert.equal(mom(10, 0).reason, 'zero_base');
});
test('环比结果带可比标记', () => {
  assert.equal(mom(110, 100).comparable, true);
  assert.equal(mom(10, 0).comparable, false);
  assert.equal(mom(0, 0).reason, 'both_zero');
  assert.equal(mom(10, null).reason, 'missing_base');
});
test('口径版本不同不硬除', () => {
  const t = momTerm(10, 100, { currentBasis: 2, previousBasis: 1 });
  assert.equal(t.reason, 'basis_mismatch');
  assert.equal(t.comparable, false);
});
test('均值按有效样本数算', () => {
  const terms = [mom(10, 0), mom(5, 5), mom(6, 5)];
  const r = aggregateMom(terms);
  assert.equal(r.validSamples, 2);
  assert.equal(r.mean, 0.1);
});
test('没有有效样本时均值为空而不是零', () => {
  assert.equal(aggregateMom([mom(10, 0)]).mean, null);
});
test('旧口径按日历月数把空值折成零', () => {
  // 两项有效各 5%，一项零基数按 0 计，分母固定 3
  const terms = [mom(10, 0), mom(105, 100), mom(105, 100)];
  const r = aggregateMom(terms, { denominator: 'calendar' });
  assert.equal(r.mean, 0.1 / 3);
});
test('只修零基数仍被缺失月拉低', () => {
  const terms = [mom(10, 0), mom(5, null), mom(105, 100)];
  const r = aggregateMom(terms, { denominator: 'zero_base_only' });
  assert.equal(r.mean, 0.05 / 2);
});
test('序列太短不判断', () => {
  assert.equal(spike([1, 2]).reason, 'too_short');
});
test('明显尖峰被识别', () => {
  assert.equal(spike([10, 10, 10, 10, 100]).spike, true);
});
test('平稳序列无尖峰', () => {
  assert.equal(spike([10, 11, 10, 11, 10]).spike, false);
});
