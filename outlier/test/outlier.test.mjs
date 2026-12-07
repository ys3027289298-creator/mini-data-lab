
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quantile, bounds, mark, remove, winsorize, markByGroup, backtest, fitFactor } from '../src/outlier.mjs';

test('中位数', () => {
  assert.equal(quantile([1, 2, 3], 0.5), 2);
});
test('下四分位插值', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
});
test('空数组返回 null', () => {
  assert.equal(quantile([], 0.5), null);
});
test('边界在上下两侧', () => {
  const b = bounds([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(b.low < b.high);
});
test('异常值被标记', () => {
  const r = mark([1, 1, 1, 1, 1000]);
  assert.equal(r[4].outlier, true);
});
test('正常值不标记', () => {
  const r = mark([1, 2, 3]);
  assert.equal(r[0].outlier, false);
});
test('截尾不超出上界', () => {
  const r = winsorize([1, 1, 1, 1000]);
  assert.ok(Math.max(...r) < 1000);
});
test('截尾不变数量', () => {
  assert.equal(winsorize([1, 2, 1000]).length, 3);
});

// 长尾分布：对数判定下，天然的高价不再被当成异常
test('长尾数据用对数判定，高价不被误标', () => {
  const longTail = [10, 12, 11, 13, 12, 11, 10, 50, 120, 300];
  const iqrFlagged = mark(longTail).filter((r) => r.outlier).length;
  const logFlagged = mark(longTail, { method: 'log' }).filter((r) => r.outlier).length;
  assert.ok(logFlagged < iqrFlagged);
});
test('对数判定返回原始量纲的边界', () => {
  const b = bounds([10, 11, 12, 13, 12, 11, 10], { method: 'log' });
  assert.ok(b.high > 13);
});

// 分位数截断：不假设任何分布形态
test('分位数截断只保留中间部分', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  const b = bounds(values, { method: 'quantile', lowQ: 0.05, highQ: 0.95 });
  assert.ok(b.low >= 1 && b.high <= 100);
  assert.ok(b.low > 1 || b.high < 100);
});

// 删除必须显式声明理由
test('删除不给理由直接报错', () => {
  assert.throws(() => remove([1, 1, 1, 1000], {}), /理由/);
});
test('声明理由后可以删', () => {
  const r = remove([1, 1, 1, 1, 1000], {}, '采集错误的脏数据');
  assert.equal(r.length, 4);
  assert.ok(!r.includes(1000));
});

// 分组判定：促销期的价格在自己的组里判，不被全量数据误标
test('促销价按时间窗口分组后不再误标', () => {
  const normal = Array.from({ length: 20 }, () => ({ price: 100, period: '日常' }));
  const promo = Array.from({ length: 5 }, () => ({ price: 180, period: '促销' }));
  const all = [...normal, ...promo];
  const flat = mark(all.map((r) => r.price)).filter((r) => r.outlier).length;
  const grouped = markByGroup(all, (r) => r.period, (r) => r.price);
  assert.ok(flat > 0);
  assert.equal(grouped.filter((r) => r.outlier).length, 0);
});

// 回测与阈值拟合
test('回测统计误标和漏标', () => {
  const marked = mark([1, 1, 1, 1, 1, 1, 1, 1, 1, 50, 1000]);
  const r = backtest(marked, (v) => v === 1000);
  assert.equal(r.hit, 1);
  assert.equal(r.falsePositive, 1); // 50 被误标
  assert.equal(r.missed, 0);
});
test('拟合挑出误标率不超容忍度的倍数', () => {
  const values = [10, 11, 10, 12, 11, 10, 11, 12, 10, 11, 200];
  const fit = fitFactor(values, (v) => v === 200, { tolerance: 0.2 });
  assert.ok(fit);
  assert.ok(fit.falsePositiveRate <= 0.2);
  assert.equal(fit.hit, 1);
});
