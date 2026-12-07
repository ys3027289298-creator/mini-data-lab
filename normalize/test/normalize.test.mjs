
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minmax, zscore, invert, clamp, percentile, referenceDenominator, ratioScale, normalizeByReference, compareNormalization, normalizeByUserHistory } from '../src/normalize.mjs';

test('最小值映射到下界', () => {
  assert.equal(minmax([0, 10])[0], 0);
});
test('最大值映射到上界', () => {
  assert.equal(minmax([0, 10])[1], 1);
});
test('中间值线性映射', () => {
  assert.equal(minmax([0, 5, 10])[1], 0.5);
});
test('全相同给下界', () => {
  assert.equal(minmax([3, 3])[0], 0);
});
test('空数组返回 null', () => {
  assert.deepEqual(minmax([]), []);
});
test('z 分数均值为零', () => {
  const r = zscore([1, 2, 3]);
  assert.ok(Math.abs(r.reduce((a, b) => a + b, 0)) < 1e-9);
});
test('标准差为零时给零', () => {
  assert.deepEqual(zscore([5, 5]), [0, 0]);
});
test('反向翻转', () => {
  // 浮点相减会带尾数，比的时候要容忍一点误差
  const r = invert([0.2, 0.8]);
  assert.ok(Math.abs(r[0] - 0.8) < 1e-9);
  assert.ok(Math.abs(r[1] - 0.2) < 1e-9);
});
test('越界被夹住', () => {
  assert.deepEqual(clamp([-1, 2]), [0, 1]);
});
test('界内不变', () => {
  assert.deepEqual(clamp([0.5]), [0.5]);
});

// ---- 共享分母：极值口径与 99 分位口径 ----
test('分位数线性插值', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.25), 1.75);
  assert.equal(percentile([1, 2, 3], 0.99), 2.98);
});
test('分位数忽略空值', () => {
  assert.equal(percentile([null, 1, 2, undefined, 3], 0.5), 2);
});
test('空样本分位数为 null', () => {
  assert.equal(percentile([], 0.99), null);
});
test('极值分母取全量最大值', () => {
  assert.equal(referenceDenominator([1, 2, 1000], { method: 'max' }), 1000);
});
test('99 分位分母不受极端最大值主导', () => {
  // 100 个 1..100 的主体 + 一个 100000 的离群点：p99 落在主体尾部附近
  const sample = [...Array.from({ length: 100 }, (_, i) => i + 1), 100000];
  const d99 = referenceDenominator(sample, { method: 'quantile', q: 0.99 });
  const dMax = referenceDenominator(sample, { method: 'max' });
  assert.ok(d99 < 200, `p99=${d99} 应在主体范围内`);
  assert.equal(dMax, 100000);
});
test('全空样本没有可用分母', () => {
  assert.equal(referenceDenominator([null, undefined], { method: 'quantile' }), null);
});
test('未知口径报错', () => {
  assert.throws(() => referenceDenominator([1, 2], { method: 'median' }), /未知分母口径/);
});

test('比值归一就是原值除以分母', () => {
  assert.deepEqual(ratioScale([1, 5, 10], 10), [0.1, 0.5, 1]);
});
test('比值超过 1 被夹住', () => {
  assert.deepEqual(ratioScale([5, 12], 10), [0.5, 1]);
});
test('不夹时保留原始比值', () => {
  assert.ok(Math.abs(ratioScale([12], 10, { clamp: false })[0] - 1.2) < 1e-12);
});
test('缺失值默认保留 null，不变成 0', () => {
  assert.deepEqual(ratioScale([null, 3], 10), [null, 0.3]);
});
test('旧管线模式把空值填成 0', () => {
  assert.deepEqual(ratioScale([null, 3], 10, { missing: 'zero' }), [0, 0.3]);
});
test('零分母直接拒绝，不产生 Infinity/NaN', () => {
  assert.throws(() => ratioScale([1], 0), /分母必须是正数/);
  assert.throws(() => ratioScale([1], -3), /分母必须是正数/);
});

test('分位口径整批归一返回共享分母', () => {
  const r = normalizeByReference([1, 2, 3, 100], { method: 'quantile', q: 0.99 });
  assert.ok(r.denominator > 0 && r.denominator < 100);
  assert.equal(r.values.length, 4);
  assert.ok(r.values.every((v) => v === null || (v >= 0 && v <= 1)));
});
test('两种口径在同一份样本上各算一次', () => {
  const sample = [...Array.from({ length: 200 }, (_, i) => (i % 200) + 1), 5000, 100000];
  const cmp = compareNormalization(sample);
  assert.equal(cmp.extremum.denominator, 100000);
  assert.ok(cmp.quantile.denominator < 1000);
  // 离群点把极值口径的主体压成一团：主体 IQR 远小于分位口径
  assert.ok(cmp.extremum.metrics.iqr < 0.002);
  assert.ok(cmp.quantile.metrics.iqr > 0.2);
  // 分位口径把顶端一小撮压到上界，极值口径只有最大值自己在上界
  assert.equal(cmp.extremum.metrics.atUpperBound, 1);
  assert.ok(cmp.quantile.metrics.atUpperBound > 1);
  // 两次计算确定性一致
  assert.deepEqual(compareNormalization(sample).quantile.values, cmp.quantile.values);
});

test('旧的按用户历史最大值口径：老用户正常', () => {
  const r = normalizeByUserHistory([{ userId: 'u1', history: [10, 20, 30], current: 25 }]);
  assert.equal(r[0].reason, null);
  assert.equal(r[0].denominator, 30);
  assert.ok(Math.abs(r[0].value - 5 / 6) < 1e-12);
});
test('旧口径：新用户无历史分母为 0，标记 empty_history', () => {
  const r = normalizeByUserHistory([{ userId: 'new1', history: [], current: null }]);
  assert.equal(r[0].denominator, 0);
  assert.equal(r[0].value, null);
  assert.equal(r[0].reason, 'empty_history');
});
test('旧口径：有历史但当前值缺失单独标记', () => {
  const r = normalizeByUserHistory([{ userId: 'u2', history: [1, 2], current: null }]);
  assert.equal(r[0].reason, 'missing_current');
  assert.equal(r[0].value, null);
});
test('新口径下新用户不再触发零分母：共享常数恒为正', () => {
  // 全量样本含大量老用户与若干空特征新用户，分母由全量有效值算出
  const full = [...Array.from({ length: 500 }, (_, i) => (i % 50) + 1), ...Array(20).fill(null)];
  const r = normalizeByReference(full, { method: 'quantile', q: 0.99, missing: 'keep' });
  assert.ok(r.denominator > 0);
  const newUserSlots = r.values.slice(500);
  assert.ok(newUserSlots.every((v) => v === null));
  assert.ok(r.values.slice(0, 500).every((v) => v >= 0 && v <= 1));
});
