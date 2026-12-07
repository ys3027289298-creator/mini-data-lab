
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assign, retention, compare } from '../src/cohort.mjs';

test('按注册月分群', () => {
  assert.equal(assign({ id: 1, signupMonth: '2026-01' }).cohort, '2026-01');
});
test('缺字段归未知群', () => {
  assert.equal(assign({ id: 1 }).cohort, 'unknown');
});
test('同期群数量', () => {
  const r = retention([{ cohort: 'a', period: 0 }, { cohort: 'b', period: 0 }]);
  assert.equal(r.length, 2);
});
test('首期留存为一', () => {
  const r = retention([{ cohort: 'a', period: 0 }], { periods: 1 });
  assert.equal(r[0].rates[0], 1);
});
test('无活跃则留存为零', () => {
  const r = retention([{ cohort: 'a', period: 0 }], { periods: 2 });
  assert.equal(r[0].rates[1], 0);
});
test('同期群按名称排序', () => {
  const r = retention([{ cohort: 'b', period: 0 }, { cohort: 'a', period: 0 }]);
  assert.equal(r[0].cohort, 'a');
});
test('分母固定为初始人数，不随活跃行膨胀', () => {
  const r = retention([
    { id: 1, cohort: 'a', period: 0 },
    { id: 2, cohort: 'a', period: 0 },
    { id: 1, cohort: 'a', period: 1 },
  ], { periods: 2 });
  assert.equal(r[0].total, 2);
  assert.equal(r[0].rates[1], 0.5);
});
test('同一用户同期多条活跃只算一次', () => {
  const r = retention([
    { id: 1, cohort: 'a', period: 0 },
    { id: 1, cohort: 'a', period: 0 },
    { id: 1, cohort: 'a', period: 1 },
    { id: 1, cohort: 'a', period: 1 },
  ], { periods: 2 });
  assert.equal(r[0].total, 1);
  assert.equal(r[0].rates[1], 1);
});
test('分群时固化的初始人数优先于推导值', () => {
  const r = retention([{ id: 1, cohort: 'a', period: 0 }], { periods: 1, sizes: { a: 4 } });
  assert.equal(r[0].total, 4);
  assert.equal(r[0].rates[0], 0.25);
});
test('对比同一周期', () => {
  const a = { rates: [1, 0.5] };
  const b = { rates: [1, 0.3] };
  assert.ok(Math.abs(compare(a, b, 1).diff - 0.2) < 1e-9);
});
test('越界周期为零', () => {
  assert.equal(compare({ rates: [1] }, { rates: [1] }, 5).a, 0);
});
