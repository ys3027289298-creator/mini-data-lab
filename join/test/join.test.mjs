
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashJoin, nestedLoopCost, hashJoinCost, chooseJoin, fanout } from '../src/join.mjs';

const left = [{ id: 1, n: 'a' }, { id: 1, n: 'b' }, { id: 2, n: 'c' }];
const right = [{ id: 1 }, { id: 3 }];
test('哈希连接匹配', () => {
  const r = hashJoin(left, right, (x) => x.id);
  assert.equal(r.length, 2);
});
test('一对多展开', () => {
  const r = hashJoin(left, [{ id: 1 }], (x) => x.id);
  assert.equal(r.length, 2);
});
test('无匹配返回空', () => {
  assert.equal(hashJoin(left, [{ id: 9 }], (x) => x.id).length, 0);
});

test('嵌套循环代价是乘积', () => {
  assert.equal(nestedLoopCost(10, 20), 200);
});
test('哈希连接代价是加和', () => {
  assert.equal(hashJoinCost(10, 20), 30);
});
test('极小表用嵌套循环', () => {
  assert.equal(chooseJoin({ leftRows: 5, rightRows: 5 }).plan, 'nested_loop');
});
test('大表用哈希', () => {
  assert.equal(chooseJoin({ leftRows: 1000, rightRows: 1000 }).plan, 'hash');
});
test('有索引走索引嵌套', () => {
  assert.equal(chooseJoin({ leftRows: 1000, rightRows: 1000, hasIndex: true }).plan, 'index_nested_loop');
});

test('扇出计算', () => {
  assert.equal(fanout(100, 3).rows, 300);
});
test('扇出过大告警', () => {
  assert.equal(fanout(1000, 2000, { maxRows: 1000 }).tooBig, true);
});
