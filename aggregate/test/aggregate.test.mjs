
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupBy, mergeAggregates, pushdown, distinctCount } from '../src/aggregate.mjs';

const rows = [{ g: 'a', v: 1 }, { g: 'a', v: 3 }, { g: 'b', v: 5 }];
test('分组求和', () => {
  const r = groupBy(rows, (x) => x.g, { total: (rs) => rs.reduce((a, b) => a + b.v, 0) });
  assert.equal(r.find((x) => x.key === 'a').total, 4);
});
test('分组计数', () => {
  const r = groupBy(rows, (x) => x.g, { n: (rs) => rs.length });
  assert.equal(r.find((x) => x.key === 'b').n, 1);
});
test('空输入返回空', () => {
  assert.deepEqual(groupBy([], (x) => x.g, {}), []);
});

test('合并计数与求和', () => {
  const r = mergeAggregates([{ n: 2, sum: 10 }, { n: 3, sum: 20 }]);
  assert.equal(r.n, 5);
  assert.equal(r.sum, 30);
});
test('合并不均均值', () => {
  const r = mergeAggregates([{ n: 1, sum: 100 }, { n: 9, sum: 0 }]);
  assert.equal(r.avg, 10);
});
test('空分片安全', () => {
  assert.equal(mergeAggregates([]).avg, 0);
});

test('分片键条件可下推', () => {
  const r = pushdown([{ column: 'uid' }], { shardKey: 'uid' });
  assert.equal(r.pushdown.length, 1);
});
test('高选择性条件可下推', () => {
  const r = pushdown([{ column: 'x', selective: true }], { shardKey: 'uid' });
  assert.equal(r.pushdown.length, 1);
});
test('低选择性条件留内存', () => {
  const r = pushdown([{ column: 'x', selective: false }], { shardKey: 'uid' });
  assert.equal(r.inMemory.length, 1);
});

test('小基数精确计数', () => {
  assert.equal(distinctCount([1, 1, 2]).exact, true);
});
test('大基数标记不精确', () => {
  const r = distinctCount([1, 2, 3], { exactLimit: 1 });
  assert.equal(r.exact, false);
});
test('空输入为 0', () => {
  assert.equal(distinctCount([]).n, 0);
});
