
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { route, planQuery, merge, rebalance } from '../src/shard.mjs';

test('路由稳定', () => {
  assert.equal(route('u1', 4), route('u1', 4));
});
test('路由在范围内', () => {
  const r = route('u1', 8);
  assert.ok(r >= 0 && r < 8);
});
test('非法片数返回 -1', () => {
  assert.equal(route('u1', 0), -1);
});

test('有分片键只扫描一片', () => {
  const p = planQuery({ shardKey: 'u1' }, 8);
  assert.equal(p.scan.length, 1);
  assert.equal(p.pruned, true);
});
test('无分片键全扫', () => {
  const p = planQuery({}, 4);
  assert.equal(p.scan.length, 4);
  assert.equal(p.pruned, false);
});
test('范围条件裁剪', () => {
  const p = planQuery({ shardKey: 'u1', range: [0, 2] }, 8);
  assert.deepEqual(p.scan, [0, 1]);
});

test('归并保持顺序', () => {
  const r = merge([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  assert.deepEqual(r.map((x) => x.id), [1, 2, 3]);
});
test('归并去重', () => {
  const r = merge([[{ id: 1 }], [{ id: 1 }, { id: 2 }]]);
  assert.equal(r.length, 2);
});
test('空输入返回空', () => {
  assert.deepEqual(merge([]), []);
});

test('双倍扩容只搬一半', () => {
  const r = rebalance(4, 8);
  assert.equal(r.ratio, 0.5);
  assert.equal(r.moved.length, 4);
});
test('非双倍扩容不给方案', () => {
  assert.equal(rebalance(4, 6).ratio, -1);
});
