
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forward, mean, linear, mark, classify, originRate, readOrigin, gapCheck, impute, audit } from '../src/fill.mjs';

test('前值填充', () => {
  assert.deepEqual(forward([1, null, 3]), [1, 1, 3]);
});
test('开头缺失仍为 null', () => {
  assert.deepEqual(forward([null, 2]), [null, 2]);
});
test('均值只算有效值', () => {
  assert.deepEqual(mean([2, null, 4]), [2, 3, 4]);
});
test('全空返回全空', () => {
  assert.deepEqual(mean([null, null]), [null, null]);
});
test('线性插值中点', () => {
  assert.deepEqual(linear([0, null, 10]), [0, 5, 10]);
});
test('线性插值等分', () => {
  const r = linear([0, null, null, 9]);
  assert.equal(r[1], 3);
});
test('端点缺失用后值', () => {
  assert.equal(linear([null, 5])[0], 5);
});
test('端点缺失用前值', () => {
  assert.equal(linear([5, null])[1], 5);
});
test('标记填充位置', () => {
  const r = mark([1, null], [1, 2]);
  assert.equal(r[1].imputed, true);
});
test('原值不标记', () => {
  assert.equal(mark([1, 2], [1, 2])[0].imputed, false);
});

const DAY = 86400000;
// 一家新店：开业前一周没营业，value 全空，来由是 not_open
const NEW_STORE = [
  { t: 0, value: 120, origin: 'actual' },
  { t: DAY, value: null, origin: 'not_open' },
  { t: 2 * DAY, value: null, origin: 'not_open' },
  { t: 3 * DAY, value: null, origin: 'not_open' },
  { t: 4 * DAY, value: 200, origin: 'actual' },
];

test('来由分流：真实的零保留为零', () => {
  assert.equal(classify('zero'), 'zero');
});
test('来由分流：漏报归为未知', () => {
  assert.equal(classify('missing'), 'unknown');
});
test('来由分流：其余标不可用', () => {
  assert.equal(classify('system_down'), 'unusable');
});
test('来由非空率', () => {
  assert.equal(originRate([{ origin: 'a' }, { origin: null }]), 0.5);
});
test('来由够全才读', () => {
  assert.equal(readOrigin(NEW_STORE).usable, true);
});
test('来由空得太多就不读', () => {
  const p = [{ origin: 'actual' }, { origin: null }, { origin: null }];
  assert.equal(readOrigin(p, { minRate: 0.8 }).usable, false);
});
test('缺口比例是缺失长度除以周期', () => {
  assert.equal(gapCheck(3 * DAY, DAY).ratio, 3);
});
test('日采阈值放宽', () => {
  assert.equal(gapCheck(3 * DAY, DAY).limit, 7);
});
test('周采阈值收紧', () => {
  assert.equal(gapCheck(3 * 7 * DAY, 7 * DAY).limit, 2);
});
test('连续缺口超阈值放弃插值', () => {
  assert.equal(gapCheck(10 * DAY, DAY).tooLong, true);
});

test('新店未开业不插平线，显示为零', () => {
  const r = impute(NEW_STORE, { periodMs: DAY });
  assert.equal(r[1].value, 0);
  assert.equal(r[1].status, 'zero');
  assert.equal(r[2].value, 0);
  assert.equal(r[3].value, 0);
});
test('真实值原样保留', () => {
  const r = impute(NEW_STORE, { periodMs: DAY });
  assert.equal(r[0].value, 120);
  assert.equal(r[0].method, 'observed');
});
test('未知缺失才插值', () => {
  const p = [
    { t: 0, value: 10, origin: 'actual' },
    { t: DAY, value: null, origin: 'missing' },
    { t: 2 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  assert.equal(r[1].value, 20);
  assert.equal(r[1].status, 'imputed');
});
test('插值带方法与参数，可追溯', () => {
  const p = [
    { t: 0, value: 10, origin: 'actual' },
    { t: DAY, value: null, origin: 'missing' },
    { t: 2 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  assert.equal(r[1].method, 'linear');
  assert.equal(r[1].params.from, 0);
  assert.equal(r[1].params.to, 2);
});
test('连续多期缺失超阈值标不可用', () => {
  const p = [
    { t: 0, value: 10, origin: 'actual' },
    ...Array.from({ length: 10 }, (_, i) => ({ t: (i + 1) * DAY, value: null, origin: 'missing' })),
    { t: 11 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  const mid = r.slice(1, 11);
  assert.equal(mid.every((x) => x.status === 'unavailable' && x.method === 'gap'), true);
});
test('一端没有真实值不插，凭空的趋势不造', () => {
  const p = [
    { t: 0, value: null, origin: 'missing' },
    { t: DAY, value: null, origin: 'missing' },
    { t: 2 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  assert.equal(r[0].status, 'unavailable');
  assert.equal(r[1].status, 'unavailable');
  assert.equal(r[0].method, 'no_bracket');
});
test('来由读不出来时缺失不填，等回源', () => {
  const p = [
    { t: 0, value: 10, origin: 'actual' },
    { t: DAY, value: null, origin: null },
    { t: 2 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  assert.equal(r[1].value, null);
  assert.equal(r[1].status, 'pending');
});
test('来由读不出但非空率够时按未知插值', () => {
  const p = [
    { t: 0, value: 10, origin: 'actual' },
    { t: DAY, value: null, origin: 'unknown' },
    { t: 2 * DAY, value: 30, origin: 'actual' },
  ];
  const r = impute(p, { periodMs: DAY });
  assert.equal(r[1].status, 'imputed');
  assert.equal(r[1].params.originUsable, true);
});
test('审计给出各种方法的计数', () => {
  const a = audit(impute(NEW_STORE, { periodMs: DAY }));
  assert.equal(a.total, 5);
  assert.equal(a.imputed, 0);
  assert.equal(a.by.origin, 3);
  assert.equal(a.by.observed, 2);
});
test('空输入返回空', () => {
  assert.deepEqual(impute([]), []);
});
