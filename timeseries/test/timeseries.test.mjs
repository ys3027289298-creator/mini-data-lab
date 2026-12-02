
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downsample, acceptLate, tier, interpolate } from '../src/timeseries.mjs';

test('按窗口聚合成均值', () => {
  const r = downsample([{ t: 0, v: 1 }, { t: 100, v: 3 }], 1000);
  assert.equal(r.length, 1);
  assert.equal(r[0].avg, 2);
});
test('不同窗口分开', () => {
  const r = downsample([{ t: 0, v: 1 }, { t: 2000, v: 2 }], 1000);
  assert.equal(r.length, 2);
});
test('记录每桶数量与最大值', () => {
  const r = downsample([{ t: 0, v: 1 }, { t: 10, v: 9 }], 1000);
  assert.equal(r[0].n, 2);
  assert.equal(r[0].max, 9);
});
test('非法窗口返回空', () => {
  assert.deepEqual(downsample([{ t: 0, v: 1 }], 0), []);
});

test('水位内接受', () => {
  assert.equal(acceptLate({ t: 1000 }, 1500).ok, true);
});
test('超迟到被拒', () => {
  assert.equal(acceptLate({ t: 0 }, 5000, { latenessMs: 100 }).reason, 'too_late');
});

test('近期用原始精度', () => {
  assert.equal(tier(1000), 'raw');
});
test('中期降为分钟', () => {
  assert.equal(tier(7200000), 'minute');
});
test('长期降为小时', () => {
  assert.equal(tier(86400000 * 3), 'hour');
});

test('中点插值', () => {
  assert.equal(interpolate({ t: 0, v: 0 }, { t: 100, v: 100 }, 50), 50);
});
test('同时间点返回首值', () => {
  assert.equal(interpolate({ t: 5, v: 3 }, { t: 5, v: 9 }, 5), 3);
});
test('越界被夹住', () => {
  assert.equal(interpolate({ t: 0, v: 0 }, { t: 10, v: 10 }, 20), 10);
});
